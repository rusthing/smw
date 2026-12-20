import { get, post } from './client';
import type { PageQuery } from '../lib/api-types';
import type {
  CommandPage, CommandRecord, CommandResult, CompensationCreateResult, CompensationOperation,
  CompensationPage, DefinitionPage, DefinitionVersionPage, EndpointPage, HistoryPage, InstanceAdminAction,
  InstanceAdminResult, InstanceDetail, InstanceLinkPage, InstancePage,
  RetrySubprocessResultResult,
  TrialResult, ValidationResult,
} from './types';
import {
  instanceQueryParams,
  instanceSearchParams,
  type InstanceSearchQuery,
} from '../pages/instanceQueryModel';

/** 流程定义列表参数：应用域 + 平台扁平分页/列筛选口径。 */
export type DefinitionSearchQuery = { app_code: string } & Record<
  string,
  string | number | boolean | null | undefined
>;

export interface MigrationMappings {
  active_states?: Record<string, string>;
  tasks?: Record<string, string>;
  timers?: Record<string, string>;
}

export const workflowApi = {
  validate: (definition: unknown) => post<ValidationResult>('/smw/definition/validate', { definition }),
  trial: (input: {
    definition: unknown;
    snapshot?: unknown;
    active_states?: string[];
    variables?: Record<string, unknown>;
    event: string;
    event_payload?: Record<string, unknown>;
    command_payload?: Record<string, unknown>;
  }) => post<TrialResult>('/smw/definition/trial', input),
  diff: (oldDefinition: unknown, newDefinition: unknown) => post<unknown>('/smw/definition/diff', { old: oldDefinition, new: newDefinition }),
  publish: (definition: unknown, commandId: string, remark?: string) => post<{
    definition_id: string;
    version_id: string;
    version_no: number;
    normalized_hash: string;
  }>('/smw/definition/publish', { definition, command_id: commandId, remark }),
  saveDraft: (definition: unknown, remark?: string) => post<{
    definition_id: string;
    version_id: string;
    version_no: number;
    normalized_hash: string;
  }>('/smw/definition/draft', { definition, remark }),
  definitions: (query: DefinitionSearchQuery) => {
    const params = new URLSearchParams();
    Object.entries(query).forEach(([key, value]) => {
      if (value === undefined || value === null || value === '') return;
      params.set(key, String(value));
    });
    return get<DefinitionPage>(`/smw/definition/search/page?${params}`);
  },
  versions: (appCode: string, definitionId: string, limit = 50, offset = 0) =>
    get<DefinitionVersionPage>(`/smw/definition/${encodeURIComponent(definitionId)}/versions?app_code=${encodeURIComponent(appCode)}&limit=${limit}&offset=${offset}`),
  versionDetail: (appCode: string, versionId: string) =>
    get<{ app_code?: string; definition: unknown; version_no: number; version_id: string; version_status: number }>(`/smw/definition/version/${encodeURIComponent(versionId)}?app_code=${encodeURIComponent(appCode)}`),
  setDefinitionEnabled: (appCode: string, definitionId: string, enabled: boolean, reason: string) =>
    post<unknown>(`/smw/definition/${encodeURIComponent(definitionId)}/enabled`, { app_code: appCode, enabled, reason }),
  deleteDefinition: (appCode: string, definitionId: string, reason: string) =>
    post<unknown>(`/smw/definition/${encodeURIComponent(definitionId)}/delete`, { app_code: appCode, reason }),
  endpoints: (appCode: string, params: PageQuery = {}) => {
    const query = new URLSearchParams({ app_code: appCode });
    Object.entries(params).forEach(([key, value]) => {
      // 列筛选的空值条件是标记位（`ey`/`ny`），不能当空串丢掉
      if (value === undefined || value === null || value === '') return;
      query.set(key, String(value));
    });
    return get<EndpointPage>(`/smw/endpoint/search/page?${query}`);
  },
  saveEndpoint: (input: {
    app_code: string; endpoint_code: string; name: string; base_url: string;
    auth_type: number; secret_ref?: string; header_allowlist: string[];
    network_policy: Record<string, unknown>; timeout_ms: number;
    max_response_bytes: number; remark?: string;
  }) => post<unknown>('/smw/endpoint/save', input),
  setEndpointEnabled: (appCode: string, endpointId: string, enabled: boolean, reason: string) =>
    post<unknown>(`/smw/endpoint/${encodeURIComponent(endpointId)}/enabled`, { app_code: appCode, enabled, reason }),
  start: (input: {
    app_code: string;
    process_key: string;
    command_id: string;
    business_key?: string;
    input?: Record<string, unknown>;
    variables?: Record<string, unknown>;
    definition_version?: number;
  }) => post<CommandResult>('/smw/instance/start', input),
  /** 发起人撤回：本人把还在流程里的单据整单作废（服务端核 creater_id）。 */
  withdrawInstance: (instanceId: string, input: { app_code: string; command_id: string; reason?: string }) =>
    post<CommandResult & { notification?: { dispatched?: boolean; reason?: string | null } }>(
      `/smw/instance/${encodeURIComponent(instanceId)}/withdraw`,
      input,
    ),
  sendEvent: (instanceId: string, input: {
    app_code: string;
    command_id: string;
    event: string;
    event_payload?: Record<string, unknown>;
    expected_revision?: number;
  }) => post<CommandResult>(`/smw/instance/${encodeURIComponent(instanceId)}/event`, input),
  adminInstance: (instanceId: string, action: InstanceAdminAction, input: {
    command_id: string;
    reason: string;
    expected_revision?: number;
  }) => post<InstanceAdminResult>(
    `/smw/instance/${encodeURIComponent(instanceId)}/${action}`,
    input,
  ),
  instances: (query: InstanceSearchQuery) =>
    get<InstancePage>(`/smw/instance/search/page?${instanceSearchParams(query)}`),
  commands: (query: {
    app_code: string; instance_id?: string; command_id?: string; record_id?: string;
    operator_id?: string; status?: number; command_type?: number; source?: string;
    create_ms_from?: number; create_ms_to?: number; limit?: number; offset?: number;
  }) => {
    const params = instanceQueryParams(query, query.limit ?? 20, query.offset ?? 0);
    return get<CommandPage>(`/smw/command/page?${params}`);
  },
  /** 命令记录列表（表头列筛选口径）：`/search/page` 才认 `字段-op` 条件。 */
  searchCommands: (
    query: { app_code: string; instance_id?: string; limit?: number; offset?: number } & PageQuery,
  ) => {
    const params = instanceQueryParams(query, query.limit ?? 20, query.offset ?? 0);
    return get<CommandPage>(`/smw/command/search/page?${params}`);
  },
  command: (appCode: string, recordId: string) =>
    get<CommandRecord>(`/smw/command/${encodeURIComponent(recordId)}?app_code=${encodeURIComponent(appCode)}`),
  instance: (appCode: string, id: string) => get<InstanceDetail>(`/smw/instance/${encodeURIComponent(id)}?app_code=${encodeURIComponent(appCode)}`),
  compensations: (appCode: string, instanceId: string) => {
    const params = new URLSearchParams({ app_code: appCode });
    return get<CompensationPage>(`/smw/instance/${encodeURIComponent(instanceId)}/compensations?${params}`);
  },
  createCompensations: (instanceId: string, input: { app_code: string; reason: string }) =>
    post<CompensationCreateResult>(
      `/smw/instance/${encodeURIComponent(instanceId)}/compensate`,
      input,
    ),
  instanceLinks: (appCode: string, instanceId: string) => {
    const params = new URLSearchParams({ app_code: appCode });
    return get<InstanceLinkPage>(`/smw/instance/${encodeURIComponent(instanceId)}/links?${params}`);
  },
  retrySubprocessResult: (linkId: string, input: {
    app_code: string;
    command_id: string;
    reason: string;
    expected_revision?: number;
  }) => post<RetrySubprocessResultResult>(
    `/smw/subprocess/link/${encodeURIComponent(linkId)}/retry-result`,
    input,
  ),
  operateCompensation: (jobId: string, operation: CompensationOperation, input: {
    app_code: string;
    reason: string;
  }) => post<unknown>(`/smw/compensation/${encodeURIComponent(jobId)}/${operation}`, input),
  migrationDryRun: (appCode: string, instanceId: string, targetVersion: number, mappings?: MigrationMappings) => {
    const params = new URLSearchParams({ app_code: appCode, target_version: String(targetVersion) });
    if (mappings) params.set('mappings', JSON.stringify(mappings));
    return get<unknown>(`/smw/instance/${encodeURIComponent(instanceId)}/migration/dry-run?${params}`);
  },
  migrateInstance: (appCode: string, instanceId: string, input: {
    target_version: number; reason: string; command_id: string; mappings?: MigrationMappings;
  }) => post<unknown>(`/smw/instance/${encodeURIComponent(instanceId)}/migrate-version`, { app_code: appCode, ...input }),
  history: (appCode: string, id: string, limit = 100, beforeMs?: number, beforeId?: string) => {
    const params = new URLSearchParams({ app_code: appCode, limit: String(limit) });
    if (beforeMs !== undefined) params.set('before_ms', String(beforeMs));
    if (beforeId !== undefined) params.set('before_id', beforeId);
    return get<HistoryPage>(`/smw/instance/${encodeURIComponent(id)}/history?${params}`);
  },
};
