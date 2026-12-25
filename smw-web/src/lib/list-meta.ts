/**
 * 服务端列表响应元信息：记住每一行数据来自哪条列表请求。
 *
 * 各端列表页已经按服务端筛选/分页取数；导出当前筛选结果时不能再让页面各自
 * 复制一份筛选参数，否则翻页、列筛选、排序迟早与列表口径不一致。kit 的 HTTP
 * 层在收到分页响应时把「带查询串的 URL」贴到响应对象与每一行上，`SpecTable`
 * 从 `dataSource` 反查即可沿用同一套筛选条件拉全量导出。
 *
 * 用 WeakMap + 不可序列化的 Symbol 双保险：`{...row}` 展开仍能带上元信息，
 * 但 JSON.stringify / 接口提交完全看不见它。
 */
export interface ListFetchMeta {
  /** 发起当前列表请求的完整相对 URL（含查询串，含页码/每页条数与全部筛选条件）。 */
  url: string;
  /** 后端返回的命中总数（缺省按当前行数）。 */
  total: number;
}

const META_KEY = Symbol.for("rusthing.list.meta");
const metaByObject = new WeakMap<object, ListFetchMeta>();

type AnyRecord = Record<string | symbol, unknown>;

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === "object" && value !== null;
}

function attach(target: unknown, meta: ListFetchMeta): void {
  if (!isRecord(target)) return;
  metaByObject.set(target, meta);
  try {
    Object.defineProperty(target, META_KEY, {
      value: meta,
      enumerable: true,
      configurable: true,
      writable: false,
    });
  } catch {
    /* 冻结对象只写 WeakMap，不影响导出 */
  }
}

/**
 * 记录一次列表响应。仅接受带数组与总数/页码语义的 `extra`，其它接口忽略。
 */
export function rememberListResponse(extra: unknown, url: string): void {
  if (!isRecord(extra)) return;
  for (const key of ["list", "items", "records", "rows"] as const) {
    const list = extra[key];
    if (!Array.isArray(list)) continue;
    const hasPageShape = "total" in extra || "count" in extra || "pageNum" in extra || "page" in extra || "totalCount" in extra;
    if (!hasPageShape) continue;
    const rawTotal = extra.total ?? extra.totalCount ?? extra.count;
    const parsed = Number(rawTotal);
    const meta: ListFetchMeta = {
      url,
      total: Number.isFinite(parsed) && parsed >= 0 ? parsed : list.length,
    };
    attach(extra, meta);
    attach(list, meta);
    for (const row of list) attach(row, meta);
    return;
  }
}

/** 从表格当前页数据反查列表请求元信息。 */
export function listMetaForRows(rows: readonly unknown[] | null | undefined): ListFetchMeta | undefined {
  if (!rows || rows.length === 0) return undefined;
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const meta = metaByObject.get(row) ?? (row[META_KEY] as ListFetchMeta | undefined);
    if (meta?.url) return meta;
  }
  const arr = rows as unknown as object;
  return metaByObject.get(arr) ?? ((arr as AnyRecord)[META_KEY] as ListFetchMeta | undefined);
}

/** 翻页 / 每页条数 / 排序参数都不改变「当前筛选口径」，比较时剔除。 */
const PAGING_QUERY_KEYS = new Set(["_page", "_size", "page", "size", "pageNum", "pageSize"]);
const ORDER_QUERY_KEYS = new Set([
  "_orderBy", "_order_by", "orderBy", "order_by", "sort", "sorts", "sortBy", "sortOrder", "_sort",
]);

/**
 * 列表查询口径指纹：剔除分页、每页条数与排序参数后的「路径 + 其余查询串」。
 *
 * 跨页多选只在同一筛选口径内成立：翻页 / 改排序指纹不变，已选要保留；
 * 关键字、筛选条件、分组范围变化后指纹不同，旧的跨页选择不再属于当前结果集，必须清空。
 */
export function listQuerySignature(meta: ListFetchMeta | undefined): string {
  if (!meta?.url) return "";
  try {
    const parsed = new URL(meta.url, "http://localhost");
    const entries = [...parsed.searchParams.entries()]
      .filter(([key]) => !PAGING_QUERY_KEYS.has(key) && !ORDER_QUERY_KEYS.has(key))
      .sort(([ka, va], [kb, vb]) => (ka === kb ? va.localeCompare(vb) : ka.localeCompare(kb)));
    return `${parsed.pathname}?${entries.map(([key, value]) => `${key}=${value}`).join("&")}`;
  } catch {
    return meta.url;
  }
}
