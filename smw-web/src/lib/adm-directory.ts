/**
 * smw-web 侧对 ADM 账户的最小只读依赖。
 *
 * 长期委托必须知道「我是谁」（被代理人只能是自己）和「代理人是谁」，
 * 这两件事只有 ADM 有；这里只读 `auth/me` 与 `user/list`，不碰用户维护接口。
 * 拉不到时调用方应退回手填用户 ID，而不是让整个待办页失败。
 */
const AUTH_BASE = String(import.meta.env.VITE_AUTH_BASE ?? '').trim().replace(/\/+$/, '');

interface Ro<T> {
  result?: number;
  code?: string;
  msg?: string;
  detail?: string;
  extra?: T;
}

export interface AdmDirectoryUser {
  id: string;
  name: string;
  enabled: boolean;
}

async function readJson<T>(path: string): Promise<T> {
  if (!AUTH_BASE) throw new Error('未配置 VITE_AUTH_BASE，无法读取账户目录');
  const response = await fetch(`${AUTH_BASE}${path}`, {
    credentials: 'include',
    headers: { Accept: 'application/json' },
  });
  let body: Ro<T> | null = null;
  try {
    body = (await response.json()) as Ro<T>;
  } catch {
    throw new Error(`账户目录返回了无法解析的响应（HTTP ${response.status}）`);
  }
  if (!response.ok || body?.result !== 1) {
    throw new Error(body?.detail || body?.msg || `账户目录请求失败（HTTP ${response.status}）`);
  }
  return body.extra as T;
}

export async function fetchCurrentUser(): Promise<{ id: string; name?: string }> {
  const me = await readJson<{ user?: { id?: string | number; name?: string } }>('/adm/auth/me');
  const id = me?.user?.id;
  if (id === undefined || id === null || String(id) === '') {
    throw new Error('登录会话里没有用户标识');
  }
  return { id: String(id), name: me?.user?.name };
}

/** 启用中的账号，按登录名升序：委托对象只能是能登录的人。 */
export async function fetchDirectoryUsers(): Promise<AdmDirectoryUser[]> {
  const rows = await readJson<Array<{ id?: string | number; name?: string; enabled?: boolean }>>(
    '/adm/user/list?_orderBy=name:asc',
  );
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((row) => row.enabled !== false && row.id !== undefined && row.id !== null)
    .map((row) => ({ id: String(row.id), name: row.name ?? String(row.id), enabled: true }));
}
