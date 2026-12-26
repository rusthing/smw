import { request, toQueryString } from "@/lib/http";
import type { PageQuery, PageRx, TreeDeletePreview } from "@/lib/api-types";

/**
 * 框架 CRUD 接口的前端通用形状。
 *
 * 这里只描述 robotech 宏生成的 HTTP 契约，不知道任何 adm 实体；
 * 各业务端用 `crudApi("/msg/message")` 等自己的前缀创建实例。
 */
export interface CrudApi<T> {
  prefix: string;
  page: (query?: PageQuery) => Promise<PageRx<T>>;
  /** `{prefix}/search/page`，支持 Bean Searcher 字段运算符。 */
  searchPage: (query?: PageQuery) => Promise<PageRx<T>>;
  /** `{prefix}/search/list`，一次返回全部命中行，供树表使用。 */
  searchList: (query?: PageQuery) => Promise<T[]>;
  /**
   * `{prefix}/search/values`：列筛选「数据库值筛选」按当前范围取某列的去重值。
   *
   * 查询参数：`_field`（必填，DTO 标 `@values` 的字段）、`_value`（按值关键字）、
   * `_limit`（默认 50、最大 200）、`_withCount=1`（返回每个值的行数）；
   * 其余参数与 `search/page` 同口径，用于叠加页面固定范围。
   */
  searchValues: (query?: PageQuery) => Promise<ColumnValuesResult>;
  list: (query?: PageQuery) => Promise<T[]>;
  /**
   * 按与列表一致的检索条件统计命中数（服务端计数，数字与列表同源）。
   *
   * 走 `{prefix}/search/page`（`_size=1` 取 `total`），不走 `{prefix}/count`：
   * 框架生成的 `/count` 基于 QueryDto，只认 DTO 声明字段的等值条件，不解析
   * Bean Searcher 动态条件（`字段-op` / `字段-0` 多值、`id-op=il` 等），
   * 领域/组织收窄与列筛选在 `/count` 上会整条丢失、数字恒为全量；
   * `/search/page` 与列表是同一接口、同一套条件解析，`total` 天然与列表一致。
   */
  count: (query?: PageQuery) => Promise<number>;
  get: (id: string) => Promise<T | undefined>;
  add: (body: Record<string, unknown>) => Promise<T | undefined>;
  modify: (body: Record<string, unknown>) => Promise<unknown>;
  save: (body: Record<string, unknown>) => Promise<unknown>;
  upsert: (body: Record<string, unknown>) => Promise<unknown>;
  remove: (id: string) => Promise<unknown>;
  deletePreview: (id: string) => Promise<TreeDeletePreview | undefined>;
  reorder: (ids: string[]) => Promise<unknown>;
}

/** 列筛选「数据库值筛选」返回的单个值（`count` 仅在开启 `_withCount` 时返回）。 */
export interface ColumnValueItem {
  value: string;
  count?: number;
}

/** `{prefix}/search/values` 的响应：某列在当前数据范围下的去重值清单。 */
export interface ColumnValuesResult {
  /** 查询的字段名（原样回显） */
  field: string;
  values: ColumnValueItem[];
  /** 该列在当前范围内是否存在「为空」的值（字符列含 NULL 与空串） */
  hasEmpty: boolean;
  /** 是否还有未返回的值（已按上限截断） */
  truncated: boolean;
}

/** 创建某个 robotech CRUD 资源的请求客户端。 */
export function crudApi<T>(prefix: string): CrudApi<T> {
  return {
    prefix,
    page: async (query) => {
      const data = await request<PageRx<T>>(`${prefix}/page${toQueryString(query)}`);
      return data ?? { pageNum: "1", total: "0", list: [] };
    },
    searchPage: async (query) => {
      const data = await request<PageRx<T>>(`${prefix}/search/page${toQueryString(query)}`);
      return data ?? { pageNum: "1", total: "0", list: [] };
    },
    searchList: async (query) =>
      (await request<T[]>(`${prefix}/search/list${toQueryString(query)}`)) ?? [],
    searchValues: async (query) => {
      const data = await request<ColumnValuesResult>(`${prefix}/search/values${toQueryString(query)}`);
      return data ?? { field: "", values: [], hasEmpty: false, truncated: false };
    },
    list: async (query) => (await request<T[]>(`${prefix}/list${toQueryString(query)}`)) ?? [],
    count: async (query) => {
      const data = await request<PageRx<T>>(
        `${prefix}/search/page${toQueryString({ ...query, _page: 1, _size: 1 })}`,
      );
      const n = Number(data?.total ?? 0);
      return Number.isFinite(n) && n > 0 ? n : 0;
    },
    get: (id) => request<T>(`${prefix}/${encodeURIComponent(id)}`),
    add: (body) => request<T>(`${prefix}`, { method: "POST", body }),
    modify: (body) => request(`${prefix}`, { method: "PUT", body }),
    save: (body) => request(`${prefix}/save`, { method: "POST", body }),
    upsert: (body) => request(`${prefix}/upsert`, { method: "POST", body }),
    remove: (id) => request(`${prefix}/${encodeURIComponent(id)}`, { method: "DELETE" }),
    deletePreview: (id) =>
      request<TreeDeletePreview>(`${prefix}/delete-preview/${encodeURIComponent(id)}`),
    reorder: (ids) => request(`${prefix}/reorder`, { method: "POST", body: { ids } }),
  };
}

/** 列值加载器的入参（与 `ColumnValuesLoader` 结构一致，避免 lib 反向依赖组件）。 */
export interface ColumnValuesQuery {
  field: string;
  keyword?: string;
  limit?: number;
  withCount?: boolean;
}

/**
 * 为直接使用 `SpecTable`（非 CrudPage）的页面生成列筛选「数据库值筛选」加载器。
 *
 * @param prefix 资源前缀，如 `/jobx/job`
 * @param extraQuery 页面固定范围（如分组、应用编码），与列表请求保持同口径
 */
export function columnValuesLoader(prefix: string, extraQuery?: PageQuery) {
  const api = crudApi<unknown>(prefix);
  return (query: ColumnValuesQuery): Promise<ColumnValuesResult> =>
    api.searchValues({
      ...(extraQuery ?? {}),
      _field: query.field,
      _value: query.keyword || undefined,
      _limit: query.limit,
      _withCount: query.withCount ? "1" : undefined,
    });
}
