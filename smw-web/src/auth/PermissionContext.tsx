import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { isPermissionReady, matchPermUrn } from './permissions';
import { notifySessionExpired } from './sessionEvents';

interface AuthzCache {
  permUrns?: unknown;
}

export interface PermissionContextValue {
  permUrns: string[];
  loading: boolean;
  error?: string;
  /** 首轮 /me 已成功；localStorage 缓存不能提前挂载页面。 */
  ready: boolean;
  /** 仅用于显式本地开发配置；生产缺权限数据必须默认拒绝。 */
  permissive: boolean;
  can: (urn: string) => boolean;
  refresh: () => Promise<void>;
}

const PermissionContext = createContext<PermissionContextValue | null>(null);
const AUTHZ_CACHE_KEY = 'adm.auth.authz';
const AUTH_BASE = String(import.meta.env.VITE_AUTH_BASE ?? '').trim().replace(/\/+$/, '');
const DEV_PERMISSIVE = String(import.meta.env.VITE_DEV_PERMISSIVE ?? '').toLowerCase() === 'true';

function readCachedUrns(): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(AUTHZ_CACHE_KEY);
    if (!raw) return [];
    const value = JSON.parse(raw) as AuthzCache;
    return Array.isArray(value.permUrns) ? value.permUrns.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export function PermissionProvider({ children, initialPermUrns }: {
  children: ReactNode;
  /** 联邦宿主注入的 URN 优先；未注入时复用 adm 缓存/会话接口。 */
  initialPermUrns?: readonly string[];
}) {
  const [cached, setCached] = useState<string[]>(() => initialPermUrns ? [...initialPermUrns] : readCachedUrns());
  const [remote, setRemote] = useState<string[]>();
  const [fetched, setFetched] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const injected = initialPermUrns !== undefined;

  const refresh = useCallback(async () => {
    if (injected) return;
    if (!AUTH_BASE) {
      setCached(readCachedUrns());
      setFetched(true);
      return;
    }
    setLoading(true);
    setError(undefined);
    try {
      const response = await fetch(`${AUTH_BASE}/adm/auth/me`, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (response.status === 401) notifySessionExpired({ status: 401, source: 'me' });
      const body = await response.json() as { result?: number; code?: string; detail?: string; msg?: string; extra?: { permUrns?: string[] } };
      if (response.status !== 401 && body.code === 'ADM00005') {
        notifySessionExpired({ status: response.status, code: body.code, source: 'me' });
      }
      if (!response.ok || body.result !== 1) throw new Error(body.detail || body.msg || `权限服务 HTTP ${response.status}`);
      const urns = Array.isArray(body.extra?.permUrns) ? body.extra!.permUrns! : [];
      setRemote(urns);
      setFetched(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [injected]);

  useEffect(() => {
    if (injected) { setCached([...initialPermUrns]); return; }
    const onStorage = (event: StorageEvent) => {
      if (event.key === AUTHZ_CACHE_KEY) setCached(readCachedUrns());
    };
    globalThis.addEventListener('storage', onStorage);
    void refresh();
    return () => globalThis.removeEventListener('storage', onStorage);
  }, [injected, initialPermUrns, refresh]);

  const permUrns = injected ? cached : remote ?? cached;
  const ready = isPermissionReady(injected, fetched);
  const can = useCallback(
    (urn: string) => DEV_PERMISSIVE || (ready && matchPermUrn(permUrns, urn)),
    [permUrns, ready],
  );
  const value = useMemo(() => ({
    permUrns, loading, error, ready, permissive: DEV_PERMISSIVE, can, refresh,
  }), [permUrns, loading, error, ready, can, refresh]);
  return <PermissionContext.Provider value={value}>{children}</PermissionContext.Provider>;
}

export function useCan(urn: string): boolean {
  return usePermission().can(urn);
}

export function usePermission(): PermissionContextValue {
  const value = useContext(PermissionContext);
  if (!value) throw new Error('usePermission 必须在 PermissionProvider 内使用');
  return value;
}

/** 写按钮统一提示；不禁用只读操作。 */
export function permissionTitle(canPerform: boolean, loading = false): string | undefined {
  if (loading) return '正在加载权限…';
  return canPerform ? undefined : '当前账号缺少该操作权限（后端仍会再次校验）';
}
