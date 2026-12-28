import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useMemo, useState } from "react";
import type { PageQuery } from "@/lib/api-types";
import { crudApi } from "@/lib/crud-api";
import { StatCard, StatCardRow } from "@/components/ui/primitives";

/**
 * 列表页统计卡片行通用实现（母版规范 §4.2.1）。
 *
 * 页面只声明桶（label + 追加到列表的 query），这里统一负责：
 * - 选中桶折进 `extraQuery`，由 `CrudPage` 随列表查询同源过滤；
 * - 分子 = 当前列表全部筛选条件（含关键字 / 条件行 / 列筛选 / 范围）下逐桶 count；
 * - 分母 = 全范围无条件总数（只保留 `scopeQuery`，即领域 / 组织 / 分组收窄）；
 * - 可收起、可点筛选、40px 纯彩色图标由 `StatCardRow` 承担。
 */
export interface CrudStatBucket {
  key: string;
  label: string;
  /** 桶条件；「全部」桶传空对象。 */
  query?: PageQuery;
  icon: ReactNode;
  accent?: "default" | "success" | "warn" | "danger";
  footer?: string;
  /** 选中后的脚注，缺省「筛选中 · 再点一次取消」。 */
  activeFooter?: string;
  /** 是否作为筛选桶可点，缺省 true；「全部」桶通常传 false。 */
  clickable?: boolean;
}

export interface UseCrudStatCardsOptions {
  prefix: string;
  storageKey: string;
  title: string;
  unit?: string;
  /** 列模板覆盖，缺省由 `StatCardRow` 按容器宽度自适应（每卡最小 210px）；只有特殊排布才传。 */
  cols?: string;
  buckets: CrudStatBucket[];
  /** 仅作范围收窄、不参与用户筛选的条件（领域 / 组织 / 分组）；分母按它算。 */
  scopeQuery?: PageQuery;
}

export function useCrudStatCards({
  prefix,
  storageKey,
  title,
  unit = "个",
  cols,
  buckets,
  scopeQuery,
}: UseCrudStatCardsOptions) {
  const [bucketKey, setBucketKey] = useState<string | null>(null);
  const [statFilters, setStatFilters] = useState<PageQuery | null>(null);
  const api = useMemo(() => crudApi<unknown>(prefix), [prefix]);

  const activeBucket = bucketKey ? buckets.find((bucket) => bucket.key === bucketKey) ?? null : null;
  const scopeKey = JSON.stringify(scopeQuery ?? {});
  const activeQueryKey = JSON.stringify(activeBucket?.query ?? {});
  const extraQuery = useMemo<PageQuery>(
    () => ({ ...(scopeQuery ?? {}), ...(JSON.parse(activeQueryKey) as PageQuery) }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scopeKey, activeQueryKey],
  );

  const bucketSignature = JSON.stringify(buckets.map((bucket) => [bucket.key, bucket.query ?? {}]));
  const filtersKey = JSON.stringify(statFilters ?? {});

  const countAll = async (base: PageQuery) => {
    const values = await Promise.all(
      buckets.map((bucket) => api.count({ ...base, ...(bucket.query ?? {}) })),
    );
    const result: Record<string, number> = {};
    buckets.forEach((bucket, index) => {
      result[bucket.key] = values[index] ?? 0;
    });
    return result;
  };

  const countsQuery = useQuery({
    queryKey: ["crud-stat-cards", prefix, storageKey, "counts", filtersKey, bucketSignature],
    queryFn: () => countAll({ ...(statFilters ?? {}) }),
    enabled: statFilters !== null,
    staleTime: 5_000,
  });
  const totalsQuery = useQuery({
    queryKey: ["crud-stat-cards", prefix, storageKey, "totals", scopeKey, bucketSignature],
    queryFn: () => countAll({ ...(scopeQuery ?? {}) }),
    staleTime: 30_000,
  });

  const counts = countsQuery.data;
  const totals = totalsQuery.data;

  const toggleBucket = (key: string) => {
    setBucketKey((prev) => (prev === key ? null : key));
  };

  const statCards = (
    <StatCardRow storageKey={storageKey} title={title} cols={cols}>
      {buckets.map((bucket) => {
        const active = bucketKey === bucket.key;
        const clickable = bucket.clickable !== false;
        return (
          <StatCard
            key={bucket.key}
            label={bucket.label}
            value={counts?.[bucket.key] ?? "--"}
            denominator={totals?.[bucket.key]}
            suffix={unit}
            icon={bucket.icon}
            accent={bucket.accent}
            active={active}
            onPress={clickable ? () => toggleBucket(bucket.key) : undefined}
            footer={
              active
                ? bucket.activeFooter ?? "筛选中 · 再点一次取消"
                : bucket.footer
            }
          />
        );
      })}
    </StatCardRow>
  );

  return {
    /** 选中桶 + 范围收窄，直接传给 CrudPage 的 extraQuery。 */
    extraQuery,
    statCards,
    /** 传给 CrudPage：把当前全部筛选回传给卡片计数。 */
    onStatFiltersChange: setStatFilters,
    /** 传给 CrudPage：条件区重置时清空选中桶。 */
    onResetFilters: () => setBucketKey(null),
    bucketKey,
    setBucketKey,
    /** 是否有选中桶（传给 CrudPage.extraFilterActive）。 */
    extraFilterActive: bucketKey !== null,
  };
}