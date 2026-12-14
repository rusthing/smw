import { get, post } from './client';

/** 1=业务主体数据域，2=服务调用主体；仅为分类，不代表界面已验证主体可信度。 */
export type AppGrantKind = 1 | 2;

export interface AppGrant {
  id: string;
  app_code: string;
  subject: string;
  grant_kind: AppGrantKind;
  enabled: boolean;
  expires_ms?: number | null;
  granted_by: string;
  reason: string;
  update_ms: number;
}

export interface SubprocessGrant {
  id: string;
  caller_subject: string;
  source_app_code: string;
  source_process_key: string;
  target_app_code: string;
  target_process_key: string;
  enabled: boolean;
  expires_ms?: number | null;
  granted_by: string;
  reason: string;
  update_ms: number;
}

export interface GrantPage<T> {
  items: T[];
  /** 新版本后端返回精确总数；缺省时前端只能使用无总数的上一页/下一页。 */
  total?: number;
  limit: number;
  offset: number;
}

export type AppGrantPage = GrantPage<AppGrant>;
export type SubprocessGrantPage = GrantPage<SubprocessGrant>;

export interface AppGrantPageQuery {
  app_code?: string;
  subject?: string;
  limit?: number;
  offset?: number;
}

export interface SubprocessGrantPageQuery {
  source_app_code?: string;
  target_app_code?: string;
  caller_subject?: string;
  limit?: number;
  offset?: number;
}

export interface SaveAppGrantInput {
  app_code: string;
  subject: string;
  grant_kind: AppGrantKind;
  reason: string;
  expires_ms?: number | null;
}

export interface SaveSubprocessGrantInput {
  caller_subject: string;
  source_app_code: string;
  source_process_key: string;
  target_app_code: string;
  target_process_key: string;
  reason: string;
  expires_ms?: number | null;
}

export interface GrantMutationResult {
  id?: string;
  enabled: boolean;
}

function withParams(path: string, values: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  Object.entries(values).forEach(([key, value]) => {
    if (value !== undefined && value !== '') params.set(key, String(value));
  });
  return `${path}?${params}`;
}

export const authzApi = {
  appPage: (query: AppGrantPageQuery) => get<AppGrantPage>(
    withParams('/smw/authz/app/page', { ...query }),
  ),

  saveApp: (input: SaveAppGrantInput) => post<GrantMutationResult>(
    '/smw/authz/app/save', input,
  ),

  revokeApp: (id: string, reason: string) => post<GrantMutationResult>(
    `/smw/authz/app/${encodeURIComponent(id)}/revoke`, { reason },
  ),

  subprocessPage: (query: SubprocessGrantPageQuery) => get<SubprocessGrantPage>(
    withParams('/smw/authz/subprocess/page', { ...query }),
  ),

  saveSubprocess: (input: SaveSubprocessGrantInput) => post<GrantMutationResult>(
    '/smw/authz/subprocess/save', input,
  ),

  revokeSubprocess: (id: string, reason: string) => post<GrantMutationResult>(
    `/smw/authz/subprocess/${encodeURIComponent(id)}/revoke`, { reason },
  ),
};
