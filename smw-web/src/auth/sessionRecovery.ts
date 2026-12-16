export const AUTHZ_CACHE_KEY = 'adm.auth.authz';
const SESSION_CACHE_KEY = 'adm.auth.session';
const DEFAULT_ADM_LOGIN_BASE = '/adm-rs-web/';

function safeBasePath(raw: string, fallback: string): string {
  const value = raw.trim();
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\') || /[\u0000-\u001f]/.test(value)) {
    return fallback;
  }
  const normalized = value.replace(/^\/+|\/+$/g, '');
  return normalized ? `/${normalized}/` : '/';
}

/** BrowserRouter 的 location 不含 basename；回跳 adm 时必须补回 `/smw-web`。 */
export function buildReturnPath(pathname: string, search: string, publicBase: string): string {
  const base = safeBasePath(publicBase, '/');
  const appRoot = base === '/' ? '' : base.replace(/\/$/, '');
  const path = pathname.startsWith('/') ? pathname : `/${pathname}`;
  const normalized = path === '/' ? '' : path.replace(/^\/+/, '/');
  const suffix = search.startsWith('?') || search === '' ? search : `?${search}`;
  return `${appRoot}${normalized}${suffix}` || '/';
}

export function buildAdmLoginUrl(returnPath: string, admLoginBase = DEFAULT_ADM_LOGIN_BASE): string {
  const base = safeBasePath(admLoginBase, DEFAULT_ADM_LOGIN_BASE);
  return `${base.replace(/\/$/, '')}/login?returnUrl=${encodeURIComponent(returnPath)}`;
}

/** 401 后同时清权限与本地会话，避免 adm 登录页把未到期的本地残留当成已登录。 */
export function clearAdmSession(storage?: Storage): void {
  try {
    const store = storage ?? globalThis.localStorage;
    store.removeItem(AUTHZ_CACHE_KEY);
    store.removeItem(SESSION_CACHE_KEY);
  } catch {
    // localStorage getter/removeItem 都可能抛错；仍必须允许跳转登录。
  }
}

interface StoredSession { expireMs?: string | number }

/** adm 登录后写入同源会话；没有会话时不在这里判定，交给 /me 的 401。 */
export function storedSessionExpired(storage?: Storage, now = Date.now()): boolean {
  try {
    const raw = (storage ?? globalThis.localStorage).getItem(SESSION_CACHE_KEY);
    if (!raw) return false;
    const session = JSON.parse(raw) as StoredSession;
    const expire = Number(session.expireMs);
    return Number.isFinite(expire) && expire > 0 && expire <= now;
  } catch {
    return false;
  }
}

export function startStandaloneSessionWatch(onExpired: () => void, intervalMs = 60_000): () => void {
  const timer = globalThis.setInterval(() => {
    if (storedSessionExpired()) onExpired();
  }, intervalMs);
  return () => globalThis.clearInterval(timer);
}
