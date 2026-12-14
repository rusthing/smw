import type { InstanceLink } from '../api/types';

export interface RetryResultAvailability {
  allowed: boolean;
  reason?: string;
}

/** 与 runtime validate_manual_retry_link 的准入诊断保持一致。 */
export function retryResultAvailability(
  parentStatus: number | undefined,
  link: InstanceLink,
): RetryResultAvailability {
  if (parentStatus !== 1) {
    return {
      allowed: false,
      reason: parentStatus === 7
        ? '父实例卡在状态 7，请先完成 Unstick'
        : '仅运行中（状态 1）的父实例可重投结果',
    };
  }
  if (link.status === 1) return { allowed: true };
  if (link.status !== 3) {
    return { allowed: false, reason: '已完成、取消、超时、保留、忽略或其他终态 link 不可重投' };
  }
  const result = link.result && typeof link.result === 'object' && !Array.isArray(link.result)
    ? link.result as Record<string, unknown>
    : undefined;
  const retryable = result?.step_limit === true
    || result?.error_code === 'SMW_STEP_LIMIT_EXCEEDED'
    || result?.result_redelivery_required === true;
  if (!retryable) {
    return { allowed: false, reason: '该失败 link 不是 StepLimit/结果回灌失败，失败策略收敛后不可重投' };
  }
  return { allowed: true };
}

export function createResultRetryCommandId(linkId: string): string {
  const random = globalThis.crypto?.randomUUID?.()
    ?? `retry-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `retry-result:${linkId}:${random}`.slice(0, 128);
}
