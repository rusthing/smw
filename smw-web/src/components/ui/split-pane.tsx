/**
 * 左右 / 上下结构的可拖动隔离栏（母版：adm，经 frontend-kit 分发）。
 *
 * 规范：只要界面是「主区 + 侧栏」或「上区 + 下区」这种两块并列的结构，中间就必须有
 * 一条可拖动的隔离栏，尺寸记在 localStorage 里，刷新后沿用；双击回到默认值，聚焦后
 * 用方向键可以按步长微调（键盘用户不依赖鼠标）。
 *
 * 两种用法：
 * - {@link SplitPane}：直接给 `first` / `second` 两块内容，组件自己管尺寸；
 * - {@link usePaneSize} + {@link ResizeHandle}：容器已有自己的 flex 布局时，用 hook 拿
 *   尺寸、在中间插一根手柄即可（CrudPage 的左侧分组栏、右侧详情面板走这条路）。
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export type SplitDirection = "horizontal" | "vertical";

interface PaneSizeOptions {
  /** 持久化键；不传则不持久化（页面临时结构）。 */
  storageKey?: string;
  /** 默认尺寸（像素）。 */
  initial: number;
  min?: number;
  max?: number;
}

const STEP = 16;

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function readStored(key: string | undefined, fallback: number) {
  if (!key) return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    const parsed = raw == null ? NaN : Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/** 面板尺寸状态：受 min/max 夹取，并在变化后写回 localStorage。 */
export function usePaneSize({ storageKey, initial, min = 160, max = 640 }: PaneSizeOptions) {
  const [size, setSizeState] = useState(() => clamp(readStored(storageKey, initial), min, max));
  const setSize = useCallback(
    (next: number | ((current: number) => number)) => {
      setSizeState((current) => {
        const raw = typeof next === "function" ? next(current) : next;
        const value = clamp(Math.round(raw), min, max);
        if (storageKey) {
          try {
            window.localStorage.setItem(storageKey, String(value));
          } catch {
            /* 隐私模式下写不进去就只保留内存值 */
          }
        }
        return value;
      });
    },
    [storageKey, min, max],
  );
  const reset = useCallback(() => setSize(clamp(initial, min, max)), [setSize, initial, min, max]);
  return { size, setSize, reset };
}

interface PaneRatioOptions {
  /** 持久化键；不传则不持久化。 */
  storageKey?: string;
  /** 第一块默认占比（0~1）。 */
  initial: number;
  min?: number;
  max?: number;
}

function readStoredRatio(key: string | undefined, fallback: number) {
  if (!key) return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    const parsed = raw == null ? NaN : Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/**
 * 按容器比例分配的分栏尺寸：容器高度/宽度变化时两块同步自适应，
 * 拖动隔离栏实时换算成新的占比，刷新后沿用。
 */
export function usePaneRatio({ storageKey, initial, min = 0.15, max = 0.8 }: PaneRatioOptions) {
  const [ratio, setRatioState] = useState(() => clamp(readStoredRatio(storageKey, initial), min, max));
  const setRatio = useCallback(
    (next: number | ((current: number) => number)) => {
      setRatioState((current) => {
        const raw = typeof next === "function" ? next(current) : next;
        const value = clamp(Math.round(raw * 1000) / 1000, min, max);
        if (storageKey) {
          try {
            window.localStorage.setItem(storageKey, String(value));
          } catch {
            /* 隐私模式下写不进去就只保留内存值 */
          }
        }
        return value;
      });
    },
    [storageKey, min, max],
  );
  const reset = useCallback(() => setRatio(clamp(initial, min, max)), [setRatio, initial, min, max]);
  return { ratio, setRatio, reset };
}

export interface ResizeHandleProps {
  /** `horizontal` 表示左右分栏（竖着的隔离栏），`vertical` 表示上下分栏。 */
  direction?: SplitDirection;
  /** 拖动时按位移回调，调用方负责加到自己那一侧面板上。 */
  onResize: (delta: number) => void;
  /** 双击复位。 */
  onReset?: () => void;
  label?: string;
  className?: string;
}

/**
 * 隔离栏本体：4px 视觉宽度、命中区域更宽；拖动用 pointer capture，不会选中文字。
 */
export function ResizeHandle({ direction = "horizontal", onResize, onReset, label = "调整面板宽度", className }: ResizeHandleProps) {
  const dragging = useRef(false);
  const last = useRef(0);
  const [active, setActive] = useState(false);

  const vertical = direction === "horizontal"; // 左右分栏时手柄是竖条

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragging.current = true;
    last.current = vertical ? event.clientX : event.clientY;
    setActive(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    const position = vertical ? event.clientX : event.clientY;
    const delta = position - last.current;
    if (delta === 0) return;
    last.current = position;
    onResize(delta);
  };
  const stop = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    dragging.current = false;
    setActive(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  return (
    <div
      role="separator"
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-label={label}
      title={`${label}（拖动调整，双击复位）`}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={stop}
      onPointerCancel={stop}
      onDoubleClick={() => onReset?.()}
      onKeyDown={(event) => {
        const back = vertical ? "ArrowLeft" : "ArrowUp";
        const forward = vertical ? "ArrowRight" : "ArrowDown";
        if (event.key === back) {
          event.preventDefault();
          onResize(-STEP);
        } else if (event.key === forward) {
          event.preventDefault();
          onResize(STEP);
        } else if (event.key === "Enter" || event.key === "Home") {
          event.preventDefault();
          onReset?.();
        }
      }}
      className={cn(
        "group relative hidden shrink-0 touch-none items-center justify-center rounded transition-colors lg:flex",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
        vertical ? "w-1.5 cursor-col-resize" : "h-1.5 cursor-row-resize",
        active && "bg-accent-soft",
        className,
      )}
    >
      <span
        aria-hidden
        className={cn(
          "rounded-full bg-line transition-colors group-hover:bg-accent/60",
          vertical ? "h-10 w-0.5" : "h-0.5 w-10",
          active && "bg-accent",
        )}
      />
    </div>
  );
}

export interface SplitPaneProps {
  first: ReactNode;
  second: ReactNode;
  /** `horizontal`：左右两块；`vertical`：上下两块。 */
  direction?: SplitDirection;
  storageKey?: string;
  /** 第一块的默认尺寸（像素）。 */
  initial?: number;
  min?: number;
  max?: number;
  /** 第一块固定像素宽度，不提供拖动（例如图标导轨）。 */
  fixed?: boolean;
  className?: string;
  firstClassName?: string;
  secondClassName?: string;
  label?: string;
}

/** 两块结构 + 可拖动隔离栏；尺寸持久化，双击复位。 */
export function SplitPane({
  first,
  second,
  direction = "horizontal",
  storageKey,
  initial = 240,
  min = 160,
  max = 640,
  fixed = false,
  className,
  firstClassName,
  secondClassName,
  label,
}: SplitPaneProps) {
  const { size, setSize, reset } = usePaneSize({ storageKey, initial, min, max });
  const vertical = direction === "horizontal";
  const firstStyle: CSSProperties = vertical ? { width: size } : { height: size };

  // 容器尺寸变化时把面板夹回可用范围，避免小屏下侧栏吃掉整块主区。
  const containerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (fixed) return;
    const node = containerRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const total = vertical ? entry.contentRect.width : entry.contentRect.height;
      if (!total) return;
      const limit = Math.max(min, Math.min(max, Math.round(total * 0.6)));
      setSize((current) => Math.min(current, limit));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [fixed, vertical, min, max, setSize]);

  return (
    <div ref={containerRef} className={cn("flex min-h-0 min-w-0 flex-1", vertical ? "flex-row" : "flex-col", className)}>
      <div className={cn("flex min-h-0 min-w-0 shrink-0 flex-col", firstClassName)} style={firstStyle}>
        {first}
      </div>
      {!fixed && (
        <ResizeHandle
          direction={direction}
          onResize={(delta) => setSize((current) => current + delta)}
          onReset={reset}
          label={label ?? (vertical ? "调整左栏宽度" : "调整上栏高度")}
        />
      )}
      <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", secondClassName)}>{second}</div>
    </div>
  );
}
