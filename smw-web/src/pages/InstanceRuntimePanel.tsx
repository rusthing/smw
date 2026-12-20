import { useCallback, useEffect, useMemo, useState } from 'react';
import { workflowApi } from '../api/workflow';
import type { InstanceDetail, RecentJob } from '../api/types';
import { ProcessDesigner, type ProcessDefinition } from '../designer';
import HistoryTrail from './HistoryTrail';
import { findStaticEventExits, selectBoundVersionId, type ReplayFrame } from './historyReplay';
import { errorText, formatMs, MonoText } from './consoleShared';

import { Badge, Button, Hint, Input, Panel, Spinner, type Tone } from '@/components/ui/primitives';

import { SpecTable, type SpecColumn } from '@/components/SpecTable';

const TIMER_STATUS: Record<number, { text: string; tone: Tone }> = {
  1: { text: '待触发', tone: 'neutral' },
  2: { text: '执行租约中', tone: 'info' },
  5: { text: '等待重试', tone: 'warn' },
};

const TASK_STATUS: Record<number, { text: string; tone: Tone }> = {
  1: { text: '待处理', tone: 'neutral' },
  2: { text: '已签收', tone: 'info' },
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

  const timerColumns: SpecColumn<NonNullable<InstanceDetail['timers']>[number]>[] = [
    { key: 'timerDefinition', title: '计时器定义', dataIndex: 'timer_definition_id', render: (id: string) => <MonoText value={id} /> },
    { key: 'state', title: '状态节点', dataIndex: 'state_id', render: (id?: string | null) => <MonoText value={id} /> },
    {
      key: 'status', title: '状态', dataIndex: 'status', width: 110,
      render: (status: number) => {
        const meta = TIMER_STATUS[status];
        return <Badge tone={meta?.tone ?? 'neutral'}>{meta?.text ?? `状态 ${status}`}</Badge>;
      },
    },
    { key: 'due', title: '到期时间', dataIndex: 'due_ms', width: 175, render: (ms: number) => formatMs(ms) },
    { key: 'attempt', title: '尝试 / 代次', width: 100, render: (_, row) => `${row.attempt_count} / ${row.generation_no}` },
    { key: 'lastError', title: '错误', dataIndex: 'last_error', ellipsis: true, render: (value?: string | null) => value || '-' },
  ];

  const taskColumns: SpecColumn<NonNullable<InstanceDetail['waiting_tasks']>[number]>[] = [
    {
      key: 'task', title: '任务', dataIndex: 'name',
      render: (name: string, row) => <div className="flex flex-col gap-0.5"><span>{name}</span><MonoText value={row.task_definition_id} /></div>,
    },
    { key: 'state', title: '状态节点', dataIndex: 'state_id', width: 155, render: (id: string) => <MonoText value={id} /> },
    {
      key: 'status', title: '状态', dataIndex: 'status', width: 95,
      render: (status: number) => <Badge tone={TASK_STATUS[status]?.tone ?? 'neutral'}>{TASK_STATUS[status]?.text ?? `状态 ${status}`}</Badge>,
    },
    { key: 'roundNo', title: '轮次', dataIndex: 'round_no', width: 65 },
    { key: 'assignee', title: '处理人', dataIndex: 'assignee_id', width: 170, render: (id?: string | null) => <MonoText value={id} /> },
    { key: 'due', title: '截止', dataIndex: 'due_ms', width: 170, render: (ms?: number | null) => formatMs(ms) },
  ];

  const jobColumns: SpecColumn<RecentJob>[] = [
    { key: 'id', title: '作业 ID', dataIndex: 'id', width: 175, render: (id: string) => <MonoText value={id} /> },
    {
      key: 'action', title: '动作 / Handler', width: 200,
      render: (_, job) => <div className="flex flex-col gap-0.5">
        <span className="break-all">{job.action_id || '-'}</span>
        <span className="text-muted break-all"><MonoText value={job.handler_code || '-'} /></span>
      </div>,
    },
    { key: 'status', title: '状态', dataIndex: 'status', width: 105, render: (status: number) => <Badge tone="neutral">{JOB_STATUS[status] ?? `状态 ${status}`}</Badge> },
    { key: 'attempt', title: '尝试', dataIndex: 'attempt_count', width: 60 },
    {
      key: 'error', title: '错误', dataIndex: 'error_detail', ellipsis: true,
      render: (value?: string | null, job?: RecentJob) => value || job?.error_class || '-',
    },
    { key: 'finished', title: '结束时间', dataIndex: 'finished_ms', width: 170, render: (ms?: number | null) => formatMs(ms) },
  ];

  return <Panel
    title="绑定版本运行图与轨迹"
    actions={<div className="flex flex-row flex-wrap items-center gap-1.5">
      <Badge tone="violet">{`实例绑定 v${detail.definition_version}`}</Badge>
      {versionId && <span className="text-muted text-[11.5px]">version_id=<MonoText value={versionId} /></span>}
    </div>}
  >
    <div className="flex flex-col gap-3" style={{ width: '100%' }}>
      <Hint tone={replayMode ? 'warn' : 'success'}>
        <p className="font-medium">{replayMode ? '正在查看历史回放快照' : '实时详情视图'}</p>
        <p className="mt-0.5 text-[11.5px] leading-5">
          {replayMode
            ? '绿色为该历史帧的活动状态，橙色虚线为该帧最近转移；当前任务/计时器标记已隐藏。点击“回到实时”恢复实例当前快照。'
            : '绿色为当前活动状态，橙色虚线为最近一次转移；橙色虚线框表示当前等待的人工任务或计时器。图画布来自实例绑定的不可变定义版本，不是最新发布版本。'}
        </p>
      </Hint>
      {(boundVersionError || error) && <Hint tone="danger">
        <div className="flex flex-row flex-wrap items-start justify-between gap-2">
          <div>
            <p className="font-medium">绑定版本定义加载失败</p>
            <p className="mt-0.5 text-[11.5px] leading-5">{boundVersionError ?? error}</p>
          </div>
          {boundVersionId && <Button size="sm" variant="secondary" onClick={() => setReloadKey((key) => key + 1)}>重试</Button>}
        </div>
      </Hint>}
      {loading && <Spinner label="加载绑定版本定义" />}
      {definition && <ProcessDesigner
        value={definition}
        onChange={() => undefined}
        readOnly
        height={540}
        activeStateIds={activeStates}
        recentTransitionIds={recentTransitionIds}
        waitingTaskIds={waitingIds}
      />}
      <div className="flex flex-row flex-wrap items-center gap-1.5">
        <Badge tone="success">活动叶子/容器</Badge>
        <Badge tone="warn">最近转移</Badge>
        <Badge tone="warn">虚线框：当前等待任务/计时器</Badge>
        <span className="text-muted text-[11.5px]">
          活动 ID：{activeStates.join(', ') || '-'}
        </span>
      </div>

      <div className="rounded-lg border border-line bg-sunken px-3 py-2">
        <p className="text-[11.5px] text-muted">后端计算的当前可接受事件</p>
        <div className="mt-1 flex flex-row flex-wrap items-center gap-1.5">
          {detail.accepted_events.length
            ? detail.accepted_events.map((event) => <Badge key={event} tone="neutral" mono>{event}</Badge>)
            : <span className="text-muted">无</span>}
        </div>
      </div>

      <Panel title="静态事件出口预览（纯前端、不发送事件）">
        <div className="flex flex-col gap-2" style={{ width: '100%' }}>
          <Input
            value={eventPreview}
            placeholder="输入事件名，例如 approve；仅检查绑定版本的直接事件转移"
            onChange={(event) => setEventPreview(event.target.value)}
          />
          <span className="text-muted text-[11.5px] leading-5">
            不评估 guard、不展开复合/并行状态、不预测动作或变量变化；候选存在不代表后端当前一定接受。下方“发送事件”表单才会调用既有命令接口。
          </span>
          {eventPreview.trim() && <div className="flex flex-col gap-1" style={{ width: '100%' }}>
            {staticExits.length ? staticExits.map((exit) => <div className="flex flex-row flex-wrap items-center gap-1.5" key={exit.id}>
              <Badge tone="info" mono>{exit.id}</Badge>
              <span>{exit.source} → {exit.target}</span>
              {exit.name && <span className="text-muted">{exit.name}</span>}
              <Badge tone={exit.hasGuard ? 'warn' : 'neutral'}>{exit.hasGuard ? '有 guard，需后端求值' : '无显式 guard'}</Badge>
            </div>) : <span className="text-muted">当前已加载活动快照中没有匹配的直接事件出口。</span>}
          </div>}
        </div>
      </Panel>

      <Panel title={`等待计时器（${detail.timers?.length ?? 0}）`}>
        <SpecTable
          pageKey="smw-instance-timers"
          rowKey="id" columns={timerColumns} dataSource={detail.timers ?? []}
          pagination={false} minWidth={850}
          locale={{ emptyText: '当前没有待触发、执行租约中或等待重试的计时器' }}
        />
      </Panel>
      <Panel title={`等待人工任务（${detail.waiting_tasks?.length ?? 0}）`}>
        <SpecTable
          pageKey="smw-instance-tasks"
          rowKey="id" columns={taskColumns} dataSource={detail.waiting_tasks ?? []}
          pagination={false} minWidth={850}
          locale={{ emptyText: '当前没有待处理或已签收任务' }}
        />
      </Panel>
      <Panel title="最近作业（最多 10 条）">
        <SpecTable
          pageKey="smw-instance-jobs"
          rowKey="id" columns={jobColumns} dataSource={detail.recent_jobs ?? []}
          pagination={false} minWidth={850}
          locale={{ emptyText: '暂无动作作业记录' }}
        />
      </Panel>

      <Panel title="转移历史与回放">
        <HistoryTrail
          appCode={appCode}
          instanceId={detail.id}
          currentRevision={detail.revision}
          refreshToken={historyRefreshToken}
          onReplayChange={onReplayChange}
          onLatestTransitionChange={onLatestTransitionChange}
        />
      </Panel>
    </div>
  </Panel>;
}
