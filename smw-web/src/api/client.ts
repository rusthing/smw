import { notifySessionExpired } from '../auth/sessionEvents';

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

const API_BASE = import.meta.env.VITE_API_BASE?.replace(/\/$/, '') ?? '';

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...init?.headers,
    },
  });
  // 网关可能用空体/HTML 登录页拒绝请求；必须在 JSON 解析前通知，否则会跳过会话清理。
  if (response.status === 401) notifySessionExpired({ status: 401, path });
  let body: Ro<T> | null = null;
  try {
    body = (await response.json()) as Ro<T>;
  } catch {
    throw new SmwApiError(`服务返回了无法解析的响应（HTTP ${response.status}）`, 'SMW_BAD_RESPONSE', response.status);
  }
  if (!response.ok || body.result !== 1) {
    if (response.status !== 401 && body.code === 'ADM00005') {
      notifySessionExpired({ status: response.status, code: body.code, path });
    }
    const code = response.status === 403 && !body.code ? 'SMW_FORBIDDEN' : body.code || 'SMW_BUSINESS_ERROR';
    const fallback = response.status === 403
      ? '无功能权限或应用域访问权限'
      : response.status === 401 ? '登录状态缺失或已失效' : `请求失败（HTTP ${response.status}）`;
    throw new SmwApiError(body.detail || body.msg || fallback, code, response.status);
  }
  return body.extra as T;
}

export function post<T>(path: string, value: unknown): Promise<T> {
  return request<T>(path, { method: 'POST', body: JSON.stringify(value) });
}

export function get<T>(path: string): Promise<T> {
  return request<T>(path, { method: 'GET' });
}
