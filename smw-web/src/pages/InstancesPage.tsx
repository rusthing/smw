import { useCallback, useEffect, useRef, useState } from 'react';
import { Send } from 'lucide-react';
import { workflowApi } from '../api/workflow';
import InstanceMigration from './InstanceMigration';
import InstanceRuntimePanel from './InstanceRuntimePanel';
import InstanceAdminActions from './InstanceAdminActions';
import CompensationJobModal from './CompensationJobModal';
import CommandHistoryPanel from './CommandHistoryPanel';
import type { InstanceFilters } from './instanceQueryModel';
import { createResultRetryCommandId, retryResultAvailability } from './subprocessResultRetry';
import {
  COMPENSATION_CREATE_BUSY_KEY, COMPENSATION_CREATE_BUSY_MESSAGE,
  COMPENSATION_CREATE_REASON_MAX, COMPENSATION_CREATE_REASON_REQUIRED,
  compensationReasonLength, normalizeCompensationReason,
  compensationCreateDisabled, compensationCreateFailureText,
  compensationCreateSuccessText, executeCompensationCreate, validateCompensationReason,
} from './compensationCreate';
import type {
  CommandResult, CompensationJob, CompensationOperation, InstanceDetail,
  InstanceLink, InstanceSummary,
} from '../api/types';
import { SmwApiError } from '../api/client';
import { errorText, formatMs, MonoText, readAppCode, rememberAppCode } from './consoleShared';
import PermButton from '../auth/PermButton';
import { PERM } from '../auth/permissions';
import {
  SpecTable, specColumnFilterParams, type SpecColumn,
} from '../components/SpecTable';
import type { ColumnFilterValues } from '../components/crud/column-filter';
import type { PageQuery } from '../lib/api-types';
import { useLiveQuery } from '../components/query/useLiveQuery';

import { Badge, Button, Hint, Input, Panel, Select, Spinner, Textarea } from "@/components/ui/primitives";

import { Description, DescriptionList } from "@/components/ui/description-list";

import { Form, useForm } from "@/components/ui/form";

import { Drawer, useConfirm, useToast } from "@/components/ui/overlay";


import { rangeValueToMs, type DateRangeValue } from "@/lib/date-range";

const STATUS: Record<number, { text: string; color: string }> = {
  1: { text: '运行中', color: 'processing' },
  2: { text: '已挂起', color: 'warning' },
  3: { text: '已完成', color: 'success' },
  4: { text: '失败', color: 'error' },
  5: { text: '已取消', color: 'default' },
  6: { text: '已终止', color: 'default' },
  7: { text: '卡住待处理', color: 'error' },
};

const COMPENSATION_STATUS: Record<number, { text: string; color: string }> = {
  1: { text: '待执行', color: 'default' },
  2: { text: '执行中', color: 'processing' },
  3: { text: '成功', color: 'success' },
  4: { text: '等待重试', color: 'warning' },
  5: { text: '死信', color: 'error' },
  6: { text: '跳过', color: 'default' },
  7: { text: '取消', color: 'default' },
  8: { text: '结果回灌', color: 'cyan' },
  9: { text: '暂停', color: 'warning' },
  10: { text: '待确认', color: 'gold' },
};

const LINK_STATUS: Record<number, { text: string; color: string }> = {
  1: { text: '运行中', color: 'processing' },
  2: { text: '完成回灌', color: 'success' },
  3: { text: '失败', color: 'error' },
  4: { text: '取消', color: 'default' },
  5: { text: '超时', color: 'warning' },
  6: { text: '保留独立运行/已请求补偿', color: 'warning' },
  7: { text: '结果忽略', color: 'default' },
};

const OPERATION_META: Record<CompensationOperation, {
  label: string;
  title: string;
  okText: string;
  description: string;
}> = {
  pause: {
    label: '暂停', title: '暂停补偿作业', okText: '确认暂停',
    description: '暂停后该作业不会继续调度，可在之后确认恢复或跳过。',
  },
  confirm: {
    label: '确认', title: '确认补偿作业', okText: '确认恢复',
    description: '确认后补偿作业将重新进入待执行队列。',
  },
  skip: {
    label: '跳过', title: '跳过补偿作业', okText: '确认跳过',
    description: '跳过后该补偿作业以“已跳过”结束，不再自动执行。',
  },
};

interface OperationValues {
  reason: string;
}

interface InstanceFormValues {
  app_code: string;
  process_key?: string;
  business_key?: string;
  status?: number;
  instance_id?: string;
  definition_version_id?: string;
  version_no?: number;
  operator_id?: string;
  create_range?: DateRangeValue | null;
  started_range?: DateRangeValue | null;
  parent_instance_id?: string;
  root_instance_id?: string;
  relation?: 'all' | 'root' | 'child';
}

const APP_CODE_KEY = 'smw.tasks.appCode';

