import { useCallback, useEffect, useMemo, useState } from 'react';
import { taskApi, createCommandId } from '../api/tasks';
import type { TaskReturnTarget } from '../api/tasks';
import { workflowApi } from '../api/workflow';
import type { InstanceDetail, RecentJob, WaitingTask } from '../api/types';
import PermButton from '../auth/PermButton';
import { PERM } from '../auth/permissions';
import { ProcessDesigner, type ProcessDefinition } from '../designer';
import HistoryTrail from './HistoryTrail';
import { findStaticEventExits, selectBoundVersionId, type ReplayFrame } from './historyReplay';
import { errorText, formatMs, MonoText } from './consoleShared';

import { Badge, Button, Hint, Input, Panel, Select, Spinner, Textarea, type Tone } from '@/components/ui/primitives';

import { Form } from '@/components/ui/form';
import { Modal, useToast } from '@/components/ui/overlay';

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

export default function InstanceRuntimePanel({ appCode, detail, historyRefreshToken = 0, onTaskChanged }: {
  appCode: string;
  detail: InstanceDetail;
  historyRefreshToken?: number;
  /** 发起人催办、管理员强制退回成功后通知父级刷新实例详情。 */
  onTaskChanged?: () => void;
}) {
  const toast = useToast();
  const [remindKey, setRemindKey] = useState<string>();
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [withdrawReason, setWithdrawReason] = useState('');
  const [withdrawing, setWithdrawing] = useState(false);
  const [returnTask, setReturnTask] = useState<WaitingTask>();
  const [returnTargets, setReturnTargets] = useState<TaskReturnTarget[]>([]);
  const [returnTo, setReturnTo] = useState<string>();
  const [returnReason, setReturnReason] = useState('');
  const [targetsLoading, setTargetsLoading] = useState(false);
  const [returning, setReturning] = useState(false);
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

  // 发起人催办：入口放在「我的单子」而不是收件箱——发起人本来就看不到别人的待办，
  // 但看得到自己的单子卡在谁手上。催办不改变办理权，服务端也只放行提醒。
  const remind = async (task: WaitingTask) => {
    setRemindKey(task.id);
    try {
      const result = await taskApi.operate(detail.id, task.id, 'remind', {
        app_code: appCode,
        command_id: createCommandId(),
      });
      const dispatched = (result as { detail?: { reminder?: { notification?: { dispatched?: boolean } } } })
        ?.detail?.reminder?.notification?.dispatched;
      if (dispatched) toast.success('催办已投递', `已通知「${task.name}」的当前办理人`);
      else if (dispatched === false) toast.info('催办已记录', '消息中心未返回投递结果，可在消息中心核对');
      else toast.success('催办已记录');
      onTaskChanged?.();
    } catch (cause) {
      toast.error('催办失败', errorText(cause));
    } finally {
      setRemindKey(undefined);
    }
  };

  const openReturn = async (task: WaitingTask) => {
    setReturnTask(task);
    setReturnTargets([]);
    setReturnTo(undefined);
    setReturnReason('');
    setTargetsLoading(true);
    try {
      const result = await taskApi.returnTargets(detail.id, task.id, appCode);
      const targets = result?.targets ?? [];
      setReturnTargets(targets);
      if (targets.length === 1) setReturnTo(targets[0].state_id);
      if (!targets.length) toast.info('本实例还没有可退回的人工环节');
    } catch (cause) {
      toast.error('读取可退回环节失败', errorText(cause));
    } finally {
      setTargetsLoading(false);
    }
  };

  const submitReturn = async () => {
    if (!returnTask || returning) return;
    if (!returnTo) {
      toast.info('请选择要退回到的环节');
      return;
    }
    const reason = returnReason.trim();
    if (!reason) {
      toast.info('强制退回必须填写原因');
      return;
    }
    setReturning(true);
    try {
      await taskApi.adminReturnTask(detail.id, returnTask.id, {
        app_code: appCode,
        command_id: createCommandId(),
        return_to: returnTo,
        reason,
      });
      toast.success('已强制退回', `「${returnTask.name}」已打回，流程重新流转`);
      setReturnTask(undefined);
      onTaskChanged?.();
    } catch (cause) {
      toast.error('强制退回失败', errorText(cause));
    } finally {
      setReturning(false);
    }
  };

  /**
   * 撤回：本人撤自己的单子。
   *
   * 能不能撤由 `detail.withdraw.allowed` 决定（后端同时核状态、身份、有没有人签过字），
   * 前端不重复判一遍——两处条件一旦漂移，就会出现「按钮能点、服务端拒绝」。
   */
  const submitWithdraw = async () => {
    if (withdrawing) return;
    setWithdrawing(true);
    try {
      const result = await workflowApi.withdrawInstance(detail.id, {
        app_code: appCode,
        command_id: createCommandId(),
        reason: withdrawReason.trim() || undefined,
      });
      const dispatched = result.notification?.dispatched;
      if (dispatched) toast.success('流程已撤回', '在途办理人已收到撤回通知');
      else toast.success('流程已撤回', '消息中心未返回投递结果，可在消息中心核对');
      setWithdrawOpen(false);
      setWithdrawReason('');
      onTaskChanged?.();
    } catch (cause) {
      toast.error('撤回失败', errorText(cause));
    } finally {
      setWithdrawing(false);
    }
  };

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
    {
      key: 'actions', title: '操作', width: 155, fixed: 'right',
      render: (_, row) => <div className="flex flex-row flex-wrap gap-2">
        <PermButton
          type="link" size="sm" perm={PERM.taskRemind}
          loading={remindKey === row.id} disabled={!!remindKey || returning}
          onClick={() => void remind(row)}
        >催办</PermButton>
        <PermButton
          type="link" size="sm" danger perm={PERM.taskAdminReturn}
          disabled={!!remindKey || returning}
          onClick={() => void openReturn(row)}
        >强制退回</PermButton>
      </div>,
    },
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
      {detail.withdraw?.is_initiator && (
        <Button
          size="sm"
          variant="secondary"
          disabled={!detail.withdraw.allowed}
          title={detail.withdraw.allowed ? '撤回后整单作废，在途办理人不再需要处理' : (detail.withdraw.blocked_reason ?? '')}
          onClick={() => { setWithdrawReason(''); setWithdrawOpen(true); }}
        >撤回流程</Button>
      )}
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

      <Modal
        open={!!returnTask}
        title={returnTask ? `强制退回：${returnTask.name}` : '强制退回'}
        onClose={() => { if (!returning) setReturnTask(undefined); }}
        dismissable={!returning}
        width="max-w-[680px]"
        footer={<>
          <Button variant="secondary" onClick={() => setReturnTask(undefined)} disabled={returning}>取消</Button>
          <Button variant="danger" loading={returning} onClick={() => void submitReturn()}>确认强制退回</Button>
        </>}
      >
        <Hint tone="warn" style={ { marginBottom: 16 } }>
          <p className="font-medium">管理员强制退回会跳过「谁在办」的校验，把当前任务记为已驳回</p>
          <p className="mt-0.5 text-[11.5px] leading-5">用于办理人长期不处理、离职或需要纠错的场景。流转历史会记录来源为管理员操作，原因必填。</p>
        </Hint>
        {targetsLoading && <Hint tone="info" style={ { marginBottom: 12 } }><p className="font-medium">正在读取可退回环节…</p></Hint>}
        <Form layout="vertical">
          <Form.Item label="退回到" required>
            <Select
              placeholder={targetsLoading ? '加载中…' : '请选择要退回到的环节'}
              disabled={returning || targetsLoading || !returnTargets.length}
              value={returnTo}
              onChange={(event) => setReturnTo(event.target.value)}
            >
              {returnTargets.map((target) => (
                <option key={target.state_id} value={target.state_id}>
                  {target.kind === 'initiator'
                    ? `退回发起人：${target.task_name}（${target.state_name}）`
                    : `${target.task_name}（${target.state_name}）· 上次办理 ${formatMs(target.handled_ms)}`}
                </option>
              ))}
            </Select>
          </Form.Item>
          <Form.Item label="退回原因" required>
            <Textarea
              rows={3} maxLength={500} disabled={returning}
              value={returnReason}
              onChange={(event) => setReturnReason(event.target.value)}
              placeholder="例如：办理人长期未处理，经与主管确认后退回重办"
            />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        open={withdrawOpen}
        title="撤回流程"
        onClose={() => { if (!withdrawing) setWithdrawOpen(false); }}
        dismissable={!withdrawing}
        width="max-w-[560px]"
        footer={<>
          <Button variant="secondary" onClick={() => setWithdrawOpen(false)} disabled={withdrawing}>取消</Button>
          <Button variant="danger" loading={withdrawing} onClick={() => void submitWithdraw()}>确认撤回</Button>
        </>}
      >
        <Hint tone="warn" style={ { marginBottom: 16 } }>
          <p className="font-medium">撤回会让这单整单作废，不能恢复</p>
          <p className="mt-0.5 text-[11.5px] leading-5">
            在途待办会从办理人的收件箱消失，并给他们发一条撤回通知。已经办过的环节记录保留在审批链里，
            需要重新提交请重新发起一单。
          </p>
        </Hint>
        <Form layout="vertical">
          <Form.Item label="撤回原因">
            <Textarea
              rows={3} maxLength={200} disabled={withdrawing}
              value={withdrawReason}
              onChange={(event) => setWithdrawReason(event.target.value)}
              placeholder="例如：休假日期填错，需要重新提交"
            />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  </Panel>;
}
