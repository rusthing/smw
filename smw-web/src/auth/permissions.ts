/** 与 gatex/adm 一致：权限 URN 为 METHOD:/服务内路径模板。 */
export function matchPermUrn(permUrns: readonly string[], urnPrefix: string): boolean {
  const prefix = urnPrefix.trim().toLowerCase().replace(/\/+$/, '');
  if (!prefix) return false;
  return permUrns.some((urn) => {
    const value = urn.trim().toLowerCase();
    return value === prefix || value.startsWith(`${prefix}/`);
  });
}

export const PERM = {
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
