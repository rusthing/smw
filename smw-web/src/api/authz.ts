import { get, post } from './client';
import type { PageQuery as PlatformQuery } from '../lib/api-types';

/**
 * 列表查询参数：分页与列筛选一律 Bean Searcher 口径（`_page` / `_size` / `字段-op`）。
 *
 * 直接用平台的 `PageQuery`，不在本模块另立一份 —— 两份索引签名一宽一窄，
 * 拼好的参数传不进 state，最后只能靠类型断言糊过去。
 */
export type PageQuery = PlatformQuery;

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
  /** 筛选后的精确总数 */
  total: number;
  /** 实际页码（1 基），后端会把越界页码夹到最后一页 */
  page: number;
  size: number;
}

export type AppGrantPage = GrantPage<AppGrant>;
export type SubprocessGrantPage = GrantPage<SubprocessGrant>;

export type AppGrantPageQuery = PageQuery;

export type SubprocessGrantPageQuery = PageQuery;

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

/** 只发标量：列筛选的多值是 `字段-0` / `字段-1` 形式，不靠同名参数重复。 */
function withParams(path: string, values: PageQuery): string {
  const params = new URLSearchParams();
  Object.entries(values).forEach(([key, value]) => {
    if (value === undefined || value === null || value === '') return;
    if (Array.isArray(value)) return;
    params.set(key, String(value));
  });
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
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
