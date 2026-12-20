import type { FormSchemaNode } from '../lib/form-schema';
export interface ValidationIssue {
  code: string;
  path: string;
  message: string;
  node_id?: string;
  severity: 'error' | 'warning' | string;
}

export interface ValidationResult {
  valid: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  digest?: string;
}

export interface DefinitionSummary {
  id: string;
  app_code: string;
  process_key: string;
  name: string;
  category?: string;
  description?: string;
  enabled: boolean;
  current_published_version_id?: string;
  current_draft_version_id?: string;
  update_ms: number;
}

export interface DefinitionPage {
  items: DefinitionSummary[];
  total: number;
  page: number;
  size: number;
}

export interface DefinitionVersion {
  id: string;
  version_no: number;
  version_status: number;
  schema_version: number;
  normalized_hash: string;
  published_ms?: number;
  change_summary?: string;
  create_ms: number;
}

export interface DefinitionVersionPage {
  items: DefinitionVersion[];
  total: number;
  limit: number;
  offset: number;
}

export interface EndpointSummary {
  id: string;
  app_code: string;
  endpoint_code: string;
  name: string;
  base_url: string;
  auth_type: number;
  secret_ref?: string | null;
  has_secret_ref: boolean;
  header_allowlist: string[];
  network_policy: Record<string, unknown>;
  timeout_ms: number;
  max_response_bytes: number;
  enabled: boolean;
  remark?: string;
}

export interface EndpointPage {
  items: EndpointSummary[];
  limit: number;
  offset: number;
}

export interface CommandResult {
  command_id: string;
  replayed: boolean;
  instance_id: string;
  revision: number;
  status: string;
  active_states: string[];
  variables: Record<string, unknown>;
  accepted_events: string[];
  finished: boolean;
}

export interface InstanceSummary {
  id: string;
  app_code?: string;
  process_key: string;
  definition_version_id?: string;
  version_no: number;
  business_key?: string;
  status: number;
  revision: number;
  operator_id?: string;
  started_ms: number;
  create_ms?: number;
  ended_ms?: number;
  update_ms: number;
  depth?: number;
}

export interface InstancePage {
  items: InstanceSummary[];
  total: number;
  page: number;
  size: number;
}

export interface InstanceTimer {
  id: string;
  timer_definition_id: string;
  state_id?: string | null;
  task_record_id?: string | null;
  status: number;
  due_ms: number;
  attempt_count: number;
  generation_no: number;
  last_error?: string | null;
}

export interface WaitingTask {
  id: string;
  task_definition_id: string;
  state_id: string;
  name: string;
  status: number;
  round_no: number;
  assignee_id?: string | null;
  due_ms?: number | null;
}

export interface RecentJob {
  id: string;
  action_id?: string | null;
  handler_code?: string | null;
  kind: number;
  status: number;
  attempt_count: number;
  error_class?: string | null;
  error_detail?: string | null;
  started_ms?: number | null;
  finished_ms?: number | null;
}

export interface InstanceDetail {
  id: string;
  app_code: string;
  process_key: string;
  definition_id?: string;
  definition_version_id?: string;
  definition_version: number;
  business_key?: string;
  status: number;
  revision: number;
  variables: Record<string, unknown>;
  active_states: string[];
  history_states: Record<string, string[]>;
  completed_regions: string[];
  accepted_events: string[];
  started_ms: number;
  ended_ms?: number;
  last_transition_ms?: number;
  depth: number;
  timers?: InstanceTimer[];
  waiting_tasks?: WaitingTask[];
  recent_jobs?: RecentJob[];
  /** 发起人撤回的可用性：结论与理由都由后端给，前端不自行拼条件。 */
  withdraw?: {
    initiator_id?: string;
    is_initiator?: boolean;
    allowed?: boolean;
    blocked_reason?: string | null;
  };
}

export interface CompensationJob {
  id: string;
  source_job_id?: string | null;
  action_id?: string | null;
  status: number;
  attempt_count: number;
  error_class?: string | null;
  error_detail?: string | null;
  finished_ms?: number | null;
}

export interface CompensationPage {
  items: CompensationJob[];
}

export interface CompensationCreateResult {
  job_ids: string[];
  created_count: number;
  existing_job_ids: string[];
  existing_count: number;
}

export interface InstanceLink {
  id: string;
  child_instance_id: string;
  call_node_id?: string | null;
  call_state_id?: string | null;
  round: number;
  status: number;
  result_command_id?: string | null;
  result?: unknown;
  result_ms?: number | null;
}

export interface InstanceLinkPage {
  items: InstanceLink[];
}

export interface RetrySubprocessResultResult {
  command_id: string;
  replayed?: boolean;
  link_id: string;
  parent_instance_id: string;
  child_instance_id: string;
  result_command_id?: string | null;
  link_status: number;
  parent_status: number;
  parent_revision: number;
  event_replayed?: boolean;
  audit_action?: string;
}

export type CompensationOperation = 'pause' | 'confirm' | 'skip';

export type InstanceAdminAction = 'suspend' | 'resume' | 'cancel' | 'terminate' | 'unstick';

export interface InstanceAdminResult {
  command_id: string;
  replayed?: boolean;
  instance_id: string;
  status: number;
  audit_action?: string;
}

export interface MachineStateSnapshot {
  active?: string[];
  history?: Record<string, string[]>;
  completed_regions?: string[];
}

