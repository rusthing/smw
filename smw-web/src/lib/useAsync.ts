/**
 * # 一次性异步请求 Hook（全站唯一实现）
 *
 * 用于「全量列表」「下拉选项」「概览」这类**不需要分页**的请求。分页列表走
 * `@/lib/usePagedQuery`，不要用本 hook 再自己切页。
 *
 * ## 为什么落在 React Query 上
 *
 * 各前端都挂着 `QueryClientProvider`：同一 key 的并发请求只发一次、`reload` 走
 * `invalidate` 能顺带刷掉依赖它的查询、`keepPrevious` 让 deps 变化时不闪空。
 * 裸 `useState`+`useEffect` 那版这些都没有，msg/alarm 还各维护了一份逐字节相同的副本。
 *
 * ## `queryKey` 必须给
 *
 * 两个页面用同一个 key 会共用缓存：A 页的选项列表会被 B 页当成自己的。所以它是必填参数，
 * 每个调用点给自己的名字（如 `"dbz-control-panel"`），动态条件拼进 key。
 *
 * ## `setData`
 *
 * 有些页面要在本地改一行（乐观更新）又不想立刻重查，`setData` 提供函数式改写；
 * 下一次请求返回后本地值自动让位给服务端数据。注意它是「整份替换」，不是浅合并——
 * 浅合并要求 `T` 一定是对象，对 `T = string[]` 这类会直接崩。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@/lib/http";
import { toApiError } from "@/lib/usePagedQuery";

export interface AsyncState<T> {
  data: T;
  loading: boolean;
  error: ApiError | null;
  /** 重查（跳过缓存） */
  reload: () => void;
  /** 本地改写当前值，直到下一次请求返回 */
  setData: (updater: (previous: T) => T) => void;
}

export interface UseAsyncOptions {
  /** 关掉后不发请求（依赖前置条件才能查的页面用） */
  enabled?: boolean;
  /** deps 变化时保留上一份数据，默认开 */
  keepPrevious?: boolean;
}

export function useAsync<T>(
  fetcher: () => Promise<T>,
  deps: unknown[],
  initial: T,
  queryKey: string,
  options: UseAsyncOptions = {},
): AsyncState<T> {
  const { enabled = true, keepPrevious = true } = options;
  const client = useQueryClient();
  const [nonce, setNonce] = useState(0);
  const [local, setLocal] = useState<{ value: T } | null>(null);

  /**
   * `initial` 只在拿到服务端数据前当占位用，但调用点几乎都写成 `useAsync(..., [], ...)`
   * 这种内联字面量——每次渲染都是新对象。直接参与 `data` 计算就会让 `data` 的引用每帧
   * 都变，凡是把 `data` 派生成 `useMemo`/`useEffect` 依赖的页面（alarm 事件分组的
   * 「展开全部可见节点」）就会 setState → 重渲染 → 新引用 → 再 setState，
   * 直接把页面打成 React #185（Maximum update depth exceeded）。
   * 因此占位值冻结在首次渲染那一份上：占位本就没有「随渲染更新」的语义。
   */
  const initialRef = useRef(initial);

  const query = useQuery<T, ApiError>({
    queryKey: [queryKey, ...deps, nonce],
    queryFn: fetcher,
    enabled,
    placeholderData: keepPrevious ? (previous) => previous : undefined,
  });

  const data = local ? local.value : (query.data ?? initialRef.current);
  // 本地改写的入参是「当前值」，用 ref 拿到最新的，避免 setState 闭包里读到旧值
  const dataRef = useRef(data);
  dataRef.current = data;

  // 服务端数据一到，本地改写就作废（否则永远看不到最新数据）
  useEffect(() => {
    setLocal(null);
  }, [query.dataUpdatedAt]);

  const setData = useCallback((updater: (previous: T) => T) => {
    setLocal({ value: updater(dataRef.current) });
  }, []);

  const reload = useCallback(() => {
    setLocal(null);
    void client.invalidateQueries({ queryKey: [queryKey] });
    setNonce((value) => value + 1);
  }, [client, queryKey]);

  return {
    data,
    loading: query.isFetching,
    error: query.error ? toApiError(query.error) : null,
    reload,
    setData,
  };
}
