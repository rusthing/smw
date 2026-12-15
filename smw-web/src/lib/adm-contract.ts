/**
 * 所有业务端共用的 adm 账户契约。
 *
 * 这里只包含登录会话、当前用户摘要、角色/权限/菜单与数据范围；
 * 不包含用户管理、角色授权、应用管理等 adm 业务页面的请求函数。
 * 各端自己的业务 VO 仍放在本端 `lib/types.ts` 或 feature 目录。
 */

export interface AdmAccountUser {
  id: string;
  name?: string;
  nickName?: string;
  accountAvatar?: string;
  mobile?: string;
  email?: string;
  remark?: string;
  enabled?: boolean;
  locked?: boolean;
  lastLoginMs?: string;
}

export interface AdmAccountRole {
  id: string;
  name: string;
}

export interface AdmAccountPerm {
  id?: string;
  subject: string;
  name?: string;
  urns: string[];
}

export interface AdmMenuContract {
  id: string;
  appId: string;
  treeCode: string;
  code: string;
  name: string;
  path: string;
  component?: string;
  linkType: number;
  icon?: string;
  keepAlive: boolean;
  visible: boolean;
  remark?: string;
  enabled: boolean;
  refMenuId?: string;
  refAppId?: string;
  refAppCode?: string;
  refAppHomeUrl?: string;
  refMenuCode?: string;
}

export interface AdmRoleScopeContract {
  id: string;
  roleId: string;
  roleName?: string;
  realmId?: string;
  orgId?: string;
  appId?: string;
  scopeType: string;
}

/** `GET /adm/auth/me`；dashboard 仅 adm 首页消费，其他端不需要知道其内部结构。 */
export interface AdmMeContract {
  user: AdmAccountUser;
  roles: AdmAccountRole[];
  perms: AdmAccountPerm[];
  menus: AdmMenuContract[];
  permUrns: string[];
  scopes: AdmRoleScopeContract[];
  dashboard?: unknown;
}

/** 前端鉴权视图，缓存按 userId 隔离。 */
export interface Authz<TDashboard = unknown> {
  userId: string;
  roles: AdmAccountRole[];
  perms: AdmAccountPerm[];
  menus: AdmMenuContract[];
  permUrns: string[];
  scopes: AdmRoleScopeContract[];
  dashboard?: TDashboard;
  loadedAt: string;
  /** 演示模式等临时兜底数据：只保存在内存，不写入真实 authz 缓存。 */
  ephemeral?: boolean;
}

/** 侧栏应用分组只需要这些字段。 */
export interface AdmAppOption {
  id: string;
  code: string;
  name: string;
  sortOrder: number;
  enabled: boolean;
}

export interface AdmLoginResult {
  token: string;
  tokenType: string;
  expireMs: string;
  userId: string;
  name: string;
  nickName?: string;
  accountAvatar?: string;
  loginPswdDefault: boolean;
  auditPswdSet: boolean;
  loginLogId: string;
}

export interface ChangePasswordInput {
  oldPswd: string;
  newPswd: string;
}

export interface VerifyAuditPasswordResult {
  pswdKind: "audit" | "login";
}
