import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * 详情用的「标签 + 值」列表。
 *
 * 列数只影响栅格：窄屏恒为单列，`>=2` 在 `sm` 起两列、`>=3` 在 `lg` 起三列；
 * `span` 让长文本（错误详情、URL）跨列占满一行。
 */
export function DescriptionList({
  columns = 2,
  className,
  children,
}: {
  columns?: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <dl
      className={cn(
        "grid grid-cols-1 gap-x-6 gap-y-2.5",
        columns >= 2 && "sm:grid-cols-2",
        columns >= 3 && "lg:grid-cols-3",
        className,
      )}
    >
      {children}
    </dl>
  );
}

export function Description({
  label,
  span = 1,
  className,
  children,
}: {
  label: ReactNode;
  /** 跨列数；2 在双列栅格里整行占满。 */
  span?: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn("min-w-0", className)}
      style={span >= 2 ? { gridColumn: `span ${span} / span ${span}` } : undefined}
    >
      <dt className="text-[11.5px] text-muted">{label}</dt>
      <dd className="mt-0.5 min-w-0 break-words text-[12.5px] leading-5 text-ink">{children ?? "--"}</dd>
    </div>
  );
}
