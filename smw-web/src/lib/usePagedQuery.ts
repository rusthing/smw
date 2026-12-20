/**
 * # 分页查询 Hook（全站唯一实现）
 *
 * 业务列表的分页状态只该有一份：筛选条件、页码、页大小、手动刷新。页面只渲染。
 *
 * ## 为什么落在 React Query 上
 *
 * 各前端都挂着 `QueryClientProvider`，分页列表用它换来三件事：翻页期间 `placeholderData`
 * 保留上一页（不闪白）、同一 key 的并发请求只发一次、`reload` 走 `invalidate` 天然与
 * 其它查询共用缓存失效。裸 `useState` + `useEffect` 那版做不到这些，各端还各写了一份。
 *
 * ## `queryKey` 必须给
 *
 * key 参与缓存，缺省会让两个页面共用同一份缓存——同筛选条件、同页码时 B 页会拿到 A 页
 * 的数据。所以它是必填参数而不是可选：每个列表给自己的名字（如 `"dbz-broker-page"`）。
 *
 * ## 页码夹回
 *
 * 删掉最后一页的最后一条后，页码会停在超出总页数的位置，表格不会自己回退。这里按
 * `total` 夹回合法范围；若夹完仍是空页（后端 total 尚未刷新），再退一页。切页大小时
 * 也不能因为分页器的 `onChange(page, pageSize)` 回调把页码重置——只有页大小真的变了才回首页。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ApiError } from "@/lib/http";
import type { PageQuery } from "@/lib/api-types";

/** 拉一页的最小形状：各服务的 `PageRx` 把 `U64` 序列化成字符串或数字，这里都认。 */
export interface PagedLike<T> {
  list: T[];
  total?: string | number;
  pageNum?: string | number;
}

/** 归一化后的分页数据：`U64` 一律转成数字，页面不必再自己 `Number()`。 */
export interface PagedPage<T> {
  pageNum: number;
  total: number;
  list: T[];
}

export interface PagedQueryState<T> {
  /** 当前页数据（已归一化，缺字段时为「第 1 页、0 条」） */
  data: PagedPage<T>;
  loading: boolean;
  error: ApiError | null;
  filters: PageQuery;
  pageNum: number;
  pageSize: number;
  /** 用新条件重查（自动回到第 1 页） */
  search: (filters: PageQuery) => void;
  /** 条件不变，重拉当前页 */
  reload: () => void;
  setPageNum: (pageNum: number) => void;
  /** 改页大小（真的变了才回第 1 页） */
  setPageSize: (pageSize: number) => void;
}

/** 把任意异常收敛成 `ApiError`，页面的错误提示只认这一种。 */
export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  return new ApiError(error instanceof Error ? error.message : String(error));
}

/** 按总条数把页码夹回合法范围；总数为 0 时回第 1 页。 */
export function clampPageNum(pageNum: number, total: number, pageSize: number): number {
  if (!Number.isFinite(total) || total < 0 || pageSize <= 0) return pageNum;
  return Math.min(pageNum, Math.max(1, Math.ceil(total / pageSize)));
}

export interface UsePagedQueryOptions {
  initialPageNum?: number;
  /** 关掉后不发请求（依赖前置条件才能查的页面用） */
  enabled?: boolean;
  /** 翻页时保留上一页数据，默认开 */
  keepPrevious?: boolean;
}

export function usePagedQuery<T, R extends PagedLike<T> = PagedLike<T>>(
  fetchPage: (params: PageQuery) => Promise<R>,
  defaultFilters: PageQuery = {},
  defaultPageSize = 10,
  queryKey: string,
  options: UsePagedQueryOptions = {},
): PagedQueryState<T> {
  const { initialPageNum = 1, enabled = true, keepPrevious = true } = options;
  const [filters, setFilters] = useState<PageQuery>(defaultFilters);
  const [pageNum, setPageNum] = useState(initialPageNum);
  const [pageSize, setPageSizeState] = useState(defaultPageSize);
  const [nonce, setNonce] = useState(0);

  // fetchPage 常写内联箭头函数，变化不应引起重查，只保留最新引用
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;

  const query = useQuery<R, ApiError>({
    queryKey: [queryKey, "page", filters, pageNum, pageSize, nonce],
    queryFn: () => fetchRef.current({ ...filters, _page: pageNum, _size: pageSize }),
    enabled,
    placeholderData: keepPrevious ? (previous) => previous : undefined,
  });

  // 禁用查询、旧服务缺字段时都不能让调用方读到 undefined.list；
  // `total`/`pageNum` 各服务可能给字符串，这里统一成数字
  const data: PagedPage<T> =
    query.data && Array.isArray(query.data.list)
      ? {
          pageNum: Number(query.data.pageNum ?? pageNum) || pageNum,
          total: Number(query.data.total ?? 0) || 0,
          list: query.data.list,
        }
      : { pageNum, total: 0, list: [] };
  const loading = query.isFetching;
  const error = query.error ? toApiError(query.error) : null;

  useEffect(() => {
    if (loading || error) return;
    const total = data.total;
    if (!Number.isFinite(total)) return;
    const clamped = clampPageNum(pageNum, total, pageSize);
    if (clamped !== pageNum) {
      setPageNum(clamped);
      return;
    }
    // 夹完仍空（后端 total 没跟着变）时退一页，避免停在一张空表上
    if (data.list.length === 0 && pageNum > 1) {
      setPageNum(total > 0 ? pageNum - 1 : 1);
    }
  }, [data, error, loading, pageNum, pageSize]);

  // 分页器切页时也会回调 onChange(page, pageSize)：页大小没变就不能把页码重置回 1
  const pageSizeRef = useRef(defaultPageSize);
  const setPageSize = useCallback((next: number) => {
    if (next === pageSizeRef.current) return;
    pageSizeRef.current = next;
    setPageSizeState(next);
    setPageNum(1);
  }, []);

  const search = useCallback((next: PageQuery) => {
    setFilters(next);
    setPageNum(1);
    // 条件与页码都没变时也要重查，靠 nonce 兜
    setNonce((value) => value + 1);
  }, []);
  const reload = useCallback(() => setNonce((value) => value + 1), []);

  return {
    data,
    loading,
    error,
    filters,
    pageNum,
    pageSize,
    search,
    reload,
    setPageNum,
    setPageSize,
  };
}
