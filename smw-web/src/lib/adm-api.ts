/**
 * adm 账户与应用目录适配层（`VITE_AUTH_BASE` 前缀）。
 *
 * 业务接口走 `lib/http.ts` 的 createClient；这里只访问当前用户、审核口令、
 * 个人资料和应用目录，不引用 adm 的用户 / 角色 / 菜单管理页面。
 * `authApi` 与 `AdmApiError` 是各端历史调用名，保留以兼容旧 import。
 */

import { setAuditPasswordVerifier } from "@/components/ui/audit-password";
import { AUTH_BASE, authHeaders, handleUnauthorized } from "@/lib/auth-core";
import { ApiError, request, type RequestOptions } from "@/lib/http";
import { sm3 } from "@/lib/sm3";
import type {
  AdmAppOption,
  AdmLoginResult,
  AdmMeContract,
  AdmAccountUser,
  ChangePasswordInput,
  VerifyAuditPasswordResult,
} from "@/lib/adm-contract";

/** 兼容 dtw 旧错误类型；新代码可直接捕获 http.ApiError。 */
export class AdmApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "AdmApiError";
    this.status = status;
  }
}

/** AUTH_BASE 可能是网关服务前缀，也可能已由 auth-core 归一化为去掉末尾 /adm。 */
export const ADM_API_BASE = `${AUTH_BASE}/adm`;

function admRequest<T>(path: string, init: RequestOptions = {}) {
  return request<T>(path, { ...init, baseUrl: ADM_API_BASE });
}

export const admAuthApi = {
  me: <T = AdmMeContract>() => admRequest<T>("/auth/me"),
  login: (input: { account: string; loginPswd: string; deviceId?: string; clientType?: string }) =>
    admRequest<AdmLoginResult>("/auth/login", { method: "POST", body: input, userHeader: false }),
  logout: () => admRequest<unknown>("/auth/logout", { method: "POST", userHeader: false }),
  changePassword: (body: ChangePasswordInput) =>
    admRequest<void>("/auth/change-password", { method: "POST", body }),
  verifyAuditPassword: (auditPswd: string) =>
    admRequest<VerifyAuditPasswordResult>("/auth/verify-audit-password", {
      method: "POST",
      body: { auditPswd },
    }),
};

/** 当前用户可见应用目录；白名单接口，不依赖应用管理 CRUD 权限。 */
export async function listActiveAppOptions(): Promise<AdmAppOption[]> {
  const rows = await admRequest<Array<AdmAppOption & { appId?: string }>>(
    "/app/directory?clientType=1",
  );
  return (rows ?? [])
    .map((app) => ({ ...app, id: app.appId ?? app.id, enabled: true }))
    .filter((app) => Boolean(app.id))
    .sort((a, b) => a.sortOrder - b.sortOrder);
}

/** 当前账号资料；只能按当前 session 的 userId 读取。 */
export const currentUserApi = {
  get: (userId: string) => admRequest<AdmAccountUser>(`/user/${encodeURIComponent(userId)}`),
  modifyProfile: (userId: string, body: Record<string, unknown>) =>
    admRequest<void>("/user", { method: "PUT", body: { id: userId, ...body } }),
};

export async function verifyAuditPassword(plain: string): Promise<VerifyAuditPasswordResult | undefined> {
  const text = plain.trim();
  if (!text) throw new Error("请输入审核口令");
  try {
    return await admAuthApi.verifyAuditPassword(sm3(text));
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    switch (error.code) {
      case "ADM00008":
        throw new Error("口令尝试过于频繁，请稍后再试");
      case "ADM00009":
        throw new Error("当前账号不可用，无法完成审核");
      default:
        throw error;
    }
  }
}

/** 历史入口：me / 改密 / 审核口令保持原签名，内部都走 admAuthApi。 */
export const authApi = {
  me: () => admRequest<AdmMeContract>("/auth/me"),
  changePassword: (body: ChangePasswordInput) => admAuthApi.changePassword(body),
  verifyAuditPassword: (auditPswd: string) => admAuthApi.verifyAuditPassword(auditPswd),
};

/** 供头像上传等 FormData 通道复用 adm 认证与 401 处理。 */
export async function admFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(authHeaders())) headers.set(name, value);
  const response = await fetch(`${ADM_API_BASE}${path}`, {
    ...init,
    credentials: "include",
    headers,
  });
  if (response.status === 401) handleUnauthorized();
  return response;
}

/** 审核口令的校验实现属于 adm 账户域：在这里一次性注册给宿主无关的 UI 元件。 */
setAuditPasswordVerifier(verifyAuditPassword);
