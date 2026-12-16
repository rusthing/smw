import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, App, Button, Card, Descriptions, Drawer, Form, Input,
  Modal, Select, Space, Table, Tabs, Tag, Typography,
} from 'antd';
import {
  ClockCircleOutlined, ReloadOutlined, SearchOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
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
import { inferColumnMeta, useSmwTablePrefs } from '../components/table/useSmwTablePrefs';
import { SmwTableTools } from '../components/table/SmwTableTools';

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
  instance_id?: string;
  status?: number;
}

interface JobFilters {
  app_code: string;
  instance_id?: string;
  status?: number;
}

interface OperationValues {
  reason: string;
}

function jobStatus(status: number) {
  const meta = JOB_STATUS[status];
  return <Tag color={meta?.color}>{meta?.text ?? `状态 ${status}`}</Tag>;
}

function jobKind(kind: number) {
  return JOB_KIND[kind] ?? `类型 ${kind}`;
}

function validId(value?: string): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

export default function OpsPage() {
  const { message } = App.useApp();
  const { can } = usePermission();
  const canJobs = can(PERM.jobPage);
  const canInspection = can(PERM.inspectionPage);
  const [queryForm] = Form.useForm<QueryValues>();
  const [operationForm] = Form.useForm<OperationValues>();
  const [initialAppCode] = useState(() => readAppCode(APP_CODE_KEY));
  const [filters, setFilters] = useState<JobFilters>({ app_code: initialAppCode });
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

  const loadJobs = useCallback(async (nextOffset: number, target: JobFilters) => {
    const requestId = ++jobsRequest.current;
    setOffset(nextOffset);
    setJobsLoading(true);
    setJobsError(undefined);
    try {
      const page = await opsApi.jobPage({
        app_code: target.app_code,
        instance_id: target.instance_id,
        status: target.status,
        limit: PAGE_SIZE,
        offset: nextOffset,
      });
      if (requestId !== jobsRequest.current) return;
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

  const submitQuery = async () => {
    let values: QueryValues;
    try {
      values = await queryForm.validateFields();
    } catch {
      return;
    }
    const next: JobFilters = {
      app_code: values.app_code.trim(),
      instance_id: validId(values.instance_id),
      status: values.status,
    };
    rememberAppCode(APP_CODE_KEY, next.app_code);
    closeDetail();
    setFilters(next);
    await Promise.all([
      ...(canJobs ? [loadJobs(0, next)] : []),
      ...(canInspection ? [loadInspection(next.app_code, heartbeatTimeout)] : []),
    ]);
  };

  const inspectInstance = (instanceId: string, appCode = filters.app_code) => {
    const next = { ...filters, app_code: appCode, instance_id: instanceId };
    queryForm.setFieldsValue({ app_code: appCode, instance_id: instanceId });
    if (appCode !== filters.app_code) {
      rememberAppCode(APP_CODE_KEY, appCode);
      if (canInspection) void loadInspection(appCode, heartbeatTimeout);
    }
    setFilters(next);
    if (canJobs) void loadJobs(0, next);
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
      message.success(operation === 'retry' ? '作业已重新加入待执行队列' : '作业已跳过');
      setOperationTarget(undefined);
      setTraceVersion((version) => version + 1);
      await Promise.all([
        ...(canJobs ? [loadJobs(offset, filters)] : []),
        ...(canInspection ? [loadInspection(filters.app_code, heartbeatTimeout)] : []),
        drawerJob?.id === job.id ? loadDetail(appCode, job.id, false) : Promise.resolve(),
      ]);
    } catch (cause) {
      message.error(errorText(cause));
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

  const jobColumns: ColumnsType<JobSummary> = [
    {
      key: 'job', title: '作业 / 动作', width: 210, fixed: 'left',
      render: (_, job) => <Space direction="vertical" size={1}>
        <Typography.Link className="smw-id" onClick={() => openDetail(job)}>{job.id}</Typography.Link>
        <Typography.Text type="secondary" className="smw-ellipsis">{job.action_id || '未关联动作'}</Typography.Text>
      </Space>,
    },
    {
      key: 'instanceKind', title: '实例 / 类型', width: 175,
      render: (_, job) => <Space direction="vertical" size={1}>
        <MonoText value={job.instance_id} />
        <Typography.Text type="secondary">{jobKind(job.kind)}</Typography.Text>
      </Space>,
    },
    { title: '状态', dataIndex: 'status', width: 105, render: jobStatus },
    {
      key: 'attempts', title: '尝试', width: 85,
      render: (_, job) => <Typography.Text>{job.attempt_count} / {job.max_attempts}</Typography.Text>,
    },
    {
      key: 'schedule', title: '下次执行 / 租约', width: 190,
      render: (_, job) => <Space direction="vertical" size={1}>
        <Typography.Text className="smw-compact-time">下次：{formatMs(job.next_attempt_ms)}</Typography.Text>
        <Typography.Text type="secondary" className="smw-compact-time">
          {job.lease_owner ? `${job.lease_owner} · ` : ''}{formatMs(job.lease_until_ms)}
        </Typography.Text>
      </Space>,
    },
    {
      key: 'lastError', title: '最近错误', width: 210, ellipsis: true,
      render: (_, job) => job.error_class || job.error_detail
        ? <Space direction="vertical" size={0} className="smw-error-cell">
          <Typography.Text type="danger">{job.error_class || '执行失败'}</Typography.Text>
          <Typography.Text type="secondary" ellipsis>{job.error_detail || '-'}</Typography.Text>
        </Space>
        : <Typography.Text type="secondary">-</Typography.Text>,
    },
    { title: '创建时间', dataIndex: 'create_ms', width: 175, render: formatMs },
    {
      title: '操作', key: 'actions', width: 180, fixed: 'right',
      render: (_, job) => <Space size={2}>
        <Button type="link" size="small" disabled={commandDisabled} onClick={() => openDetail(job)}>详情</Button>
        {canOperate(job) && <>
          <PermButton
            type="link" size="small" perm={PERM.jobRetry} loading={busyKey === `${job.id}:retry`}
            disabled={commandDisabled && busyKey !== `${job.id}:retry`}
            onClick={() => openOperation(job, 'retry')}
          >重试</PermButton>
          <PermButton
            type="link" size="small" danger perm={PERM.jobSkip} loading={busyKey === `${job.id}:skip`}
            disabled={commandDisabled && busyKey !== `${job.id}:skip`}
            onClick={() => openOperation(job, 'skip')}
          >跳过</PermButton>
        </>}
      </Space>,
    },
  ];

  const stuckColumns: ColumnsType<StuckInstance> = [
    { title: '实例 ID', dataIndex: 'id', width: 190, render: (id: string) => <MonoText value={id} /> },
    { title: '流程', dataIndex: 'process_key', width: 170 },
    { title: '业务键', dataIndex: 'business_key', ellipsis: true, render: (value?: string | null) => value || '-' },
    { title: 'revision', dataIndex: 'revision', width: 85 },
    { title: '最后转移', dataIndex: 'last_transition_ms', width: 175, render: formatMs },
    { title: '卡住起点', dataIndex: 'stuck_since_ms', width: 175, render: formatMs },
    {
      title: '作业筛选', width: 105, fixed: 'right',
      render: (_, row) => <Button type="link" size="small" onClick={() => inspectInstance(row.id)}>查看作业</Button>,
    },
  ];

  const commandColumns: ColumnsType<StaleCommand> = [
    { title: '命令 ID', dataIndex: 'command_id', width: 200, render: (id: string) => <MonoText value={id} /> },
    { title: '记录 ID', dataIndex: 'id', width: 180, render: (id: string) => <MonoText value={id} /> },
    { title: '实例 ID', dataIndex: 'instance_id', width: 180, render: (id?: string | null) => <MonoText value={id} /> },
    { title: '类型', dataIndex: 'command_type', width: 80 },
    { title: '租约持有者', dataIndex: 'lease_owner', width: 150, render: (value?: string | null) => value || '-' },
    { title: '心跳时间', dataIndex: 'heartbeat_ms', width: 175, render: formatMs },
    { title: '租约截止', dataIndex: 'lease_until_ms', width: 175, render: formatMs },
    { title: '尝试', dataIndex: 'attempt_count', width: 75 },
  ];

  const jobLeaseColumns: ColumnsType<ExpiredJobLease> = [
    { title: '作业 ID', dataIndex: 'id', width: 190, render: (id: string) => <MonoText value={id} /> },
    { title: '实例 ID', dataIndex: 'instance_id', width: 190, render: (id: string) => <MonoText value={id} /> },
    { title: '类型', dataIndex: 'job_kind', width: 120, render: jobKind },
    { title: '状态', dataIndex: 'job_status', width: 105, render: jobStatus },
    { title: '租约持有者', dataIndex: 'lease_owner', width: 150, render: (value?: string | null) => value || '-' },
    { title: '心跳时间', dataIndex: 'heartbeat_ms', width: 175, render: formatMs },
    { title: '租约截止', dataIndex: 'lease_until_ms', width: 175, render: formatMs },
    { title: '尝试', dataIndex: 'attempt_count', width: 75 },
    {
      title: '操作', width: 105, fixed: 'right',
      render: (_, row) => <Button
        type="link" size="small"
        onClick={() => openDetail({
          ...row, kind: row.job_kind, status: row.job_status,
          max_attempts: 0, attempt_count: 0, idempotency_key: '',
        })}
      >详情</Button>,
    },
  ];

  const timerColumns: ColumnsType<ExpiredTimerLease> = [
    { title: '计时器 ID', dataIndex: 'id', width: 190, render: (id: string) => <MonoText value={id} /> },
    { title: '实例 ID', dataIndex: 'instance_id', width: 190, render: (id: string) => <MonoText value={id} /> },
    { title: '计时定义', dataIndex: 'timer_definition_id', width: 190 },
    { title: '代数', dataIndex: 'generation_no', width: 85 },
    { title: '租约持有者', dataIndex: 'lease_owner', width: 150, render: (value?: string | null) => value || '-' },
    { title: '租约截止', dataIndex: 'lease_until_ms', width: 175, render: formatMs },
    { title: '尝试', dataIndex: 'attempt_count', width: 75 },
  ];

  const inspectionItems = [
    {
      key: 'stuck', label: `卡住实例 ${stuckInstances.length}`,
      children: <Table<StuckInstance>
        rowKey="id" size="small" columns={stuckColumns} scroll={{ x: 1100 }}
        dataSource={inspection?.stuck_instances ?? []} pagination={false}
        locale={{ emptyText: '没有超过服务端阈值的卡住实例' }}
      />,
    },
    {
      key: 'commands', label: `命令心跳 ${staleCommands.length}`,
      children: <Table<StaleCommand>
        rowKey="id" size="small" columns={commandColumns} scroll={{ x: 1180 }}
        dataSource={inspection?.stale_commands ?? []} pagination={false}
        locale={{ emptyText: '没有超过心跳阈值的处理中命令' }}
      />,
    },
    {
      key: 'jobs', label: `作业租约 ${expiredJobLeases.length}`,
      children: <Table<ExpiredJobLease>
        rowKey="id" size="small" columns={jobLeaseColumns} scroll={{ x: 1230 }}
        dataSource={inspection?.expired_job_leases ?? []} pagination={false}
        locale={{ emptyText: '没有已过期的执行中作业租约' }}
      />,
    },
    {
      key: 'timers', label: `计时器租约 ${expiredTimerLeases.length}`,
      children: <Table<ExpiredTimerLease>
        rowKey="id" size="small" columns={timerColumns} scroll={{ x: 1050 }}
        dataSource={inspection?.expired_timer_leases ?? []} pagination={false}
        locale={{ emptyText: '没有已过期的触发中计时器租约' }}
      />,
    },
  ];

  const tablePrefs = useSmwTablePrefs<JobSummary>(
    'smw.jobs', jobColumns, inferColumnMeta(jobColumns),
  );

  return (
    <Space direction="vertical" size={14} className="smw-console-stack">
      {canJobs && <Card className="smw-query-card">
        <Form<QueryValues>
          form={queryForm} layout="inline" className="smw-query-form"
          initialValues={{ app_code: initialAppCode }}
          onFinish={() => void submitQuery()}
        >
          <Form.Item
            name="app_code" label="应用域"
            rules={[{ required: true, whitespace: true, message: '请输入应用域' }]}
          >
            <Input placeholder="demo" maxLength={64} allowClear />
          </Form.Item>
          <Form.Item
            name="instance_id" label="实例 ID"
            rules={[{ pattern: /^\d+$/, message: '实例 ID 必须为纯数字字符串' }]}
          >
            <Input placeholder="精确匹配" allowClear className="smw-id-input" />
          </Form.Item>
          <Form.Item name="status" label="作业状态">
            <Select
              allowClear placeholder="全部状态" className="smw-status-select"
              options={Object.entries(JOB_STATUS).map(([value, meta]) => ({
                value: Number(value), label: meta.text,
              }))}
            />
          </Form.Item>
          <Form.Item>
            <Space wrap>
              <Button type="primary" htmlType="submit" icon={<SearchOutlined />} loading={jobsLoading}>查询</Button>
              <Button
                icon={<ReloadOutlined />} disabled={commandDisabled}
                onClick={() => void loadJobs(offset, filters)}
              >刷新作业</Button>
            </Space>
          </Form.Item>
        </Form>
        <Typography.Text type="secondary" className="smw-console-note">
          作业与生命周期字段均为只读；仅等待重试、死信作业可执行重试或跳过，操作原因会写入审计。
        </Typography.Text>
      </Card>}

      {canJobs && jobsError && <Alert
        type="error" showIcon message="作业查询失败" description={jobsError}
        action={<Button size="small" onClick={() => void loadJobs(offset, filters)}>重试</Button>}
      />}

      <Card
        title={<Space><ClockCircleOutlined /><span>健康巡检</span></Space>}
        extra={<Space wrap>
          <Typography.Text type="secondary">心跳超时</Typography.Text>
          <Select
            value={heartbeatTimeout} className="smw-timeout-select"
            onChange={changeHeartbeat} disabled={!canInspection || inspectionLoading}
            options={[
              { value: 60_000, label: '1 分钟' },
              { value: DEFAULT_HEARTBEAT_MS, label: '5 分钟' },
              { value: 15 * 60_000, label: '15 分钟' },
              { value: 30 * 60_000, label: '30 分钟' },
            ]}
          />
          <Button
            size="small" icon={<ReloadOutlined />} loading={inspectionLoading} disabled={!canInspection}
            onClick={() => void loadInspection(filters.app_code, heartbeatTimeout)}
          >刷新巡检</Button>
        </Space>}
      >
        {!canInspection && <Alert
          type="warning" showIcon style={{ marginBottom: 12 }}
          message="当前账号没有健康巡检查询权限"
          description={PERM.inspectionPage}
        />}
        <Typography.Paragraph type="secondary" className="smw-console-note">
          卡住阈值由服务端配置；命令按心跳时间筛选，作业与计时器按租约截止时间筛选。每类最多返回 {inspection?.limit ?? 100} 条。
          {inspection && ` 服务器时间：${formatMs(inspection.server_time_ms)}`}
        </Typography.Paragraph>
        {inspectionError && <Alert
          type="error" showIcon message="巡检加载失败" description={inspectionError}
          action={<Button size="small" onClick={() => void loadInspection(filters.app_code, heartbeatTimeout)}>重试</Button>}
          style={{ marginBottom: 12 }}
        />}
        {!inspectionError && inspection && totalInspection === 0 && !inspectionLoading && (
          <Alert type="success" showIcon message="当前巡检未发现卡住实例、 stale 命令或过期租约" style={{ marginBottom: 12 }} />
        )}
        <Tabs
          activeKey={inspectionTab} onChange={setInspectionTab} items={inspectionItems}
          className="smw-inspection-tabs"
        />
      </Card>

      {canJobs && <Card
        className={tablePrefs.tableClassName}
        title="动作作业"
        extra={<Space wrap>
          <Typography.Text type="secondary">第 {Math.floor(offset / PAGE_SIZE) + 1} 页 · 偏移 {offset}</Typography.Text>
          <SmwTableTools
            columns={tablePrefs.toolColumns}
            prefs={tablePrefs.prefs}
            onChange={tablePrefs.changePrefs}
            onDensity={tablePrefs.changeDensity}
            onReset={tablePrefs.resetColumns}
            onRefresh={() => void loadJobs(offset, filters)}
            refreshing={jobsLoading}
            fullscreen={tablePrefs.fullscreen}
            onFullscreen={tablePrefs.setFullscreen}
          />
        </Space>}
      >
        <Table<JobSummary>
          rowKey="id" columns={tablePrefs.visibleColumns}
          size={tablePrefs.prefs.density === 'compact' ? 'small' : tablePrefs.prefs.density === 'middle' ? 'middle' : 'large'}
          dataSource={rows} loading={jobsLoading}
          scroll={{ x: 1280 }} pagination={false}
          locale={{ emptyText: jobsError ? '查询失败，请重试' : '当前条件下暂无作业' }}
        />
        <div className="smw-pagination-bar">
          <Space wrap>
            <Button
              disabled={offset === 0 || jobsLoading || commandDisabled}
              onClick={() => void loadJobs(Math.max(0, offset - PAGE_SIZE), filters)}
            >上一页</Button>
            <Button
              disabled={rows.length < PAGE_SIZE || jobsLoading || commandDisabled}
              onClick={() => void loadJobs(offset + PAGE_SIZE, filters)}
            >下一页</Button>
            <Typography.Text type="secondary">每页 {PAGE_SIZE} 条，无总数接口</Typography.Text>
          </Space>
        </div>
      </Card>}

      <Drawer
        width={860} open={!!drawerJob} onClose={closeDetail}
        title={drawerJob ? `作业 ${drawerJob.id}` : '作业详情'}
        loading={detailLoading}
      >
        {currentJob && <Space direction="vertical" size={14} style={{ width: '100%' }}>
          {detailError && <Alert
            type="error" showIcon message="作业详情加载失败" description={detailError}
            action={<Button size="small" onClick={() => void loadDetail(detailAppCode, currentJob.id, false)}>重试</Button>}
          />}
          <Descriptions column={2} size="small" bordered>
            <Descriptions.Item label="作业 ID" span={2}><CopyableId value={currentJob.id} /></Descriptions.Item>
            <Descriptions.Item label="实例 ID" span={2}>
              <Space wrap>
                <CopyableId value={currentJob.instance_id} />
                <Button
                  type="link" size="small"
                  onClick={() => inspectInstance(currentJob.instance_id, detailAppCode)}
                >筛选此实例作业</Button>
              </Space>
            </Descriptions.Item>
            <Descriptions.Item label="动作 ID">{currentJob.action_id || '-'}</Descriptions.Item>
            <Descriptions.Item label="类型 / 状态">{jobKind(currentJob.kind)} {jobStatus(currentJob.status)}</Descriptions.Item>
            <Descriptions.Item label="尝试次数">{currentJob.attempt_count} / {currentJob.max_attempts}</Descriptions.Item>
            <Descriptions.Item label="HTTP 状态">{currentJob.response_status ?? '-'}</Descriptions.Item>
            <Descriptions.Item label="请求方法">{currentJob.method || '-'}</Descriptions.Item>
            <Descriptions.Item label="结果事件">{currentJob.result_event || '-'}</Descriptions.Item>
            <Descriptions.Item label="请求 URL" span={2} className="smw-break-all">{redactUrl(currentJob.request_url)}</Descriptions.Item>
            <Descriptions.Item label="幂等键" span={2}><CopyableId value={currentJob.idempotency_key} /></Descriptions.Item>
            <Descriptions.Item label="命令 ID"><CopyableId value={currentJob.command_id} /></Descriptions.Item>
            <Descriptions.Item label="命令记录 ID"><CopyableId value={currentJob.command_record_id} /></Descriptions.Item>
            <Descriptions.Item label="转移记录 ID"><CopyableId value={currentJob.transition_record_id} /></Descriptions.Item>
            <Descriptions.Item label="补偿来源作业 ID"><CopyableId value={currentJob.compensation_for_job_id} /></Descriptions.Item>
            <Descriptions.Item label="trace ID" span={2}><CopyableId value={currentJob.trace_id} /></Descriptions.Item>
            <Descriptions.Item label="创建时间">{formatMs(currentJob.create_ms)}</Descriptions.Item>
            <Descriptions.Item label="下次尝试">{formatMs(currentJob.next_attempt_ms)}</Descriptions.Item>
            <Descriptions.Item label="开始 / 结束" span={2}>{formatMs(currentJob.started_ms)} / {formatMs(currentJob.finished_ms)}</Descriptions.Item>
            <Descriptions.Item label="租约截止">{formatMs(currentJob.lease_until_ms)}</Descriptions.Item>
            <Descriptions.Item label="租约持有者">{currentJob.lease_owner || '-'}</Descriptions.Item>
          </Descriptions>
          {(!currentJob.command_record_id && !currentJob.transition_record_id) && (
            <Typography.Text type="secondary">
              当前作业详情响应未包含命令记录 / 转移记录关联字段；可在下方实例审计中查看实际返回的 command_record_id。
            </Typography.Text>
          )}

          {(currentJob.error_class || currentJob.error_detail) && <Alert
            type="error" showIcon message={currentJob.error_class || '作业执行错误'}
            description={<Typography.Paragraph className="smw-error-detail">{currentJob.error_detail || '-'}</Typography.Paragraph>}
          />}

          {canOperate(currentJob) && <Space wrap>
            <PermButton
              type="primary" perm={PERM.jobRetry} loading={busyKey === `${currentJob.id}:retry`} disabled={commandDisabled && busyKey !== `${currentJob.id}:retry`}
              onClick={() => openOperation(currentJob, 'retry', detailAppCode)}
            >重试作业</PermButton>
            <PermButton
              danger perm={PERM.jobSkip} loading={busyKey === `${currentJob.id}:skip`} disabled={commandDisabled && busyKey !== `${currentJob.id}:skip`}
              onClick={() => openOperation(currentJob, 'skip', detailAppCode)}
            >跳过作业</PermButton>
            <Typography.Text type="secondary">操作必须填写原因，成功后刷新列表与巡检。</Typography.Text>
          </Space>}

          <Card size="small" title="作业请求（后端已脱敏）">
            <JsonSnapshot value={detailJob?.request} emptyText="详情尚未返回请求内容" />
          </Card>
          <Card size="small" title="作业响应（后端已脱敏）">
            <JsonSnapshot value={detailJob?.response} emptyText="详情尚未返回响应内容" />
          </Card>

          <Card size="small" title={`执行尝试（${currentAttempts.length}）`}>
            <JobAttempts attempts={currentAttempts} loading={detailLoading} />
          </Card>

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
        </Space>}
      </Drawer>

      <Modal
        open={!!operationTarget}
        title={operationTarget?.operation === 'retry' ? '确认重试作业？' : '确认跳过作业？'}
        okText={operationTarget?.operation === 'retry' ? '确认重试' : '确认跳过'}
        cancelText="取消"
        okButtonProps={{ danger: operationTarget?.operation === 'skip' }}
        confirmLoading={!!operationTarget && busyKey === `${operationTarget.job.id}:${operationTarget.operation}`}
        cancelButtonProps={{ disabled: commandDisabled }}
        closable={!commandDisabled}
        maskClosable={!commandDisabled}
        keyboard={!commandDisabled}
        onOk={() => void submitOperation()}
        onCancel={closeOperation}
        destroyOnHidden
      >
        <Alert
          type="warning" showIcon
          message={operationTarget?.operation === 'retry'
            ? '重试会清除当前失败状态并重新调度该作业。'
            : '跳过后该作业将以“已跳过”结束，不再自动执行。'}
          description={operationTarget ? `作业 ID：${operationTarget.job.id}` : undefined}
          style={{ marginBottom: 16 }}
        />
        <Form form={operationForm} layout="vertical" preserve={false}>
          <Form.Item
            name="reason" label="操作原因"
            rules={[
              { required: true, whitespace: true, message: '请填写重试或跳过原因' },
              { max: 500, message: '原因不能超过 500 字' },
            ]}
          >
            <Input.TextArea
              rows={4} maxLength={500} showCount disabled={commandDisabled}
              placeholder="请说明排障结论或业务影响；该原因会写入审计日志"
            />
          </Form.Item>
        </Form>
      </Modal>
    </Space>
  );
}