export interface CommandRecord {
  id: string;
  record_id: string;
  app_code: string;
  command_id: string;
  instance_id?: string | null;
  command_type: number;
  expected_revision?: number | null;
  request: unknown;
  request_json?: unknown;
  actor: unknown;
  actor_json?: unknown;
  operator_id: string;
  status: number;
  command_status: number;
  result: unknown;
  result_json?: unknown;
  error_code?: string | null;
  error_message?: string | null;
  error?: { code?: string | null; message?: string | null } | null;
  source: string;
  attempt_count: number;
  started_ms?: number | null;
  finished_ms?: number | null;
  create_ms: number;
  transition_ids?: string[];
  job_ids?: string[];
  instance?: {
    id: string;
    status: number;
    definition_version_id: string;
    version_no: number;
    process_key: string;
    business_key?: string | null;
  } | null;
}

export interface CommandPage {
  items: CommandRecord[];
  total: number;
  limit: number;
  offset: number;
}

export interface TrialResult {
  matched: boolean;
  ignored: boolean;
  finished: boolean;
  active_states: string[];
  steps: Array<{
    transition_id: string;
    source: string;
    target: string;
    entered: string[];
    exited: string[];
    guard_results: GuardTrace[];
  }>;
  variable_preview: Record<string, unknown>;
  planned_effects: string[];
  side_effects?: Record<string, boolean>;
}

export interface GuardTrace {
  path?: string;
  op?: string;
  matched?: boolean;
  detail?: string | null;
}

export interface TransitionRecord {
  id: string;
  transition_id?: string;
  event_name?: string | null;
  command_id: string;
  before_state: MachineStateSnapshot;
  after_state: MachineStateSnapshot;
  guard_results?: GuardTrace[] | unknown;
  event_payload?: unknown;
  variable_diff?: Record<string, { before?: unknown; after?: unknown }> | unknown;
  effects?: unknown;
  revision_before: number;
  revision_after: number;
  operator_id: string;
  source: string;
  occurred_ms: number;
  status: number;
  error_code?: string | null;
}

export interface HistoryPage {
  items: TransitionRecord[];
  has_more: boolean;
  next_before_ms?: number;
  next_before_id?: string;
}

export interface TaskSummary {
  id: string;
  instance_id: string;
  process_key: string;
  business_key?: string;
  task_definition_id: string;
  state_id: string;
  task_name: string;
  task_mode: string;
  status: number;
  round_no: number;
  assignee_id?: string;
  claimed_ms?: number;
  due_ms?: number;
  reminder_ms?: number;
  revision: number;
  instance_status?: number;
  instance_revision?: number;
}

export interface TaskPage {
  items: TaskSummary[];
  limit: number;
  offset: number;
}

export interface TaskDetailTask extends Omit<TaskSummary, 'task_name' | 'task_mode'> {
  /** 列表使用 task_name/task_mode；详情接口当前返回 name/mode，两者兼容。 */
  task_name?: string;
  name?: string;
  task_mode?: string;
  mode?: string;
  handled_by?: string;
  handled_ms?: number;
  handle_result?: number | string;
  handle_comment?: string;
  form_data?: unknown;
  /**
   * 重填初值：申请人环节被退回后重新待办时，后端带回上一版已提交的整表。
   * 其它环节为 null——审批意见必须是本次写的，不预填。
   */
  prefill?: unknown;
  /** 办理表单定义，随详情下发；无表单的任务为空。 */
  form_schema?: FormSchemaNode;
}

export interface TaskSubject {
  id?: string;
  subject: string;
  subject_name?: string;
  round_no: number;
  status: number;
  is_current: boolean;
  responded_by?: string;
  responded_ms?: number;
  response_result?: number | string | null;
  remark?: string;
}

export interface TaskAudit {
  id?: string;
  action: string;
  actor_id: string;
  reason?: string;
  before?: unknown;
  after?: unknown;
  detail?: unknown;
  occurred_ms: number;
}

export interface TaskDetail {
  task: TaskDetailTask;
  subjects: TaskSubject[];
  audits: TaskAudit[];
}

export interface TaskCommandResult {
  command_id: string;
  task_id?: string;
  task?: Record<string, unknown>;
  before?: unknown;
  after?: unknown;
  detail?: unknown;
  flow?: unknown;
  replayed?: boolean;
}

/** 审批链节点：以已办理的任务为主干，退回/催办等动作做旁支。 */
export interface ApprovalChainNode {
  kind: 'start' | 'task' | 'action' | 'end';
  at_ms: number;
  title: string;
  /** kind=start */
  actor_id?: string;
  business_key?: string;
  process_key?: string;
  /** kind=task */
  task_id?: string;
  task_definition_id?: string;
  state_id?: string;
  round_no?: number;
  status?: number;
  status_text?: string;
  result?: number | null;
  result_text?: string | null;
  claimed_ms?: number | null;
  handled_ms?: number | null;
  comment?: string | null;
  form?: unknown;
  subjects?: string[];
  /** kind=action */
  action?: string;
  reason?: string | null;
  /** kind=end */
  reason_text?: string;
}

export interface ApprovalChain {
  instance_id: string;
  app_code: string;
  process_key: string;
  business_key?: string | null;
  definition_version: number;
  status: number;
  status_text: string;
  started_ms: number;
  ended_ms?: number | null;
  nodes: ApprovalChainNode[];
}
