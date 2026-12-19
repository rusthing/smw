import { get, post } from './client';

/**
 * 长期委托规则：把「我的待办」在一段时间内交给另一个人看和办。
 *
 * 规则只影响待办的可见与可办，不搬动任务主体、不产生新任务；因此这里既没有
 * 管理员代设入口，也没有批量生效接口——被代理人本人发起，代理人可主动退回。
 */
export interface DelegateRule {
  id: string;
  delegator_id: string;
  delegatee_id: string;
  app_code?: string | null;
  process_key?: string | null;
  start_ms: number;
  end_ms: number;
  enabled: boolean;
  /** 服务端按当前时刻算好的结果，前端不再自己比时间。 */
  active: boolean;
  reason?: string | null;
  update_ms: number;
  /** `delegator` 表示我把待办委托出去，`delegatee` 表示别人委托给我。 */
  mine: 'delegator' | 'delegatee';
}

export interface DelegateRulePage {
  items: DelegateRule[];
  total: number;
  limit: number;
  offset: number;
  now_ms: number;
}

export interface DelegateRuleQuery {
  /** 只看我在用的规则；默认连停用记录一起返回，便于追溯。 */
  enabled_only?: boolean;
  app_code?: string;
  limit?: number;
  offset?: number;
}

export interface SaveDelegateRuleInput {
  /** 被代理人；自助场景必须是本人。 */
  delegator_id: string;
  delegatee_id: string;
  app_code?: string | null;
  process_key?: string | null;
  start_ms: number;
  end_ms: number;
  reason: string;
}

export const delegateApi = {
  page: (query: DelegateRuleQuery = {}) => {
    const params = new URLSearchParams();
    if (query.enabled_only) params.set('enabled_only', 'true');
    if (query.app_code) params.set('app_code', query.app_code);
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    if (query.offset !== undefined) params.set('offset', String(query.offset));
    return get<DelegateRulePage>(`/smw/delegate/page?${params}`);
  },

  save: (input: SaveDelegateRuleInput) => post<{ id: string; enabled: boolean }>(
    '/smw/delegate/save',
    {
      ...input,
      app_code: input.app_code || null,
      process_key: input.process_key || null,
    },
  ),

  revoke: (id: string, reason: string) => post<{ id: string; enabled: boolean }>(
    `/smw/delegate/${encodeURIComponent(id)}/revoke`,
    { reason },
  ),
};
