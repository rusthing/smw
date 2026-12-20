import { useCallback, useEffect, useRef, useState } from 'react';
import { Clock, RefreshCw } from 'lucide-react';
import { opsApi } from '../api/ops';
import type {
  ExpiredJobLease, ExpiredTimerLease, InspectionPage,
  JobDetail, JobSummary, StaleCommand, StuckInstance,
} from '../api/ops';
import {
  errorText, formatMs, JsonSnapshot, MonoText,
  readAppCode, redactUrl, rememberAppCode,
} from './consoleShared';
import JobAttempts from './JobAttempts';
import JobTracePanel, { CopyableId } from './TraceLinks';
import PermButton from '../auth/PermButton';
import { usePermission } from '../auth/PermissionContext';
import { PERM } from '../auth/permissions';
import { SpecTable, specColumnFilterParams, type SpecColumn } from '../components/SpecTable';
import type { ColumnFilterValues } from '../components/crud/column-filter';
import type { PageQuery } from '../lib/api-types';
import { useLiveQuery } from '../components/query/useLiveQuery';

import { Badge, Button, Hint, Input, Panel, Select, Textarea } from "@/components/ui/primitives";

import { Description, DescriptionList } from "@/components/ui/description-list";

import { Form, useForm } from "@/components/ui/form";
import { Drawer, Modal, useToast } from "@/components/ui/overlay";
import { SegmentTabs } from "@/components/ui/tabs";
import { Spinner } from "@/components/ui/primitives";

const APP_CODE_KEY = 'smw.tasks.appCode';
const PAGE_SIZE = 20;
const DEFAULT_HEARTBEAT_MS = 5 * 60_000;

const JOB_STATUS: Record<number, { text: string; color: string }> = {
  1: { text: '待执行', color: 'default' },
  2: { text: '执行中', color: 'processing' },
  3: { text: '成功', color: 'success' },
  4: { text: '等待重试', color: 'warning' },
  5: { text: '死信', color: 'error' },
  6: { text: '已跳过', color: 'default' },
  7: { text: '已取消', color: 'default' },
  8: { text: '等待结果', color: 'cyan' },
};

const JOB_KIND: Record<number, string> = {
  1: 'HTTP',
  2: '持久化事件',
  3: 'Rust Handler',
  4: '补偿',
  5: '子流程调用',
  6: '子流程结果通知',
};

interface QueryValues {
  app_code: string;
}

interface JobFilters {
  app_code: string;
}

interface OperationValues {
  reason: string;
}

function jobStatus(status: number) {
  const meta = JOB_STATUS[status];
  return <Badge tone="neutral">{meta?.text ?? `状态 ${status}`}</Badge>;
}

function jobKind(kind: number) {
  return JOB_KIND[kind] ?? `类型 ${kind}`;
}

