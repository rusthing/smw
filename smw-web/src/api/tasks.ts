import { get, post } from './client';
import type { TaskCommandResult, TaskDetail, TaskPage } from './types';

export type TaskStatusFilter = 'candidate' | 'claimed' | 'all';
export type TaskOperation =
  | 'claim'
  | 'unclaim'
  | 'complete'
  | 'transfer'
  | 'delegate'
  | 'add-sign'
  | 'remove-sign'
  | 'remind';

export interface TaskPageQuery {
  app_code: string;
  status?: TaskStatusFilter;
  process_key?: string;
  business_key?: string;
  limit?: number;
  offset?: number;
}

export interface TaskOperationInput {
  app_code: string;
  command_id: string;
  target_subjects?: string[];
  reason?: string;
  expected_revision?: number;
}

export interface TaskCompleteInput {
  app_code: string;
  command_id: string;
  vote: 'approve' | 'reject';
  comment?: string;
  form_data?: unknown;
  expected_revision?: number;
}

export function createCommandId(): string {
  return globalThis.crypto?.randomUUID?.()
    ?? `task-cmd-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export const taskApi = {
  page: (query: TaskPageQuery) => {
    const params = new URLSearchParams();
    Object.entries(query).forEach(([key, value]) => {
      if (value !== undefined && value !== '') params.set(key, String(value));
    });
    return get<TaskPage>(`/smw/task/page?${params}`);
  },

  detail: (appCode: string, taskId: string) => get<TaskDetail>(
    `/smw/task/${encodeURIComponent(taskId)}?app_code=${encodeURIComponent(appCode)}`,
  ),

  operate: (
    instanceId: string,
    taskId: string,
    operation: Exclude<TaskOperation, 'complete'>,
    input: TaskOperationInput,
  ) => post<TaskCommandResult>(
    `/smw/instance/${encodeURIComponent(instanceId)}/task/${encodeURIComponent(taskId)}/${operation}`,
    input,
  ),

  complete: (instanceId: string, taskId: string, input: TaskCompleteInput) => post<TaskCommandResult>(
    `/smw/instance/${encodeURIComponent(instanceId)}/task/${encodeURIComponent(taskId)}/complete`,
    input,
  ),
};
