import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, App, Button, Card, DatePicker, Descriptions, Drawer, Form, Input,
  InputNumber, Select, Space, Table, Tag, Typography,
} from 'antd';
import type { Dayjs } from 'dayjs';
import { RANGE_PRESETS } from '../lib/rangePresets';
import { SendOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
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
import { inferColumnMeta, useSmwTablePrefs } from '../components/table/useSmwTablePrefs';
import { SmwTableTools } from '../components/table/SmwTableTools';
import { useLiveQuery } from '../components/query/useLiveQuery';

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
  create_range?: [Dayjs | null, Dayjs | null] | null;
  started_range?: [Dayjs | null, Dayjs | null] | null;
  parent_instance_id?: string;
  root_instance_id?: string;
  relation?: 'all' | 'root' | 'child';
}

const APP_CODE_KEY = 'smw.tasks.appCode';

function rangeMs(range: InstanceFormValues['create_range']): [number | undefined, number | undefined] {
  return [range?.[0]?.valueOf(), range?.[1]?.valueOf()];
}

function newCommandId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `cmd-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function statusTag(status: number, mapping: Record<number, { text: string; color: string }>) {
  const meta = mapping[status];
  return <Tag color={meta?.color}>{meta?.text ?? `状态 ${status}`}</Tag>;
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
  const { message, modal } = App.useApp();
  const [initialAppCode] = useState(() => readAppCode(APP_CODE_KEY));
  const [form] = Form.useForm<InstanceFormValues>();
  const [eventForm] = Form.useForm<{ event: string; payload: string }>();
  const [reasonForm] = Form.useForm<OperationValues>();
  const [createReasonForm] = Form.useForm<OperationValues>();
  const [appCode, setAppCode] = useState(initialAppCode);
  const [rows, setRows] = useState<InstanceSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [query, setQuery] = useState<InstanceFilters>({ app_code: initialAppCode });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [instancePath, setInstancePath] = useState<string[]>([]);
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
        limit: pageSize,
        offset: (page - 1) * pageSize,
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
  }, [page, pageSize, query]);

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
    modal.confirm({
      title: '生成补偿计划？',
      okText: '确认生成',
      cancelText: '取消',
      okButtonProps: { danger: true },
      destroyOnHidden: true,
      width: 560,
      afterOpenChange: (open) => { if (open) createReasonForm.resetFields(); },
      content: <Space direction="vertical" size={12} style={{ width: '100%', paddingTop: 12 }}>
        <Alert
          type="warning"
          showIcon
          message="扫描该实例已成功的正向动作，并按 LIFO 生成补偿计划"
          description="已计划或已跳过的来源动作会自动去重；重复确认不会重复创建补偿作业。生成结果和本次原因将写入审计。"
        />
        <Typography.Text type="secondary">实例 ID：<MonoText value={instanceId} /></Typography.Text>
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
            <Input.TextArea
              rows={4}
              count={{
                strategy: compensationReasonLength,
                show: ({ count }) => `${count} / ${COMPENSATION_CREATE_REASON_MAX}`,
              }}
              autoFocus
              placeholder="请说明需要补偿的业务动作、故障结论或操作依据；原因将写入审计日志"
            />
          </Form.Item>
        </Form>
      </Space>,
      onOk: async () => {
        let values: OperationValues;
        try {
          values = await createReasonForm.validateFields();
        } catch {
          return Promise.reject(new Error('请填写有效的生成原因'));
        }
        const validation = validateCompensationReason(values.reason);
        if (!validation.ok) return Promise.reject(new Error(validation.message));
        if (operationInFlight.current) return Promise.reject(new Error(COMPENSATION_CREATE_BUSY_MESSAGE));
        const targetInstanceId = currentInstanceIdRef.current;
        if (!targetInstanceId) return Promise.reject(new Error('实例已关闭，请重新打开后再生成补偿'));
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
          message.success(compensationCreateSuccessText(result));
        } catch (cause) {
          message.error(compensationCreateFailureText(cause));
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
    modal.confirm({
      title: `${meta.title}？`,
      okText: meta.okText,
      cancelText: '取消',
      okButtonProps: { danger: operation === 'skip' },
      destroyOnHidden: true,
      width: 520,
      content: <Space direction="vertical" size={12} style={{ width: '100%', paddingTop: 12 }}>
        <Alert type="warning" showIcon message={meta.description} description={`作业 ID：${job.id}`} />
        <Form form={reasonForm} layout="vertical" preserve={false}>
          <Form.Item
            name="reason"
            label="操作原因"
            rules={[
              { required: true, whitespace: true, message: '请填写操作原因' },
              { max: 500, message: '原因不能超过 500 字' },
            ]}
          >
            <Input.TextArea
              rows={4}
              maxLength={500}
              showCount
              autoFocus
              placeholder="请说明排障结论或业务影响；原因将写入审计日志"
            />
          </Form.Item>
        </Form>
      </Space>,
      onOk: async () => {
        let reason: string;
        try {
          const values = await reasonForm.validateFields();
          reason = values.reason.trim();
        } catch {
          return Promise.reject(new Error('请填写有效的操作原因'));
        }
        if (operationInFlight.current) return Promise.reject(new Error('操作正在提交，请勿重复提交'));
        const instanceId = currentInstanceIdRef.current;
        const key = `${job.id}:${operation}`;
        operationInFlight.current = true;
        setBusyKey(key);
        try {
          await workflowApi.operateCompensation(job.id, operation, { app_code: appCode, reason });
          message.success(`${meta.label}操作已完成`);
          if (instanceId) await loadCompensations(instanceId);
        } catch (cause) {
          message.error(errorText(cause));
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
      message.warning(availability.reason ?? '当前 link 不可重投');
      return;
    }
    const commandId = createResultRetryCommandId(link.id);
    const expectedRevision = detail.revision;
    modal.confirm({
      title: '重投子流程结果？',
      okText: '确认重投',
      cancelText: '取消',
      okButtonProps: { danger: true },
      destroyOnHidden: true,
      width: 560,
      content: <Space direction="vertical" size={12} style={{ width: '100%', paddingTop: 12 }}>
        <Alert
          type="warning"
          showIcon
          message="仅用于 StepLimit 或结果回灌失败的恢复"
          description="系统会复用子实例已有结果、输出映射和事件定义，并使用新的 recovery 结果命令代数。父实例必须保持运行中；若再次 StepLimit，会重新卡住并停止自动扫描。"
        />
        <Typography.Text type="secondary">link ID：<MonoText value={link.id} /></Typography.Text>
        <Typography.Text type="secondary">运维命令 ID：<MonoText value={commandId} /></Typography.Text>
        <Form form={reasonForm} layout="vertical" preserve={false}>
          <Form.Item
            name="reason"
            label="重投原因"
            rules={[
              { required: true, whitespace: true, message: '请填写重投原因' },
              { max: 500, message: '原因不能超过 500 字' },
            ]}
          >
            <Input.TextArea
              rows={4}
              maxLength={500}
              showCount
              autoFocus
              placeholder="请说明故障已排除、子实例结果可信，以及本次重投的排障依据"
            />
          </Form.Item>
        </Form>
      </Space>,
      onOk: async () => {
        let reason: string;
        try {
          const values = await reasonForm.validateFields();
          reason = values.reason.trim();
        } catch {
          return Promise.reject(new Error('请填写有效的重投原因'));
        }
        if (operationInFlight.current) return Promise.reject(new Error('操作正在提交，请勿重复提交'));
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
          message.success(result.replayed ? '重复运维命令已返回首次结果' : '子流程结果已重投并完成收敛');
          setDetailVersion((version) => version + 1);
          await load();
          if (instanceId) await loadLinks(instanceId);
        } catch (cause) {
          message.error(errorText(cause));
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
      message.success(result.replayed ? '重复命令已返回首次结果' : '事件已处理');
      await load();
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  };

  const columns: ColumnsType<InstanceSummary> = [
    { key: 'id', title: '实例 ID', dataIndex: 'id', width: 190, render: (id: string) => <Typography.Link data-testid={`instance-open-${id}`} onClick={() => openDetail(id)}>{id}</Typography.Link> },
    { title: '流程', dataIndex: 'process_key' },
    { title: '版本', dataIndex: 'version_no', width: 70 },
    { title: '业务键', dataIndex: 'business_key', ellipsis: true },
    { title: '状态', dataIndex: 'status', width: 110, render: (status: number) => statusTag(status, STATUS) },
    { title: '创建人', dataIndex: 'operator_id', width: 165, render: (id?: string) => <MonoText value={id} /> },
    { title: 'revision', dataIndex: 'revision', width: 90 },
    { title: '更新时间', dataIndex: 'update_ms', width: 180, render: (ms: number) => formatMs(ms) },
  ];

  const tablePrefs = useSmwTablePrefs<InstanceSummary>(
    'smw.instances', columns, inferColumnMeta(columns),
  );

  const compensationColumns: ColumnsType<CompensationJob> = [
    {
      title: '补偿作业 ID', dataIndex: 'id', width: 185, fixed: 'left',
      render: (id: string) => <MonoText value={id} />,
    },
    {
      title: '来源作业 / 动作', width: 190,
      render: (_, job) => <Space direction="vertical" size={1}>
        <Space size={4}><Typography.Text type="secondary">来源</Typography.Text><MonoText value={job.source_job_id ?? undefined} /></Space>
        <Typography.Text type="secondary" className="smw-break-all">动作：{job.action_id || '-'}</Typography.Text>
      </Space>,
    },
    {
      title: '状态', dataIndex: 'status', width: 105,
      render: (status: number) => statusTag(status, COMPENSATION_STATUS),
    },
    { title: '尝试', dataIndex: 'attempt_count', width: 65 },
    {
      title: '错误分类 / 详情', width: 240,
      render: (_, job) => job.error_class || job.error_detail
        ? <Space direction="vertical" size={2} style={{ maxWidth: 240 }}>
          {job.error_class && <Typography.Text type="danger">{job.error_class}</Typography.Text>}
          {job.error_detail && <Typography.Text type="secondary" className="smw-error-detail">{job.error_detail}</Typography.Text>}
        </Space>
        : <Typography.Text type="secondary">-</Typography.Text>,
    },
    {
      title: '结束时间', dataIndex: 'finished_ms', width: 170,
      render: (ms?: number | null) => <Typography.Text className="smw-compact-time">{formatMs(ms)}</Typography.Text>,
    },
    {
      title: '操作', key: 'actions', width: 255, fixed: 'right',
      render: (_, job) => {
        const operations = compensationOperations(job.status);
        return <Space size={0} wrap>
          <Button
            type="link"
            size="small"
            disabled={!!busyKey}
            onClick={() => setCompensationDetail(job)}
          >尝试/详情</Button>
          {operations.map((operation) => {
            const key = `${job.id}:${operation}`;
            return <PermButton
              key={operation}
              type="link"
              perm={operation === 'skip' ? PERM.compensationSkip : operation === 'confirm' ? PERM.compensationConfirm : PERM.compensationPause}
              size="small"
              danger={operation === 'skip'}
              loading={busyKey === key}
              disabled={!!busyKey && busyKey !== key}
              onClick={() => operateCompensation(job, operation)}
            >{OPERATION_META[operation].label}</PermButton>;
          })}
        </Space>;
      },
    },
  ];

  const linkColumns: ColumnsType<InstanceLink> = [
    { title: '关联 ID', dataIndex: 'id', width: 185, render: (id: string) => <MonoText value={id} /> },
    {
      title: '子实例 ID', dataIndex: 'child_instance_id', width: 215,
      render: (childId: string) => <Space direction="vertical" size={0}>
        <MonoText value={childId} />
        <Button type="link" size="small" style={{ paddingLeft: 0 }} onClick={() => viewChild(childId)}>查看子实例</Button>
      </Space>,
    },
    {
      title: '调用节点 / 状态', width: 210,
      render: (_, link) => <Space direction="vertical" size={1}>
        <Typography.Text className="smw-id smw-break-all">{link.call_node_id || '-'}</Typography.Text>
        <Typography.Text type="secondary" className="smw-break-all">
          状态：{link.call_state_id || '-'} · 第 {link.round} 轮
        </Typography.Text>
      </Space>,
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
      render: (_, link) => <Space direction="vertical" size={2} style={{ maxWidth: 250 }}>
        <Typography.Paragraph
          className="smw-error-detail"
          type={link.result ? undefined : 'secondary'}
          ellipsis={{ rows: 2, tooltip: resultText(link.result) }}
          style={{ margin: 0 }}
        >{resultText(link.result)}</Typography.Paragraph>
        <Typography.Text type="secondary" className="smw-compact-time">{formatMs(link.result_ms)}</Typography.Text>
      </Space>,
    },
    {
      title: '结果恢复', key: 'retry-result', width: 145, fixed: 'right',
      render: (_, link) => {
        const availability = retryResultAvailability(detail?.status, link);
        const key = `link:${link.id}:retry-result`;
        return <PermButton
          type="link"
          size="small"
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
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card>
        <Form form={form} layout="inline" className="smw-query-form" initialValues={{ app_code: appCode, relation: 'all' }} onFinish={liveQuery.flush} onValuesChange={liveQuery.schedule}>
          <Form.Item name="app_code" label="应用域" rules={[{ required: true }]}><Input placeholder={initialAppCode} /></Form.Item>
          <Form.Item name="process_key" label="流程标识"><Input allowClear /></Form.Item>
          <Form.Item name="business_key" label="业务键（精确匹配）" tooltip="不支持部分前缀或模糊搜索"><Input allowClear placeholder="输入完整业务键" /></Form.Item>
          <Form.Item name="status" label="状态">
            <Select
              allowClear
              placeholder="全部状态"
              className="smw-status-select"
              options={Object.entries(STATUS).map(([value, meta]) => ({ value: Number(value), label: meta.text }))}
            />
          </Form.Item>
          <Form.Item name="instance_id" label="实例 ID" tooltip="精确匹配多个 ID，使用英文逗号分隔；ID 按字符串处理，不丢失精度">
            <Input allowClear style={{ width: 230 }} placeholder="多个 ID 以逗号分隔" />
          </Form.Item>
          <Form.Item name="definition_version_id" label="定义版本 ID"><Input allowClear style={{ width: 185 }} /></Form.Item>
          <Form.Item name="version_no" label="版本号"><InputNumber min={1} precision={0} style={{ width: 90 }} /></Form.Item>
          <Form.Item name="operator_id" label="创建人 ID"><Input allowClear style={{ width: 155 }} /></Form.Item>
          <Form.Item name="create_range" label="创建时间"><DatePicker.RangePicker showTime presets={RANGE_PRESETS} /></Form.Item>
          <Form.Item name="started_range" label="启动时间"><DatePicker.RangePicker showTime presets={RANGE_PRESETS} /></Form.Item>
          <Form.Item name="parent_instance_id" label="父实例 ID"><Input allowClear style={{ width: 180 }} /></Form.Item>
          <Form.Item name="root_instance_id" label="根实例 ID" tooltip="按父子关系链筛选整棵子树；当前实例表无 root 冗余列">
            <Input allowClear style={{ width: 180 }} />
          </Form.Item>
          <Form.Item name="relation" label="层级">
            <Select style={{ width: 125 }} options={[
              { value: 'all', label: '全部层级' },
              { value: 'root', label: '仅顶层实例' },
              { value: 'child', label: '仅子实例' },
            ]} />
          </Form.Item>
        </Form>
      </Card>
      {error && <Alert type="error" showIcon message="实例查询失败" description={error} />}
      <Card
        className={tablePrefs.tableClassName}
        title="流程实例"
        extra={<Space wrap>
          <SmwTableTools
            columns={tablePrefs.toolColumns}
            prefs={tablePrefs.prefs}
            onChange={tablePrefs.changePrefs}
            onDensity={tablePrefs.changeDensity}
            onReset={tablePrefs.resetColumns}
            onRefresh={() => void load()}
            refreshing={loading}
            fullscreen={tablePrefs.fullscreen}
            onFullscreen={tablePrefs.setFullscreen}
          />
        </Space>}
      >
        <Table
          rowKey="id"
          columns={tablePrefs.visibleColumns}
          size={tablePrefs.prefs.density === 'compact' ? 'small' : tablePrefs.prefs.density === 'middle' ? 'middle' : 'large'}
          dataSource={rows}
          loading={loading}
          onRow={(record) => ({
            onClick: () => openDetail(record.id),
            style: { cursor: 'pointer' },
          })}
          scroll={{ x: 1150 }}
          pagination={{
            current: page,
            pageSize,
            total,
            showSizeChanger: true,
            pageSizeOptions: [10, 20, 50],
            showTotal: (count, range) => `${range[0]}-${range[1]} / 共 ${count} 条`,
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
      </Card>
      <Drawer
        width="min(1120px, 96vw)"
        open={!!currentInstanceId}
        onClose={closeDrawer}
        title={currentInstanceId ? `实例 ${currentInstanceId}` : '实例详情'}
      >
        {currentInstanceId && <Space direction="vertical" size={16} style={{ width: '100%' }}>
          {parentInstanceId && <Space wrap size={8}>
            <Button onClick={backToParent}>返回父实例</Button>
            <Typography.Text type="secondary">父实例 ID：<MonoText value={parentInstanceId} /></Typography.Text>
          </Space>}

          {detailLoading && <Card size="small" loading />}
          {detailError && <Alert
            type="error" showIcon message="实例详情加载失败" description={detailError}
            action={<Button size="small" onClick={() => setDetailVersion((version) => version + 1)}>重试</Button>}
          />}
          {detail && <>
            <Descriptions column={2} size="small" bordered>
              <Descriptions.Item label="流程">{detail.process_key} v{detail.definition_version}</Descriptions.Item>
              <Descriptions.Item label="状态">{statusTag(detail.status, STATUS)}</Descriptions.Item>
              <Descriptions.Item label="业务键">{detail.business_key ?? '-'}</Descriptions.Item>
              <Descriptions.Item label="revision">{detail.revision}</Descriptions.Item>
            </Descriptions>
            <Card size="small" title="实例管控" extra={<Typography.Text type="secondary">状态只读展示；变更仅通过受控操作</Typography.Text>}>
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
            </Card>
            <Card size="small" title="命令记录" extra={<Typography.Text type="secondary">按实例查询；点击“查看”检查 actor、请求、结果与错误</Typography.Text>}>
              <CommandHistoryPanel
                appCode={appCode}
                instanceId={detail.id}
                pageSize={8}
                refreshToken={auditVersion}
              />
            </Card>
            <InstanceRuntimePanel appCode={appCode} detail={detail} historyRefreshToken={auditVersion} />
            <InstanceMigration
              appCode={appCode}
              instanceId={detail.id}
              currentVersion={detail.definition_version}
              onMigrated={() => setDetailVersion((version) => version + 1)}
            />
          </>}

          <Card
            size="small"
            title="补偿作业"
            extra={<Space wrap size={8}>
              <Typography.Text type="secondary">只读追踪；人工操作必须填写原因</Typography.Text>
              <PermButton
                data-testid="compensation-create"
                perm={PERM.compensationCreate}
                danger
                size="small"
                loading={busyKey === COMPENSATION_CREATE_BUSY_KEY}
                disabled={compensationCreateDisabled(busyKey, currentInstanceId)}
                onClick={createCompensations}
              >生成补偿</PermButton>
            </Space>}
          >
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              {compensationsError && <Alert
                type="error" showIcon message="补偿作业加载失败" description={compensationsError}
                action={<Button size="small" onClick={() => void loadCompensations(currentInstanceId)}>重试</Button>}
              />}
              <Table
                rowKey="id"
                size="small"
                columns={compensationColumns}
                dataSource={compensations}
                loading={compensationsLoading}
                pagination={false}
                scroll={{ x: 1080 }}
                locale={{ emptyText: compensationsLoading ? '正在加载补偿作业…' : '暂无补偿作业' }}
              />
            </Space>
          </Card>

          <Card size="small" title="父子流程" extra={<Typography.Text type="secondary">关联与生命周期均为只读</Typography.Text>}>
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              {linksError && <Alert
                type="error" showIcon message="父子流程加载失败" description={linksError}
                action={<Button size="small" onClick={() => void loadLinks(currentInstanceId)}>重试</Button>}
              />}
              <Table
                rowKey="id"
                size="small"
                columns={linkColumns}
                dataSource={links}
                loading={linksLoading}
                pagination={false}
                scroll={{ x: 1240 }}
                locale={{ emptyText: linksLoading ? '正在加载父子流程…' : '暂无子流程关联' }}
              />
            </Space>
          </Card>

          {detail && <>
            <Card size="small" title="实例变量"><pre className="smw-json-view">{JSON.stringify(detail.variables, null, 2)}</pre></Card>
            <Card size="small" title="发送事件">
              <Form form={eventForm} layout="vertical" preserve={false} initialValues={{ payload: '{}' }}>
                <Form.Item name="event" label="事件名" rules={[{ required: true }]}><Input placeholder="例如 approve / finish" /></Form.Item>
                <Form.Item name="payload" label="事件载荷 JSON"><Input.TextArea rows={5} /></Form.Item>
                <PermButton type="primary" icon={<SendOutlined />} perm={PERM.instanceEvent} loading={submitting} onClick={() => void sendEvent()}>发送事件</PermButton>
              </Form>
            </Card>
            {command && <Alert type={command.finished ? 'success' : 'info'} showIcon message={`最近命令：${command.status}，revision ${command.revision}`} description={command.replayed ? '该命令为幂等重放' : `command_id=${command.command_id}`} />}
          </>}
        </Space>}
      </Drawer>
      <CompensationJobModal
        appCode={appCode}
        job={compensationDetail}
        statusTag={compensationDetail
          ? statusTag(compensationDetail.status, COMPENSATION_STATUS)
          : undefined}
        onClose={() => setCompensationDetail(undefined)}
      />
    </Space>
  );
}
