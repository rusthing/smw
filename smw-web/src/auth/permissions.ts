export { matchPermUrn } from './perm';

/** 缓存权限只能用于按钮提示；首轮 /me 成功或宿主注入后才允许挂载路由页面。 */
export function isPermissionReady(injected: boolean, fetched: boolean): boolean {
  return injected || fetched;
}

export const PERM = {
  taskPage: 'GET:/smw/task/page',
  instancePage: 'GET:/smw/instance/page',
  definitionPage: 'GET:/smw/definition/page',
  endpointPage: 'GET:/smw/endpoint/page',
  jobPage: 'GET:/smw/job/page',
  inspectionPage: 'GET:/smw/inspection/page',
  auditPage: 'GET:/smw/audit/page',
  authzAppPage: 'GET:/smw/authz/app/page',
  authzSubprocessPage: 'GET:/smw/authz/subprocess/page',
  definitionValidate: 'POST:/smw/definition/validate',
  definitionTrial: 'POST:/smw/definition/trial',
  definitionPublish: 'POST:/smw/definition/publish',
  definitionDraft: 'POST:/smw/definition/draft',
  definitionEnabled: 'POST:/smw/definition/{id}/enabled',
  definitionDelete: 'POST:/smw/definition/{id}/delete',
  endpointSave: 'POST:/smw/endpoint/save',
  endpointEnabled: 'POST:/smw/endpoint/{id}/enabled',
  instanceStart: 'POST:/smw/instance/start',
  instanceEvent: 'POST:/smw/instance/{id}/event',
  instanceSuspend: 'POST:/smw/instance/{id}/suspend',
  instanceResume: 'POST:/smw/instance/{id}/resume',
  instanceCancel: 'POST:/smw/instance/{id}/cancel',
  instanceTerminate: 'POST:/smw/instance/{id}/terminate',
  instanceUnstick: 'POST:/smw/instance/{id}/unstick',
  subprocessResultRetry: 'POST:/smw/subprocess/link/{id}/retry-result',
  migrationDryRun: 'GET:/smw/instance/{id}/migration/dry-run',
  migrationExecute: 'POST:/smw/instance/{id}/migrate-version',
  compensationCreate: 'POST:/smw/instance/{id}/compensate',
  compensationPause: 'POST:/smw/compensation/{job_id}/pause',
  compensationConfirm: 'POST:/smw/compensation/{job_id}/confirm',
  compensationSkip: 'POST:/smw/compensation/{job_id}/skip',
  jobRetry: 'POST:/smw/job/{id}/retry',
  jobSkip: 'POST:/smw/job/{id}/skip',
  taskClaim: 'POST:/smw/instance/{instance_id}/task/{task_id}/claim',
  taskUnclaim: 'POST:/smw/instance/{instance_id}/task/{task_id}/unclaim',
  taskComplete: 'POST:/smw/instance/{instance_id}/task/{task_id}/complete',
  taskTransfer: 'POST:/smw/instance/{instance_id}/task/{task_id}/transfer',
  taskDelegate: 'POST:/smw/instance/{instance_id}/task/{task_id}/delegate',
  taskAddSign: 'POST:/smw/instance/{instance_id}/task/{task_id}/add-sign',
  taskRemoveSign: 'POST:/smw/instance/{instance_id}/task/{task_id}/remove-sign',
  taskRemind: 'POST:/smw/instance/{instance_id}/task/{task_id}/remind',
  taskReassign: 'POST:/smw/instance/{instance_id}/task/{task_id}/reassign',
  appGrantSave: 'POST:/smw/authz/app/save',
  appGrantRevoke: 'POST:/smw/authz/app/{id}/revoke',
  subprocessGrantSave: 'POST:/smw/authz/subprocess/save',
  subprocessGrantRevoke: 'POST:/smw/authz/subprocess/{id}/revoke',
} as const;

export type PermUrn = typeof PERM[keyof typeof PERM] | string;
