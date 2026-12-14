import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert, Button, Card, Descriptions, Input, Space, Table, Tag, Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { workflowApi } from '../api/workflow';
import type { InstanceDetail, RecentJob } from '../api/types';
import { ProcessDesigner, type ProcessDefinition } from '../designer';
import HistoryTrail from './HistoryTrail';
import { findStaticEventExits, selectBoundVersionId, type ReplayFrame } from './historyReplay';
import { errorText, formatMs, MonoText } from './consoleShared';

const TIMER_STATUS: Record<number, { text: string; color: string }> = {
  1: { text: '待触发', color: 'default' },
  2: { text: '执行租约中', color: 'processing' },
  5: { text: '等待重试', color: 'warning' },
};

const TASK_STATUS: Record<number, { text: string; color: string }> = {
  1: { text: '待处理', color: 'default' },
  2: { text: '已签收', color: 'processing' },
};

const JOB_STATUS: Record<number, string> = {
  1: '待执行', 2: '执行中', 3: '成功', 4: '等待重试', 5: '死信',
  6: '已跳过', 7: '已取消', 8: '等待结果',
};

function parseDefinition(value: unknown): ProcessDefinition {
  if (!value || typeof value !== 'object') throw new Error('版本定义不是 JSON 对象');
  const candidate = value as Partial<ProcessDefinition>;
  if (!Array.isArray(candidate.states) || !Array.isArray(candidate.transitions)) {
    throw new Error('版本定义缺少 states/transitions，无法绘制真实运行图');
  }
  return candidate as ProcessDefinition;
}

