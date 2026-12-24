/**
 * # 状态标签（全站唯一实现）
 *
 * 各业务页的状态列只有三种呈现需求，这里一次说清，端内不再各写一份：
 *
 * 1. **字典驱动**：给一份 `items`（值 → 文案 → 颜色），按取值为渲染标签。
 *    取值缺失显示 `emptyText`，字典里没有的取值显式写「未知(值)」——
 *    宁可让人看见「未知(7)」，也别留一格空白让人猜。
 * 2. **悬停详情**：传 `detail` 时鼠标移上去（键盘 Tab 也弹）给出
 *    「为什么是这个状态」：一句话概括、明细行、长文本原因。
 *    列表里的状态常常是任务/检查的结论，光一个标签回答不了失败原因。
 * 3. **两种视觉**：`tag` 是描边标签（表格里最常用），`badge` 是带状态点的徽标
 *    （概览、详情页头部这类需要一眼分辨的地方）。
 *
 * 颜色沿用字典里的 antd 习惯写法（success/green/warning/orange/error/red/blue/
 * processing/default/purple…），这里统一映射到 kit 的 `Tone`，也接受 kit 自己的 tone 名。
 */
import type { ReactNode } from "react";
import { Badge, type Tone } from "./primitives";
import { Popover } from "./compat";
import { cn } from "@/lib/utils";

/** 一条字典项：值、文案、颜色。各端从自己的字典表映射成这个形状即可。 */
export interface StatusItem<T extends string | number = number> {
  value: T;
  label: ReactNode;
  color?: string;
}

/** 悬停详情：一句话概括 + 明细行 + 长文本原因（失败原因等）。 */
export interface StatusDetail {
  /** 弹层标题，例如「连接 Kafka Connect 失败」 */
  summary?: string;
  /** 明细行，例如「所属集群 / 状态时间 / 地址」 */
  rows?: { label: string; value: ReactNode }[];
  /** 失败原因（长文本，等宽字体、超长可滚动） */
  reason?: string | null;
}

/** 字典颜色（antd 习惯写法）与 kit tone 的映射；未知颜色按中性处理。 */
export function statusTone(color?: string): Tone {
  switch (color) {
    case "success":
    case "green":
      return "success";
    case "processing":
    case "blue":
    case "geekblue":
    case "cyan":
      return "info";
    case "warning":
    case "orange":
    case "gold":
    case "volcano":
      return "warn";
    case "error":
    case "red":
      return "danger";
    case "purple":
    case "violet":
    case "magenta":
      return "violet";
    case "lime":
      return "success";
    case "accent":
    case "info":
    case "warn":
    case "danger":
    case "neutral":
      // 已经是 kit tone 的，原样使用
      return color;
    default:
      return "neutral";
  }
}

export interface StatusTagProps<T extends string | number = number> {
  /** 字典项 */
  items: StatusItem<T>[];
  /** 当前取值；`null`/`undefined` 渲染空值占位 */
  value?: T | null;
  /** 空值文案，默认 `—` */
  emptyText?: ReactNode;
  /** 悬停详情；不传则是普通标签 */
  detail?: StatusDetail;
  /** `tag` 描边标签（默认）；`badge` 带状态点徽标 */
  variant?: "tag" | "badge";
  /** 未知取值时是否加「未知」提示底色，默认加（warn） */
  className?: string;
}

/** 按字典渲染状态标签。 */
export function StatusTag<T extends string | number = number>({
  items,
  value,
  emptyText = "--",
  detail,
  variant = "tag",
  className,
}: StatusTagProps<T>) {
  const tag = renderTag(items, value, emptyText, variant, className);
  if (!detail) return tag;

  const rows = detail.rows ?? [];
  // 既没有明细也没有原因时不必弹一个空框
  if (rows.length === 0 && !detail.reason) return tag;

  return (
    <Popover
      // hover 之外补 focus：键盘 Tab 到状态标签时同样能看到失败原因
      trigger={["hover", "focus"]}
      mouseEnterDelay={0.25}
      // 原因可能很长：限制宽度后让它在内部滚动，不把整页撑开
      styles={{ content: { maxWidth: 380, padding: "10px 12px" } }}
      title={detail.summary}
      content={
        <div className="flex max-w-[360px] flex-col gap-1">
          {rows.map((row) => (
            <div key={row.label} className="flex items-start gap-2 text-[12.5px] leading-5">
              <span className="shrink-0 text-muted">{row.label}</span>
              <span className="min-w-0 break-all text-ink-soft">{row.value}</span>
            </div>
          ))}
          {detail.reason ? (
            <pre className="m-0 max-h-[220px] overflow-auto rounded bg-sunken px-2 py-1.5 font-mono text-[11px] leading-4 whitespace-pre-wrap text-ink-soft">
              {detail.reason}
            </pre>
          ) : null}
        </div>
      }
    >
      <span
        className={cn("inline-flex max-w-full align-middle", detail && "cursor-help")}
        tabIndex={detail ? 0 : undefined}
        aria-label={detail?.summary ?? undefined}
      >
        {tag}
      </span>
    </Popover>
  );
}

function renderTag<T extends string | number>(
  items: StatusItem<T>[],
  value: T | null | undefined,
  emptyText: ReactNode,
  variant: "tag" | "badge",
  className?: string,
) {
  if (value === null || value === undefined || value === "") {
    return <Badge className={className}>{emptyText}</Badge>;
  }
  const item = items.find((candidate) => candidate.value === value);
  if (!item) {
    return (
      <Badge tone="warn" className={className}>
        未知({String(value)})
      </Badge>
    );
  }
  const tone = statusTone(item.color);
  return (
    <Badge tone={tone} dot={variant === "badge"} className={className}>
      {item.label}
    </Badge>
  );
}
