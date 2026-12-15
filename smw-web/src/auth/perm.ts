/**
 * 页面级授权只信任当前 session 本轮 `/me` 的成功响应。
 *
 * `initialData`（上一次写入 localStorage 的菜单/URN）会让 React Query 立即进入
 * success 形态，但 `initialDataUpdatedAt: 0` 明确标记它不是本轮响应。若据此
 * 挂载 RequirePerm 的 children，撤权或切换账号后的首轮业务查询会在新 /me
 * 返回前发出。因此 dataUpdatedAt=0、查询未成功或 session 缺失都必须等待。
 */
export function isFreshAuthz(
  sessionPresent: boolean,
  query: { isSuccess: boolean; dataUpdatedAt: number },
): boolean {
  return sessionPresent && query.isSuccess && query.dataUpdatedAt > 0;
}

/**
 * 权限 URN 前缀匹配，必须落在路径段边界上。
 *
 * 不能直接用 `startsWith`：`GET:/adm/role` 会误命中 `GET:/adm/role-group`、
 * `GET:/adm/role-user` 等相邻实体。规则为完全相等，或前缀后紧跟 `/`。
 * 例如 `GET:/adm/user` 可以命中 `GET:/adm/user/page`，但不会命中 `/adm/user-cog`。
 */
export function matchPermUrn(permUrns: string[], urnPrefix: string): boolean {
  const prefix = urnPrefix.trim().toLowerCase().replace(/\/+$/, "");
  if (!prefix) return false;
  return permUrns.some((urn) => {
    const value = urn.trim().toLowerCase();
    return value === prefix || value.startsWith(`${prefix}/`);
  });
}