/** 起止两端都按「所选时刻」取值，与 kit `DateRangePicker` 的 datetime 口径一致。 */
function rangeMs(range: InstanceFormValues['create_range']): [number | undefined, number | undefined] {
  return [
    rangeValueToMs(range?.start, 'datetime', 'start'),
    rangeValueToMs(range?.end, 'datetime', 'end'),
  ];
}

function newCommandId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `cmd-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function statusTag(status: number, mapping: Record<number, { text: string; color: string }>) {
  const meta = mapping[status];
  return <Badge tone="neutral">{meta?.text ?? `状态 ${status}`}</Badge>;
}

function compensationOperations(status: number): CompensationOperation[] {
  const operations: CompensationOperation[] = [];
  if ([1, 4, 5, 10].includes(status)) operations.push('pause');
  if ([9, 10].includes(status)) operations.push('confirm');
  if ([1, 4, 5, 9, 10].includes(status)) operations.push('skip');
  return operations;
}

function resultText(value: unknown): string {
  if (value === undefined || value === null || value === '') return '-';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export default function InstancesPage() {
  const toast = useToast();
  const confirm = useConfirm();
  // 桌面深链：`?app=<应用域>&instance=<实例 ID>`。只认挂载时这一次，用户在页内
  // 再切应用 / 翻页不该被地址栏的旧参数拽回去（与任务页同一约定）。
  const [deepLink] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return {
      appCode: params.get('app')?.trim() || readAppCode(APP_CODE_KEY),
      instanceId: params.get('instance')?.trim() || '',
    };
  });
  const [initialAppCode] = useState(() => deepLink.appCode);
  const [form] = useForm<InstanceFormValues>();
  const [eventForm] = useForm<{ event: string; payload: string }>();
  const [reasonForm] = useForm<OperationValues>();
  const [createReasonForm] = useForm<OperationValues>();
  const [appCode, setAppCode] = useState(initialAppCode);
  const [rows, setRows] = useState<InstanceSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [query, setQuery] = useState<InstanceFilters>({ app_code: initialAppCode });
  // 表头列筛选：列定义在组件后半段，这里只存值；参数由 `onColumnFiltersChange` 现算，
  // 不放进 effect 依赖（column 数组每次渲染都是新引用，会自激循环）。
  const [columnFilters, setColumnFilters] = useState<ColumnFilterValues>({});
  const [columnParams, setColumnParams] = useState<PageQuery>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [instancePath, setInstancePath] = useState<string[]>(() => (deepLink.instanceId ? [deepLink.instanceId] : []));
  const [detail, setDetail] = useState<InstanceDetail>();
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string>();
  const [detailVersion, setDetailVersion] = useState(0);
  const [auditVersion, setAuditVersion] = useState(0);
  const [command, setCommand] = useState<CommandResult>();
  const [submitting, setSubmitting] = useState(false);
  const [compensations, setCompensations] = useState<CompensationJob[]>([]);
  const [compensationsLoading, setCompensationsLoading] = useState(false);
  const [compensationsError, setCompensationsError] = useState<string>();
  const [links, setLinks] = useState<InstanceLink[]>([]);
  const [linksLoading, setLinksLoading] = useState(false);
  const [linksError, setLinksError] = useState<string>();
  const [compensationDetail, setCompensationDetail] = useState<CompensationJob>();
  const [busyKey, setBusyKey] = useState<string>();
  const listRequest = useRef(0);
  const compensationRequest = useRef(0);
  const linkRequest = useRef(0);
  const operationInFlight = useRef(false);

  const currentInstanceId = instancePath[instancePath.length - 1];
  const parentInstanceId = instancePath.length > 1 ? instancePath[instancePath.length - 2] : undefined;
  const currentInstanceIdRef = useRef<string | undefined>(undefined);
  currentInstanceIdRef.current = currentInstanceId;
  const appCodeRef = useRef(appCode);
  appCodeRef.current = appCode;

  const load = useCallback(async () => {
    const requestId = ++listRequest.current;
    setLoading(true);
    setError(undefined);
    try {
      const result = await workflowApi.instances({
        ...query,
        ...columnParams,
        _page: page,
        _size: pageSize,
      });
      if (requestId !== listRequest.current) return;
      rememberAppCode(APP_CODE_KEY, query.app_code);
      setRows(result.items);
      setTotal(result.total);
      if (result.items.length === 0 && page > 1 && result.total > 0) {
        setPage(Math.max(1, Math.ceil(result.total / pageSize)));
      }
    } catch (cause) {
      if (requestId !== listRequest.current) return;
      setRows([]);
      setTotal(0);
      setError(cause instanceof SmwApiError ? `${cause.code}: ${cause.message}` : String(cause));
    } finally {
      if (requestId === listRequest.current) setLoading(false);
    }
  }, [page, pageSize, query, columnParams]);

  useEffect(() => {
    void load();
    return () => { listRequest.current += 1; };
  }, [load]);

  // 条件即时生效：值变动 350ms 后自动查询，回车立即查询
  const liveQuery = useLiveQuery(() => submitQuery());

  const submitQuery = () => {
    const values = form.getFieldsValue();
    const targetApp = values.app_code?.trim() || appCode;
    const [createFrom, createTo] = rangeMs(values.create_range);
    const [startedFrom, startedTo] = rangeMs(values.started_range);
    setAppCode(targetApp);
    setPage(1);
    setQuery({
      app_code: targetApp,
      process_key: values.process_key?.trim() || undefined,
      business_key: values.business_key?.trim() || undefined,
      status: values.status,
      instance_id: values.instance_id?.trim() || undefined,
      definition_version_id: values.definition_version_id?.trim() || undefined,
      version_no: values.version_no,
      operator_id: values.operator_id?.trim() || undefined,
      create_ms_from: createFrom,
      create_ms_to: createTo,
      started_ms_from: startedFrom,
      started_ms_to: startedTo,
      parent_instance_id: values.parent_instance_id?.trim() || undefined,
      root_instance_id: values.root_instance_id?.trim() || undefined,
      root_only: values.relation === 'root' ? true : values.relation === 'child' ? false : undefined,
    });
  };

  const loadCompensations = useCallback(async (instanceId: string) => {
    if (currentInstanceIdRef.current !== instanceId) return;
    const requestId = ++compensationRequest.current;
    setCompensationsLoading(true);
    setCompensationsError(undefined);
    try {
      const page = await workflowApi.compensations(appCode, instanceId);
      if (requestId !== compensationRequest.current || currentInstanceIdRef.current !== instanceId) return;
      setCompensations(page.items);
    } catch (cause) {
      if (requestId !== compensationRequest.current || currentInstanceIdRef.current !== instanceId) return;
      setCompensations([]);
      setCompensationsError(errorText(cause));
    } finally {
      if (requestId === compensationRequest.current && currentInstanceIdRef.current === instanceId) {
        setCompensationsLoading(false);
      }
    }
  }, [appCode]);

  const loadLinks = useCallback(async (instanceId: string) => {
    if (currentInstanceIdRef.current !== instanceId) return;
    const requestId = ++linkRequest.current;
    setLinksLoading(true);
    setLinksError(undefined);
    try {
      const page = await workflowApi.instanceLinks(appCode, instanceId);
      if (requestId !== linkRequest.current || currentInstanceIdRef.current !== instanceId) return;
      setLinks(page.items);
    } catch (cause) {
      if (requestId !== linkRequest.current || currentInstanceIdRef.current !== instanceId) return;
      setLinks([]);
      setLinksError(errorText(cause));
    } finally {
      if (requestId === linkRequest.current && currentInstanceIdRef.current === instanceId) {
        setLinksLoading(false);
      }
    }
  }, [appCode]);

  useEffect(() => {
    if (!currentInstanceId) {
      setDetail(undefined);
      setDetailLoading(false);
      setDetailError(undefined);
      return;
    }
    let active = true;
    setDetail((previous) => previous?.id === currentInstanceId && previous.app_code === appCode
      ? previous
      : undefined);
    setDetailLoading(true);
    setDetailError(undefined);
    setCommand((previous) => previous?.instance_id === currentInstanceId ? previous : undefined);
    void workflowApi.instance(appCode, currentInstanceId)
      .then((result) => { if (active) setDetail(result); })
      .catch((cause: unknown) => { if (active) setDetailError(errorText(cause)); })
      .finally(() => { if (active) setDetailLoading(false); });
    return () => { active = false; };
  }, [appCode, currentInstanceId, detailVersion]);

  useEffect(() => {
    if (!currentInstanceId) {
      setCompensations([]);
      setCompensationsLoading(false);
      setCompensationsError(undefined);
      return;
    }
    setCompensations([]);
    void loadCompensations(currentInstanceId);
    return () => { compensationRequest.current += 1; };
  }, [currentInstanceId, loadCompensations]);

  useEffect(() => {
    if (!currentInstanceId) {
      setLinks([]);
      setLinksLoading(false);
      setLinksError(undefined);
      return;
    }
    setLinks([]);
    void loadLinks(currentInstanceId);
    return () => { linkRequest.current += 1; };
  }, [currentInstanceId, loadLinks]);

  const openDetail = (id: string) => {
    setInstancePath([id]);
  };

  const closeDrawer = () => {
    setInstancePath([]);
    setDetail(undefined);
    setCommand(undefined);
    setCompensationDetail(undefined);
  };

  const viewChild = (childInstanceId: string) => {
    setCompensationDetail(undefined);
    setInstancePath((path) => [...path, childInstanceId]);
  };

  const backToParent = () => {
    setCompensationDetail(undefined);
    setInstancePath((path) => path.slice(0, -1));
  };

  const createCompensations = () => {
    const instanceId = currentInstanceIdRef.current;
    if (!instanceId || operationInFlight.current) return;
    createReasonForm.resetFields();
    void confirm({
      title: '生成补偿计划？',
      description: '扫描该实例已成功的正向动作，并按 LIFO 生成补偿计划',
      confirmText: '确认生成',
      tone: 'danger',
      content: <div className="flex flex-col gap-2" style={ { width: '100%', paddingTop: 12 } }>
        <Hint tone="warn"><p className="font-medium">扫描该实例已成功的正向动作，并按 LIFO 生成补偿计划</p><p className="mt-0.5 text-[11.5px] leading-5">已计划或已跳过的来源动作会自动去重；重复确认不会重复创建补偿作业。生成结果和本次原因将写入审计。</p></Hint>
        <span className="text-muted">实例 ID：<MonoText value={instanceId} /></span>
        <Form form={createReasonForm} layout="vertical" preserve={false}>
          <Form.Item
            name="reason"
            label="生成原因"
            required
            rules={[
              {
                validator: (_, value: unknown) => {
                  if (typeof value !== 'string' || !normalizeCompensationReason(value)) {
                    return Promise.reject(new Error(COMPENSATION_CREATE_REASON_REQUIRED));
                  }
                  return compensationReasonLength(value) > COMPENSATION_CREATE_REASON_MAX
                    ? Promise.reject(new Error('原因不能超过 500 字'))
                    : Promise.resolve();
                },
              },
            ]}
          >
            <Textarea rows={4} autoFocus placeholder="请说明需要补偿的业务动作、故障结论或操作依据；原因将写入审计日志"/>
          </Form.Item>
        </Form>
      </div>,
      onConfirm: async () => {
        let values: OperationValues;
        try {
          values = await createReasonForm.validateFields();
        } catch {
          throw new Error('请填写有效的生成原因');
        }
        const validation = validateCompensationReason(values.reason);
        if (!validation.ok) throw new Error(validation.message);
        if (operationInFlight.current) throw new Error(COMPENSATION_CREATE_BUSY_MESSAGE);
        const targetInstanceId = currentInstanceIdRef.current;
        if (!targetInstanceId) throw new Error('实例已关闭，请重新打开后再生成补偿');
        operationInFlight.current = true;
        setBusyKey(COMPENSATION_CREATE_BUSY_KEY);
        try {
          const result = await executeCompensationCreate({
            instanceId: targetInstanceId,
            appCode: appCodeRef.current,
            reason: validation.reason,
          }, {
            create: workflowApi.createCompensations,
            refreshCompensations: loadCompensations,
            refreshAuditAndHistory: () => {
              setAuditVersion((version) => version + 1);
              setDetailVersion((version) => version + 1);
            },
          });
          toast.success(compensationCreateSuccessText(result));
        } catch (cause) {
          toast.error(compensationCreateFailureText(cause));
          throw cause;
        } finally {
          operationInFlight.current = false;
          setBusyKey(undefined);
        }
      },
    });
  };

  const operateCompensation = (job: CompensationJob, operation: CompensationOperation) => {
    if (operationInFlight.current) return;
    const meta = OPERATION_META[operation];
    reasonForm.resetFields();
    void confirm({
      title: `${meta.title}？`,
      description: meta.description,
      confirmText: meta.okText,
      tone: operation === 'skip' ? 'danger' : 'primary',
      content: <div className="flex flex-col gap-2" style={ { width: '100%', paddingTop: 12 } }>
        <Hint tone="warn"><p className="font-medium">{meta.description}</p><p className="mt-0.5 text-[11.5px] leading-5">{`作业 ID：${job.id}`}</p></Hint>
        <Form form={reasonForm} layout="vertical" preserve={false}>
          <Form.Item
            name="reason"
            label="操作原因"
            rules={[
              { required: true, whitespace: true, message: '请填写操作原因' },
              { max: 500, message: '原因不能超过 500 字' },
            ]}
          >
            <Textarea rows={4} maxLength={500} autoFocus placeholder="请说明排障结论或业务影响；原因将写入审计日志"/>
          </Form.Item>
        </Form>
      </div>,
      onConfirm: async () => {
        let reason: string;
        try {
          const values = await reasonForm.validateFields();
          reason = values.reason.trim();
        } catch {
          throw new Error('请填写有效的操作原因');
        }
        if (operationInFlight.current) throw new Error('操作正在提交，请勿重复提交');
        const instanceId = currentInstanceIdRef.current;
        const key = `${job.id}:${operation}`;
        operationInFlight.current = true;
        setBusyKey(key);
        try {
          await workflowApi.operateCompensation(job.id, operation, { app_code: appCode, reason });
          toast.success(`${meta.label}操作已完成`);
          if (instanceId) await loadCompensations(instanceId);
        } catch (cause) {
          toast.error(errorText(cause));
          throw cause;
        } finally {
          operationInFlight.current = false;
          setBusyKey(undefined);
        }
      },
    });
  };

  const retryLinkResult = (link: InstanceLink) => {
    if (operationInFlight.current || !detail) return;
    const availability = retryResultAvailability(detail.status, link);
    if (!availability.allowed) {
      toast.info(availability.reason ?? '当前 link 不可重投');
      return;
    }
    const commandId = createResultRetryCommandId(link.id);
    const expectedRevision = detail.revision;
    reasonForm.resetFields();
    void confirm({
      title: '重投子流程结果？',
      description: '仅用于 StepLimit 或结果回灌失败的恢复',
      confirmText: '确认重投',
      tone: 'danger',
      content: <div className="flex flex-col gap-2" style={ { width: '100%', paddingTop: 12 } }>
        <Hint tone="warn"><p className="font-medium">仅用于 StepLimit 或结果回灌失败的恢复</p><p className="mt-0.5 text-[11.5px] leading-5">系统会复用子实例已有结果、输出映射和事件定义，并使用新的 recovery 结果命令代数。父实例必须保持运行中；若再次 StepLimit，会重新卡住并停止自动扫描。</p></Hint>
        <span className="text-muted">link ID：<MonoText value={link.id} /></span>
        <span className="text-muted">运维命令 ID：<MonoText value={commandId} /></span>
        <Form form={reasonForm} layout="vertical" preserve={false}>
          <Form.Item
            name="reason"
            label="重投原因"
            rules={[
              { required: true, whitespace: true, message: '请填写重投原因' },
              { max: 500, message: '原因不能超过 500 字' },
            ]}
          >
            <Textarea rows={4} maxLength={500} autoFocus placeholder="请说明故障已排除、子实例结果可信，以及本次重投的排障依据"/>
          </Form.Item>
        </Form>
      </div>,
      onConfirm: async () => {
        let reason: string;
        try {
          const values = await reasonForm.validateFields();
          reason = values.reason.trim();
        } catch {
          throw new Error('请填写有效的重投原因');
        }
        if (operationInFlight.current) throw new Error('操作正在提交，请勿重复提交');
        const instanceId = currentInstanceIdRef.current;
        operationInFlight.current = true;
        setBusyKey(`link:${link.id}:retry-result`);
        try {
          const result = await workflowApi.retrySubprocessResult(link.id, {
            app_code: appCode,
            command_id: commandId,
            reason,
            expected_revision: expectedRevision,
          });
          toast.success(result.replayed ? '重复运维命令已返回首次结果' : '子流程结果已重投并完成收敛');
          setDetailVersion((version) => version + 1);
          await load();
          if (instanceId) await loadLinks(instanceId);
        } catch (cause) {
          toast.error(errorText(cause));
          if (cause instanceof SmwApiError && cause.code === 'SMW_STEP_LIMIT_EXCEEDED') {
            // StepLimit 与普通 event 一样已提交 stuck/失败 link 诊断；立即刷新，
            // 防止旧详情继续展示可重投状态。
            setDetailVersion((version) => version + 1);
            await load();
            if (instanceId) await loadLinks(instanceId);
          }
          // 保留同一 commandId：网络超时或失败后再次确认仍可幂等重放。
          throw cause;
        } finally {
          operationInFlight.current = false;
          setBusyKey(undefined);
        }
      },
    });
  };

  const sendEvent = async () => {
    if (!detail) return;
    const instanceId = detail.id;
    const values = await eventForm.validateFields();
    let payload: Record<string, unknown> = {};
    if (values.payload.trim()) {
      const parsed = JSON.parse(values.payload) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('事件载荷必须是 JSON 对象');
      }
      payload = parsed as Record<string, unknown>;
    }
    setSubmitting(true);
    try {
      const result = await workflowApi.sendEvent(instanceId, {
        app_code: appCode,
        command_id: newCommandId(),
        event: values.event,
        event_payload: payload,
        expected_revision: detail.revision,
      });
      if (currentInstanceIdRef.current === instanceId) {
        setCommand(result);
        setDetailVersion((version) => version + 1);
      }
      toast.success(result.replayed ? '重复命令已返回首次结果' : '事件已处理');
      await load();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  };

  const columns: SpecColumn<InstanceSummary>[] = [
    {
      key: 'id', title: '实例 ID', dataIndex: 'id', width: 190,
      filter: { field: 'id', type: 'id', placeholder: '实例 ID' },
      render: (id: string) => <a data-testid={`instance-open-${id}`} onClick={() => openDetail(id)} className="text-accent hover:underline">{id}</a>,
    },
    {
      key: 'processKey', title: '流程', dataIndex: 'process_key',
      filter: { field: 'process_key', type: 'text', placeholder: '流程标识' },
    },
    {
      key: 'versionNo', title: '版本', dataIndex: 'version_no', width: 70,
      filter: { field: 'version_no', type: 'number', required: true },
    },
    {
      key: 'businessKey', title: '业务键', dataIndex: 'business_key', ellipsis: true,
      filter: { field: 'business_key', type: 'text', exact: true, placeholder: '完整业务键' },
    },
    {
      key: 'status', title: '状态', dataIndex: 'status', width: 110,
      // 列名是 `instance_status`，按 `status` 发会被后端静默跳过
      filter: {
        field: 'instance_status', type: 'number', required: true,
        options: Object.entries(STATUS).map(([value, meta]) => ({ value, label: meta.text })),
      },
      render: (status: number) => statusTag(status, STATUS),
    },
    {
      key: 'operatorId', title: '创建人', dataIndex: 'operator_id', width: 165,
      // 列名是 `creater_id`（历史拼写），按 operator_id 发筛不动
      filter: { field: 'creater_id', type: 'text', placeholder: '创建人 ID' },
      render: (id?: string) => <MonoText value={id} />,
    },
    { key: 'revision', title: 'revision', dataIndex: 'revision', width: 90 },
    {
      key: 'updateMs', title: '更新时间', dataIndex: 'update_ms', width: 180,
      filter: { field: 'update_ms', type: 'datetime', precision: 'datetime' },
      render: (ms: number) => formatMs(ms),
    },
  ];

  // 列筛选变化即回第一页重查；参数在这里现算，避免把 columns 放进 effect 依赖。
  const onColumnFiltersChange = (next: ColumnFilterValues) => {
    setColumnFilters(next);
    setColumnParams(specColumnFilterParams(columns, next));
    setPage(1);
  };

  const compensationColumns: SpecColumn<CompensationJob>[] = [
    {
      title: '补偿作业 ID', dataIndex: 'id', width: 185, fixed: 'left',
      render: (id: string) => <MonoText value={id} />,
    },
    {
      title: '来源作业 / 动作', width: 190,
      render: (_, job) => <div className="flex flex-col gap-2">
        <div className="flex flex-row gap-2"><span className="text-muted">来源</span><MonoText value={job.source_job_id ?? undefined} /></div>
        <span className="text-muted smw-break-all">动作：{job.action_id || '-'}</span>
      </div>,
    },
    {
      title: '状态', dataIndex: 'status', width: 105,
      render: (status: number) => statusTag(status, COMPENSATION_STATUS),
    },
    { title: '尝试', dataIndex: 'attempt_count', width: 65 },
    {
      title: '错误分类 / 详情', width: 240,
      render: (_, job) => job.error_class || job.error_detail
        ? <div className="flex flex-col gap-2" style={ { maxWidth: 240 } }>
          {job.error_class && <span className="text-danger">{job.error_class}</span>}
          {job.error_detail && <span className="text-muted smw-error-detail">{job.error_detail}</span>}
        </div>
        : <span className="text-muted">-</span>,
    },
    {
      title: '结束时间', dataIndex: 'finished_ms', width: 170,
      render: (ms?: number | null) => <span className="smw-compact-time">{formatMs(ms)}</span>,
    },
    {
      title: '操作', key: 'actions', width: 255, fixed: 'right',
      render: (_, job) => {
        const operations = compensationOperations(job.status);
        return <div className="flex flex-row flex-wrap gap-2">
          <Button variant="ghost" size="sm" disabled={!!busyKey} onClick={() => setCompensationDetail(job)} className="text-accent">尝试/详情</Button>
          {operations.map((operation) => {
            const key = `${job.id}:${operation}`;
            return <PermButton
              key={operation}
              type="link"
              perm={operation === 'skip' ? PERM.compensationSkip : operation === 'confirm' ? PERM.compensationConfirm : PERM.compensationPause}
              size="sm"
              danger={operation === 'skip'}
              loading={busyKey === key}
              disabled={!!busyKey && busyKey !== key}
              onClick={() => operateCompensation(job, operation)}
            >{OPERATION_META[operation].label}</PermButton>;
          })}
        </div>;
      },
    },
  ];

  const linkColumns: SpecColumn<InstanceLink>[] = [
    { title: '关联 ID', dataIndex: 'id', width: 185, render: (id: string) => <MonoText value={id} /> },
    {
      title: '子实例 ID', dataIndex: 'child_instance_id', width: 215,
      render: (childId: string) => <div className="flex flex-col gap-2">
        <MonoText value={childId} />
        <Button variant="ghost" size="sm" onClick={() => viewChild(childId)} className="text-accent" style={ { paddingLeft: 0 } }>查看子实例</Button>
      </div>,
    },
    {
      title: '调用节点 / 状态', width: 210,
      render: (_, link) => <div className="flex flex-col gap-2">
        <span className="smw-id smw-break-all">{link.call_node_id || '-'}</span>
        <span className="text-muted smw-break-all">
          状态：{link.call_state_id || '-'} · 第 {link.round} 轮
        </span>
      </div>,
    },
    {
      title: '状态', dataIndex: 'status', width: 175,
      render: (status: number) => statusTag(status, LINK_STATUS),
    },
    {
      title: '结果命令 ID', dataIndex: 'result_command_id', width: 205,
      render: (id?: string | null) => <MonoText value={id} />,
    },
    {
      title: '结果 / 回灌时间', width: 250,
      render: (_, link) => <div className="flex flex-col gap-2" style={ { maxWidth: 250 } }>
        <p className="truncate smw-error-detail" style={ { margin: 0 } }>{resultText(link.result)}</p>
        <span className="text-muted smw-compact-time">{formatMs(link.result_ms)}</span>
      </div>,
    },
    {
      title: '结果恢复', key: 'retry-result', width: 145, fixed: 'right',
      render: (_, link) => {
        const availability = retryResultAvailability(detail?.status, link);
        const key = `link:${link.id}:retry-result`;
        return <PermButton
          type="link"
          size="sm"
          danger
          className="smw-retry-result"
          data-testid={`retry-result-${link.id}`}
          perm={PERM.subprocessResultRetry}
          loading={busyKey === key}
          disabled={!availability.allowed || (!!busyKey && busyKey !== key)}
          title={availability.allowed ? '复用已有子实例结果重新回灌；操作需填写原因并二次确认' : availability.reason}
          onClick={() => retryLinkResult(link)}
        >重投结果</PermButton>;
      },
    },
  ];

  return (
    <div className="flex flex-col gap-2" style={ { width: '100%' } }>
      <Panel>
        <Form form={form} layout="inline" className="smw-query-form" initialValues={{ app_code: appCode, relation: 'all' }} onFinish={liveQuery.flush} onValuesChange={liveQuery.schedule}>
          <Form.Item name="app_code" label="应用域" rules={[{ required: true }]}><Input placeholder={initialAppCode}/></Form.Item>
          <Form.Item name="parent_instance_id" label="父实例 ID"><Input style={ { width: 180 } }/></Form.Item>
          <Form.Item name="root_instance_id" label="根实例 ID" tooltip="按父子关系链筛选整棵子树；当前实例表无 root 冗余列">
            <Input style={ { width: 180 } }/>
          </Form.Item>
          <Form.Item name="relation" label="层级">
            <Select style={ { width: 125 } }>{([
              { value: 'all', label: '全部层级' },
              { value: 'root', label: '仅顶层实例' },
              { value: 'child', label: '仅子实例' },
            ]).map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}</Select>
          </Form.Item>
        </Form>
      </Panel>
      {error && <Hint tone="danger"><p className="font-medium">实例查询失败</p><p className="mt-0.5 text-[11.5px] leading-5">{error}</p></Hint>}
      <Panel title="流程实例" actions={<span className="text-muted">点击行或实例 ID 打开详情</span>}>
        <SpecTable<InstanceSummary>
          pageKey="smw-instances"
          rowKey="id"
          columns={columns}
          dataSource={rows}
          loading={loading}
          minWidth={1150}
          columnFilters={columnFilters}
          onColumnFiltersChange={onColumnFiltersChange}
          onReload={() => void load()}
          onRow={(record) => ({
            onClick: () => openDetail(record.id),
            style: { cursor: 'pointer' },
          })}
          pagination={{
            current: page,
            pageSize,
            total,
            showSizeChanger: true,
            showTotal: (count) => `共 ${count} 条`,
            onChange: (nextPage, nextPageSize) => {
              if (nextPageSize !== pageSize) {
                setPageSize(nextPageSize);
                setPage(1);
              } else {
                setPage(nextPage);
              }
            },
          }}
        />
      </Panel>
      <Drawer
        width="min(1120px, 96vw)"
        open={!!currentInstanceId}
        onClose={closeDrawer}
        title={currentInstanceId ? `实例 ${currentInstanceId}` : '实例详情'}
      >
        {currentInstanceId && <div className="flex flex-col gap-2" style={ { width: '100%' } }>
          {parentInstanceId && <div className="flex flex-row flex-wrap gap-2">
            <Button variant="secondary" onClick={backToParent}>返回父实例</Button>
            <span className="text-muted">父实例 ID：<MonoText value={parentInstanceId} /></span>
          </div>}

          {detailLoading && <Panel><Spinner label="加载实例详情" /></Panel>}
          {detailError && <Hint tone="danger"><p className="font-medium">实例详情加载失败</p><p className="mt-0.5 text-[11.5px] leading-5">{detailError}</p><Button size="sm" onClick={() => setDetailVersion((version) => version + 1)}>重试</Button></Hint>}
          {detail && <>
            <DescriptionList columns={2}>
              <Description label="流程">{detail.process_key} v{detail.definition_version}</Description>
              <Description label="状态">{statusTag(detail.status, STATUS)}</Description>
              <Description label="业务键">{detail.business_key ?? '-'}</Description>
              <Description label="revision">{detail.revision}</Description>
            </DescriptionList>
            <Panel title="实例管控" actions={<span className="text-muted">状态只读展示；变更仅通过受控操作</span>}>
              <InstanceAdminActions
                instanceId={detail.id}
                status={detail.status}
                revision={detail.revision}
                onSuccess={async () => {
                  setDetailVersion((version) => version + 1);
                  await load();
                  const instanceId = currentInstanceIdRef.current;
                  if (instanceId) {
                    await Promise.all([
                      loadCompensations(instanceId),
                      loadLinks(instanceId),
                    ]);
                  }
                }}
              />
            </Panel>
            <Panel title="命令记录" actions={<span className="text-muted">按实例查询；点击“查看”检查 actor、请求、结果与错误</span>}>
              <CommandHistoryPanel
                appCode={appCode}
                instanceId={detail.id}
                pageSize={8}
                refreshToken={auditVersion}
              />
            </Panel>
            <InstanceRuntimePanel
              appCode={appCode}
              detail={detail}
              historyRefreshToken={auditVersion}
              onTaskChanged={() => { setDetailVersion((version) => version + 1); }}
            />
            <InstanceMigration
              appCode={appCode}
              instanceId={detail.id}
              currentVersion={detail.definition_version}
              onMigrated={() => setDetailVersion((version) => version + 1)}
            />
          </>}

          <Panel title="补偿作业" actions={<div className="flex flex-row flex-wrap items-center gap-2">
              <span className="text-muted">只读追踪；人工操作必须填写原因</span>
              <PermButton
                data-testid="compensation-create"
                perm={PERM.compensationCreate}
                danger
                size="sm"
                loading={busyKey === COMPENSATION_CREATE_BUSY_KEY}
                disabled={compensationCreateDisabled(busyKey, currentInstanceId)}
                onClick={createCompensations}
              >生成补偿</PermButton>
            </div>}>
            <div className="flex flex-col gap-2" style={ { width: '100%' } }>
              {compensationsError && <Hint tone="danger"><p className="font-medium">补偿作业加载失败</p><p className="mt-0.5 text-[11.5px] leading-5">{compensationsError}</p><Button size="sm" onClick={() => void loadCompensations(currentInstanceId)}>重试</Button></Hint>}
              <SpecTable<CompensationJob>
                pageKey="smw-instance-compensations"
                rowKey="id"
                columns={compensationColumns}
                dataSource={compensations}
                loading={compensationsLoading}
                pagination={false}
                minWidth={1080}
                locale={{ emptyText: compensationsLoading ? '正在加载补偿作业…' : '暂无补偿作业' }}
              />
            </div>
          </Panel>

          <Panel title="父子流程" actions={<span className="text-muted">关联与生命周期均为只读</span>}>
            <div className="flex flex-col gap-2" style={ { width: '100%' } }>
              {linksError && <Hint tone="danger"><p className="font-medium">父子流程加载失败</p><p className="mt-0.5 text-[11.5px] leading-5">{linksError}</p><Button size="sm" onClick={() => void loadLinks(currentInstanceId)}>重试</Button></Hint>}
              <SpecTable<InstanceLink>
                pageKey="smw-instance-links"
                rowKey="id"
                columns={linkColumns}
                dataSource={links}
                loading={linksLoading}
                pagination={false}
                minWidth={1240}
                locale={{ emptyText: linksLoading ? '正在加载父子流程…' : '暂无子流程关联' }}
              />
            </div>
          </Panel>

          {detail && <>
            <Panel title="实例变量"><pre className="smw-json-view">{JSON.stringify(detail.variables, null, 2)}</pre></Panel>
            <Panel title="发送事件">
              <Form form={eventForm} layout="vertical" preserve={false} initialValues={{ payload: '{}' }}>
                <Form.Item name="event" label="事件名" rules={[{ required: true }]}><Input placeholder="例如 approve / finish"/></Form.Item>
                <Form.Item name="payload" label="事件载荷 JSON"><Textarea rows={5}/></Form.Item>
                <PermButton type="primary" icon={<Send className="size-3.5" aria-hidden />} perm={PERM.instanceEvent} loading={submitting} onClick={() => void sendEvent()}>发送事件</PermButton>
              </Form>
            </Panel>
            {command && <Hint tone="info"><p className="font-medium">{`最近命令：${command.status}，revision ${command.revision}`}</p><p className="mt-0.5 text-[11.5px] leading-5">{command.replayed ? '该命令为幂等重放' : `command_id=${command.command_id}`}</p></Hint>}
          </>}
        </div>}
      </Drawer>
      <CompensationJobModal
        appCode={appCode}
        job={compensationDetail}
        statusTag={compensationDetail
          ? statusTag(compensationDetail.status, COMPENSATION_STATUS)
          : undefined}
        onClose={() => setCompensationDetail(undefined)}
      />
    </div>
  );
}
