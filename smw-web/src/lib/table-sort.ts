/**
 * # 表头三态排序（全站唯一实现）
 *
 * 排序状态只有一种形状：`{ field, dir }`，`field` 是**数据库列名**（snake_case），
 * 因为后端只认 `_orderBy=field:asc,field2:desc`。`null` 表示未排序，回到页面给的默认口径。
 *
 * ## 本地排序 vs 服务端排序
 *
 * 有 `search/page` 的列表走后端 `_orderBy`，不要在前端再排；`sortRows` 只给
 * 「一次全量拿到、没有分页参数」的表用（配置表、画布侧栏这类）。
 *
 * ## 比较口径
 *
 * - 空值恒沉底（升序降序都一样，不让空值决定顺序）
 * - 数字按数值比，布尔按真假比，其余按中文 + 数字感知的本地化字符串比
 * - 时间字段由调用方的 `getter` 统一换成毫秒数再比（`"2026-12-20"` 直接比字符串会错）
 */
export type SortDir = "asc" | "desc";

/** 排序状态；`field` 用数据库列名 */
export interface SortState {
  /** 主排序字段（组合列的第一个字段）；同组排序以它作为状态标识 */
  field: string;
  dir: SortDir;
  /**
   * 组合列（一列多字段）的排序字段列表，按列内展示顺序排列；整组同向升降。
   * 缺省时等价于 `[field]`，单字段列不要写。
   */
  fields?: string[];
}

/** 展开一个排序项实际参与比较/下发的字段列表（组合列多项，单字段列 1 项）。 */
export function sortStateFields(sort: SortState): string[] {
  const list = sort.fields?.length ? sort.fields : [sort.field];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const field = String(raw ?? "").trim();
    if (!field || seen.has(field)) continue;
    seen.add(field);
    result.push(field);
  }
  return result.length > 0 ? result : [sort.field];
}

function withSortFields(field: string, dir: SortDir, fields?: readonly string[]): SortState {
  const list: string[] = [];
  const seen = new Set<string>();
  for (const raw of fields ?? []) {
    const value = String(raw ?? "").trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    list.push(value);
  }
  // 组合列要求主字段就是首个字段；否则按单字段处理，避免状态标识与字段组脱节。
  if (list.length > 1 && list[0] === field) return { field, dir, fields: list };
  return { field, dir };
}

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || value === "";
}

function compare(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  return String(a).localeCompare(String(b), "zh-CN", { numeric: true });
}

/** 点同一个表头：升序 → 降序 → 取消；点别的表头：从升序开始。 */
export function nextSort(current: SortState | null, field: string): SortState | null {
  if (!current || current.field !== field) return { field, dir: "asc" };
  return current.dir === "asc" ? { field, dir: "desc" } : null;
}

/** 多字段排序：未排序的列追加到末尾（升序），已排序列在升序 → 降序 → 移除间切换。 */
export function toggleSort(
  sorts: readonly SortState[],
  field: string,
  fields?: readonly string[],
): SortState[] {
  const index = sorts.findIndex((item) => item.field === field);
  if (index < 0) return [...sorts, withSortFields(field, "asc", fields)];
  if (sorts[index].dir === "asc") {
    const group = fields ?? sorts[index].fields;
    return sorts.map((item, i) => (i === index ? withSortFields(field, "desc", group) : item));
  }
  return sorts.filter((item) => item.field !== field);
}

/** 只移除指定列的排序，保留其它排序字段与顺序。 */
export function removeSort(sorts: readonly SortState[], field: string): SortState[] {
  return sorts.filter((item) => item.field !== field);
}

/**
 * 拼 `_orderBy` 参数；未排序时退回页面默认口径。
 * 传数组时按点击顺序拼接多字段，默认口径里未出现过的字段作为末尾次级键，
 * 与 `column-sort.ts` 的 `formatOrderByList` 同口径。
 */
export function orderByParam(current: SortState | readonly SortState[] | null, fallback: string): string {
  if (Array.isArray(current)) {
    const sorts = current as readonly SortState[];
    if (sorts.length === 0) return fallback;
    const parts: string[] = [];
    const seen = new Set<string>();
    for (const item of sorts) {
      for (const field of sortStateFields(item)) {
        if (seen.has(field)) continue;
        seen.add(field);
        parts.push(`${field}:${item.dir}`);
      }
    }
    for (const segment of fallback.split(",")) {
      const trimmed = segment.trim();
      if (!trimmed) continue;
      const field = trimmed.split(":")[0]?.trim();
      if (!field || seen.has(field)) continue;
      seen.add(field);
      parts.push(trimmed);
    }
    return parts.join(",");
  }
  const single = current as SortState | null;
  if (!single) return fallback;
  return sortStateFields(single).map((field) => `${field}:${single.dir}`).join(",");
}

/**
 * 按 `sort` 排一份新数组（不改入参）；`sort` 为空时原样浅拷贝。
 *
 * `getter` 用于「列名与字段不一致」或需要换算的场景（时间转毫秒、枚举转序号）。
 */
export function sortRows<T>(
  rows: readonly T[],
  sort: SortState | readonly SortState[] | null,
  getter?: (field: string, row: T) => unknown,
): T[] {
  const sorts = Array.isArray(sort) ? (sort as readonly SortState[]) : sort ? [sort as SortState] : [];
  if (sorts.length === 0) return [...rows];
  const pick = getter ?? ((field: string, row: T) => (row as Record<string, unknown>)[field]);
  return [...rows].sort((left, right) => {
    for (const item of sorts) {
      for (const field of sortStateFields(item)) {
        const a = pick(field, left);
        const b = pick(field, right);
        const aEmpty = isEmpty(a);
        const bEmpty = isEmpty(b);
        if (aEmpty && bEmpty) continue;
        // 空值恒沉底：与升降序无关
        if (aEmpty) return 1;
        if (bEmpty) return -1;
        const result = compare(a, b);
        if (result !== 0) return item.dir === "asc" ? result : -result;
      }
    }
    return 0;
  });
}
