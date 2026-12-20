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
  field: string;
  dir: SortDir;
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

/** 拼 `_orderBy` 参数；未排序时退回页面默认口径。 */
export function orderByParam(current: SortState | null, fallback: string): string {
  return current ? `${current.field}:${current.dir}` : fallback;
}

/**
 * 按 `sort` 排一份新数组（不改入参）；`sort` 为空时原样浅拷贝。
 *
 * `getter` 用于「列名与字段不一致」或需要换算的场景（时间转毫秒、枚举转序号）。
 */
export function sortRows<T>(
  rows: readonly T[],
  sort: SortState | null,
  getter?: (field: string, row: T) => unknown,
): T[] {
  if (!sort) return [...rows];
  const pick = getter ?? ((field: string, row: T) => (row as Record<string, unknown>)[field]);
  return [...rows].sort((left, right) => {
    const a = pick(sort.field, left);
    const b = pick(sort.field, right);
    const aEmpty = isEmpty(a);
    const bEmpty = isEmpty(b);
    if (aEmpty && bEmpty) return 0;
    // 空值恒沉底：与升降序无关
    if (aEmpty) return 1;
    if (bEmpty) return -1;
    const result = compare(a, b);
    return sort.dir === "asc" ? result : -result;
  });
}