export default function InstanceRuntimePanel({ appCode, detail, historyRefreshToken = 0 }: {
  appCode: string;
  detail: InstanceDetail;
  historyRefreshToken?: number;
}) {
  const [definition, setDefinition] = useState<ProcessDefinition>();
  const [versionId, setVersionId] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [replayFrame, setReplayFrame] = useState<ReplayFrame>();
  const [latestTransitionId, setLatestTransitionId] = useState<string>();
  const [eventPreview, setEventPreview] = useState('');
  const [reloadKey, setReloadKey] = useState(0);

  const boundVersionError = useMemo(() => {
    try {
      selectBoundVersionId(detail);
      return undefined;
    } catch (cause) {
      return errorText(cause);
    }
  }, [detail]);
  const boundVersionId = detail.definition_version_id?.trim();

  useEffect(() => {
    if (!boundVersionId) {
      setDefinition(undefined);
      setVersionId(undefined);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setError(undefined);
    setDefinition(undefined);
    setVersionId(undefined);
    void workflowApi.versionDetail(appCode, boundVersionId)
      .then((result) => {
        if (!active) return;
        setDefinition(parseDefinition(result.definition));
        setVersionId(result.version_id || boundVersionId);
      })
      .catch((cause: unknown) => { if (active) setError(errorText(cause)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [appCode, boundVersionId, reloadKey]);

  const onReplayChange = useCallback((frame?: ReplayFrame) => setReplayFrame(frame), []);
  const onLatestTransitionChange = useCallback((id?: string) => setLatestTransitionId(id), []);

  const activeStates = replayFrame?.activeStates ?? detail.active_states;
  const recentTransitionIds = replayFrame
    ? replayFrame.recentTransitionIds
    : latestTransitionId ? [latestTransitionId] : [];
  const waitingTaskById = useMemo(
    () => new Map((detail.waiting_tasks ?? []).map((task) => [task.id, task])),
    [detail.waiting_tasks],
  );
  const waitingIds = replayFrame ? [] : [
    ...(detail.waiting_tasks ?? []).map((task) => task.task_definition_id),
    ...(detail.timers ?? []).map((timer) => timer.state_id
      || (timer.task_record_id ? waitingTaskById.get(timer.task_record_id)?.state_id : undefined)
      || timer.timer_definition_id),
  ];
  const replayMode = replayFrame !== undefined;
  const staticExits = useMemo(
    () => findStaticEventExits(definition, activeStates, eventPreview),
    [definition, activeStates, eventPreview],
  );

  const timerColumns: ColumnsType<NonNullable<InstanceDetail['timers']>[number]> = [
    { title: '计时器定义', dataIndex: 'timer_definition_id', render: (id: string) => <MonoText value={id} /> },
    { title: '状态节点', dataIndex: 'state_id', render: (id?: string | null) => <MonoText value={id} /> },
    {
      title: '状态', dataIndex: 'status', width: 110,
      render: (status: number) => {
        const meta = TIMER_STATUS[status];
        return <Tag color={meta?.color}>{meta?.text ?? `状态 ${status}`}</Tag>;
      },
    },
    { title: '到期时间', dataIndex: 'due_ms', width: 175, render: (ms: number) => formatMs(ms) },
    { title: '尝试 / 代次', width: 100, render: (_, row) => `${row.attempt_count} / ${row.generation_no}` },
    { title: '错误', dataIndex: 'last_error', ellipsis: true, render: (value?: string | null) => value || '-' },
  ];

  const taskColumns: ColumnsType<NonNullable<InstanceDetail['waiting_tasks']>[number]> = [
    { title: '任务', dataIndex: 'name', render: (name: string, row) => <Space direction="vertical" size={0}><Typography.Text>{name}</Typography.Text><MonoText value={row.task_definition_id} /></Space> },
    { title: '状态节点', dataIndex: 'state_id', width: 155, render: (id: string) => <MonoText value={id} /> },
    {
      title: '状态', dataIndex: 'status', width: 95,
      render: (status: number) => <Tag color={TASK_STATUS[status]?.color}>{TASK_STATUS[status]?.text ?? `状态 ${status}`}</Tag>,
    },
    { title: '轮次', dataIndex: 'round_no', width: 65 },
    { title: '处理人', dataIndex: 'assignee_id', width: 170, render: (id?: string | null) => <MonoText value={id} /> },
    { title: '截止', dataIndex: 'due_ms', width: 170, render: (ms?: number | null) => formatMs(ms) },
  ];

  const jobColumns: ColumnsType<RecentJob> = [
    { title: '作业 ID', dataIndex: 'id', width: 175, render: (id: string) => <MonoText value={id} /> },
    {
      title: '动作 / Handler', width: 200,
      render: (_, job) => <Space direction="vertical" size={0}>
        <Typography.Text className="smw-break-all">{job.action_id || '-'}</Typography.Text>
        <Typography.Text type="secondary" className="smw-id smw-break-all">{job.handler_code || '-'}</Typography.Text>
      </Space>,
    },
    { title: '状态', dataIndex: 'status', width: 105, render: (status: number) => <Tag>{JOB_STATUS[status] ?? `状态 ${status}`}</Tag> },
    { title: '尝试', dataIndex: 'attempt_count', width: 60 },
    {
      title: '错误', dataIndex: 'error_detail', ellipsis: true,
      render: (value?: string | null, job?: RecentJob) => value || job?.error_class || '-',
    },
    { title: '结束时间', dataIndex: 'finished_ms', width: 170, render: (ms?: number | null) => formatMs(ms) },
  ];

  return <Card
    size="small"
    title="绑定版本运行图与轨迹"
    extra={<Space wrap size={6}>
      <Tag color="purple">实例绑定 v{detail.definition_version}</Tag>
      {versionId && <Typography.Text type="secondary" className="smw-compact-time">version_id=<MonoText value={versionId} /></Typography.Text>}
    </Space>}
  >
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Alert
        type={replayMode ? 'warning' : 'success'}
        showIcon
        message={replayMode ? '正在查看历史回放快照' : '实时详情视图'}
        description={replayMode
          ? '绿色为该历史帧的活动状态，橙色虚线为该帧最近转移；当前任务/计时器标记已隐藏。点击“回到实时”恢复实例当前快照。'
          : '绿色为当前活动状态，橙色虚线为最近一次转移；橙色虚线框表示当前等待的人工任务或计时器。图画布来自实例绑定的不可变定义版本，不是最新发布版本。'}
      />
      {(boundVersionError || error) && <Alert
        type="error" showIcon message="绑定版本定义加载失败" description={boundVersionError ?? error}
        action={boundVersionId ? <Button size="small" onClick={() => setReloadKey((key) => key + 1)}>重试</Button> : undefined}
      />}
      {loading && <Card size="small" loading />}
      {definition && <ProcessDesigner
        value={definition}
        onChange={() => undefined}
        readOnly
        height={540}
        activeStateIds={activeStates}
        recentTransitionIds={recentTransitionIds}
        waitingTaskIds={waitingIds}
      />}
      <Space wrap size={6}>
        <Tag color="green">活动叶子/容器</Tag>
        <Tag color="orange">最近转移</Tag>
        <Tag color="orange" bordered={false}>虚线框：当前等待任务/计时器</Tag>
        <Typography.Text type="secondary" className="smw-compact-time">
          活动 ID：{activeStates.join(', ') || '-'}
        </Typography.Text>
      </Space>

      <Descriptions size="small" column={3} bordered>
        <Descriptions.Item label="后端计算的当前可接受事件" span={3}>
          <Space wrap>{detail.accepted_events.length
            ? detail.accepted_events.map((event) => <Tag key={event}>{event}</Tag>)
            : <Typography.Text type="secondary">无</Typography.Text>}</Space>
        </Descriptions.Item>
      </Descriptions>

      <Card size="small" title="静态事件出口预览（纯前端、不发送事件）">
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          <Input
            allowClear
            value={eventPreview}
            placeholder="输入事件名，例如 approve；仅检查绑定版本的直接事件转移"
            onChange={(event) => setEventPreview(event.target.value)}
          />
          <Typography.Text type="secondary" className="smw-compact-time">
            不评估 guard、不展开复合/并行状态、不预测动作或变量变化；候选存在不代表后端当前一定接受。下方“发送事件”表单才会调用既有命令接口。
          </Typography.Text>
          {eventPreview.trim() && <Space direction="vertical" size={4} style={{ width: '100%' }}>
            {staticExits.length ? staticExits.map((exit) => <Space wrap key={exit.id} size={6}>
              <Tag color="cyan">{exit.id}</Tag>
              <Typography.Text>{exit.source} → {exit.target}</Typography.Text>
              {exit.name && <Typography.Text type="secondary">{exit.name}</Typography.Text>}
              <Tag color={exit.hasGuard ? 'warning' : 'default'}>{exit.hasGuard ? '有 guard，需后端求值' : '无显式 guard'}</Tag>
            </Space>) : <Typography.Text type="secondary">当前已加载活动快照中没有匹配的直接事件出口。</Typography.Text>}
          </Space>}
        </Space>
      </Card>

      <Card size="small" title={`等待计时器（${detail.timers?.length ?? 0}）`}>
        <Table
          rowKey="id" size="small" columns={timerColumns} dataSource={detail.timers ?? []}
          pagination={false} scroll={{ x: 850 }}
          locale={{ emptyText: '当前没有待触发、执行租约中或等待重试的计时器' }}
        />
      </Card>
      <Card size="small" title={`等待人工任务（${detail.waiting_tasks?.length ?? 0}）`}>
        <Table
          rowKey="id" size="small" columns={taskColumns} dataSource={detail.waiting_tasks ?? []}
          pagination={false} scroll={{ x: 850 }}
          locale={{ emptyText: '当前没有待处理或已签收任务' }}
        />
      </Card>
      <Card size="small" title="最近作业（最多 10 条）">
        <Table
          rowKey="id" size="small" columns={jobColumns} dataSource={detail.recent_jobs ?? []}
          pagination={false} scroll={{ x: 850 }}
          locale={{ emptyText: '暂无动作作业记录' }}
        />
      </Card>

      <Card size="small" title="转移历史与回放">
        <HistoryTrail
          appCode={appCode}
          instanceId={detail.id}
          currentRevision={detail.revision}
          refreshToken={historyRefreshToken}
          onReplayChange={onReplayChange}
          onLatestTransitionChange={onLatestTransitionChange}
        />
      </Card>
    </Space>
  </Card>;
}
