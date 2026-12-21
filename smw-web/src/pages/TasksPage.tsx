import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlarmClock, Check, ClipboardCheck, Clock, Send, Shuffle, Undo2, UserMinus, UserPlus,
} from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { SmwApiError } from '../api/client';
import { createCommandId, taskApi } from '../api/tasks';
import type { TaskOperation, TaskReturnTarget, TaskStatusFilter } from '../api/tasks';
import type {
  ApprovalChain, TaskAudit, TaskDetail, TaskSubject, TaskSummary,
} from '../api/types';
import PermButton from '../auth/PermButton';
import { PERM } from '../auth/permissions';
import {
  SpecTable, specColumnFilterParams, type SpecColumn,
} from '../components/SpecTable';
import type { ColumnFilterValues } from '../components/crud/column-filter';
import type { PageQuery } from '../lib/api-types';
import { useLiveQuery } from '../components/query/useLiveQuery';
import SchemaForm from '../components/form/SchemaForm';
import DelegateRulesPanel from './DelegateRulesPanel';
import { chainEntries } from './approvalChainModel';
import {
  applyFormPrefill, compactForm, initialFormValue, isFormSchema, parseViolations, toErrorMap, validateForm,
} from '../lib/form-schema';
import type { FormSchemaNode } from '../lib/form-schema';
import { readAppCode, rememberAppCode } from './consoleShared';

import { Badge, Button, Hint, Input, Panel, Select, Textarea } from "@/components/ui/primitives";

import { Description, DescriptionList } from "@/components/ui/description-list";

import { Form, useForm } from "@/components/ui/form";

import { Drawer, Modal, useConfirm, useToast } from "@/components/ui/overlay";

import { OptionButtons } from "@/components/ui/OptionButtons";

import { Timeline } from "@/components/ui/timeline";

import { Spinner } from "@/components/ui/primitives";

const APP_CODE_KEY = 'smw.tasks.appCode';
const PAGE_SIZE = 20;

const TASK_STATUS: Record<number, { text: string; color: string }> = {
  1: { text: '待签收', color: 'gold' },
  2: { text: '已签收', color: 'processing' },
  3: { text: '已通过', color: 'success' },
  4: { text: '已驳回', color: 'error' },
  5: { text: '已取消', color: 'default' },
};

const SUBJECT_STATUS: Record<number, { text: string; color: string }> = {
  1: { text: '待响应', color: 'gold' },
  2: { text: '已签收', color: 'processing' },
  3: { text: '已响应', color: 'success' },
  4: { text: '已减签', color: 'default' },
  5: { text: '已替换', color: 'default' },
};

const AUDIT_LABELS: Record<string, string> = {
  CLAIM: '签收',
  UNCLAIM: '取消签收',
  COMPLETE: '办理',
  TRANSFER: '转办',
  DELEGATE: '委派',
  ADD_SIGN: '加签',
  REMOVE_SIGN: '减签',
  REMIND: '催办',
  RETURN: '退回',
  REASSIGN: '管理员改派',
};

const OPERATION_LABELS: Record<string, string> = {
  transfer: '转办',
  delegate: '委派',
  'add-sign': '加签',
  'remove-sign': '减签',
};

interface QueryValues {
  app_code: string;
  process_key?: string;
  business_key?: string;
}

interface CompleteValues {
  vote: 'approve' | 'reject';
  comment?: string;
  form_data?: string;
}

interface OperationValues {
  targets?: string;
  reason?: string;
}

interface LoadOverrides {
  status?: TaskStatusFilter;
}

type TaskLike = TaskSummary | TaskDetail['task'];

function errorText(cause: unknown): string {
  return cause instanceof SmwApiError
    ? `${cause.code}: ${cause.message}`
    : cause instanceof Error ? cause.message : String(cause);
}

function formatMs(ms?: number): string {
  return ms ? new Date(ms).toLocaleString() : '-';
}

interface ReminderNotification {
  dispatched?: boolean;
  reason?: string;
  subject?: string;
}

/// 催办命令的投递结果挂在 `detail.reminder.notification` 上（由服务端在事务提交后回填）。
function reminderNotification(result: unknown): ReminderNotification | undefined {
  const notification = (result as { detail?: { reminder?: { notification?: unknown } } })
    ?.detail?.reminder?.notification;
  return notification && typeof notification === 'object'
    ? notification as ReminderNotification
    : undefined;
}

function taskName(task: TaskLike): string {
  return task.task_name ?? ('name' in task ? task.name : undefined) ?? task.task_definition_id;
}

function taskMode(task: TaskLike): string {
  return task.task_mode ?? ('mode' in task ? task.mode : undefined) ?? '-';
}

function resultText(result?: number | string | null): string {
  if (result === 1 || result === 'approve') return '通过';
  if (result === 2 || result === 'reject') return '驳回';
  return '-';
}

interface PendingCommand {
  fingerprint: string;
  commandId: string;
  expectedRevision: number;
}

/** 同一任务同一操作及请求内容复用 command_id；成功后清除，失败重试仍使用原命令。 */
function useTaskCommands() {
  const commands = useRef(new Map<string, PendingCommand>());
  return {
    begin(key: string, fingerprint: string, expectedRevision: number): PendingCommand {
      const existing = commands.current.get(key);
      if (existing?.fingerprint === fingerprint && existing.expectedRevision === expectedRevision) return existing;
      const pending = { fingerprint, commandId: createCommandId(), expectedRevision };
      commands.current.set(key, pending);
      return pending;
    },
    finish(key: string) {
      commands.current.delete(key);
    },
  };
}

