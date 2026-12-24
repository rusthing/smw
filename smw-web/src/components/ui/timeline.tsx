import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import type { Tone } from "@/components/ui/primitives";

/**
 * 纵向时间线：审计轨迹、实例状态变迁、版本发布记录共用一份实现。
 *
 * 与 antd `Timeline` 的差别只有两处：颜色统一收敛到 `Tone`（不再接受 `red/blue/...`
 * 这类色板名），节点内容一律交给调用方，组件只负责「轨道 + 圆点 + 间距」。
 */
export interface TimelineItem {
  key: string;
  /** 节点色调；默认中性灰，进度类用 accent/info，成功与失败用 success/danger。 */
  tone?: Tone;
  /** 节点标题（时间戳、动作名等），渲染在内容之上的一行。 */
  title?: ReactNode;
  children?: ReactNode;
}

const DOT_TONE: Record<Tone, string> = {
  neutral: "border-line-strong bg-surface",
  accent: "border-accent bg-accent",
  success: "border-success bg-success",
  warn: "border-warn bg-warn",
  danger: "border-danger bg-danger",
  info: "border-info bg-info",
  violet: "border-violet bg-violet",
};

export function Timeline({ items, className }: { items: TimelineItem[]; className?: string }) {
  return (
    <ol className={cn("flex flex-col", className)}>
      {items.map((item, index) => {
        const last = index === items.length - 1;
        return (
          <li key={item.key} className="flex flex-row gap-2.5" data-timeline-key={item.key}>
            <div className="flex flex-col items-center pt-1">
              <span
                className={cn("size-2 shrink-0 rounded-full border-2", DOT_TONE[item.tone ?? "neutral"])}
                aria-hidden
              />
              {last ? null : <span className="mt-1 w-px flex-1 bg-line" aria-hidden />}
            </div>
            <div className={cn("flex min-w-0 flex-1 flex-col gap-1", last ? "pb-0" : "pb-3")}>
              {item.title ? <div className="text-[12.5px] leading-4 text-muted">{item.title}</div> : null}
              {item.children}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
