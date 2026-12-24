import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * 视图切换类控件，各端共用一份实现。两类语义分开，不要互相替代：
 *
 * - `SegmentTabs`：**选项卡**（`tablist`/`tab`），切换页面或面板的视图，可带后缀状态、可禁用，
 *   段式凹槽 + 浮起高亮，天然支持多行换行（8~9 个类型也能排下）。
 * - `TabBar` / `Tabs`：**下划线选项卡**，与 `PageHeader` 同层，用于「列表/分组」「成功/失败」
 *   这类与页面主标题并列的主视图切换。
 * - 表单字段取值、筛选项这类「选项就是数据」的场景用 `OptionButtons`（`radiogroup`），
 *   不是本文件。
 */
export interface SegmentTabDef {
  key: string;
  label: ReactNode;
  /** 选项卡右侧的状态指示：档数、圆点等。 */
  suffix?: ReactNode;
  disabled?: boolean;
}

/**
 * 段式选项卡：浅色凹槽容器 + 浮起的高亮分段。
 *
 * 支持 ARIA tabs 模式：左右 / 上下方向键与 Home/End 在启用项之间移动并自动聚焦；
 * 通过 `tabId` / `panelId` 关联对应的 tabpanel。
 */
export function SegmentTabs({
  tabs,
  value,
  onChange,
  ariaLabel,
  size = "md",
  tabId,
  panelId,
  className,
}: {
  tabs: SegmentTabDef[];
  value: string;
  onChange: (key: string) => void;
  ariaLabel?: string;
  size?: "sm" | "md";
  tabId?: (key: string) => string;
  panelId?: (key: string) => string;
  className?: string;
}) {
  const refs = useRef(new Map<string, HTMLButtonElement>());

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const enabled = tabs.filter((tab) => !tab.disabled);
    if (enabled.length === 0) return;
    const current = enabled.findIndex((tab) => tab.key === value);
    let target: number | undefined;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") target = (current + 1) % enabled.length;
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      target = (Math.max(0, current) - 1 + enabled.length) % enabled.length;
    }
    if (event.key === "Home") target = 0;
    if (event.key === "End") target = enabled.length - 1;
    if (target === undefined) return;
    event.preventDefault();
    const next = enabled[target];
    onChange(next.key);
    refs.current.get(next.key)?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      className={cn("flex flex-wrap gap-1 rounded-lg bg-sunken p-1 shadow-inner ring-1 ring-line/70", className)}
    >
      {tabs.map((tab) => {
        const active = value === tab.key;
        return (
          <button
            key={tab.key}
            ref={(element) => {
              if (element) refs.current.set(tab.key, element);
              else refs.current.delete(tab.key);
            }}
            id={tabId?.(tab.key)}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={panelId?.(tab.key)}
            aria-disabled={tab.disabled || undefined}
            disabled={tab.disabled}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(tab.key)}
            className={cn(
              "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-[12.5px] transition-colors",
              size === "sm" && "h-7 px-2 text-[12.5px]",
              active
                ? "bg-surface font-medium text-accent shadow-sm ring-1 ring-line/70"
                : "text-ink-soft hover:bg-surface/60 hover:text-ink",
              tab.disabled && "cursor-not-allowed opacity-40 hover:bg-transparent hover:text-ink-soft",
            )}
          >
            <span>{tab.label}</span>
            {tab.suffix}
          </button>
        );
      })}
    </div>
  );
}

export interface TabItem<T extends string = string> {
  key: T;
  label: ReactNode;
  /** 仅 `Tabs` 使用；用 `TabBar` 时可省略。 */
  children?: ReactNode;
}

const TAB_BASE =
  "inline-flex cursor-pointer items-center whitespace-nowrap border-b-2 px-3 py-2 text-[12.5px] font-medium transition-colors";

function tabClass(active: boolean, stretch: boolean) {
  return cn(
    TAB_BASE,
    stretch ? "flex-1 justify-center" : "shrink-0",
    active ? "border-accent text-accent-strong" : "border-transparent text-muted hover:text-ink",
  );
}

/** 只有标签栏，面板由调用方自行渲染（需要保活多个面板时用这个）。 */
export function TabBar<T extends string>({
  items,
  value,
  onChange,
  ariaLabel,
  className,
  stretch = false,
}: {
  items: readonly TabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  className?: string;
  /** 标签等分铺满整行；默认按内容宽度左对齐。 */
  stretch?: boolean;
}) {
  const refs = useRef(new Map<T, HTMLButtonElement>());

  // 应用多时标签横向滚动，切换后把当前项滚进视野，避免出现「选中的应用看不见」。
  useEffect(() => {
    refs.current.get(value)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [value]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (items.length === 0) return;
    const current = items.findIndex((item) => item.key === value);
    let target: number | undefined;
    if (event.key === "ArrowRight") target = (Math.max(0, current) + 1) % items.length;
    if (event.key === "ArrowLeft") target = (Math.max(0, current) - 1 + items.length) % items.length;
    if (event.key === "Home") target = 0;
    if (event.key === "End") target = items.length - 1;
    if (target === undefined) return;
    event.preventDefault();
    const next = items[target];
    onChange(next.key);
    refs.current.get(next.key)?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      /* 应用多时 tab 数量可达十几项：禁止文字换行与挤压，保持单行横向滚动，
         否则 underline 高低不齐、标签被挤成多行（菜单管理页尤其明显）。 */
      className={cn(
        "flex min-w-0 shrink-0 items-center gap-1 overflow-x-auto border-b border-line",
        stretch && "w-full",
        className,
      )}
    >
      {items.map((item) => {
        const active = value === item.key;
        return (
          <button
            key={item.key}
            ref={(element) => {
              if (element) refs.current.set(item.key, element);
              else refs.current.delete(item.key);
            }}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={`tabpanel-${item.key}`}
            tabIndex={active ? 0 : -1}
            className={tabClass(active, stretch)}
            onClick={() => onChange(item.key)}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

/** 标签栏 + 当前面板；未选中的面板不渲染。 */
export function Tabs<T extends string>({
  items,
  value,
  onChange,
  ariaLabel,
  className,
  panelClassName,
  stretch = false,
}: {
  items: readonly TabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  className?: string;
  panelClassName?: string;
  stretch?: boolean;
}) {
  const active = items.find((item) => item.key === value);
  return (
    <div className={cn("flex min-h-0 flex-col", className)}>
      <TabBar items={items} value={value} onChange={onChange} ariaLabel={ariaLabel} stretch={stretch} />
      <div role="tabpanel" id={`tabpanel-${value}`} className={cn("min-h-0 flex-1 pt-3", panelClassName)}>
        {active?.children}
      </div>
    </div>
  );
}
