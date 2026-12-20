import { get, post } from './client';
import type { ApprovalChain, TaskCommandResult, TaskDetail, TaskPage } from './types';

export type TaskStatusFilter = 'candidate' | 'claimed' | 'all';
export type TaskOperation =
  | 'claim'
  | 'unclaim'
  | 'complete'
  | 'transfer'
  | 'delegate'
  | 'add-sign'
  | 'remove-sign'
  | 'remind'
  | 'return';

/** 待办列表参数：应用域 + 候选/已签收范围 + 平台扁平列筛选与分页口径。 */
export type TaskPageQuery = {
  app_code: string;
  status?: TaskStatusFilter;
} & Record<string, string | number | boolean | null | undefined>;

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

/** 可退回的环节类别：发起人环节（退回修改）与其他已办环节。 */
export type TaskReturnTargetKind = 'initiator' | 'handled';

/** 可退回的人工环节；state_id 即退回命令的 return_to 取值。 */
export interface TaskReturnTarget {
  state_id: string;
  state_name: string;
  task_definition_id: string;
  task_name: string;
  handled_ms: number;
  kind: TaskReturnTargetKind;
}

export interface TaskReturnTargets {
  current_state: string;
  targets: TaskReturnTarget[];
}

export interface TaskReturnInput {
  app_code: string;
  command_id: string;
  return_to: string;
  reason: string;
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
      if (value === undefined || value === null || value === '') return;
      params.set(key, String(value));
    });
    return get<TaskPage>(`/smw/task/search/page?${params}`);
  },

  detail: (appCode: string, taskId: string) => get<TaskDetail>(
    `/smw/task/${encodeURIComponent(taskId)}?app_code=${encodeURIComponent(appCode)}`,
  ),

  operate: (
    instanceId: string,
    taskId: string,
    operation: Exclude<TaskOperation, 'complete' | 'return'>,
    input: TaskOperationInput,
  ) => post<TaskCommandResult>(
    `/smw/instance/${encodeURIComponent(instanceId)}/task/${encodeURIComponent(taskId)}/${operation}`,
    input,
  ),

  complete: (instanceId: string, taskId: string, input: TaskCompleteInput) => post<TaskCommandResult>(
    `/smw/instance/${encodeURIComponent(instanceId)}/task/${encodeURIComponent(taskId)}/complete`,
    input,
  ),

  /** 整单审批链：这单前面谁批了、意见是什么、填了什么。 */
  approvalChain: (appCode: string, instanceId: string) => get<ApprovalChain>(
    `/smw/instance/${encodeURIComponent(instanceId)}/approval-chain?app_code=${encodeURIComponent(appCode)}`,
  ),

  /** 可退回环节：本实例已办理过的人工环节，最近办理过的排前面。 */
  returnTargets: (instanceId: string, taskId: string, appCode: string) => get<TaskReturnTargets>(
    `/smw/instance/${encodeURIComponent(instanceId)}/task/${encodeURIComponent(taskId)}/return-targets?app_code=${encodeURIComponent(appCode)}`,
  ),

  /** 退回：驳回当前任务并把流程打回到指定的人工环节。 */
  returnTask: (instanceId: string, taskId: string, input: TaskReturnInput) => post<TaskCommandResult>(
    `/smw/instance/${encodeURIComponent(instanceId)}/task/${encodeURIComponent(taskId)}/return`,
    input,
  ),

  /** 强制退回：管理员入口，跳过「谁在办」的校验，历史来源记 task_admin。 */
  adminReturnTask: (instanceId: string, taskId: string, input: TaskReturnInput) => post<TaskCommandResult>(
    `/smw/instance/${encodeURIComponent(instanceId)}/task/${encodeURIComponent(taskId)}/admin-return`,
    input,
  ),
};
