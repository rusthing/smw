import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, App, Button, Card, Descriptions, Drawer, Form, Input, Modal,
  Segmented, Select, Space, Table, Tag, Timeline, Typography,
} from 'antd';
import {
  AuditOutlined, CheckOutlined, ClockCircleOutlined, RollbackOutlined,
  SendOutlined, SwapOutlined, UserAddOutlined, UserDeleteOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import { useSearchParams } from 'react-router-dom';
import { SmwApiError } from '../api/client';
import { createCommandId, taskApi } from '../api/tasks';
import type { TaskOperation, TaskReturnTarget, TaskStatusFilter } from '../api/tasks';
import type {
  TaskAudit, TaskDetail, TaskSubject, TaskSummary,
} from '../api/types';
import PermButton from '../auth/PermButton';
import { PERM } from '../auth/permissions';
import { useSmwTablePrefs, type SmwColumnMeta } from '../components/table/useSmwTablePrefs';
import { SmwTableTools } from '../components/table/SmwTableTools';
import { useLiveQuery } from '../components/query/useLiveQuery';
import SchemaForm from '../components/form/SchemaForm';
import DelegateRulesPanel from './DelegateRulesPanel';
import {
  compactForm, initialFormValue, isFormSchema, parseViolations, toErrorMap, validateForm,
} from '../lib/form-schema';
import type { FormSchemaNode } from '../lib/form-schema';
import { readAppCode, rememberAppCode } from './consoleShared';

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
  process_key?: string;
  business_key?: string;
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
  const { message, modal } = App.useApp();
  const [queryForm] = Form.useForm<QueryValues>();
  const [completeForm] = Form.useForm<CompleteValues>();
  const [operationForm] = Form.useForm<OperationValues>();
  const [appCode, setAppCode] = useState(() => readAppCode(APP_CODE_KEY));
  const [status, setStatus] = useState<TaskStatusFilter>('candidate');
  const [processKey, setProcessKey] = useState<string>();
  const [businessKey, setBusinessKey] = useState<string>();
  const [offset, setOffset] = useState(0);
  const [rows, setRows] = useState<TaskSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [detail, setDetail] = useState<TaskDetail>();
  const [detailLoading, setDetailLoading] = useState(false);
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
  const listRequest = useRef(0);

  const load = useCallback(async (nextOffset = 0, overrides: LoadOverrides = {}) => {
    const values = queryForm.getFieldsValue();
    const targetApp = (values.app_code ?? appCode).trim();
    if (!targetApp) {
      message.warning('请输入应用域');
      return;
    }
    const nextStatus = overrides.status ?? status;
    const nextProcessKey = 'process_key' in overrides ? overrides.process_key : processKey;
    const nextBusinessKey = 'business_key' in overrides ? overrides.business_key : businessKey;
    setAppCode(targetApp);
    setStatus(nextStatus);
    setProcessKey(nextProcessKey);
    setBusinessKey(nextBusinessKey);
    const requestId = ++listRequest.current;
    setLoading(true);
    setError(undefined);
    try {
      const page = await taskApi.page({
        app_code: targetApp,
        status: nextStatus,
        process_key: nextProcessKey,
        business_key: nextBusinessKey,
        limit: PAGE_SIZE,
        offset: nextOffset,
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
  }, [appCode, businessKey, message, processKey, queryForm, status]);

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
    setDetailLoading(true);
    void taskApi.detail(targetApp, taskId)
      .then((next) => {
        if (requestId !== detailRequest.current) return;
        setDrawerTask(next.task);
        setDetail(next);
      })
      .catch((cause) => {
        if (requestId === detailRequest.current) message.error(errorText(cause));
      })
      .finally(() => {
        if (requestId === detailRequest.current) setDetailLoading(false);
      });
  }, []); // 深链只在挂载时消费一次

  const refreshAfterCommand = useCallback(async (taskId: string) => {
    if (detail?.task.id === taskId) {
      try {
        setDetail(await taskApi.detail(appCode, taskId));
      } catch (cause) {
        message.warning(`命令已提交，但详情刷新失败：${errorText(cause)}`);
      }
    }
    await load(offset);
  }, [appCode, detail?.task.id, load, message, offset]);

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
      message.success(successText);
      if (op === 'complete') setCompleteOpen(false);
      if (op === 'return') setReturnOpen(false);
      await refreshAfterCommand(task.id);
      return true;
    } catch (cause) {
      if (onError) onError(cause);
      else message.error(errorText(cause));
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
    setDetailLoading(true);
    try {
      const next = await taskApi.detail(appCode, task.id);
      if (requestId === detailRequest.current) setDetail(next);
    } catch (cause) {
      if (requestId === detailRequest.current) message.error(errorText(cause));
    } finally {
      if (requestId === detailRequest.current) setDetailLoading(false);
    }
  };

  const closeDetail = () => {
    detailRequest.current += 1;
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
      setCompleteValue(initialFormValue(schema));
    } catch (cause) {
      message.warning(`未能读取办理表单，可改用 JSON 模式填写：${errorText(cause)}`);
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
        message.error(`有 ${violations.length} 处未填写或格式不正确`);
        return;
      }
      setCompleteErrors({});
      formData = compactForm(completeSchema, completeValue);
    } else if (values.form_data?.trim()) {
      try {
        formData = JSON.parse(values.form_data) as unknown;
      } catch {
        message.error('表单数据必须是合法 JSON');
        return;
      }
      if (!formData || typeof formData !== 'object' || Array.isArray(formData)) {
        message.error('表单数据必须是 JSON 对象');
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
        message.error(
          Object.keys(fields).length
            ? '表单校验未通过，请按提示修改'
            : `表单校验未通过：${formLevel.join('；') || cause.message}`,
        );
        return;
      }
      message.error(errorText(cause));
    };
    const submit = () => runOperation(activeTask, 'complete', {
      vote,
      comment,
      form_data: formData,
    }, vote === 'reject' ? '已驳回' : '已通过', onError);

    if (vote === 'reject') {
      modal.confirm({
        title: '确认驳回该任务？',
        content: '驳回将记录本次审批意见，并可能结束当前流程任务。',
        okText: '确认驳回',
        okButtonProps: { danger: true },
        cancelText: '再想想',
        onOk: async () => {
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
        message.warning('本实例还没有可退回的人工环节：只能退回到已经办理过的环节');
      }
    } catch (cause) {
      message.error(errorText(cause));
    } finally {
      setReturnLoading(false);
    }
  };

  const submitReturn = async () => {
    if (!activeTask || busyRef.current) return;
    if (!returnTo) {
      message.warning('请选择要退回到的环节');
      return;
    }
    const reason = returnReason.trim();
    if (!reason) {
      message.warning('退回必须填写原因');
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
      message.warning('请至少输入一个有效主体');
      return;
    }
    const invalid = targets.find((target) => !/^(user|role|org|delegation|provider):\S+$/.test(target));
    if (invalid) {
      message.warning(`主体“${invalid}”格式不正确，应为 kind:id，例如 user:50`);
      return;
    }
    const ok = await runOperation(activeTask, operation, {
      target_subjects: targets,
      reason: values.reason?.trim() || undefined,
    }, `${OPERATION_LABELS[operation]}成功`);
    if (ok) setOperationOpen(false);
  };

  const removeSubject = (task: TaskLike, subject: TaskSubject) => {
    modal.confirm({
      title: `确认减签 ${subject.subject}？`,
      content: '仅可移除当前轮次中尚未响应的候选主体。',
      okText: '确认减签',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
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
    const values = queryForm.getFieldsValue();
    void load(0, {
      process_key: values.process_key?.trim() || undefined,
      business_key: values.business_key?.trim() || undefined,
    });
  };

  const currentTask = detail?.task ?? drawerTask;
  const hasPrevious = offset > 0;

  const columns: ColumnsType<TaskSummary> = [
    {
      key: 'task',
      title: '任务',
      dataIndex: 'task_name',
      width: 180,
      render: (_, task) => <Space direction="vertical" size={0}>
        <Typography.Link onClick={() => void openDetail(task)}>{taskName(task)}</Typography.Link>
        <Typography.Text type="secondary" className="smw-task-id">#{task.id} · 第 {task.round_no} 轮</Typography.Text>
      </Space>,
    },
    { key: 'process', title: '流程 / 状态', width: 190, render: (_, task) => <Space direction="vertical" size={2}>
      <Typography.Text>{task.process_key}</Typography.Text>
      <Tag color={TASK_STATUS[task.status]?.color}>{TASK_STATUS[task.status]?.text ?? task.status}</Tag>
    </Space> },
    { key: 'businessKey', title: '业务键', dataIndex: 'business_key', ellipsis: true, render: (value?: string) => value || '-' },
    { key: 'mode', title: '办理模式', dataIndex: 'task_mode', width: 100, render: (value: string) => value || '-' },
    { key: 'assignee', title: '签收人', dataIndex: 'assignee_id', width: 110, render: (value?: string) => value || '-' },
    {
      key: 'due',
      title: '到期时间',
      dataIndex: 'due_ms',
      width: 175,
      render: (value?: number) => {
        const overdue = !!value && value < Date.now();
        return <Typography.Text type={overdue ? 'danger' : undefined}>
          {overdue && <ClockCircleOutlined />} {formatMs(value)}
        </Typography.Text>;
      },
    },
    { title: '操作', key: 'actions', width: 330, fixed: 'right', render: (_, task) => {
      const ended = ![1, 2].includes(task.status);
      const busy = (op: TaskOperation) => busyKey === `${task.id}:${op}`;
      const commandDisabled = !!busyKey;
      return <Space size={4} wrap>
        {task.status === 1 && <PermButton
          type="primary" size="small" icon={<CheckOutlined />} perm={PERM.taskClaim}
          loading={busy('claim')} disabled={commandDisabled}
          onClick={() => void runOperation(task, 'claim', {}, '签收成功')}
        >签收</PermButton>}
        {!ended && <PermButton
          type={task.status === 2 ? 'primary' : 'default'} size="small" perm={PERM.taskComplete}
          icon={<AuditOutlined />} disabled={commandDisabled}
          onClick={() => { void openComplete(task); }}
        >办理</PermButton>}
        {!ended && <PermButton
          size="small" perm={PERM.taskReturn} icon={<RollbackOutlined />} disabled={commandDisabled}
          onClick={() => { void openReturn(task); }}
        >退回</PermButton>}
        {task.status === 2 && <PermButton
          size="small" perm={PERM.taskUnclaim} loading={busy('unclaim')} disabled={commandDisabled}
          onClick={() => void runOperation(task, 'unclaim', {}, '已取消签收')}
        >取消签收</PermButton>}
        {!ended && <PermButton size="small" perm={PERM.taskTransfer} icon={<SwapOutlined />} disabled={commandDisabled} onClick={() => openTargets(task, 'transfer')}>转办</PermButton>}
        {!ended && <PermButton size="small" perm={PERM.taskDelegate} icon={<SendOutlined />} disabled={commandDisabled} onClick={() => openTargets(task, 'delegate')}>委派</PermButton>}
        {!ended && <PermButton size="small" perm={PERM.taskAddSign} icon={<UserAddOutlined />} disabled={commandDisabled} onClick={() => openTargets(task, 'add-sign')}>加签</PermButton>}
        {!ended && <PermButton
          size="small" perm={PERM.taskRemind} icon={<ClockCircleOutlined />} loading={busy('remind')} disabled={commandDisabled}
          onClick={() => void runOperation(task, 'remind', {}, '催办已记录')}
        >催办</PermButton>}
        <Button size="small" type="link" onClick={() => void openDetail(task)}>审批记录</Button>
      </Space>;
    } },
  ];

  const columnMeta: SmwColumnMeta[] = [
    { key: 'task', label: '任务', fixedStructural: true },
    { key: 'process', label: '流程 / 状态' },
    { key: 'businessKey', label: '业务键' },
    { key: 'mode', label: '办理模式' },
    { key: 'assignee', label: '签收人' },
    { key: 'due', label: '到期时间' },
    { key: 'actions', label: '操作', fixedStructural: true },
  ];
  const tablePrefs = useSmwTablePrefs<TaskSummary>('smw.tasks', columns, columnMeta);

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card>
        <Form form={queryForm} layout="inline" initialValues={{ app_code: appCode }} onFinish={liveQuery.flush} onValuesChange={liveQuery.schedule}>
          <Form.Item name="app_code" label="应用域" rules={[{ required: true, message: '请输入应用域' }]}>
            <Input placeholder="demo" allowClear />
          </Form.Item>
          <Form.Item name="process_key" label="流程标识"><Input allowClear placeholder="精确匹配" /></Form.Item>
          <Form.Item name="business_key" label="业务键"><Input allowClear placeholder="精确匹配" /></Form.Item>
        </Form>
        <div className="smw-task-filter">
          <Typography.Text type="secondary">任务范围</Typography.Text>
          <Segmented
            value={status}
            onChange={(value) => void load(0, { status: value as TaskStatusFilter })}
            options={[
              { value: 'candidate', label: '待签收' },
              { value: 'claimed', label: '我已签收' },
              { value: 'all', label: '全部待办' },
            ]}
          />
          <Typography.Text type="secondary">切换后立即按当前流程与业务键筛选</Typography.Text>
        </div>
      </Card>

      {error && <Alert
        type="error" showIcon message="待办查询失败" description={error}
        action={<Button size="small" onClick={() => void load(offset)}>重试</Button>}
      />}

      <Card
        className={tablePrefs.tableClassName}
        title="人工任务"
        extra={<Space wrap>
          <Typography.Text type="secondary">第 {Math.floor(offset / PAGE_SIZE) + 1} 页，每页 {PAGE_SIZE} 条</Typography.Text>
          <PermButton perm={PERM.delegatePage} onClick={() => setDelegateOpen(true)}>我的委托</PermButton>
          <SmwTableTools
            columns={tablePrefs.toolColumns}
            prefs={tablePrefs.prefs}
            onChange={tablePrefs.changePrefs}
            onDensity={tablePrefs.changeDensity}
            onReset={tablePrefs.resetColumns}
            onRefresh={() => void load(offset)}
            refreshing={loading}
            fullscreen={tablePrefs.fullscreen}
            onFullscreen={tablePrefs.setFullscreen}
          />
        </Space>}
      >
        <Table<TaskSummary>
          rowKey="id"
          columns={tablePrefs.visibleColumns}
          size={tablePrefs.prefs.density === 'compact' ? 'small' : tablePrefs.prefs.density === 'middle' ? 'middle' : 'large'}
          dataSource={rows}
          loading={loading}
          scroll={{ x: 1260 }}
          locale={{ emptyText: error ? '查询失败，请重试' : '当前条件下暂无待办任务' }}
          pagination={false}
        />
        <div className="smw-task-pagination">
          <Space>
            <Button disabled={!hasPrevious || loading} onClick={() => void load(Math.max(0, offset - PAGE_SIZE))}>上一页</Button>
            <Button
              disabled={rows.length < PAGE_SIZE || loading}
              onClick={() => void load(offset + PAGE_SIZE)}
            >下一页</Button>
            <Typography.Text type="secondary">偏移量 {offset}</Typography.Text>
          </Space>
        </div>
      </Card>

      <Drawer
        width={760}
        open={!!currentTask || detailLoading}
        onClose={closeDetail}
        title={currentTask ? `任务 · ${taskName(currentTask)}` : '任务详情'}
        loading={detailLoading}
      >
        {currentTask && <Space direction="vertical" size={16} style={{ width: '100%' }}>
          <Descriptions column={2} size="small" bordered>
            <Descriptions.Item label="任务 ID">{currentTask.id}</Descriptions.Item>
            <Descriptions.Item label="实例 ID">{currentTask.instance_id}</Descriptions.Item>
            <Descriptions.Item label="流程">{currentTask.process_key}</Descriptions.Item>
            <Descriptions.Item label="业务键">{currentTask.business_key || '-'}</Descriptions.Item>
            <Descriptions.Item label="状态">
              <Tag color={TASK_STATUS[currentTask.status]?.color}>{TASK_STATUS[currentTask.status]?.text ?? currentTask.status}</Tag>
            </Descriptions.Item>
            <Descriptions.Item label="轮次 / 模式">第 {currentTask.round_no} 轮 / {taskMode(currentTask)}</Descriptions.Item>
            <Descriptions.Item label="签收人">{currentTask.assignee_id || '-'}</Descriptions.Item>
            <Descriptions.Item label="办理人">{detail?.task.handled_by || '-'}</Descriptions.Item>
            <Descriptions.Item label="到期时间">{formatMs(currentTask.due_ms)}</Descriptions.Item>
            <Descriptions.Item label="revision">{currentTask.revision}</Descriptions.Item>
            {detail?.task.handle_result !== undefined && <Descriptions.Item label="办理结果">{resultText(detail.task.handle_result)}</Descriptions.Item>}
            {detail?.task.handle_comment && <Descriptions.Item label="办理意见" span={2}>{detail.task.handle_comment}</Descriptions.Item>}
          </Descriptions>

          {[1, 2].includes(currentTask.status) && <Space wrap>
            {currentTask.status === 1 && <PermButton
              type="primary" perm={PERM.taskClaim} loading={busyKey === `${currentTask.id}:claim`} disabled={!!busyKey}
              onClick={() => void runOperation(currentTask, 'claim', {}, '签收成功')}
            >签收</PermButton>}
            <PermButton type="primary" ghost perm={PERM.taskComplete} disabled={!!busyKey} onClick={() => { void openComplete(currentTask); }}>办理</PermButton>
            <PermButton icon={<RollbackOutlined />} perm={PERM.taskReturn} disabled={!!busyKey} onClick={() => { void openReturn(currentTask); }}>退回</PermButton>
            <PermButton icon={<SwapOutlined />} perm={PERM.taskTransfer} disabled={!!busyKey} onClick={() => openTargets(currentTask, 'transfer')}>转办</PermButton>
            <PermButton icon={<SendOutlined />} perm={PERM.taskDelegate} disabled={!!busyKey} onClick={() => openTargets(currentTask, 'delegate')}>委派</PermButton>
            <PermButton icon={<UserAddOutlined />} perm={PERM.taskAddSign} disabled={!!busyKey} onClick={() => openTargets(currentTask, 'add-sign')}>加签</PermButton>
          </Space>}

          <Card size="small" title="候选主体 / 响应情况" extra={<Typography.Text type="secondary">仅当前轮次未响应主体可减签</Typography.Text>}>
            <Table<TaskSubject>
              rowKey={(subject) => subject.id ?? `${subject.round_no}-${subject.subject}-${subject.responded_by ?? ''}`}
              size="small"
              pagination={false}
              dataSource={detail?.subjects ?? []}
              locale={{ emptyText: '暂无主体记录' }}
              columns={[
                { title: '主体', dataIndex: 'subject', render: (value: string, subject) => <Space size={4} wrap>{value}{subject.is_current && <Tag color="blue">当前</Tag>}</Space> },
                { title: '轮次', dataIndex: 'round_no', width: 65 },
                { title: '状态', dataIndex: 'status', width: 95, render: (value: number) => <Tag color={SUBJECT_STATUS[value]?.color}>{SUBJECT_STATUS[value]?.text ?? value}</Tag> },
                { title: '响应', width: 90, render: (_, subject) => resultText(subject.response_result) },
                { title: '办理人', dataIndex: 'responded_by', width: 100, render: (value?: string) => value || '-' },
                { title: '备注', dataIndex: 'remark', ellipsis: true, render: (value?: string) => value || '-' },
                { title: '操作', width: 80, render: (_, subject) => subject.is_current
                  && subject.response_result == null
                  && [1, 2].includes(currentTask.status)
                  ? <PermButton
                    type="link" size="small" danger icon={<UserDeleteOutlined />}
                    loading={busyKey === `${currentTask.id}:remove-sign`}
                    perm={PERM.taskRemoveSign}
                    disabled={!!busyKey}
                    onClick={() => removeSubject(currentTask, subject)}
                  >减签</PermButton>
                  : '-' },
              ]}
            />
          </Card>

          {detail?.task.form_data !== undefined && detail.task.form_data !== null && <Card size="small" title="表单数据">
            <pre className="smw-json-view">{JSON.stringify(detail.task.form_data, null, 2)}</pre>
          </Card>}

          <Card size="small" title="审批记录">
            {detail?.audits.length ? <Timeline
              items={[...detail.audits].reverse().map((audit: TaskAudit) => ({
                color: audit.action === 'COMPLETE' ? 'green' : 'blue',
                children: <div className="smw-audit-item">
                  <Space wrap>
                    <Typography.Text strong>{AUDIT_LABELS[audit.action] ?? audit.action}</Typography.Text>
                    <Typography.Text type="secondary">操作人 {audit.actor_id}</Typography.Text>
                    <Typography.Text type="secondary">{formatMs(audit.occurred_ms)}</Typography.Text>
                  </Space>
                  {audit.reason && <div><Typography.Text type="secondary">原因：{audit.reason}</Typography.Text></div>}
                  {audit.action === 'COMPLETE' && audit.after !== undefined
                    && audit.after !== null && typeof audit.after === 'object'
                    ? <AuditAfter after={audit.after} />
                    : null}
                  {audit.detail !== undefined && audit.detail !== null && <pre className="smw-json-view smw-audit-json">{JSON.stringify(audit.detail, null, 2)}</pre>}
                </div>,
              }))}
            /> : <Typography.Text type="secondary">暂无审计记录</Typography.Text>}
          </Card>
        </Space>}
      </Drawer>

      <Modal
        open={completeOpen}
        title={activeTask ? `办理：${taskName(activeTask)}` : '办理任务'}
        okText="提交办理"
        cancelText="取消"
        confirmLoading={busyKey === `${activeTask?.id}:complete`}
        cancelButtonProps={{ disabled: !!busyKey }}
        closable={!busyKey}
        maskClosable={!busyKey}
        keyboard={!busyKey}
        onOk={() => void submitComplete()}
        onCancel={() => { if (!busyKey) setCompleteOpen(false); }}
        destroyOnHidden
      >
        <Form form={completeForm} layout="vertical" preserve={false}>
          {!completeSchema?.properties?.decision && (
            <Form.Item name="vote" label="审批结论" rules={[{ required: true }]}>
              <Select options={[
                { value: 'approve', label: '通过' },
                { value: 'reject', label: '驳回' },
              ]} />
            </Form.Item>
          )}
          {!opinionInForm && (
            <Form.Item name="comment" label="审批意见">
              <Input.TextArea rows={3} maxLength={1000} showCount placeholder="请输入审批意见（可选）" />
            </Form.Item>
          )}
          {completeLoading && <Alert type="info" showIcon message="正在读取办理表单…" style={{ marginBottom: 12 }} />}
          {completeSchema ? (
            <div style={{ marginBottom: 12 }}>
              <SchemaForm
                schema={completeSchema}
                value={completeValue}
                errors={completeErrors}
                disabled={!!busyKey}
                onChange={(next) => { setCompleteValue(next); setCompleteErrors({}); }}
              />
            </div>
          ) : (
            <Form.Item name="form_data" label="表单数据 JSON" extra="该任务未定义办理表单，可按键值对直接填写">
              <Input.TextArea rows={4} placeholder='可选，例如 {"amount": 100}' />
            </Form.Item>
          )}
        </Form>
      </Modal>

      <Modal
        open={returnOpen}
        title={activeTask ? `退回到指定环节：${taskName(activeTask)}` : '退回任务'}
        okText="确认退回"
        cancelText="取消"
        okButtonProps={{ danger: true }}
        confirmLoading={!!activeTask && busyKey === `${activeTask.id}:return`}
        cancelButtonProps={{ disabled: !!busyKey }}
        closable={!busyKey}
        maskClosable={!busyKey}
        keyboard={!busyKey}
        onOk={() => void submitReturn()}
        onCancel={() => { if (!busyKey) setReturnOpen(false); }}
        destroyOnHidden
      >
        <Alert
          type="warning" showIcon
          message="退回会把当前任务记为已驳回，并把流程打回到选定环节"
          description="可以退回发起人重填，或退回到本实例已经办理过的人工环节；退回原因必填，会写入流转历史与审批记录。"
          style={{ marginBottom: 16 }}
        />
        {returnLoading && <Alert type="info" showIcon message="正在读取可退回环节…" style={{ marginBottom: 12 }} />}
        <Form layout="vertical">
          <Form.Item label="退回到" required>
            <Select
              placeholder={returnLoading ? '加载中…' : '请选择要退回到的环节'}
              loading={returnLoading}
              disabled={!!busyKey || returnLoading || !returnTargets.length}
              value={returnTo}
              onChange={(value: string) => setReturnTo(value)}
              notFoundContent="没有可退回的环节"
              options={returnTargets.map((target) => ({
                value: target.state_id,
                label: target.kind === 'initiator'
                  ? `退回发起人：${target.task_name}（${target.state_name}）· 由发起人重填后重新提交`
                  : `${target.task_name}（${target.state_name}）· 上次办理 ${formatMs(target.handled_ms)}`,
              }))}
            />
          </Form.Item>
          <Form.Item label="退回原因" required>
            <Input.TextArea
              rows={3}
              maxLength={500}
              showCount
              value={returnReason}
              disabled={!!busyKey}
              onChange={(event) => setReturnReason(event.target.value)}
              placeholder="例如：金额超出部门预算，请重新核定"
            />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        open={operationOpen}
        title={activeTask ? `${OPERATION_LABELS[operation]}：${taskName(activeTask)}` : '任务操作'}
        okText={`确认${OPERATION_LABELS[operation]}`}
        cancelText="取消"
        confirmLoading={!!activeTask && busyKey === `${activeTask.id}:${operation}`}
        cancelButtonProps={{ disabled: !!busyKey }}
        closable={!busyKey}
        maskClosable={!busyKey}
        keyboard={!busyKey}
        onOk={() => void submitTargets()}
        onCancel={() => { if (!busyKey) setOperationOpen(false); }}
        destroyOnHidden
      >
        <Alert
          type="info" showIcon
          message="主体格式为 kind:id，例如 user:50、role:approver"
          description="多个主体可用逗号、空格或换行分隔。转办/委派会替换当前候选；加签会保留已有候选。"
          style={{ marginBottom: 16 }}
        />
        <Form form={operationForm} layout="vertical" preserve={false}>
          <Form.Item
            name="targets" label="目标主体"
            rules={[{ required: true, message: '请输入至少一个 kind:id 主体' }]}
          >
            <Input.TextArea rows={3} placeholder={'user:50\nrole:finance'} />
          </Form.Item>
          <Form.Item name="reason" label="操作原因">
            <Input.TextArea rows={2} maxLength={500} showCount placeholder="可选，将写入审批记录" />
          </Form.Item>
        </Form>
      </Modal>

      <DelegateRulesPanel open={delegateOpen} onClose={() => setDelegateOpen(false)} appCode={appCode} />
    </Space>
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
  return <Typography.Paragraph className="smw-audit-comment" type="secondary">
    {record.handle_result !== undefined && <>结论：{resultText(record.handle_result)}　</>}
    {record.handle_comment && <>意见：{record.handle_comment}</>}
  </Typography.Paragraph>;
}