export default function OpsPage() {
  const toast = useToast();
  const { can } = usePermission();
  const canJobs = can(PERM.jobPage);
  const canInspection = can(PERM.inspectionPage);
  const [queryForm] = useForm<QueryValues>();
  const [operationForm] = useForm<OperationValues>();
  const [initialAppCode] = useState(() => readAppCode(APP_CODE_KEY));
  const [filters, setFilters] = useState<JobFilters>({ app_code: initialAppCode });
  // 表头列筛选：列定义在组件后半段，这里只存值，参数由 `onColumnFiltersChange` 现算
  const [columnFilters, setColumnFilters] = useState<ColumnFilterValues>({});
  const columnParamsRef = useRef<PageQuery>({});
  const [rows, setRows] = useState<JobSummary[]>([]);
  const [offset, setOffset] = useState(0);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [jobsError, setJobsError] = useState<string>();
  const [inspection, setInspection] = useState<InspectionPage>();
  const [inspectionLoading, setInspectionLoading] = useState(false);
  const [inspectionError, setInspectionError] = useState<string>();
  const [heartbeatTimeout, setHeartbeatTimeout] = useState(DEFAULT_HEARTBEAT_MS);
  const [inspectionTab, setInspectionTab] = useState('stuck');
  const [drawerJob, setDrawerJob] = useState<{ id: string; appCode: string; summary: JobSummary }>();
  const [detail, setDetail] = useState<JobDetail>();
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string>();
  const [operationTarget, setOperationTarget] = useState<{
    appCode: string;
    job: JobSummary;
    operation: 'retry' | 'skip';
  }>();
  const [traceVersion, setTraceVersion] = useState(0);
  const [busyKey, setBusyKey] = useState<string>();
  const busyRef = useRef(false);
  const jobsRequest = useRef(0);
  const inspectionRequest = useRef(0);
  const detailRequest = useRef(0);

  const loadJobs = useCallback(async (
    nextOffset: number,
    target: JobFilters,
    params: PageQuery = columnParamsRef.current,
  ) => {
    const requestId = ++jobsRequest.current;
    setOffset(nextOffset);
    setJobsLoading(true);
    setJobsError(undefined);
    try {
      const page = await opsApi.jobPage({
        app_code: target.app_code,
        ...params,
        _page: Math.floor(nextOffset / PAGE_SIZE) + 1,
        _size: PAGE_SIZE,
      });
      if (requestId !== jobsRequest.current) return;
      rememberAppCode(APP_CODE_KEY, target.app_code);
      setRows(page.items);
      setOffset(page.offset);
    } catch (cause) {
      if (requestId !== jobsRequest.current) return;
      setRows([]);
      setJobsError(errorText(cause));
    } finally {
      if (requestId === jobsRequest.current) setJobsLoading(false);
    }
  }, []);

  const loadInspection = useCallback(async (appCode: string, timeoutMs: number) => {
    const requestId = ++inspectionRequest.current;
    setInspectionLoading(true);
    setInspectionError(undefined);
    try {
      const result = await opsApi.inspection(appCode, timeoutMs);
      if (requestId === inspectionRequest.current) setInspection(result);
    } catch (cause) {
      if (requestId === inspectionRequest.current) {
        setInspection(undefined);
        setInspectionError(errorText(cause));
      }
    } finally {
      if (requestId === inspectionRequest.current) setInspectionLoading(false);
    }
  }, []);

  useEffect(() => {
    if (canJobs) void loadJobs(0, { app_code: initialAppCode });
    if (canInspection) void loadInspection(initialAppCode, DEFAULT_HEARTBEAT_MS);
    // 仅首次进入自动查询，后续由筛选和分页触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadDetail = useCallback(async (appCode: string, jobId: string, clear: boolean) => {
    const requestId = ++detailRequest.current;
    if (clear) setDetail(undefined);
    setDetailLoading(true);
    setDetailError(undefined);
    try {
      const result = await opsApi.jobDetail(appCode, jobId);
      if (requestId === detailRequest.current) setDetail(result);
    } catch (cause) {
      if (requestId === detailRequest.current) setDetailError(errorText(cause));
    } finally {
      if (requestId === detailRequest.current) setDetailLoading(false);
    }
  }, []);

  const openDetail = (job: JobSummary) => {
    setDrawerJob({ id: job.id, appCode: filters.app_code, summary: job });
    void loadDetail(filters.app_code, job.id, true);
  };

  const closeDetail = () => {
    detailRequest.current += 1;
    setDrawerJob(undefined);
    setDetail(undefined);
    setDetailError(undefined);
    setDetailLoading(false);
  };

  // 条件即时生效：值变动 350ms 后自动查询，回车立即查询
  const liveQuery = useLiveQuery(() => void submitQuery());

  const submitQuery = async () => {
    let values: QueryValues;
    try {
      values = await queryForm.validateFields();
    } catch {
      return;
    }
    const next: JobFilters = { app_code: values.app_code.trim() };
    closeDetail();
    setFilters(next);
    await Promise.all([
      ...(canJobs ? [loadJobs(0, next)] : []),
      ...(canInspection ? [loadInspection(next.app_code, heartbeatTimeout)] : []),
    ]);
  };

  // 「筛选此实例作业」把实例 ID 落到作业表的列筛选上，与手工填的列筛选同一个口径
  const inspectInstance = (instanceId: string, appCode = filters.app_code) => {
    const nextFilters: ColumnFilterValues = {
      ...columnFilters, instance_id: { kind: 'text', text: instanceId },
    };
    const params = specColumnFilterParams(jobColumns, nextFilters);
    columnParamsRef.current = params;
    setColumnFilters(nextFilters);
    queryForm.setFieldsValue({ app_code: appCode });
    if (appCode !== filters.app_code && canInspection) {
      void loadInspection(appCode, heartbeatTimeout);
    }
    const next: JobFilters = { app_code: appCode };
    setFilters(next);
    if (canJobs) void loadJobs(0, next, params);
  };

  const changeHeartbeat = (value: number) => {
    setHeartbeatTimeout(value);
    if (canInspection) void loadInspection(filters.app_code, value);
  };

  const openOperation = (job: JobSummary, operation: 'retry' | 'skip', appCode = filters.app_code) => {
    if (busyRef.current) return;
    operationForm.resetFields();
    setOperationTarget({ appCode, job, operation });
  };

  const closeOperation = () => {
    if (busyRef.current) return;
    setOperationTarget(undefined);
  };

  const submitOperation = async () => {
    if (!operationTarget || busyRef.current) return;
    let values: OperationValues;
    try {
      values = await operationForm.validateFields();
    } catch {
      return;
    }
    if (busyRef.current) return;
    const { appCode, job, operation } = operationTarget;
    const key = `${job.id}:${operation}`;
    busyRef.current = true;
    setBusyKey(key);
    try {
      await opsApi.operateJob(appCode, job.id, operation, values.reason.trim());
      toast.success(operation === 'retry' ? '作业已重新加入待执行队列' : '作业已跳过');
      setOperationTarget(undefined);
      setTraceVersion((version) => version + 1);
      await Promise.all([
        ...(canJobs ? [loadJobs(offset, filters)] : []),
        ...(canInspection ? [loadInspection(filters.app_code, heartbeatTimeout)] : []),
        drawerJob?.id === job.id ? loadDetail(appCode, job.id, false) : Promise.resolve(),
      ]);
    } catch (cause) {
      toast.error(errorText(cause));
    } finally {
      busyRef.current = false;
      setBusyKey(undefined);
    }
  };

  const canOperate = (job: JobSummary) => [4, 5].includes(job.status);
  const commandDisabled = !!busyKey;
  const detailJob = drawerJob && detail?.job.id === drawerJob.id ? detail.job : undefined;
  const currentJob = drawerJob ? { ...drawerJob.summary, ...detailJob } : undefined;
  const currentAttempts = detailJob ? detail?.attempts ?? [] : [];
  const detailAppCode = drawerJob?.appCode ?? filters.app_code;
  const stuckInstances = inspection?.stuck_instances ?? [];
  const staleCommands = inspection?.stale_commands ?? [];
  const expiredJobLeases = inspection?.expired_job_leases ?? [];
  const expiredTimerLeases = inspection?.expired_timer_leases ?? [];
  const totalInspection = stuckInstances.length + staleCommands.length
    + expiredJobLeases.length + expiredTimerLeases.length;

  const jobColumns: SpecColumn<JobSummary>[] = [
    {
      key: 'id', title: '作业', dataIndex: 'id', width: 190, fixed: 'left',
      filter: { field: 'id', type: 'id', placeholder: '作业 ID' },
      render: (id: string, job) => <a onClick={() => openDetail(job)} className="smw-id text-accent hover:underline">{id}</a>,
    },
    {
      key: 'action_id', title: '动作', dataIndex: 'action_id', width: 170,
      filter: { field: 'action_id', type: 'text', placeholder: '动作 ID' },
      render: (value?: string) => value || <span className="text-muted">未关联动作</span>,
    },
    {
      key: 'instance_id', title: '实例', dataIndex: 'instance_id', width: 190,
      filter: { field: 'instance_id', type: 'id', placeholder: '实例 ID' },
      render: (id: string) => <MonoText value={id} />,
    },
    {
      key: 'kind', title: '类型', dataIndex: 'kind', width: 120,
      // 列名是 `job_kind`
      filter: {
        field: 'job_kind', type: 'number', required: true,
        options: Object.entries(JOB_KIND).map(([value, text]) => ({ value, label: text })),
      },
      render: (kind: number) => jobKind(kind),
    },
    {
      key: 'status', title: '状态', dataIndex: 'status', width: 105,
      // 列名是 `job_status`
      filter: {
        field: 'job_status', type: 'number', required: true,
        options: Object.entries(JOB_STATUS).map(([value, meta]) => ({ value, label: meta.text })),
      },
      render: jobStatus,
    },
    {
      key: 'attempts', title: '尝试', width: 85,
      render: (_, job) => <span>{job.attempt_count} / {job.max_attempts}</span>,
    },
    {
      key: 'next_attempt_ms', title: '下次执行', dataIndex: 'next_attempt_ms', width: 185,
      filter: { field: 'next_attempt_ms', type: 'datetime', precision: 'datetime' },
      render: (value?: number | null) => <span className="smw-compact-time">{formatMs(value)}</span>,
    },
    {
      key: 'lease_owner', title: '租约持有者', dataIndex: 'lease_owner', width: 150,
      filter: { field: 'lease_owner', type: 'text', exact: true, placeholder: '租约持有者' },
      render: (value?: string | null) => value || '-',
    },
    {
      key: 'lease_until_ms', title: '租约截止', dataIndex: 'lease_until_ms', width: 185,
      filter: { field: 'lease_until_ms', type: 'datetime', precision: 'datetime' },
      render: (value?: number | null) => <span className="smw-compact-time">{formatMs(value)}</span>,
    },
    {
      key: 'error_class', title: '最近错误', dataIndex: 'error_class', width: 210, ellipsis: true,
      filter: { field: 'error_class', type: 'text', placeholder: '错误类型' },
      render: (value: string | null | undefined, job) => (value || job.error_detail)
        ? <div className="flex smw-error-cell flex-col gap-2">
          <span className="text-danger">{value || '执行失败'}</span>
          <span className="text-muted truncate">{job.error_detail || '-'}</span>
        </div>
        : <span className="text-muted">-</span>,
    },
    {
      key: 'create_ms', title: '创建时间', dataIndex: 'create_ms', width: 175,
      filter: { field: 'create_ms', type: 'datetime', precision: 'datetime' },
      render: formatMs,
    },
    {
      title: '操作', key: 'actions', width: 180, fixed: 'right',
      render: (_, job) => <div className="flex flex-row gap-2">
        <Button variant="ghost" size="sm" disabled={commandDisabled} onClick={() => openDetail(job)} className="text-accent">详情</Button>
        {canOperate(job) && <>
          <PermButton
            type="link" size="sm" perm={PERM.jobRetry} loading={busyKey === `${job.id}:retry`}
            disabled={commandDisabled && busyKey !== `${job.id}:retry`}
            onClick={() => openOperation(job, 'retry')}
          >重试</PermButton>
          <PermButton
            type="link" size="sm" danger perm={PERM.jobSkip} loading={busyKey === `${job.id}:skip`}
            disabled={commandDisabled && busyKey !== `${job.id}:skip`}
            onClick={() => openOperation(job, 'skip')}
          >跳过</PermButton>
        </>}
      </div>,
    },
  ];

  const stuckColumns: SpecColumn<StuckInstance>[] = [
    { key: 'id', title: '实例 ID', dataIndex: 'id', width: 190, render: (id: string) => <MonoText value={id} /> },
    { key: 'processKey', title: '流程', dataIndex: 'process_key', width: 170 },
    { key: 'businessKey', title: '业务键', dataIndex: 'business_key', ellipsis: true, render: (value?: string | null) => value || '-' },
    { key: 'revision', title: 'revision', dataIndex: 'revision', width: 85 },
    { key: 'lastTransition', title: '最后转移', dataIndex: 'last_transition_ms', width: 175, render: formatMs },
    { key: 'stuckSince', title: '卡住起点', dataIndex: 'stuck_since_ms', width: 175, render: formatMs },
    {
      key: 'jobFilter', title: '作业筛选', width: 105, fixed: 'right',
      render: (_, row) => <Button variant="ghost" size="sm" onClick={() => inspectInstance(row.id)} className="text-accent">查看作业</Button>,
    },
  ];

  const commandColumns: SpecColumn<StaleCommand>[] = [
    { key: 'commandId', title: '命令 ID', dataIndex: 'command_id', width: 200, render: (id: string) => <MonoText value={id} /> },
    { key: 'id', title: '记录 ID', dataIndex: 'id', width: 180, render: (id: string) => <MonoText value={id} /> },
    { key: 'instanceId', title: '实例 ID', dataIndex: 'instance_id', width: 180, render: (id?: string | null) => <MonoText value={id} /> },
    { key: 'commandType', title: '类型', dataIndex: 'command_type', width: 80 },
    { key: 'leaseOwner', title: '租约持有者', dataIndex: 'lease_owner', width: 150, render: (value?: string | null) => value || '-' },
    { key: 'heartbeat', title: '心跳时间', dataIndex: 'heartbeat_ms', width: 175, render: formatMs },
    { key: 'leaseUntil', title: '租约截止', dataIndex: 'lease_until_ms', width: 175, render: formatMs },
    { key: 'attempts', title: '尝试', dataIndex: 'attempt_count', width: 75 },
  ];

  const jobLeaseColumns: SpecColumn<ExpiredJobLease>[] = [
    { key: 'id', title: '作业 ID', dataIndex: 'id', width: 190, render: (id: string) => <MonoText value={id} /> },
    { key: 'instanceId', title: '实例 ID', dataIndex: 'instance_id', width: 190, render: (id: string) => <MonoText value={id} /> },
    { key: 'jobKind', title: '类型', dataIndex: 'job_kind', width: 120, render: jobKind },
    { key: 'jobStatus', title: '状态', dataIndex: 'job_status', width: 105, render: jobStatus },
    { key: 'leaseOwner', title: '租约持有者', dataIndex: 'lease_owner', width: 150, render: (value?: string | null) => value || '-' },
    { key: 'heartbeat', title: '心跳时间', dataIndex: 'heartbeat_ms', width: 175, render: formatMs },
    { key: 'leaseUntil', title: '租约截止', dataIndex: 'lease_until_ms', width: 175, render: formatMs },
    { key: 'attempts', title: '尝试', dataIndex: 'attempt_count', width: 75 },
    {
      key: 'actions', title: '操作', width: 105, fixed: 'right',
      render: (_, row) => <Button variant="ghost" size="sm" onClick={() => openDetail({
          ...row, kind: row.job_kind, status: row.job_status,
          max_attempts: 0, attempt_count: 0, idempotency_key: '',
        })} className="text-accent">详情</Button>,
    },
  ];

  const timerColumns: SpecColumn<ExpiredTimerLease>[] = [
    { key: 'id', title: '计时器 ID', dataIndex: 'id', width: 190, render: (id: string) => <MonoText value={id} /> },
    { key: 'instanceId', title: '实例 ID', dataIndex: 'instance_id', width: 190, render: (id: string) => <MonoText value={id} /> },
    { key: 'timerDefinition', title: '计时定义', dataIndex: 'timer_definition_id', width: 190 },
    { key: 'generation', title: '代数', dataIndex: 'generation_no', width: 85 },
    { key: 'leaseOwner', title: '租约持有者', dataIndex: 'lease_owner', width: 150, render: (value?: string | null) => value || '-' },
    { key: 'leaseUntil', title: '租约截止', dataIndex: 'lease_until_ms', width: 175, render: formatMs },
    { key: 'attempts', title: '尝试', dataIndex: 'attempt_count', width: 75 },
  ];

  const inspectionItems = [
    {
      key: 'stuck', label: `卡住实例 ${stuckInstances.length}`,
      children: <SpecTable<StuckInstance>
        pageKey="smw-inspect-stuck"
        rowKey="id" columns={stuckColumns} minWidth={1100}
        dataSource={inspection?.stuck_instances ?? []} pagination={false}
        locale={{ emptyText: '没有超过服务端阈值的卡住实例' }}
      />,
    },
    {
      key: 'commands', label: `命令心跳 ${staleCommands.length}`,
      children: <SpecTable<StaleCommand>
        pageKey="smw-inspect-commands"
        rowKey="id" columns={commandColumns} minWidth={1180}
        dataSource={inspection?.stale_commands ?? []} pagination={false}
        locale={{ emptyText: '没有超过心跳阈值的处理中命令' }}
      />,
    },
    {
      key: 'jobs', label: `作业租约 ${expiredJobLeases.length}`,
      children: <SpecTable<ExpiredJobLease>
        pageKey="smw-inspect-job-leases"
        rowKey="id" columns={jobLeaseColumns} minWidth={1230}
        dataSource={inspection?.expired_job_leases ?? []} pagination={false}
        locale={{ emptyText: '没有已过期的执行中作业租约' }}
      />,
    },
    {
      key: 'timers', label: `计时器租约 ${expiredTimerLeases.length}`,
      children: <SpecTable<ExpiredTimerLease>
        pageKey="smw-inspect-timer-leases"
        rowKey="id" columns={timerColumns} minWidth={1050}
        dataSource={inspection?.expired_timer_leases ?? []} pagination={false}
        locale={{ emptyText: '没有已过期的触发中计时器租约' }}
      />,
    },
  ];

  // 列筛选变化即回第一页重查；参数现算，避免把 columns 放进 effect 依赖
  const onColumnFiltersChange = (next: ColumnFilterValues) => {
    setColumnFilters(next);
    const params = specColumnFilterParams(jobColumns, next);
    columnParamsRef.current = params;
    void loadJobs(0, filters, params);
  };

  return (
    <div className="flex smw-console-stack flex-col gap-2">
      {canJobs && <Panel className="smw-query-card">
        <Form
          form={queryForm} layout="inline" className="smw-query-form"
          initialValues={{ app_code: initialAppCode }}
          onFinish={liveQuery.flush} onValuesChange={liveQuery.schedule}
        >
          <Form.Item
            name="app_code" label="应用域"
            rules={[{ required: true, whitespace: true, message: '请输入应用域' }]}
          >
            <Input placeholder="demo" maxLength={64}/>
          </Form.Item>
        </Form>
        <span className="text-muted smw-console-note">
          作业与生命周期字段均为只读；仅等待重试、死信作业可执行重试或跳过，操作原因会写入审计。
        </span>
      </Panel>}

      {canJobs && jobsError && <Hint tone="danger"><p className="font-medium">作业查询失败</p><p className="mt-0.5 text-[11.5px] leading-5">{jobsError}</p><Button size="sm" onClick={() => void loadJobs(offset, filters)}>重试</Button></Hint>}

      <Panel title={<div className="flex flex-row items-center gap-2"><Clock className="size-4" aria-hidden /><span>健康巡检</span></div>} actions={<div className="flex flex-row flex-wrap items-center gap-2">
          <span className="text-muted">心跳超时</span>
          <Select
            aria-label="心跳超时阈值"
            value={String(heartbeatTimeout)} className="smw-timeout-select"
            onChange={(event) => changeHeartbeat(Number(event.target.value))}
            disabled={!canInspection || inspectionLoading}
          >
            <option value="60000">1 分钟</option>
            <option value={String(DEFAULT_HEARTBEAT_MS)}>5 分钟</option>
            <option value="900000">15 分钟</option>
            <option value="1800000">30 分钟</option>
          </Select>
          <Button
            size="sm" icon={<RefreshCw className="size-3.5" aria-hidden />} loading={inspectionLoading} disabled={!canInspection}
            onClick={() => void loadInspection(filters.app_code, heartbeatTimeout)}
          >刷新巡检</Button>
        </div>}>
        {!canInspection && <Hint tone="warn" style={ { marginBottom: 12 } }><p className="font-medium">当前账号没有健康巡检查询权限</p><p className="mt-0.5 text-[11.5px] leading-5">{PERM.inspectionPage}</p></Hint>}
        <p className="text-muted smw-console-note">
          卡住阈值由服务端配置；命令按心跳时间筛选，作业与计时器按租约截止时间筛选。每类最多返回 {inspection?.limit ?? 100} 条。
          {inspection && ` 服务器时间：${formatMs(inspection.server_time_ms)}`}
        </p>
        {inspectionError && <Hint tone="danger" style={ { marginBottom: 12 } }><p className="font-medium">巡检加载失败</p><p className="mt-0.5 text-[11.5px] leading-5">{inspectionError}</p><Button size="sm" onClick={() => void loadInspection(filters.app_code, heartbeatTimeout)}>重试</Button></Hint>}
        {!inspectionError && inspection && totalInspection === 0 && !inspectionLoading && (
          <Hint tone="success" style={ { marginBottom: 12 } }><p className="font-medium">当前巡检未发现卡住实例、 stale 命令或过期租约</p></Hint>
        )}
        <SegmentTabs
          ariaLabel="巡检视图"
          value={inspectionTab}
          onChange={setInspectionTab}
          tabs={inspectionItems.map((item) => ({ key: item.key, label: item.label }))}
        />
        <div className="pt-3">
          {inspectionItems.find((item) => item.key === inspectionTab)?.children}
        </div>
      </Panel>

      {canJobs && <Panel title="动作作业" actions={<span className="text-muted">第 {Math.floor(offset / PAGE_SIZE) + 1} 页 · 偏移 {offset}</span>}>
        <SpecTable<JobSummary>
          pageKey="smw-jobs"
          rowKey="id" columns={jobColumns}
          columnFilters={columnFilters}
          onColumnFiltersChange={onColumnFiltersChange}
          dataSource={rows} loading={jobsLoading}
          minWidth={1280} pagination={false}
          onReload={() => void loadJobs(offset, filters)}
          locale={{ emptyText: jobsError ? '查询失败，请重试' : '当前条件下暂无作业' }}
        />
        <div className="smw-pagination-bar">
          <div className="flex flex-row flex-wrap gap-2">
            <Button variant="secondary" disabled={offset === 0 || jobsLoading || commandDisabled} onClick={() => void loadJobs(Math.max(0, offset - PAGE_SIZE), filters)}>上一页</Button>
            <Button variant="secondary" disabled={rows.length < PAGE_SIZE || jobsLoading || commandDisabled} onClick={() => void loadJobs(offset + PAGE_SIZE, filters)}>下一页</Button>
            <span className="text-muted">每页 {PAGE_SIZE} 条，无总数接口</span>
          </div>
        </div>
      </Panel>}

      <Drawer
        width="max-w-[880px]" open={!!drawerJob} onClose={closeDetail}
        title={drawerJob ? `作业 ${drawerJob.id}` : '作业详情'}
      >
        {detailLoading && !currentJob && <Spinner label="加载作业详情" />}
        {currentJob && <div className="flex flex-col gap-2" style={ { width: '100%' } }>
          {detailError && <Hint tone="danger"><p className="font-medium">作业详情加载失败</p><p className="mt-0.5 text-[11.5px] leading-5">{detailError}</p><Button size="sm" onClick={() => void loadDetail(detailAppCode, currentJob.id, false)}>重试</Button></Hint>}
          <DescriptionList columns={2}>
            <Description label="作业 ID" span={2}><CopyableId value={currentJob.id} /></Description>
            <Description label="实例 ID" span={2}>
              <div className="flex flex-row flex-wrap gap-2">
                <CopyableId value={currentJob.instance_id} />
                <Button variant="ghost" size="sm" onClick={() => inspectInstance(currentJob.instance_id, detailAppCode)} className="text-accent">筛选此实例作业</Button>
              </div>
            </Description>
            <Description label="动作 ID">{currentJob.action_id || '-'}</Description>
            <Description label="类型 / 状态">{jobKind(currentJob.kind)} {jobStatus(currentJob.status)}</Description>
            <Description label="尝试次数">{currentJob.attempt_count} / {currentJob.max_attempts}</Description>
            <Description label="HTTP 状态">{currentJob.response_status ?? '-'}</Description>
            <Description label="请求方法">{currentJob.method || '-'}</Description>
            <Description label="结果事件">{currentJob.result_event || '-'}</Description>
            <Description label="请求 URL" span={2} className="smw-break-all">{redactUrl(currentJob.request_url)}</Description>
            <Description label="幂等键" span={2}><CopyableId value={currentJob.idempotency_key} /></Description>
            <Description label="命令 ID"><CopyableId value={currentJob.command_id} /></Description>
            <Description label="命令记录 ID"><CopyableId value={currentJob.command_record_id} /></Description>
            <Description label="转移记录 ID"><CopyableId value={currentJob.transition_record_id} /></Description>
            <Description label="补偿来源作业 ID"><CopyableId value={currentJob.compensation_for_job_id} /></Description>
            <Description label="trace ID" span={2}><CopyableId value={currentJob.trace_id} /></Description>
            <Description label="创建时间">{formatMs(currentJob.create_ms)}</Description>
            <Description label="下次尝试">{formatMs(currentJob.next_attempt_ms)}</Description>
            <Description label="开始 / 结束" span={2}>{formatMs(currentJob.started_ms)} / {formatMs(currentJob.finished_ms)}</Description>
            <Description label="租约截止">{formatMs(currentJob.lease_until_ms)}</Description>
            <Description label="租约持有者">{currentJob.lease_owner || '-'}</Description>
          </DescriptionList>
          {(!currentJob.command_record_id && !currentJob.transition_record_id) && (
            <span className="text-muted">
              当前作业详情响应未包含命令记录 / 转移记录关联字段；可在下方实例审计中查看实际返回的 command_record_id。
            </span>
          )}

          {(currentJob.error_class || currentJob.error_detail) && <Hint tone="danger"><p className="font-medium">{currentJob.error_class || '作业执行错误'}</p><p className="mt-0.5 text-[11.5px] leading-5"><span className="smw-error-detail">{currentJob.error_detail || '-'}</span></p></Hint>}

          {canOperate(currentJob) && <div className="flex flex-row flex-wrap gap-2">
            <PermButton
              type="primary" perm={PERM.jobRetry} loading={busyKey === `${currentJob.id}:retry`} disabled={commandDisabled && busyKey !== `${currentJob.id}:retry`}
              onClick={() => openOperation(currentJob, 'retry', detailAppCode)}
            >重试作业</PermButton>
            <PermButton
              danger perm={PERM.jobSkip} loading={busyKey === `${currentJob.id}:skip`} disabled={commandDisabled && busyKey !== `${currentJob.id}:skip`}
              onClick={() => openOperation(currentJob, 'skip', detailAppCode)}
            >跳过作业</PermButton>
            <span className="text-muted">操作必须填写原因，成功后刷新列表与巡检。</span>
          </div>}

          <Panel title="作业请求（后端已脱敏）">
            <JsonSnapshot value={detailJob?.request} emptyText="详情尚未返回请求内容" />
          </Panel>
          <Panel title="作业响应（后端已脱敏）">
            <JsonSnapshot value={detailJob?.response} emptyText="详情尚未返回响应内容" />
          </Panel>

          <Panel title={`执行尝试（${currentAttempts.length}）`}>
            <JobAttempts attempts={currentAttempts} loading={detailLoading} />
          </Panel>

          <JobTracePanel
            key={`${detailAppCode}:${currentJob.id}`}
            appCode={detailAppCode}
            job={currentJob}
            attempts={currentAttempts}
            refreshToken={traceVersion}
            onFilterInstance={(instanceId) => {
              inspectInstance(instanceId, detailAppCode);
              closeDetail();
            }}
          />
        </div>}
      </Drawer>

      <Modal
        open={!!operationTarget}
        title={operationTarget?.operation === 'retry' ? '确认重试作业？' : '确认跳过作业？'}
        onClose={closeOperation}
        dismissable={!commandDisabled}
        width="max-w-[560px]"
        footer={<>
          <Button variant="secondary" onClick={closeOperation} disabled={commandDisabled}>取消</Button>
          <Button
            variant={operationTarget?.operation === 'skip' ? 'danger' : 'primary'}
            loading={!!operationTarget && busyKey === `${operationTarget.job.id}:${operationTarget.operation}`}
            onClick={() => void submitOperation()}
          >{operationTarget?.operation === 'retry' ? '确认重试' : '确认跳过'}</Button>
        </>}
      >
        <Hint tone="warn" style={ { marginBottom: 16 } }><p className="font-medium">{operationTarget?.operation === 'retry'
            ? '重试会清除当前失败状态并重新调度该作业。'
            : '跳过后该作业将以“已跳过”结束，不再自动执行。'}</p><p className="mt-0.5 text-[11.5px] leading-5">{operationTarget ? `作业 ID：${operationTarget.job.id}` : undefined}</p></Hint>
        <Form form={operationForm} layout="vertical" preserve={false}>
          <Form.Item
            name="reason" label="操作原因"
            rules={[
              { required: true, whitespace: true, message: '请填写重试或跳过原因' },
              { max: 500, message: '原因不能超过 500 字' },
            ]}
          >
            <Textarea rows={4} maxLength={500} disabled={commandDisabled} placeholder="请说明排障结论或业务影响；该原因会写入审计日志"/>
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
