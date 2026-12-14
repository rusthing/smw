import type { CompensationCreateResult } from '../api/types';
import { errorText } from './errorText';

export const COMPENSATION_CREATE_BUSY_KEY = 'compensation:create';
export const COMPENSATION_CREATE_REASON_MAX = 500;
export const COMPENSATION_CREATE_REASON_REQUIRED = '请填写生成补偿的原因';
export const COMPENSATION_CREATE_REASON_TOO_LONG = '原因不能超过 500 字';
export const COMPENSATION_CREATE_BUSY_MESSAGE = '操作正在提交，请勿重复提交';

export type CompensationReasonValidation =
  | { ok: true; reason: string }
  | { ok: false; message: string };

// 与 Rust is_compensation_reason_whitespace 完全相同的 Unicode White_Space 集合。
// U+0085 会被移除；U+FEFF 不在集合内，不能使用 JS 原生 trim 代替。
const REASON_LEADING_WHITESPACE = /^[\u0009-\u000D\u0020\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/;
const REASON_TRAILING_WHITESPACE = /[\u0009-\u000D\u0020\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+$/;

export function normalizeCompensationReason(value: string): string {
  return value.replace(REASON_LEADING_WHITESPACE, '').replace(REASON_TRAILING_WHITESPACE, '');
}

export function compensationReasonLength(value: string): number {
  return Array.from(normalizeCompensationReason(value)).length;
}

export function validateCompensationReason(value: unknown): CompensationReasonValidation {
  if (typeof value !== 'string') {
    return { ok: false, message: COMPENSATION_CREATE_REASON_REQUIRED };
  }
  const reason = normalizeCompensationReason(value);
  if (!reason) {
    return { ok: false, message: COMPENSATION_CREATE_REASON_REQUIRED };
  }
  // 与 Rust chars().count() 一致：按 Unicode 码点而非 UTF-16 code units。
  if (compensationReasonLength(reason) > COMPENSATION_CREATE_REASON_MAX) {
    return { ok: false, message: COMPENSATION_CREATE_REASON_TOO_LONG };
  }
  return { ok: true, reason };
}

export function compensationCreateDisabled(busyKey: string | undefined, instanceId?: string): boolean {
  return !instanceId || !!busyKey;
}

export function compensationCreateSuccessText(result: CompensationCreateResult): string {
  if (result.created_count === 0) {
    return result.existing_count > 0
      ? `没有新增，已有 ${result.existing_count} 条补偿计划`
      : '没有新增，已有 0 条补偿计划；未发现可补偿的成功正向动作';
  }
  return `补偿计划已生成：新增 ${result.created_count} 条，已有 ${result.existing_count} 条补偿作业`;
}

export interface ExecuteCompensationCreateInput {
  instanceId: string;
  appCode: string;
  reason: string;
}

export interface ExecuteCompensationCreateDependencies {
  create: (instanceId: string, input: { app_code: string; reason: string }) => Promise<CompensationCreateResult>;
  refreshCompensations: (instanceId: string) => Promise<void>;
  refreshAuditAndHistory: (result: CompensationCreateResult) => void;
}

/** 成功响应即使 created_count=0 也包含审计，因此所有成功结果都刷新补偿、命令与历史。 */
export async function executeCompensationCreate(
  input: ExecuteCompensationCreateInput,
  dependencies: ExecuteCompensationCreateDependencies,
): Promise<CompensationCreateResult> {
  const result = await dependencies.create(input.instanceId, {
    app_code: input.appCode,
    reason: input.reason,
  });
  dependencies.refreshAuditAndHistory(result);
  await dependencies.refreshCompensations(input.instanceId);
  return result;
}

export function compensationCreateFailureText(cause: unknown): string {
  return errorText(cause);
}