export default function TasksPage() {
  const toast = useToast();
  const confirm = useConfirm();
  const [queryForm] = useForm<QueryValues>();
  const [completeForm] = useForm<CompleteValues>();
  const [operationForm] = useForm<OperationValues>();
  const [appCode, setAppCode] = useState(() => readAppCode(APP_CODE_KEY));
  const [status, setStatus] = useState<TaskStatusFilter>('candidate');
  // 表头列筛选：流程标识 / 业务键 / 状态都从筛选控件搬到表头漏斗
  const [columnFilters, setColumnFilters] = useState<ColumnFilterValues>({});
  const [columnParams, setColumnParams] = useState<PageQuery>({});
  const [offset, setOffset] = useState(0);
  const [rows, setRows] = useState<TaskSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [detail, setDetail] = useState<TaskDetail>();
  const [detailLoading, setDetailLoading] = useState(false);
  const [chain, setChain] = useState<ApprovalChain>();
  const [chainLoading, setChainLoading] = useState(false);
  const [activeTask, setActiveTask] = useState<TaskLike>();
  const [drawerTask, setDrawerTask] = useState<TaskLike>();
  const [completeOpen, setCompleteOpen] = useState(false);
  const [completeSchema, setCompleteSchema] = useState<FormSchemaNode | undefined>(undefined);
  const [completeValue, setCompleteValue] = useState<Record<string, unknown>>({});
  const [completeErrors, setCompleteErrors] = useState<Record<string, string>>({});
  const [completeLoading, setCompleteLoading] = useState(false);
  const [returnOpen, setReturnOpen] = useState(false);
  const [returnLoading, setReturnLoading] = useState(false);
  const [returnTargets, setReturnTargets] = useState<TaskReturnTarget[]>([]);
  const [returnTo, setReturnTo] = useState<string>();
  const [returnReason, setReturnReason] = useState('');
  const [operation, setOperation] = useState<'transfer' | 'delegate' | 'add-sign'>('transfer');
  const [operationOpen, setOperationOpen] = useState(false);
  const [delegateOpen, setDelegateOpen] = useState(false);
  const [busyKey, setBusyKey] = useState<string>();
  const busyRef = useRef(false);
  const commandStore = useTaskCommands();
  const detailRequest = useRef(0);
  const chainRequest = useRef(0);

  /**
   * 审批链是辅助信息：拉失败只提示一句，不能挡住签收/办理。
   * 用独立请求序号，避免连点两条任务时旧响应盖住新单的链条。
   */
  const loadChain = useCallback(async (instanceId: string, appCodeValue: string) => {
    const requestId = ++chainRequest.current;
    setChainLoading(true);
    try {
      const next = await taskApi.approvalChain(appCodeValue, instanceId);
      if (requestId === chainRequest.current) setChain(next);
    } catch (cause) {
      if (requestId === chainRequest.current) {
        setChain(undefined);
        toast.info(`审批链读取失败：${errorText(cause)}`);
      }
    } finally {
      if (requestId === chainRequest.current) setChainLoading(false);
    }
  }, [toast]);

  const listRequest = useRef(0);

  const load = useCallback(async (nextOffset = 0, overrides: LoadOverrides = {}) => {
    const values = queryForm.getFieldsValue();
    const targetApp = (values.app_code ?? appCode).trim();
    if (!targetApp) {
      toast.info('请输入应用域');
      return;
    }
    const nextStatus = overrides.status ?? status;
    setAppCode(targetApp);
    setStatus(nextStatus);
    const requestId = ++listRequest.current;
    setLoading(true);
    setError(undefined);
    try {
      const page = await taskApi.page({
        ...columnParams,
        app_code: targetApp,
        status: nextStatus,
        _page: Math.floor(nextOffset / PAGE_SIZE) + 1,
        _size: PAGE_SIZE,
      });
      if (requestId === listRequest.current) {
        rememberAppCode(APP_CODE_KEY, targetApp);
        setRows(page.items);
        setOffset(page.offset);
      }
    } catch (cause) {
      if (requestId === listRequest.current) setError(errorText(cause));
    } finally {
      if (requestId === listRequest.current) setLoading(false);
    }
  }, [appCode, columnParams, status]);

  useEffect(() => { void load(0); }, []); // 首次加载；后续由查询和分页触发。

  /**
   * 从桌面待办点进来的深链：`?app=<应用域>&task=<任务 ID>`。
   *
   * 只认第一次：用户进来之后在页内切应用 / 翻页，不该被地址栏的旧参数拽回去。
   * 指定了任务就直接开详情抽屉，不用等列表命中——列表还按待签收过滤，已签收的
   * 任务本来就不会出现在里面。
   */
  const deepLinkDone = useRef(false);
  const [searchParams] = useSearchParams();
  useEffect(() => {
    if (deepLinkDone.current) return;
    deepLinkDone.current = true;
    const targetApp = searchParams.get('app')?.trim();
    const taskId = searchParams.get('task')?.trim();
    if (!targetApp) return;
    queryForm.setFieldsValue({ app_code: targetApp });
    rememberAppCode(APP_CODE_KEY, targetApp);
    void load(0, { status: 'all' });
    if (!taskId) return;
    const requestId = ++detailRequest.current;
    setDetail(undefined);
    setChain(undefined);
    setDetailLoading(true);
    void taskApi.detail(targetApp, taskId)
      .then((next) => {
        if (requestId !== detailRequest.current) return;
        setDrawerTask(next.task);
        setDetail(next);
        void loadChain(next.task.instance_id, targetApp);
      })
      .catch((cause) => {
        if (requestId === detailRequest.current) toast.error(errorText(cause));
      })
      .finally(() => {
        if (requestId === detailRequest.current) setDetailLoading(false);
      });
  }, []); // 深链只在挂载时消费一次

  const refreshAfterCommand = useCallback(async (taskId: string) => {
    if (detail?.task.id === taskId) {
      void loadChain(detail.task.instance_id, appCode);
      try {
        setDetail(await taskApi.detail(appCode, taskId));
      } catch (cause) {
        toast.info(`命令已提交，但详情刷新失败：${errorText(cause)}`);
      }
    }
    await load(offset);
  }, [appCode, detail?.task.id, detail?.task.instance_id, load, loadChain, offset]);

  const runOperation = async (
    task: TaskLike,
    op: TaskOperation,
    body: {
      target_subjects?: string[];
      reason?: string;
      vote?: 'approve' | 'reject';
      comment?: string;
      form_data?: unknown;
      return_to?: string;
    },
    successText: string,
    onError?: (cause: unknown) => void,
  ) => {
    if (busyRef.current) return false;
    const operationKey = `${task.id}:${op}`;
    const latestRevision = detail?.task.id === task.id ? detail.task.revision : task.revision;
    const pending = commandStore.begin(operationKey, JSON.stringify(body), latestRevision);
    busyRef.current = true;
    setBusyKey(operationKey);
    try {
      const input = {
        app_code: appCode,
        command_id: pending.commandId,
        expected_revision: pending.expectedRevision,
        ...body,
      };
      if (op === 'complete') {
        await taskApi.complete(task.instance_id, task.id, {
          ...input,
          vote: body.vote ?? 'approve',
        });
      } else if (op === 'return') {
        await taskApi.returnTask(task.instance_id, task.id, {
          app_code: input.app_code,
          command_id: input.command_id,
          expected_revision: input.expected_revision,
          return_to: body.return_to ?? '',
          reason: body.reason ?? '',
        });
      } else {
        const result = await taskApi.operate(task.instance_id, task.id, op, input);
        if (op === 'remind') {
          // 催办有两种结果：消息中心收到了，或只落了催办记录（通知未启用/投递失败）。
          // 都算成功，但让操作人知道对方到底有没有收到。
          const notification = reminderNotification(result);
          successText = notification?.dispatched
            ? '催办已通知到消息中心'
            : `催办已记录，但通知未送达：${notification?.reason ?? '通知未启用'}`;
        }
      }
      commandStore.finish(operationKey);
      toast.success(successText);
      if (op === 'complete') setCompleteOpen(false);
      if (op === 'return') setReturnOpen(false);
      await refreshAfterCommand(task.id);
      return true;
    } catch (cause) {
      if (onError) onError(cause);
      else toast.error(errorText(cause));
      return false;
    } finally {
      busyRef.current = false;
      setBusyKey(undefined);
    }
  };

  const openDetail = async (task: TaskSummary) => {
    const requestId = ++detailRequest.current;
    setDrawerTask(task);
    setDetail(undefined);
    setChain(undefined);
    setDetailLoading(true);
    void loadChain(task.instance_id, appCode);
    try {
      const next = await taskApi.detail(appCode, task.id);
      if (requestId === detailRequest.current) setDetail(next);
    } catch (cause) {
      if (requestId === detailRequest.current) toast.error(errorText(cause));
    } finally {
      if (requestId === detailRequest.current) setDetailLoading(false);
    }
  };

  const closeDetail = () => {
    detailRequest.current += 1;
    chainRequest.current += 1;
    setChain(undefined);
    setChainLoading(false);
    setDetail(undefined);
    setDrawerTask(undefined);
    setDetailLoading(false);
  };

  const openComplete = async (task: TaskLike) => {
    setActiveTask(task);
    completeForm.setFieldsValue({ vote: 'approve', comment: undefined, form_data: undefined });
    setCompleteSchema(undefined);
    setCompleteValue({});
    setCompleteErrors({});
    setCompleteOpen(true);
    setCompleteLoading(true);
    try {
      const current = detail?.task.id === task.id
        ? detail
        : await taskApi.detail(appCode, task.id);
      const schema = isFormSchema(current.task.form_schema) ? current.task.form_schema : undefined;
      setCompleteSchema(schema);
      // 申请人环节被退回后重填：后端随详情带回上一版整表，按当前 schema 铺回
      // 初值（见 task_detail 的 prefill）。审批环节没有预填，仍是空白表单。
      setCompleteValue(
        current.task.prefill !== undefined && current.task.prefill !== null
          ? applyFormPrefill(schema, current.task.prefill)
          : initialFormValue(schema),
      );
    } catch (cause) {
      toast.info(`未能读取办理表单，可改用 JSON 模式填写：${errorText(cause)}`);
    } finally {
      setCompleteLoading(false);
    }
  };

  // 表单单据里叫 decision 的字段就是流程结论，叫 opinion 的就是审批意见：
  // 让填单人只面对一套表单，而不是“表单里填同意、外面再选一次通过”。
  const formDecision = completeSchema?.properties?.decision
    ? completeValue.decision
    : undefined;
  const decisionFromForm = formDecision === 'approve' || formDecision === 'reject'
    ? formDecision
    : undefined;
  const opinionInForm = !!completeSchema?.properties?.opinion;

  const submitComplete = async () => {
    if (!activeTask || busyRef.current) return;
    let values: CompleteValues;
    try {
      values = await completeForm.validateFields();
    } catch {
      return;
    }
    let formData: unknown;
    if (completeSchema) {
      const violations = validateForm(completeSchema, completeValue);
      if (violations.length) {
        setCompleteErrors(toErrorMap(violations));
        toast.error(`有 ${violations.length} 处未填写或格式不正确`);
        return;
      }
      setCompleteErrors({});
      formData = compactForm(completeSchema, completeValue);
    } else if (values.form_data?.trim()) {
      try {
        formData = JSON.parse(values.form_data) as unknown;
      } catch {
        toast.error('表单数据必须是合法 JSON');
        return;
      }
      if (!formData || typeof formData !== 'object' || Array.isArray(formData)) {
        toast.error('表单数据必须是 JSON 对象');
        return;
      }
    }
    const vote = decisionFromForm ?? values.vote;
    const comment = (opinionInForm
      ? String(completeValue.opinion ?? '')
      : values.comment ?? '').trim() || undefined;
    const onError = (cause: unknown) => {
      if (cause instanceof SmwApiError && cause.code === 'SMW_FORM_INVALID') {
        const violations = parseViolations(cause.message);
        const fields = toErrorMap(violations);
        setCompleteErrors(fields);
        const formLevel = violations.filter((item) => !item.path).map((item) => item.message);
        toast.error(
          Object.keys(fields).length
            ? '表单校验未通过，请按提示修改'
            : `表单校验未通过：${formLevel.join('；') || cause.message}`,
        );
        return;
      }
      toast.error(errorText(cause));
    };
    const submit = () => runOperation(activeTask, 'complete', {
      vote,
      comment,
      form_data: formData,
    }, vote === 'reject' ? '已驳回' : '已通过', onError);

    if (vote === 'reject') {
      void confirm({
        title: '确认驳回该任务？',
        description: '驳回将记录本次审批意见，并可能结束当前流程任务。',
        confirmText: '确认驳回',
        cancelText: '再想想',
        tone: 'danger',
        onConfirm: async () => {
          const ok = await submit();
          if (!ok) throw new Error('驳回未完成，请重试');
        },
      });
      return;
    }
    await submit();
  };

  // 退回不是「办理」的另一个结论：它不改结论，而是把流程打回到某个已流转过的人工环节，
  // 所以单独一个弹窗，只选目标环节 + 必填原因，表单数据不参与。
  const openReturn = async (task: TaskLike) => {
    setActiveTask(task);
    setReturnOpen(true);
    setReturnTargets([]);
    setReturnTo(undefined);
    setReturnReason('');
    setReturnLoading(true);
    try {
      const result = await taskApi.returnTargets(task.instance_id, task.id, appCode);
      const targets = result?.targets ?? [];
      setReturnTargets(targets);
      if (targets.length === 1) setReturnTo(targets[0].state_id);
      if (!targets.length) {
        toast.info('本实例还没有可退回的人工环节：只能退回到已经办理过的环节');
      }
    } catch (cause) {
      toast.error(errorText(cause));
    } finally {
      setReturnLoading(false);
    }
  };

  const submitReturn = async () => {
    if (!activeTask || busyRef.current) return;
    if (!returnTo) {
      toast.info('请选择要退回到的环节');
      return;
    }
    const reason = returnReason.trim();
    if (!reason) {
      toast.info('退回必须填写原因');
      return;
    }
    await runOperation(activeTask, 'return', { return_to: returnTo, reason }, '已退回');
  };

  const openTargets = (task: TaskLike, op: 'transfer' | 'delegate' | 'add-sign') => {
    setActiveTask(task);
    setOperation(op);
    operationForm.resetFields();
    setOperationOpen(true);
  };

  const submitTargets = async () => {
    if (!activeTask || busyRef.current) return;
    let values: OperationValues;
    try {
      values = await operationForm.validateFields();
    } catch {
      return;
    }
    const targets = parseSubjects(values.targets);
    if (!targets.length) {
      toast.info('请至少输入一个有效主体');
      return;
    }
    const invalid = targets.find((target) => !/^(user|role|org|delegation|provider):\S+$/.test(target));
    if (invalid) {
      toast.info(`主体“${invalid}”格式不正确，应为 kind:id，例如 user:50`);
      return;
    }
    const ok = await runOperation(activeTask, operation, {
      target_subjects: targets,
      reason: values.reason?.trim() || undefined,
    }, `${OPERATION_LABELS[operation]}成功`);
    if (ok) setOperationOpen(false);
  };

  const removeSubject = (task: TaskLike, subject: TaskSubject) => {
    void confirm({
      title: `确认减签 ${subject.subject}？`,
      description: '仅可移除当前轮次中尚未响应的候选主体。',
      confirmText: '确认减签',
      tone: 'danger',
      onConfirm: async () => {
        const ok = await runOperation(task, 'remove-sign', {
          target_subjects: [subject.subject],
          reason: '审批详情中减签',
        }, '减签成功');
        if (!ok) throw new Error('减签未完成，请重试');
      },
    });
  };

  // 条件即时生效：值变动 350ms 后自动查询，回车立即查询
  const liveQuery = useLiveQuery(() => query());

  const query = () => {
    void load(0);
  };

  const currentTask = detail?.task ?? drawerTask;
  const hasPrevious = offset > 0;

  const columns: SpecColumn<TaskSummary>[] = [
    {
      key: 'task',
      title: '任务',
      dataIndex: 'task_name',
      width: 180,
      // 列名是 `task_name`，按 `name` 发后端不会认
      filter: { field: 'task_name', type: 'text', placeholder: '任务名' },
      render: (_, task) => <div className="flex flex-col gap-2">
        <a onClick={() => void openDetail(task)} className="text-accent hover:underline">{taskName(task)}</a>
        <span className="text-muted smw-task-id">#{task.id} · 第 {task.round_no} 轮</span>
      </div>,
    },
    {
      key: 'process',
      title: '流程',
      dataIndex: 'process_key',
      width: 150,
      filter: { field: 'process_key', type: 'text', exact: true, placeholder: '流程标识' },
      render: (value: string) => value,
    },
    {
      key: 'status',
      title: '状态',
      dataIndex: 'status',
      width: 110,
      // 列名是 `task_status`
      filter: {
        field: 'task_status', type: 'number', required: true,
        options: Object.entries(TASK_STATUS).map(([value, meta]) => ({ value, label: meta.text })),
      },
      render: (status: number) => <Badge tone="neutral">{TASK_STATUS[status]?.text ?? status}</Badge>,
    },
    {
      key: 'businessKey', title: '业务键', dataIndex: 'business_key', ellipsis: true,
      filter: { field: 'business_key', type: 'text', exact: true, placeholder: '业务键' },
      render: (value?: string) => value || '-',
    },
    {
      key: 'mode', title: '办理模式', dataIndex: 'task_mode', width: 100,
      filter: { field: 'task_mode', type: 'number', required: true },
      render: (value: string) => value || '-',
    },
    {
      key: 'assignee', title: '签收人', dataIndex: 'assignee_id', width: 110,
      filter: { field: 'assignee_id', type: 'id', placeholder: '签收人 ID' },
      render: (value?: string) => value || '-',
    },
    {
      key: 'due',
      title: '到期时间',
      dataIndex: 'due_ms',
      width: 175,
      filter: { field: 'due_ms', type: 'datetime', precision: 'datetime' },
      render: (value?: number) => {
        const overdue = !!value && value < Date.now();
        return <span>
          {overdue && <Clock className="size-3.5" aria-hidden />} {formatMs(value)}
        </span>;
      },
    },
    { title: '操作', key: 'actions', width: 330, fixed: 'right', render: (_, task) => {
      const ended = ![1, 2].includes(task.status);
      const busy = (op: TaskOperation) => busyKey === `${task.id}:${op}`;
      const commandDisabled = !!busyKey;
      return <div className="flex flex-row flex-wrap gap-2">
        {task.status === 1 && <PermButton
          type="primary" size="sm" icon={<Check className="size-3.5" aria-hidden />} perm={PERM.taskClaim}
          loading={busy('claim')} disabled={commandDisabled}
          onClick={() => void runOperation(task, 'claim', {}, '签收成功')}
        >签收</PermButton>}
        {!ended && <PermButton
          type={task.status === 2 ? 'primary' : 'default'} size="sm" perm={PERM.taskComplete}
          icon={<ClipboardCheck className="size-3.5" aria-hidden />} disabled={commandDisabled}
          onClick={() => { void openComplete(task); }}
        >办理</PermButton>}
        {!ended && <PermButton
          size="sm" perm={PERM.taskReturn} icon={<Undo2 className="size-3.5" aria-hidden />} disabled={commandDisabled}
          onClick={() => { void openReturn(task); }}
        >退回</PermButton>}
        {task.status === 2 && <PermButton
          size="sm" perm={PERM.taskUnclaim} loading={busy('unclaim')} disabled={commandDisabled}
          onClick={() => void runOperation(task, 'unclaim', {}, '已取消签收')}
        >取消签收</PermButton>}
        {!ended && <PermButton size="sm" perm={PERM.taskTransfer} icon={<Shuffle className="size-3.5" aria-hidden />} disabled={commandDisabled} onClick={() => openTargets(task, 'transfer')}>转办</PermButton>}
        {!ended && <PermButton size="sm" perm={PERM.taskDelegate} icon={<Send className="size-3.5" aria-hidden />} disabled={commandDisabled} onClick={() => openTargets(task, 'delegate')}>委派</PermButton>}
        {!ended && <PermButton size="sm" perm={PERM.taskAddSign} icon={<UserPlus className="size-3.5" aria-hidden />} disabled={commandDisabled} onClick={() => openTargets(task, 'add-sign')}>加签</PermButton>}
        {!ended && <PermButton
          size="sm" perm={PERM.taskRemind} icon={<AlarmClock className="size-3.5" aria-hidden />} loading={busy('remind')} disabled={commandDisabled}
          onClick={() => void runOperation(task, 'remind', {}, '催办已记录')}
        >催办</PermButton>}
        <Button variant="ghost" size="sm" onClick={() => void openDetail(task)} className="text-accent">审批记录</Button>
      </div>;
    } },
  ];

  // 列筛选变化即回第一页重查；参数现算，避免把 columns 放进 effect 依赖
  const onColumnFiltersChange = (next: ColumnFilterValues) => {
    setColumnFilters(next);
    setColumnParams(specColumnFilterParams(columns, next));
    void load(0);
  };

  return (
    <div className="flex flex-col gap-2" style={ { width: '100%' } }>
      <Panel>
        <Form form={queryForm} layout="inline" initialValues={{ app_code: appCode }} onFinish={liveQuery.flush} onValuesChange={liveQuery.schedule}>
          <Form.Item name="app_code" label="应用域" rules={[{ required: true, message: '请输入应用域' }]}>
            <Input placeholder="demo"/>
          </Form.Item>
        </Form>
        <div className="smw-task-filter">
          <span className="text-muted">任务范围</span>
          <OptionButtons<TaskStatusFilter>
            ariaLabel="任务范围"
            value={status}
            onChange={(value) => void load(0, { status: value })}
            options={[
              { value: 'candidate', label: '待签收' },
              { value: 'claimed', label: '我已签收' },
              { value: 'all', label: '全部待办' },
            ]}
          />
          <span className="text-muted">切换后立即按当前流程与业务键筛选</span>
        </div>
      </Panel>

      {error && <Hint tone="danger"><p className="font-medium">待办查询失败</p><p className="mt-0.5 text-[11.5px] leading-5">{error}</p><Button size="sm" onClick={() => void load(offset)}>重试</Button></Hint>}

      <Panel title="人工任务" actions={<div className="flex flex-row flex-wrap items-center gap-2">
          <span className="text-muted">第 {Math.floor(offset / PAGE_SIZE) + 1} 页，每页 {PAGE_SIZE} 条</span>
          <PermButton perm={PERM.delegatePage} onClick={() => setDelegateOpen(true)}>我的委托</PermButton>
        </div>}>
        <SpecTable<TaskSummary>
          pageKey="smw-tasks"
          columnFilters={columnFilters}
          onColumnFiltersChange={onColumnFiltersChange}
          rowKey="id"
          columns={columns}
          dataSource={rows}
          loading={loading}
          minWidth={1260}
          onReload={() => void load(offset)}
          locale={{ emptyText: error ? '查询失败，请重试' : '当前条件下暂无待办任务' }}
          pagination={false}
        />
        <div className="smw-task-pagination">
          <div className="flex flex-row gap-2">
            <Button variant="secondary" disabled={!hasPrevious || loading} onClick={() => void load(Math.max(0, offset - PAGE_SIZE))}>上一页</Button>
            <Button variant="secondary" disabled={rows.length < PAGE_SIZE || loading} onClick={() => void load(offset + PAGE_SIZE)}>下一页</Button>
            <span className="text-muted">偏移量 {offset}</span>
          </div>
        </div>
      </Panel>

      <Drawer
        width="max-w-[780px]"
        open={!!currentTask || detailLoading}
        onClose={closeDetail}
        title={currentTask ? `任务 · ${taskName(currentTask)}` : '任务详情'}
      >
        {detailLoading && !currentTask && <Spinner label="加载任务详情" />}
        {currentTask && <div className="flex flex-col gap-2" style={ { width: '100%' } }>
          <DescriptionList columns={2}>
            <Description label="任务 ID">{currentTask.id}</Description>
            <Description label="实例 ID">{currentTask.instance_id}</Description>
            <Description label="流程">{currentTask.process_key}</Description>
            <Description label="业务键">{currentTask.business_key || '-'}</Description>
            <Description label="状态">
              <Badge tone="neutral">{TASK_STATUS[currentTask.status]?.text ?? currentTask.status}</Badge>
            </Description>
            <Description label="轮次 / 模式">第 {currentTask.round_no} 轮 / {taskMode(currentTask)}</Description>
            <Description label="签收人">{currentTask.assignee_id || '-'}</Description>
            <Description label="办理人">{detail?.task.handled_by || '-'}</Description>
            <Description label="到期时间">{formatMs(currentTask.due_ms)}</Description>
            <Description label="revision">{currentTask.revision}</Description>
            {detail?.task.handle_result !== undefined && <Description label="办理结果">{resultText(detail.task.handle_result)}</Description>}
            {detail?.task.handle_comment && <Description label="办理意见" span={2}>{detail.task.handle_comment}</Description>}
          </DescriptionList>

          {[1, 2].includes(currentTask.status) && <div className="flex flex-row flex-wrap gap-2">
            {currentTask.status === 1 && <PermButton
              type="primary" perm={PERM.taskClaim} loading={busyKey === `${currentTask.id}:claim`} disabled={!!busyKey}
              onClick={() => void runOperation(currentTask, 'claim', {}, '签收成功')}
            >签收</PermButton>}
            <PermButton type="primary" ghost perm={PERM.taskComplete} disabled={!!busyKey} onClick={() => { void openComplete(currentTask); }}>办理</PermButton>
            <PermButton icon={<Undo2 className="size-3.5" aria-hidden />} perm={PERM.taskReturn} disabled={!!busyKey} onClick={() => { void openReturn(currentTask); }}>退回</PermButton>
            <PermButton icon={<Shuffle className="size-3.5" aria-hidden />} perm={PERM.taskTransfer} disabled={!!busyKey} onClick={() => openTargets(currentTask, 'transfer')}>转办</PermButton>
            <PermButton icon={<Send className="size-3.5" aria-hidden />} perm={PERM.taskDelegate} disabled={!!busyKey} onClick={() => openTargets(currentTask, 'delegate')}>委派</PermButton>
            <PermButton icon={<UserPlus className="size-3.5" aria-hidden />} perm={PERM.taskAddSign} disabled={!!busyKey} onClick={() => openTargets(currentTask, 'add-sign')}>加签</PermButton>
          </div>}

          <Panel title="候选主体 / 响应情况" actions={<span className="text-muted">仅当前轮次未响应主体可减签</span>}>
            <SpecTable<TaskSubject>
              pageKey="smw-task-subjects"
              rowKey={(subject) => subject.id ?? `${subject.round_no}-${subject.subject}-${subject.responded_by ?? ''}`}
              pagination={false}
              minWidth={720}
              dataSource={detail?.subjects ?? []}
              locale={{ emptyText: '暂无主体记录' }}
              columns={[
                { key: 'subject', title: '主体', dataIndex: 'subject', render: (value: string, subject) => <div className="flex flex-row flex-wrap gap-2">{value}{subject.is_current && <Badge tone="info">当前</Badge>}</div> },
                { key: 'roundNo', title: '轮次', dataIndex: 'round_no', width: 65 },
                { key: 'status', title: '状态', dataIndex: 'status', width: 95, render: (value: number) => <Badge tone="neutral">{SUBJECT_STATUS[value]?.text ?? value}</Badge> },
                { key: 'response', title: '响应', width: 90, render: (_, subject) => resultText(subject.response_result) },
                { key: 'respondedBy', title: '办理人', dataIndex: 'responded_by', width: 100, render: (value?: string) => value || '-' },
                { key: 'remark', title: '备注', dataIndex: 'remark', ellipsis: true, render: (value?: string) => value || '-' },
                { key: 'actions', title: '操作', width: 80, render: (_, subject) => subject.is_current
                  && subject.response_result == null
                  && [1, 2].includes(currentTask.status)
                  ? <PermButton
                    type="link" size="sm" danger icon={<UserMinus className="size-3.5" aria-hidden />}
                    loading={busyKey === `${currentTask.id}:remove-sign`}
                    perm={PERM.taskRemoveSign}
                    disabled={!!busyKey}
                    onClick={() => removeSubject(currentTask, subject)}
                  >减签</PermButton>
                  : '-' },
              ]}
            />
          </Panel>

          {detail?.task.form_data !== undefined && detail.task.form_data !== null && <Panel title="表单数据">
            <pre className="smw-json-view">{JSON.stringify(detail.task.form_data, null, 2)}</pre>
          </Panel>}

          <Panel title="整单审批链">
            {chainLoading && !chain && <Spinner label="加载审批链" />}
            {!chainLoading && !chain && <span className="text-muted">审批链暂不可用</span>}
            {chain && chainEntries(chain.nodes).length > 0 && <Timeline
              items={chainEntries(chain.nodes).map((entry) => ({
                key: entry.key,
                tone: entry.tone,
                children: <div className="smw-audit-item">
                  <div className="flex flex-row flex-wrap gap-2">
                    <span className="font-medium text-ink">{entry.title}</span>
                    {entry.current && <Badge tone="info">当前</Badge>}
                    {entry.actor && <span className="text-muted">办理人 {entry.actor}</span>}
                    {entry.stateText && <Badge tone={entry.tone === 'danger' ? 'danger' : entry.tone === 'success' ? 'success' : 'neutral'}>{entry.stateText}</Badge>}
                    <span className="text-muted">{formatMs(entry.atMs)}</span>
                  </div>
                  {entry.note && <div><span className="text-muted">意见：{entry.note}</span></div>}
                  {entry.form !== undefined && <pre className="smw-json-view smw-audit-json">{JSON.stringify(entry.form, null, 2)}</pre>}
                </div>,
              }))}
            />}
            {chain && chainEntries(chain.nodes).length === 0 && <span className="text-muted">暂无环节记录</span>}
          </Panel>

          <Panel title="审批记录">
            {detail?.audits.length ? <Timeline
              items={[...detail.audits].reverse().map((audit: TaskAudit) => ({
                key: String(audit.id ?? `${audit.action}-${audit.occurred_ms}`),
                tone: audit.action === 'COMPLETE' ? 'success' : 'info',
                children: <div className="smw-audit-item">
                  <div className="flex flex-row flex-wrap gap-2">
                    <span className="font-medium text-ink">{AUDIT_LABELS[audit.action] ?? audit.action}</span>
                    <span className="text-muted">操作人 {audit.actor_id}</span>
                    <span className="text-muted">{formatMs(audit.occurred_ms)}</span>
                  </div>
                  {audit.reason && <div><span className="text-muted">原因：{audit.reason}</span></div>}
                  {audit.action === 'COMPLETE' && audit.after !== undefined
                    && audit.after !== null && typeof audit.after === 'object'
                    ? <AuditAfter after={audit.after} />
                    : null}
                  {audit.detail !== undefined && audit.detail !== null && <pre className="smw-json-view smw-audit-json">{JSON.stringify(audit.detail, null, 2)}</pre>}
                </div>,
              }))}
            /> : <span className="text-muted">暂无审计记录</span>}
          </Panel>
        </div>}
      </Drawer>

      <Modal
        open={completeOpen}
        title={activeTask ? `办理：${taskName(activeTask)}` : '办理任务'}
        onClose={() => { if (!busyKey) setCompleteOpen(false); }}
        dismissable={!busyKey}
        width="max-w-[680px]"
        footer={<>
          <Button variant="secondary" onClick={() => setCompleteOpen(false)} disabled={!!busyKey}>取消</Button>
          <Button variant="primary" loading={busyKey === `${activeTask?.id}:complete`} onClick={() => void submitComplete()}>提交办理</Button>
        </>}
      >
        <Form form={completeForm} layout="vertical" preserve={false}>
          {!completeSchema?.properties?.decision && (
            <Form.Item name="vote" label="审批结论" rules={[{ required: true }]}>
              <Select>{([
                { value: 'approve', label: '通过' },
                { value: 'reject', label: '驳回' },
              ]).map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}</Select>
            </Form.Item>
          )}
          {!opinionInForm && (
            <Form.Item name="comment" label="审批意见">
              <Textarea rows={3} maxLength={1000} placeholder="请输入审批意见（可选）"/>
            </Form.Item>
          )}
          {completeLoading && <Hint tone="info" style={ { marginBottom: 12 } }><p className="font-medium">正在读取办理表单…</p></Hint>}
          {completeSchema ? (
            <div style={{ marginBottom: 12 }}>
              <SchemaForm
                schema={completeSchema}
                value={completeValue}
                errors={completeErrors}
                disabled={!!busyKey}
                appCode={appCode}
                onChange={(next) => { setCompleteValue(next); setCompleteErrors({}); }}
              />
            </div>
          ) : (
            <Form.Item name="form_data" label="表单数据 JSON" extra="该任务未定义办理表单，可按键值对直接填写">
              <Textarea rows={4} placeholder='可选，例如 {"amount": 100}'/>
            </Form.Item>
          )}
        </Form>
      </Modal>

      <Modal
        open={returnOpen}
        title={activeTask ? `退回到指定环节：${taskName(activeTask)}` : '退回任务'}
        onClose={() => { if (!busyKey) setReturnOpen(false); }}
        dismissable={!busyKey}
        width="max-w-[680px]"
        footer={<>
          <Button variant="secondary" onClick={() => setReturnOpen(false)} disabled={!!busyKey}>取消</Button>
          <Button variant="danger" loading={!!activeTask && busyKey === `${activeTask.id}:return`} onClick={() => void submitReturn()}>确认退回</Button>
        </>}
      >
        <Hint tone="warn" style={ { marginBottom: 16 } }><p className="font-medium">退回会把当前任务记为已驳回，并把流程打回到选定环节</p><p className="mt-0.5 text-[11.5px] leading-5">可以退回发起人重填，或退回到本实例已经办理过的人工环节；退回原因必填，会写入流转历史与审批记录。</p></Hint>
        {returnLoading && <Hint tone="info" style={ { marginBottom: 12 } }><p className="font-medium">正在读取可退回环节…</p></Hint>}
        <Form layout="vertical">
          <Form.Item label="退回到" required>
            <Select placeholder={returnLoading ? '加载中…' : '请选择要退回到的环节'} disabled={!!busyKey || returnLoading || !returnTargets.length} value={returnTo} onChange={(selectEvent) => { const value = selectEvent.target.value; return setReturnTo(value); }}>{(returnTargets.map((target) => ({
                value: target.state_id,
                label: target.kind === 'initiator'
                  ? `退回发起人：${target.task_name}（${target.state_name}）· 由发起人重填后重新提交`
                  : `${target.task_name}（${target.state_name}）· 上次办理 ${formatMs(target.handled_ms)}`,
              }))).map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}</Select>
          </Form.Item>
          <Form.Item label="退回原因" required>
            <Textarea rows={3} maxLength={500} value={returnReason} disabled={!!busyKey} onChange={(event) => setReturnReason(event.target.value)} placeholder="例如：金额超出部门预算，请重新核定"/>
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        open={operationOpen}
        title={activeTask ? `${OPERATION_LABELS[operation]}：${taskName(activeTask)}` : '任务操作'}
        onClose={() => { if (!busyKey) setOperationOpen(false); }}
        dismissable={!busyKey}
        width="max-w-[620px]"
        footer={<>
          <Button variant="secondary" onClick={() => setOperationOpen(false)} disabled={!!busyKey}>取消</Button>
          <Button variant="primary" loading={!!activeTask && busyKey === `${activeTask.id}:${operation}`} onClick={() => void submitTargets()}>{`确认${OPERATION_LABELS[operation]}`}</Button>
        </>}
      >
        <Hint tone="info" style={ { marginBottom: 16 } }><p className="font-medium">主体格式为 kind:id，例如 user:50、role:approver</p><p className="mt-0.5 text-[11.5px] leading-5">多个主体可用逗号、空格或换行分隔。转办/委派会替换当前候选；加签会保留已有候选。</p></Hint>
        <Form form={operationForm} layout="vertical" preserve={false}>
          <Form.Item
            name="targets" label="目标主体"
            rules={[{ required: true, message: '请输入至少一个 kind:id 主体' }]}
          >
            <Textarea rows={3} placeholder={'user:50\nrole:finance'}/>
          </Form.Item>
          <Form.Item name="reason" label="操作原因">
            <Textarea rows={2} maxLength={500} placeholder="可选，将写入审批记录"/>
          </Form.Item>
        </Form>
      </Modal>

      <DelegateRulesPanel open={delegateOpen} onClose={() => setDelegateOpen(false)} appCode={appCode} />
    </div>
  );
}

function parseSubjects(value?: string): string[] {
  if (!value) return [];
  return [...new Set(value.split(/[\s,，;；]+/).map((item) => item.trim()).filter(Boolean))];
}

function AuditAfter({ after }: { after: unknown }) {
  if (!after || typeof after !== 'object') return null;
  const snapshot = after as {
    task?: { handle_comment?: string; handle_result?: number | string };
    handle_comment?: string;
    handle_result?: number | string;
  };
  const record = snapshot.task ?? snapshot;
  if (!record.handle_comment && record.handle_result === undefined) return null;
  return <p className="text-muted smw-audit-comment">
    {record.handle_result !== undefined && <>结论：{resultText(record.handle_result)}　</>}
    {record.handle_comment && <>意见：{record.handle_comment}</>}
  </p>;
}
