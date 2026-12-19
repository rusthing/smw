import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { admAuthApi } from "@/lib/adm-api";
import {
  SESSION_EXPIRED_EVENT,
  clearAuthz,
  clearSession,
  readAuthz,
  readSession,
  saveAuthz,
  saveSession,
} from "@/lib/auth-storage";
import { loginWithPassword, logoutRemote, startSessionWatch } from "@/lib/auth-core";
import { onUnauthorized } from "@/lib/http";
import type { AdmMeContract, Authz as SharedAuthz } from "@/lib/adm-contract";
import type { AuthSession } from "@/lib/types";
import { isFreshAuthz, matchPermUrn } from "@/auth/perm";
import { appConfig } from "@/app.config";

interface AuthContextValue<TAuthz extends SharedAuthz = SharedAuthz> {
  session: AuthSession | null;
  /** 401 / ADM00005 后置为 true，登录页据此提示「登录已失效」。 */
  sessionExpired: boolean;
  authz: TAuthz | null;
  authzError: string | null;
  /** 兼容 dtw 旧接口：开发 ephemeral 兜底原因；正式授权为 null。 */
  authzBuiltin: string | null;
  authzLoading: boolean;
  authzFresh: boolean;
  login: (account: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshAuthz: () => Promise<void>;
  hasPerm: (urnPrefix: string) => boolean;
  updateSession: (patch: Partial<AuthSession>) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/** 把 `/adm/auth/me` 聚合结果换成前端鉴权视图，并核对用户，避免串用上一位用户缓存。 */
async function loadAuthz(expectedUserId: string): Promise<SharedAuthz> {
  const me: AdmMeContract | undefined = await admAuthApi.me();
  if (!me) throw new Error("没有取到账号权限信息，请重新登录");
  if (me.user?.id !== expectedUserId) {
    throw new Error("账号信息与当前登录状态不一致，请重新登录");
  }
  return {
    userId: me.user.id,
    roles: me.roles ?? [],
    perms: me.perms ?? [],
    menus: me.menus ?? [],
    permUrns: me.permUrns ?? [],
    scopes: me.scopes ?? [],
    dashboard: me.dashboard,
    loadedAt: String(Date.now()),
  };
}

/** 旧版本缓存缺 menus/scopes 或 perms[].urns 时直接作废。 */
function cachedAuthzFor(userId: string): SharedAuthz | undefined {
  const cached = readAuthz();
  if (!cached || cached.userId !== userId) return undefined;
  if (!Array.isArray(cached.menus) || !Array.isArray(cached.scopes)) return undefined;
  if (!Array.isArray(cached.perms) || !cached.perms.every((perm) => Array.isArray(perm.urns))) {
    return undefined;
  }
  return cached;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const [session, setSession] = useState<AuthSession | null>(() => readSession());
  const [sessionExpired, setSessionExpired] = useState(false);
  const sessionKey = session?.userId ?? null;

  const authzQuery = useQuery<SharedAuthz>({
    queryKey: ["authz", sessionKey],
    queryFn: async () => {
      try {
        return await loadAuthz(session!.userId);
      } catch (error) {
        const reason = error instanceof Error ? error.message : "权限信息加载失败";
        const fallback = appConfig.authzFallback?.(session!.userId, reason);
        if (fallback) return fallback;
        throw error;
      }
    },
    enabled: Boolean(session),
    staleTime: 0,
    initialDataUpdatedAt: 0,
    retry: 0,
    initialData: () => (session ? cachedAuthzFor(session.userId) : undefined),
  });

  const authz = authzQuery.data ?? null;
  const authzFresh = isFreshAuthz(Boolean(session), authzQuery);
  const authzError = authzQuery.error
    ? authzQuery.error instanceof Error
      ? authzQuery.error.message
      : "权限信息加载失败"
    : null;
  const authzLoading = Boolean(session) && authzQuery.isPending && !authz;
  const authzBuiltin = authz?.ephemeral
    ? ((authz as SharedAuthz & { reason?: string }).reason ?? "开发内置菜单")
    : null;

  useEffect(() => {
    // ephemeral 菜单只保存在内存，不能污染真实授权缓存。
    if (authzQuery.data && !authzQuery.data.ephemeral) saveAuthz(authzQuery.data);
  }, [authzQuery.data]);

  /** 401 / ADM00005 / 本地过期：清会话、清查询缓存并带原地址回登录页。 */
  useEffect(() => {
    const onExpired = () => {
      if (!session) return;
      clearSession();
      clearAuthz();
      queryClient.clear();
      setSession(null);
      setSessionExpired(true);
      if (location.pathname !== "/login") {
        const returnUrl = `${location.pathname}${location.search}`;
        navigate(`/login?returnUrl=${encodeURIComponent(returnUrl)}`, { replace: true });
      }
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    // dtw 业务 HTTP 的 401 / ADM00005 走同一套清理，且保留 onUnauthorized 扩展点。
    const offHttp = onUnauthorized(onExpired);
    return () => {
      window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
      offHttp();
    };
  }, [session, navigate, location.pathname, location.search, queryClient]);

  useEffect(() => startSessionWatch(), []);

  const login = useCallback(
    async (account: string, password: string) => {
      const next = await loginWithPassword(account.trim(), password);
      // 切换用户时清掉上一位用户的权限缓存与所有查询缓存。
      clearAuthz();
      queryClient.clear();
      saveSession(next);
      setSessionExpired(false);
      setSession(next);
    },
    [queryClient],
  );

  const logout = useCallback(async () => {
    try {
      await logoutRemote();
    } catch {
      /* 令牌已失效时登出接口可能失败；本地会话仍需清掉。 */
    }
    clearSession();
    clearAuthz();
    queryClient.clear();
    setSessionExpired(false);
    setSession(readSession());
  }, [queryClient]);

  const { refetch: refetchAuthz } = authzQuery;
  const refreshAuthz = useCallback(async () => {
    await refetchAuthz();
  }, [refetchAuthz]);

  const hasPerm = useCallback(
    (urnPrefix: string) => {
      if (!session || !authz) return false;
      // 按路径段边界匹配，避免 GET:/dtw/region 误命中 GET:/dtw/region-tag。
      return matchPermUrn(authz.permUrns, urnPrefix);
    },
    [authz, session],
  );

  const updateSession = useCallback((patch: Partial<AuthSession>) => {
    setSession((current) => {
      if (!current) return current;
      const next = { ...current, ...patch };
      saveSession(next);
      return next;
    });
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      session,
      sessionExpired,
      authz,
      authzError,
      authzBuiltin,
      authzLoading,
      authzFresh,
      login,
      logout,
      refreshAuthz,
      hasPerm,
      updateSession,
    }),
    [
      session,
      sessionExpired,
      authz,
      authzError,
      authzBuiltin,
      authzLoading,
      authzFresh,
      login,
      logout,
      refreshAuthz,
      hasPerm,
      updateSession,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth<TAuthz extends SharedAuthz = SharedAuthz>(): AuthContextValue<TAuthz> {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth 必须在 AuthProvider 内使用");
  return context as unknown as AuthContextValue<TAuthz>;
}
