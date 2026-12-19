import { describe, expect, it } from 'vitest';
import {
  counterpartId, directionLabel, reasonError, scopeText, spanDays, statusOf,
} from './delegate-view';
import type { DelegateRule } from '../api/delegate';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_700_000_000_000;

function rule(patch: Partial<DelegateRule> = {}): DelegateRule {
  return {
    id: '1',
    delegator_id: '100',
    delegatee_id: '200',
    app_code: null,
    process_key: null,
    start_ms: NOW - DAY,
    end_ms: NOW + DAY,
    enabled: true,
    active: true,
    reason: '出差',
    update_ms: NOW,
    mine: 'delegator',
    ...patch,
  };
}

describe('委托规则展示口径', () => {
  it('停用优先于时间判断', () => {
    expect(statusOf(rule({ enabled: false, start_ms: NOW + DAY }), NOW).key).toBe('disabled');
  });

  it('按服务端时刻区分未开始 / 生效中 / 已过期', () => {
    expect(statusOf(rule({ start_ms: NOW + 1 }), NOW).key).toBe('pending');
    expect(statusOf(rule(), NOW).key).toBe('active');
    expect(statusOf(rule({ end_ms: NOW }), NOW).key).toBe('expired');
  });

  it('方向与对方由 mine 决定，不猜本机用户', () => {
    expect(directionLabel(rule())).toBe('我委托出去');
    expect(counterpartId(rule())).toBe('200');
    expect(directionLabel(rule({ mine: 'delegatee' }))).toBe('别人委托给我');
    expect(counterpartId(rule({ mine: 'delegatee' }))).toBe('100');
  });

  it('范围两个维度都空时明确写「全部」，不留空白', () => {
    expect(scopeText(rule())).toBe('全部应用与流程');
    expect(scopeText(rule({ app_code: 'smw_test' }))).toBe('smw_test（全部流程）');
    expect(scopeText(rule({ process_key: 'leave' }))).toBe('leave（全部应用）');
    expect(scopeText(rule({ app_code: 'smw_test', process_key: 'leave' }))).toBe('smw_test / leave');
  });

  it('区间天数向上取整，倒置区间返回 0', () => {
    expect(spanDays(rule())).toBe(2);
    expect(spanDays(rule({ start_ms: NOW, end_ms: NOW + 1 }))).toBe(1);
    expect(spanDays(rule({ start_ms: NOW, end_ms: NOW }))).toBe(0);
  });

  it('原因必填且不超过上限', () => {
    expect(reasonError('  ')).toBeTruthy();
    expect(reasonError('外出培训')).toBeUndefined();
    expect(reasonError('x'.repeat(201))).toBeTruthy();
  });
});
