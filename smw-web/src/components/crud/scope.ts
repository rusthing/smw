/**
 * CrudPage 左侧分组栏的纯逻辑。
 *
 * 分页列表本身是「平的」，用户要管理的是树/分组：菜单按应用、权限按权限分组。
 * 这里把「是否显示分组栏 / 默认选中哪个分组 / 缩进层级」抽成纯函数，
 * 渲染放在 `./scope-panel.tsx`，逻辑可以直接单测。
 */

import type { PageQuery } from "@/lib/api-types";

export interface CrudScopeOption {
  value: string;
  label: string;
  /** 树形编码；有值时按层级缩进，平级分组（应用）不传。 */
  treeCode?: string;
}

export interface CrudScopeDef {
  /** 分组栏标题，如「应用」「权限分组」。 */
  title: string;
  /** 后端筛选参数名（snake_case），如 `app_id` / `group_id`。 */
  param: string;
  /** 新建表单里对应的字段名（camelCase），如 `appId` / `groupId`。 */
  field: string;
  options: CrudScopeOption[];
  /**
   * 只有 0 / 1 个选项时不渲染分组栏（默认 true）。
   * 用户要求「没有应用或只有一个应用时才不分组」，就是这个开关。
   */
  hideWhenSingle?: boolean;
  loading?: boolean;
  emptyText?: string;
  /**
   * @deprecated 分组栏不再渲染底部注释（「全部」固定在滚动区上方，树滚动区不再夹带说明文字）；
   * 字段保留只为各端既有 scope 定义不报类型错误，新页面不用再传。
   */
  hint?: string;
  /**
   * 自定义筛选参数，默认 `{ [param]: value }`。
   * 分组树用它把「选中父分组」扩展成包含所有子分组的 `il` 条件，
   * 否则父分组自身没有权限点时列表会莫名其妙是空的。
   */
  queryFor?: (value: string) => PageQuery;
}

/**
 * 分组栏是否需要渲染：默认只在有两个及以上选项时出现。
 *
 * 选项只含启用项（由 `useXxxOptions` 保证）：停用主体在维护页以外一律不展示。
 */
export function scopePanelVisible(scope?: CrudScopeDef): boolean {
  if (!scope) return false;
  const hideWhenSingle = scope.hideWhenSingle ?? true;
  return hideWhenSingle ? scope.options.length > 1 : scope.options.length > 0;
}

/**
 * 未被用户改动时的默认范围恒为「全部」（null，不加筛选参数）。
 *
 * ⚠️ 这里**不能**因为「分组栏隐藏且恰好一个选项」就默认收窄到它：
 * 分组栏隐藏时用户看不到任何筛选入口，也就无法取消；一旦选项列表还在加载、
 * 或者存在 appId 为空、指向已删除分组的历史数据，这些记录会凭空消失，
 * 而且列表会随选项加载完成发生一次无声跳变。「只有一个应用」的含义是
 * *不分组展示*，不是*隐式筛选*。新建表单的预填由 `scopeCreateValue` 单独负责。
 */
export function initialScopeValue(_scope?: CrudScopeDef): string | null {
  return null;
}

/**
 * 把用户选择（`null`=自动 / `""`=全部 / 具体值）折算成最终筛选值。
 * 选项被删除或换页重载后，失效的选择自动回落为「全部」，避免列表一直空白。
 */
export function effectiveScopeValue(
  scope: CrudScopeDef | undefined,
  selected: string | null,
): string | null {
  if (!scope || !scopePanelVisible(scope)) return null;
  if (selected === "" || selected === null) return initialScopeValue(scope);
  // 选项被删除或换页重载后回落为「全部」，不让列表停在永远查不到数据的范围上。
  return scope.options.some((option) => option.value === selected)
    ? selected
    : initialScopeValue(scope);
}

/** 新建时预填到表单字段的值：优先当前范围，退而取第一个分组。 */
export function scopeCreateValue(
  scope: CrudScopeDef | undefined,
  effective: string | null,
): string {
  return effective ?? scope?.options[0]?.value ?? "";
}

/**
 * 选中的分组是否是「可直接排序」的具体分组：
 * - 带层级的分组树：必须是末级节点（其下没有子分组）；父分组列表跨多个归属分组，不能按单一分组提交顺序；
 * - 无 treeCode 的平级分组：每个选项本身就是末级分组。
 */
