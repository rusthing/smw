/**
 * # 权限上下文（kit 适配层）
 *
 * 授权数据的唯一来源是 kit `AuthContext`（`/adm/auth/me` 的 `permUrns`）。
 * 本文件只保留 smw 页面既有的 `usePermission()/can()` 读法，不再自行取权限、
 * 不再维护 localStorage 缓存，避免与 kit 会话出现第二套真相。
 * `initialPermUrns` 供测试与离线渲染直接注入清单。
 */
import { createContext, useContext, useMemo } from "react";
import type { ReactNode } from "react";
import { matchPermUrn } from "@/auth/perm";
import { useAuth } from "@/auth/AuthContext";

export interface PermissionContextValue {
  permUrns: string[];
  loading: boolean;
  error: string | null;
  ready: boolean;
  permissive: boolean;
  can: (urn: string) => boolean;
  refresh: () => Promise<void>;
}

const PermissionContext = createContext<PermissionContextValue | null>(null);

/** 开发期放开按钮（`VITE_DEV_PERMISSIVE`）；生产恒为 false。 */
function devPermissive(): boolean {
  return import.meta.env.DEV && String(import.meta.env.VITE_DEV_PERMISSIVE ?? "").toLowerCase() === "true";
}

/** 会话驱动的权限值：跟随 kit `/me` 的首轮结果，ready 之前不放行。 */
function SessionPermission({ children }: { children: ReactNode }) {
  const { authz, authzFresh, authzLoading, authzError, refreshAuthz } = useAuth();
  const permissive = devPermissive();
  const permUrns = authz?.permUrns ?? [];
  const value = useMemo<PermissionContextValue>(() => ({
    permUrns,
    loading: authzLoading && !authz,
    error: authzError,
    ready: authzFresh,
    permissive,
    can: (urn: string) => permissive || (authzFresh && matchPermUrn(permUrns, urn)),
    refresh: refreshAuthz,
  }), [permUrns, authzLoading, authz, authzError, authzFresh, permissive, refreshAuthz]);
  return <PermissionContext.Provider value={value}>{children}</PermissionContext.Provider>;
}

/** 注入固定清单：只认这一份，不回落到会话。 */
function StaticPermission({ children, permUrns }: { children: ReactNode; permUrns: string[] }) {
  const permissive = devPermissive();
  const value = useMemo<PermissionContextValue>(() => ({
    permUrns,
    loading: false,
    error: null,
    ready: true,
    permissive,
    can: (urn: string) => permissive || matchPermUrn(permUrns, urn),
    refresh: async () => {},
  }), [permUrns, permissive]);
  return <PermissionContext.Provider value={value}>{children}</PermissionContext.Provider>;
}

export function PermissionProvider({ children, initialPermUrns }: { children: ReactNode; initialPermUrns?: string[] }) {
  if (initialPermUrns) return <StaticPermission permUrns={initialPermUrns}>{children}</StaticPermission>;
  return <SessionPermission>{children}</SessionPermission>;
}

export function usePermission(): PermissionContextValue {
  const value = useContext(PermissionContext);
  if (!value) throw new Error("usePermission 必须在 PermissionProvider 内使用（应包在 AuthProvider 之内）");
  return value;
}

export function useCan(urn: string): boolean {
  return usePermission().can(urn);
}

/** 写按钮统一提示；不禁用只读操作。 */
export function permissionTitle(canPerform: boolean, loading = false): string | undefined {
  if (loading) return "正在加载权限…";
  return canPerform ? undefined : "当前账号缺少该操作权限（后端仍会再次校验）";
}
