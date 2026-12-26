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

/**
 * 组合列（一列多字段）的排序字段推导输入。
 *
 * 与 `SpecTable` 的 `SpecColumn` / `CrudPage` 的 `CrudColumn` 结构兼容：
 * 显式 `sortFields` 优先；否则按 `filter.fields` 的声明顺序派生（组合列的筛选与排序同序）；
 * 两者都没有时退回单字段（`sortKey` → key 转 snake_case）。
 */
export interface SortableColumnLike {
  key: string | number;
  sortKey?: string;
  sortFields?: readonly string[];
  filter?: boolean | { fields?: readonly { field: string }[] };
}

/** 去掉空值与重复字段，保持声明顺序；没有有效字段时返回 undefined。 */
export function normalizeSortFields(fields: readonly string[] | undefined | null): string[] | undefined {
  if (!fields?.length) return undefined;
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of fields) {
    const field = String(raw ?? "").trim();
    if (!field || seen.has(field)) continue;
    seen.add(field);
    result.push(field);
  }
  return result.length > 0 ? result : undefined;
}

/** 一列对应的排序字段列表：单字段列返回 1 项，组合列按列内展示顺序返回多项。 */
export function columnSortFieldList(column: SortableColumnLike | undefined, fallbackKey?: string): string[] {
  const key = column?.key ?? fallbackKey ?? "";
  const explicit = normalizeSortFields(column?.sortFields);
  if (explicit) return explicit;
  const fromFilter = column?.filter && typeof column.filter === "object"
    ? normalizeSortFields(column.filter.fields?.map((part) => part.field))
    : undefined;
  if (fromFilter) return fromFilter;
  return [toSnakeCase(String(column?.sortKey ?? key))];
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

/**
 * 多字段排序点击表头：
 * - 未排序的列追加到末尾（升序），已排序的列在升序 → 降序 → 移除之间切换；
 * - 点击另一列不会覆盖已有排序，只会追加，从而支持多字段排序；
 * - 移除时只删除该列，保留其它列的排序与顺序。
 */
export function toggleColumnSort(sorts: ColumnSort[], key: string): ColumnSort[] {
  const index = sorts.findIndex((item) => item.key === key);
  if (index < 0) return [...sorts, { key, direction: "asc" }];
  const current = sorts[index];
  if (current.direction === "asc") {
    return sorts.map((item, i) => (i === index ? { ...item, direction: "desc" } : item));
  }
  return sorts.filter((item) => item.key !== key);
}

/** 只移除某列的排序条件，其它列保持原顺序。 */
export function removeColumnSort(sorts: ColumnSort[], key: string): ColumnSort[] {
  return sorts.filter((item) => item.key !== key);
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
/**
 * 多字段排序拼 `_orderBy`：按点击顺序拼接 `字段:方向`，默认排序的每个字段
 * 只要尚未出现在用户排序里就追加在末尾，保证分页稳定且不重复。
 */
export function formatOrderByList(
  sorts: ColumnSort[],
  fieldOf: (key: string) => string | readonly string[] | undefined,
  fallback?: string,
): string | undefined {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const sort of sorts) {
    const resolved = fieldOf(sort.key);
    const fields = normalizeSortFields(typeof resolved === "string" ? [resolved] : resolved) ?? [];
    for (const field of fields) {
      if (seen.has(field)) continue;
      seen.add(field);
      parts.push(`${field}:${sort.direction}`);
    }
  }
  if (fallback) {
    for (const segment of fallback.split(",")) {
      const trimmed = segment.trim();
      if (!trimmed) continue;
      const field = trimmed.split(":")[0]?.trim();
      if (!field || seen.has(field)) continue;
      seen.add(field);
      parts.push(trimmed);
    }
  }
  return parts.length > 0 ? parts.join(",") : undefined;
}
