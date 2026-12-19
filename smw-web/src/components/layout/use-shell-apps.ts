import { useEffect, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listActiveAppOptions } from "@/lib/adm-api";
import { appConfig } from "@/app.config";
import { shouldKeepEphemeralMenus } from "./nav";

export const SHELL_APPS_QUERY_KEY = ["/adm/app", "directory"] as const;

/** 当前用户可见目录（认证白名单），不依赖应用管理 CRUD 权限。 */
export function useShellApps(enabled = true) {
  const queryClient = useQueryClient();
  useEffect(() => {
    const invalidate = () => {
      void queryClient.invalidateQueries({ queryKey: SHELL_APPS_QUERY_KEY });
    };
    window.addEventListener("adm:app-directory-changed", invalidate);
    return () => window.removeEventListener("adm:app-directory-changed", invalidate);
  }, [queryClient]);
  return useQuery({
    queryKey: SHELL_APPS_QUERY_KEY,
    queryFn: listActiveAppOptions,
    staleTime: 5 * 60_000,
    retry: 0,
    enabled,
  });
}

interface AppMenuLike {
  id: string;
  appId: string;
}

export interface ScopedAppMenus<T extends AppMenuLike> {
  /** 本应用普通菜单。 */
  menus: T[];
  /** 侧栏/命令面板使用的菜单；当前与普通路由菜单一致。 */
  navigationMenus: T[];
  pending: boolean;
  error: Error | null;
  retry: () => void;
}

/** dtw 定制导航仍使用 shouldKeepEphemeralMenus，但动态菜单失败时必须 fail closed。 */
export function useScopedAppMenus<T extends AppMenuLike>(
  menus: T[] | undefined,
  ephemeral = false,
): ScopedAppMenus<T> {
  const list = menus ?? [];
  const ephemeralLocal = shouldKeepEphemeralMenus(list, appConfig.code, ephemeral);
  // 纯本端 ephemeral 不查目录；混入他端行时仍需目录来收敛，不能永久停用查询。
  const appsQuery = useShellApps(Boolean(list.length) && !ephemeralLocal);
  const selfAppId = appsQuery.data?.find((app) => app.code === appConfig.code)?.id;
  const value = useMemo(() => {
    if (ephemeralLocal) {
      return { menus: list, navigationMenus: list, pending: false, error: null };
    }
    const local = selfAppId ? list.filter((menu) => menu.appId === selfAppId) : [];
    return {
      menus: local,
      navigationMenus: local,
      pending: Boolean(list.length) && appsQuery.isPending,
      error: appsQuery.data ? null : appsQuery.error ?? null,
    };
  }, [menus, ephemeral, selfAppId, appsQuery.isPending, appsQuery.error]);
  return { ...value, retry: () => void appsQuery.refetch() };
}
