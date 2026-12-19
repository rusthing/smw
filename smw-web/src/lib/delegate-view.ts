import type { DelegateRule } from '../api/delegate';

/**
 * 委托规则的展示口径。
 *
 * 这些判断都只依赖规则本身和服务端给的 `now_ms`，不读浏览器时钟：
 * 多副本部署下前端时钟偏几分钟就会把「刚生效」显示成「未开始」。
 */
export type DelegateStatusKey = 'active' | 'pending' | 'expired' | 'disabled';

export interface DelegateStatus {
  key: DelegateStatusKey;
  text: string;
  color: string;
}

export function statusOf(rule: DelegateRule, nowMs: number): DelegateStatus {
  if (!rule.enabled) return { key: 'disabled', text: '已停用', color: 'default' };
  if (nowMs < rule.start_ms) return { key: 'pending', text: '未开始', color: 'gold' };
  if (nowMs >= rule.end_ms) return { key: 'expired', text: '已过期', color: 'default' };
  return { key: 'active', text: '生效中', color: 'success' };
}

/** 规则的方向由服务端判定，前端不拿自己的用户 ID 去猜。 */
export function directionLabel(rule: DelegateRule): string {
  return rule.mine === 'delegator' ? '我委托出去' : '别人委托给我';
}

/** 与我相对的那一方：我委托出去时是代理人，委托给我时是被代理人。 */
export function counterpartId(rule: DelegateRule): string {
  return rule.mine === 'delegator' ? rule.delegatee_id : rule.delegator_id;
}

/** 规则范围：两个维度都可以留空，空即「不限」。 */
export function scopeText(rule: DelegateRule): string {
  const app = rule.app_code?.trim();
  const process = rule.process_key?.trim();
  if (app && process) return `${app} / ${process}`;
  if (app) return `${app}（全部流程）`;
  if (process) return `${process}（全部应用）`;
  return '全部应用与流程';
}

/** 区间天数，用于列表里给个量级；不足一天按一天算。 */
export function spanDays(rule: DelegateRule): number {
  const span = rule.end_ms - rule.start_ms;
  if (span <= 0) return 0;
  return Math.ceil(span / (24 * 60 * 60 * 1000));
}

/** 停用原因与新建原因同一套约束：非空且不太长。 */
export const REASON_MAX = 200;

export function reasonError(value: string | undefined | null): string | undefined {
  const text = (value ?? '').trim();
  if (!text) return '请填写原因，代理人与被代理人都要能看懂这次委托的由来';
  if (text.length > REASON_MAX) return `原因不能超过 ${REASON_MAX} 个字`;
  return undefined;
}
