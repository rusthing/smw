/**
 * # smw 业务请求适配层
 *
 * 传输、认证头、401 处理、`Ro` 信封与 u64 还原全部走 kit `lib/http.ts`；
 * 本文件只保留 smw 页面既有的 `SmwApiError`（带业务 code），供页面按 code 分支。
 */
import { ApiError, request as kitRequest } from '@/lib/http';

export interface Ro<T> {
  result?: number;
  code?: string;
  msg?: string;
  detail?: string;
  extra?: T;
}

export class SmwApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, code = 'SMW_REQUEST_FAILED', status = 0) {
    super(message);
    this.name = 'SmwApiError';
    this.code = code;
    this.status = status;
  }
}

/** 把 kit 的 ApiError 翻成带业务 code 的 SmwApiError，页面沿用 `cause.code` 分支。 */
function toSmwError(cause: unknown): SmwApiError {
  if (cause instanceof SmwApiError) return cause;
  if (cause instanceof ApiError) {
    const code = cause.status === 403 && !cause.code ? 'SMW_FORBIDDEN' : cause.code || 'SMW_BUSINESS_ERROR';
    return new SmwApiError(cause.message, code, cause.status);
  }
  return new SmwApiError(cause instanceof Error ? cause.message : String(cause));
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { body, ...rest } = init;
  // 旧调用方把 JSON 当字符串传，kit 侧要求对象才能做 u64 还原。
  const payload = typeof body === 'string' && body ? JSON.parse(body) as unknown : body ?? undefined;
  try {
    return (await kitRequest<T>(path, { ...rest, body: payload })) as T;
  } catch (cause) {
    throw toSmwError(cause);
  }
}

export function post<T>(path: string, value: unknown): Promise<T> {
  return request<T>(path, { method: 'POST', body: JSON.stringify(value) });
}

export function get<T>(path: string): Promise<T> {
  return request<T>(path, { method: 'GET' });
}
