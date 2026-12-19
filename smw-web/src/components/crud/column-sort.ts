/**
 * 表头点击排序的状态与 `_orderBy` 拼装。
 *
 * 后端（robotech-rs / Bean Searcher）约定：
 * - `_orderBy=字段:asc,字段2:desc`，省略方向时默认 asc；
 * - 字段名是数据库列名（snake_case），非列字段会被静默忽略。
 *
 * 页面列的 key 是 VO 的 camelCase 字段（`updateMs`），所以默认做 camel → snake 转换；
 * 计算列或字段名对不上时，页面用 `CrudColumn.sortKey` 覆盖，或 `sortable: false` 关掉排序。
 */

export type SortDirection = "asc" | "desc";

export interface ColumnSort {
  /** 列 key，用于判断表头是否处于激活态 */
  key: string;
  direction: SortDirection;
}

/** camelCase / PascalCase 转 snake_case；已经是 snake_case 的原样返回。 */
export function toSnakeCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

/**
 * 点击表头的三态切换：未排序 → 升序 → 降序 → 回到默认排序。
 *
 * 点击另一列时从升序重新开始，不继承上一列的方向。
 */
export function nextColumnSort(current: ColumnSort | null, key: string): ColumnSort | null {
  if (!current || current.key !== key) return { key, direction: "asc" };
  if (current.direction === "asc") return { key, direction: "desc" };
  return null;
}

/** 拼 `_orderBy`：用户排序优先，默认排序作为次级键保证分页稳定。 */
export function formatOrderBy(
  sort: ColumnSort | null,
  field: string | undefined,
  fallback?: string,
): string | undefined {
  if (!sort || !field) return fallback;
  const primary = `${field}:${sort.direction}`;
  if (!fallback) return primary;
  const fallbackField = fallback.split(",")[0]?.split(":")[0]?.trim();
  if (fallbackField === field) return primary;
  return `${primary},${fallback}`;
}