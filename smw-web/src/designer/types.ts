export type StateKind = 'simple' | 'compound' | 'parallel' | 'region' | 'final' | 'choice' | 'initial' | 'history' | 'subprocess';

export interface StateNode {
  id: string;
  name: string;
  kind: StateKind;
  parent_id?: string;
  entry_actions?: string[];
  exit_actions?: string[];
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  [key: string]: unknown;
}

export interface Transition {
  id: string;
  source: string;
  target: string;
  name?: string;
  priority?: number;
  internal?: boolean;
  trigger?: { kind: string; event?: string; delay_ms?: number; [key: string]: unknown };
  guard?: unknown;
  actions?: string[];
  [key: string]: unknown;
}

export interface TaskDefinition {
  id: string;
  state_id: string;
  name: string;
  mode?: 'single' | 'all' | 'or' | 'sequential' | string;
  subjects?: unknown[];
  complete_event?: string;
  reject_event?: string;
  claim_required?: boolean;
  allow_reassign?: boolean;
  allow_delegate?: boolean;
  allow_add_sign?: boolean;
  due_ms?: number;
  reminder_ms?: number;
  form_schema?: unknown;
  [key: string]: unknown;
}

export interface TimerDefinition {
  id: string;
  state_id?: string;
  task_id?: string;
  transition_id?: string;
  kind: 'state_timeout' | 'task_due' | 'delay_event' | 'absolute' | string;
  delay_ms?: number;
  absolute_ms?: number;
  event?: string;
  max_attempts?: number;
  [key: string]: unknown;
}

export interface ActionDefinition {
  id: string;
  name: string;
  kind: 'rust' | 'http' | 'event' | string;
  handler_code?: string;
  handler_version?: string;
  endpoint_id?: string;
  method?: string;
  path?: string;
  event_subject?: string;
  timeout_ms?: number;
  wait_for_result?: boolean;
  result_event?: string;
  failure_event?: string;
  failure_policy?: string;
  retry?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface CompensationDefinition {
  id: string;
  action_id: string;
  compensation_action_id: string;
  scope?: string;
  [key: string]: unknown;
}

export interface ProcessDefinition {
  schema_version: number;
  app_code: string;
  process_key: string;
  name: string;
  states: StateNode[];
  transitions: Transition[];
  tasks?: TaskDefinition[];
  timers?: TimerDefinition[];
  actions?: ActionDefinition[];
  compensations?: CompensationDefinition[];
  subprocesses?: unknown[];
  [key: string]: unknown;
}

export interface ValidationIssueLike {
  code: string;
  path: string;
  message: string;
  node_id?: string;
}