export function scopeOptionIsLeaf(scope: CrudScopeDef | undefined, value: string | null): boolean {
  if (!scope || !value) return false;
  const option = scope.options.find((item) => item.value === value);
  if (!option) return false;
  if (!option.treeCode) return true;
  const prefix = option.treeCode;
  return !scope.options.some((other) => {
    if (other.value === option.value || !other.treeCode) return false;
    const extra = other.treeCode.length - prefix.length;
    return extra > 0 && extra % 3 === 0 && other.treeCode.startsWith(prefix);
  });
}

/** 由 treeCode 推导缩进层级（每层 3 位，根为 0）。 */
export function scopeIndent(option: CrudScopeOption): number {
  return option.treeCode ? Math.max(0, Math.floor(option.treeCode.length / 3) - 1) : 0;
}

/**
 * 树里「选中节点 + 全部子孙」的 id 集合（含自身）。
 *
 * 每层 3 位：仅当前缀按整层对齐时才算子孙，避免 "0010" 这类脏编码被误纳。
 * 分组树脱钩领域后 treeCode 全局唯一；组织树同理。找不到目标时退回只含自身，
 * 让调用方至少能按等值查，而不是凭空返回空集。
 */
export function subtreeIds<T extends { id: string; treeCode: string }>(
  items: T[],
  value: string,
): string[] {
  const target = items.find((item) => item.id === value);
  if (!target) return [value];
  return items
    .filter((item) => {
      const extra = item.treeCode.length - target.treeCode.length;
      return extra >= 0 && extra % 3 === 0 && item.treeCode.startsWith(target.treeCode);
    })
    .map((item) => item.id);
}

/**
 * 把一棵全量树按「子树根 id 集合」收窄：保留每个根及其全部子孙。
 *
 * 领域 ↔ 组织绑定存的是子树根，页面按领域切换时用它把全量组织树收窄到该领域可见范围。
 * 用全量 items 展开子孙（先展开再过滤），避免收窄后的残缺树算漏中间层级。
 * 根集合为空时返回空数组，由调用方决定空态文案。
 */
export function narrowToSubtrees<T extends { id: string; treeCode: string }>(
  items: T[],
  rootIds: string[],
): T[] {
  const allowed = new Set<string>();
  for (const rootId of rootIds) {
    for (const id of subtreeIds(items, rootId)) allowed.add(id);
  }
  return items.filter((item) => allowed.has(item.id));
}

/**
 * 把一组 id 折成检索接口的 `id` 条件：
 * - 0 个 → `id-op=il&id-0=-1` 哨兵，匹配不到任何行（id 均为正数），表达「该范围下没有数据」；
 * - 1 个 → 等值 `id=X`；
 * - 多个 → Bean Searcher 的 `il`（is_in），取值走 `id-0`、`id-1`…
 *
 * 领域 tab / 组织树这类「先取关联 id 再收窄主列表」的场景共用，避免各页手拼参数。
 */
export function idInQuery(ids: string[]): PageQuery {
  if (ids.length === 0) return { "id-op": "il", "id-0": "-1" };
  if (ids.length === 1) return { id: ids[0] };
  const params: PageQuery = { "id-op": "il" };
  ids.forEach((id, index) => {
    params[`id-${index}`] = id;
  });
  return params;
}

/**
 * 把「选中树分组」展开成 `本组 + 全局树中所有子孙组` 的 is_in 条件。
 *
 * 父分组自身往往一条数据都没有，只按 group_id 等值查会莫名其妙显示空列表。
 * 权限/角色分组脱钩领域后 treeCode 全局唯一，直接按前缀判定子孙即可。
 * Bean Searcher 的 `il` 是 is_in 运算符，取值走 `${param}-0`、`${param}-1`…
 */
export function treeGroupQuery(
  param: string,
  value: string,
  groups: Array<{ id: string; treeCode: string }>,
): PageQuery {
  const ids = subtreeIds(groups, value);
  if (ids.length <= 1) return { [param]: value };
  const params: PageQuery = { [`${param}-op`]: "il" };
  ids.forEach((id, index) => {
    params[`${param}-${index}`] = id;
  });
  return params;
}
