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
  list: (query?: PageQuery) => Promise<T[]>;
  /** `{prefix}/count`，按与列表一致的查询条件统计命中数（服务端计数，数字与列表同源）。 */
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
    list: async (query) => (await request<T[]>(`${prefix}/list${toQueryString(query)}`)) ?? [],
    count: async (query) => {
      const extra = await request<string | number>(`${prefix}/count${toQueryString(query)}`);
      const n = Number(extra ?? 0);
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
