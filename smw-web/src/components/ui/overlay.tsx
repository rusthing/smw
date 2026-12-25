import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { appScopeClass } from "@/lib/kit-scope";
import { Button } from "@/components/ui/primitives";
import { AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import { AuditPasswordField, verifyAuditPassword } from "@/components/ui/audit-password";

/**
 * Portal 宿主：vite-plugin-scope-utilities 把 Tailwind 工具类收进了
 * @scope (.adm-federated)，直接挂 document.body 的弹层会掉出作用域、样式全丢。
 * 这里挂一个同作用域的隐形容器，并复制主题令牌，独立站与联邦都适用。
 */
let portalRoot: HTMLDivElement | null = null;
/**
 * 宿主指定的 portal 容器（从 dtw-web 回灌）。
 *
 * 联邦窗口里，弹层必须落进宿主给的容器，才能继承宿主的尺寸、层级和主题；
 * 只在 document.body 上挂同作用域容器做不到这一点。为 null 时按老路径挂 body。
 */
let portalHost: HTMLElement | null = null;

/** 联邦宿主切换窗口 / 卸载时调用；传 null 回到 document.body。 */
export function setOverlayPortalHost(host: HTMLElement | null) {
  portalHost = host;
}

/**
 * 弹层容器的类名：有作用域登记时带端自己的作用域类，否则只留标识类。
 *
 * `components` profile 的端（桌面宿主）没有 `app.config`，Tailwind 也是全局的，
 * 不需要作用域类；此时按"无作用域"降级，不会拼出 `.:not(...)` 这种非法选择器。
 */
function portalClassName(): string {
  const scope = appScopeClass();
  return scope ? `${scope} adm-overlay-portal` : "adm-overlay-portal";
}

/** 找页面根：有作用域时找该作用域的节点，否则退回 `#root`（宿主页的挂载点）。 */
function pageRootElement(): Element | null {
  const scope = appScopeClass();
  return scope
    ? document.querySelector(`.${scope}:not(.adm-overlay-portal)`)
    : document.getElementById("root");
}

export function overlayPortalTarget(): HTMLElement {
  if (portalHost) return portalHost;
  if (!portalRoot) {
    portalRoot = document.createElement("div");
    portalRoot.className = portalClassName();
  }
  const pageRoot = pageRootElement();
  const theme = pageRoot?.getAttribute("data-theme");
  if (theme) portalRoot.setAttribute("data-theme", theme);
  else portalRoot.removeAttribute("data-theme");
  if (portalRoot.parentElement !== document.body) document.body.appendChild(portalRoot);
  return portalRoot;
}

/* ------------------------------- Toast ------------------------------- */

type ToastTone = "success" | "error" | "info";

/** 一条提示：`title` 是结论，`description` 是补充（对象名、ID、原因），可省略 */
export interface ToastContent {
  tone?: ToastTone;
  title: string;
  description?: ReactNode;
}

interface ToastItem extends ToastContent {
  id: number;
  tone: ToastTone;
}

interface ToastContextValue {
  push: (toast: ToastContent) => void;
  /** `success("已保存", "订单同步 · #1234")`：第一参是结论，第二参是补充说明 */
  success: (title: string, description?: ReactNode) => void;
  error: (title: string, description?: ReactNode) => void;
  info: (title: string, description?: ReactNode) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);
let toastSeq = 0;

/**
 * 全局提示：右下角堆叠，最多同时 4 条，错误停得久一些。
 *
 * 通过 Portal 挂到 `.adm-federated` 作用域下，而不是留在 Provider 的位置：
 * 提示必须盖在弹窗 / 抽屉之上（z-[80]），且联邦窗口里也能拿到同一套令牌。
 */
/**
 * 弹层挂载点的取值函数：给 `<Drawer getContainer={...}>` 这类旧 props 用。
 *
 * 返回的函数是稳定引用，可直接进依赖数组。落点与 `overlayPortalTarget()` 一致——
 * 宿主给了容器就用宿主的，否则用同作用域的 body 级容器，保证样式不丢。
 */
export function useOverlayContainer(): () => HTMLElement {
  return useCallback(() => overlayPortalTarget(), []);
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);

  const dismiss = useCallback((id: number) => {
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const push = useCallback((toast: ToastContent) => {
    toastSeq += 1;
    const id = toastSeq;
    const tone = toast.tone ?? "info";
    setItems((prev) => [...prev.slice(-3), { ...toast, id, tone }]);
    window.setTimeout(() => dismiss(id), tone === "error" ? 6_000 : 3_600);
  }, [dismiss]);

  const value = useMemo<ToastContextValue>(
    () => ({
      push,
      success: (title, description) => push({ tone: "success", title, description }),
      error: (title, description) => push({ tone: "error", title, description }),
      info: (title, description) => push({ tone: "info", title, description }),
    }),
    [push],
  );

  const icons = {
    success: <CheckCircle2 size={16} className="text-success" />,
    error: <AlertTriangle size={16} className="text-danger" />,
    info: <Info size={16} className="text-info" />,
  };

  return (
    <ToastContext.Provider value={value}>
      {children}
      {typeof document !== "undefined" &&
        createPortal(
          <div
            aria-live="polite"
            aria-relevant="additions"
            className="pointer-events-none fixed bottom-5 right-4 z-[80] flex w-[calc(100vw-2rem)] max-w-[340px] flex-col gap-2 sm:right-5"
          >
            {items.map((item) => (
              <div
                key={item.id}
                role={item.tone === "error" ? "alert" : "status"}
                className={cn(
                  "animate-rise pointer-events-auto flex items-start gap-2.5 rounded-xl border bg-surface px-3 py-2.5 shadow-float",
                  item.tone === "success" && "border-success/25",
                  item.tone === "error" && "border-danger/25",
                  item.tone === "info" && "border-line",
                )}
              >
                <span className="mt-[1px]">{icons[item.tone]}</span>
                <div className="min-w-0 flex-1">
                  <p className="text-[12.5px] font-medium leading-5 text-ink">{item.title}</p>
                  {item.description && (
                    <p className="mt-0.5 break-words text-[12px] leading-snug text-muted">
                      {item.description}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  aria-label="关闭提示"
                  onClick={() => dismiss(item.id)}
                  className="-mr-1.5 -mt-1 flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted hover:bg-sunken hover:text-ink"
                >
                  <X size={14} />
                </button>
              </div>
            ))}
          </div>,
          overlayPortalTarget(),
        )}
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const context = useContext(ToastContext);
  if (!context) throw new Error("useToast 必须在 ToastProvider 内使用");
  return context;
}

/** 可选提示：单元测试或独立挂载 SpecTable 时没有 ToastProvider 也不抛错。 */
export function useToastOptional(): ToastContextValue | null {
  return useContext(ToastContext);
}

/* --------------------------- Overlay helpers --------------------------- */

/**
 * 弹层开合同步广播（从 dtw-web 回灌）。
 *
 * 场景：实时地图、图表画布这类页面的平移 / 滚轮 / 定时重绘，在有弹层盖住时应该停掉，
 * 否则用户拖着弹窗、背景画面跟着动，还会白扫一遍数据。计数而不是布尔：
 * 确认框叠在抽屉上时，关掉上面那层不能把状态提前置回 false。
 */
export const OVERLAY_OPEN_EVENT = "adm:overlay-open-change";
let openOverlayCount = 0;

function notifyOverlayCount(delta: number) {
  openOverlayCount = Math.max(0, openOverlayCount + delta);
  if (typeof window !== "undefined") window.dispatchEvent(new Event(OVERLAY_OPEN_EVENT));
}

/** 当前是否有弹层打开（Modal / Drawer），供渲染循环与非 React 的事件处理里判断。 */
export function hasOpenOverlay(): boolean {
  return openOverlayCount > 0;
}

/**
 * 多个弹层叠加时不能各自保存 / 恢复 body.overflow：
 * 后开的 cleanup 会把先开时存下的 "hidden" 写回去，页面就永久锁死滚动。
 * 这里用引用计数，只在第一个打开时锁、最后一个关闭时恢复。
 */
let overlayCount = 0;
let savedBodyOverflow = "";

/**
 * 弹层打开时锁住 body 滚动，与 Modal / Drawer 共用同一个引用计数：
 * 命令面板叠在抽屉上时，只锁一次、最后一个关闭时才恢复。
 */
export function useBodyScrollLock(locked: boolean): void {
  useEffect(() => {
    if (!locked) return;
    if (overlayCount === 0) {
      savedBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
    }
    overlayCount += 1;
    notifyOverlayCount(1);
    return () => {
      overlayCount = Math.max(0, overlayCount - 1);
      notifyOverlayCount(-1);
      if (overlayCount === 0) document.body.style.overflow = savedBodyOverflow;
    };
  }, [locked]);
}

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/** 当前打开的弹层栈；Tab 只由最上层圈定，避免抽屉 + 确认框叠加时互相抢焦点 */
const overlayStack: HTMLElement[] = [];

function useOverlay(open: boolean, onClose: () => void): RefObject<HTMLDivElement | null> {
  const dialogRef = useRef<HTMLDivElement>(null);
  // 调用方常常传内联箭头；若把 onClose 放进依赖，表单每敲一个字都会重跑
  // effect 并把焦点抢回弹窗。用 ref 保存最新回调，effect 只跟随 open。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return;

    if (overlayCount === 0) {
      savedBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
    }
    overlayCount += 1;

    const previousFocus = document.activeElement as HTMLElement | null;
    const node = dialogRef.current;
    if (node) overlayStack.push(node);
    // 优先落到第一个可输入控件（弹窗本身 tabIndex=-1 只做兜底）
    // 控件自己带了 autoFocus 时（React 已在挂载时聚焦）不再抢焦点
    const firstFocusable = node?.querySelector<HTMLElement>(FOCUSABLE);
    if (!node?.contains(document.activeElement)) (firstFocusable ?? node)?.focus();

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onCloseRef.current();
        return;
      }
      // Tab 圈在弹层内：键盘用户不会跑到遮罩背后的页面上
      if (event.key !== "Tab" || !node || overlayStack[overlayStack.length - 1] !== node) return;
      const items = Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (item) => item.offsetParent !== null || item === document.activeElement,
      );
      if (items.length === 0) {
        event.preventDefault();
        node.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !node.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && !node.contains(document.activeElement)) {
        event.preventDefault();
        last.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const index = node ? overlayStack.lastIndexOf(node) : -1;
      if (index >= 0) overlayStack.splice(index, 1);
      overlayCount = Math.max(0, overlayCount - 1);
      if (overlayCount === 0) document.body.style.overflow = savedBodyOverflow;
      previousFocus?.focus();
    };
  }, [open]);
  return dialogRef;
}

const MIN_PANEL_WIDTH = 320;
const MIN_PANEL_HEIGHT = 220;
const VIEWPORT_MARGIN = 16;

type ResizeEdge = "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se";

/** 四边 + 四角，触控用 touch-none 防止浏览器把手势当成滚动。 */
const RESIZE_HANDLES: Array<{ edge: ResizeEdge; className: string }> = [
  { edge: "n", className: "-top-1 left-3 right-3 h-2 cursor-n-resize" },
  { edge: "s", className: "-bottom-1 left-3 right-3 h-2 cursor-s-resize" },
  { edge: "w", className: "-left-1 bottom-3 top-3 w-2 cursor-w-resize" },
  { edge: "e", className: "-right-1 bottom-3 top-3 w-2 cursor-e-resize" },
  { edge: "nw", className: "-left-1 -top-1 h-3 w-3 cursor-nwse-resize" },
  { edge: "ne", className: "-right-1 -top-1 h-3 w-3 cursor-nesw-resize" },
  { edge: "sw", className: "-bottom-1 -left-1 h-3 w-3 cursor-nesw-resize" },
  { edge: "se", className: "-bottom-1 -right-1 h-3 w-3 cursor-nwse-resize" },
];

/**
 * 弹窗的拖动 / 缩放。
 *
 * 拖动只改 `translate`，缩放改 `width/height`；两者都写进 inline style，
 * 所以面板上不能再挂带 transform 的入场动画（animate-rise / animate-slide-left），
 * 否则 `animation-fill-mode: both` 会把 inline transform 覆盖掉。改用只动透明度的
 * animate-fade，遮罩层负责整体淡入。
 *
 * 指针监听器挂在 window 上并在抬起时移除；即使指针移出面板也能继续拖动 / 缩放。
 */
function useMovablePanel(open: boolean, panelRef: RefObject<HTMLDivElement | null>) {
  const offsetRef = useRef({ x: 0, y: 0 });
  const sizeRef = useRef<{ width: number; height: number } | null>(null);
  const [style, setStyle] = useState<CSSProperties>({});

  const apply = useCallback(() => {
    const { x, y } = offsetRef.current;
    const size = sizeRef.current;
    setStyle({
      transform: `translate3d(${x}px, ${y}px, 0)`,
      ...(size
        ? { width: size.width, height: size.height, maxWidth: "none", maxHeight: "none" }
        : {}),
    });
  }, []);

  // 每次重新打开都回到初始位置与尺寸，不沿用上一次拖动的结果。
  useEffect(() => {
    if (!open) return;
    offsetRef.current = { x: 0, y: 0 };
    sizeRef.current = null;
    setStyle({});
  }, [open]);

  const begin = useCallback(
    (event: ReactPointerEvent<HTMLElement>, mode: "move" | ResizeEdge) => {
      // 标题栏里的关闭按钮等交互不能被拖动吞掉。缩放手柄上没有按钮。
      if (mode === "move" && (event.target as HTMLElement).closest("button")) return;
      const rect = panelRef.current?.getBoundingClientRect();
      if (!rect || event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();

      const origin = {
        x: event.clientX,
        y: event.clientY,
        offset: { ...offsetRef.current },
        // 第一次缩放时把当前实际尺寸固化为基准，连续缩放不会累积误差。
        size: sizeRef.current ?? { width: rect.width, height: rect.height },
      };
      const maxWidth = window.innerWidth - VIEWPORT_MARGIN * 2;
      const maxHeight = window.innerHeight - VIEWPORT_MARGIN * 2;
      const clamp = (value: number, min: number, max: number) =>
        Math.min(Math.max(value, min), Math.max(min, max));

      const onMove = (next: PointerEvent) => {
        const dx = next.clientX - origin.x;
        const dy = next.clientY - origin.y;
        if (mode === "move") {
          // 至少留 80px 在视口内，避免把面板整个拖出屏幕找不回来。
          offsetRef.current = {
            x: clamp(origin.offset.x + dx, VIEWPORT_MARGIN - rect.right, window.innerWidth - 80 - rect.left),
            y: clamp(origin.offset.y + dy, VIEWPORT_MARGIN - rect.bottom, window.innerHeight - 60 - rect.top),
          };
        } else {
          const edge = mode as ResizeEdge;
          let width = origin.size.width;
          let height = origin.size.height;
          let x = origin.offset.x;
          let y = origin.offset.y;
          if (edge.includes("e")) width = clamp(origin.size.width + dx, MIN_PANEL_WIDTH, maxWidth);
          if (edge.includes("w")) {
            width = clamp(origin.size.width - dx, MIN_PANEL_WIDTH, maxWidth);
            x = origin.offset.x + (origin.size.width - width);
          }
          if (edge.includes("s")) height = clamp(origin.size.height + dy, MIN_PANEL_HEIGHT, maxHeight);
          if (edge.includes("n")) {
            height = clamp(origin.size.height - dy, MIN_PANEL_HEIGHT, maxHeight);
            y = origin.offset.y + (origin.size.height - height);
          }
          sizeRef.current = { width, height };
          offsetRef.current = { x, y };
        }
        apply();
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [apply, panelRef],
  );

  return { style, begin };
}

interface OverlayProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  /** 标题右侧的状态徽标（如「启用中」） */
  badge?: ReactNode;
  description?: string | ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  width?: string;
  /** 语义化宽度；与 `width` 二选一，显式 `width` 优先 */
  size?: keyof typeof SIZES;
  /** 正文额外类名（表格型弹窗常用来去掉内边距） */
  bodyClassName?: string;
  /** 点遮罩是否关闭；危险确认 / 有未保存内容的表单应设为 false */
  dismissable?: boolean;
  /** 抽屉是否铺遮罩：false 时后面画布仍可操作（实时地图边看边改） */
  backdrop?: boolean;
}

const SIZES = {
  sm: "max-w-[420px]",
  md: "max-w-[600px]",
  lg: "max-w-[820px]",
  xl: "max-w-[1040px]",
};

function DialogFrame({
  open,
  onClose,
  title,
  badge,
  description,
  children,
  footer,
  width,
  size,
  bodyClassName,
  dismissable = true,
  backdrop = true,
  variant,
}: OverlayProps & { variant: "modal" | "drawer" }) {
  const dialogRef = useOverlay(open, onClose);
  const { style, begin } = useMovablePanel(open, dialogRef);
  const titleId = useId();
  if (!open) return null;
  const resized = style.height !== undefined;
  const panelWidth = width ?? (size ? SIZES[size] : undefined);

  const panel = (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      style={style}
      className={cn(
        "animate-fade relative flex flex-col outline-none",
        variant === "modal"
          ? cn("w-full rounded-[14px] border border-line bg-surface shadow-float", panelWidth)
          : cn("ml-auto h-full border-l border-line bg-surface shadow-float", panelWidth),
      )}
      onClick={(event) => event.stopPropagation()}
    >
      <header
        onPointerDown={(event) => begin(event, "move")}
        title="按住标题栏可拖动，四边与四角可调整大小"
        className="flex cursor-move select-none items-start justify-between gap-3 border-b border-line px-4 py-3"
      >
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 id={titleId} className="text-[14px] font-semibold text-ink">
              {title}
            </h2>
            {badge}
          </div>
          {description && <p className="mt-0.5 text-[12px] text-muted">{description}</p>}
        </div>
        <button type="button" className="cursor-pointer text-muted hover:text-ink" onClick={onClose} aria-label="关闭">
          <X size={17} />
        </button>
      </header>
      <div
        className={cn(
          "min-h-0 flex-1 overflow-y-auto px-4 py-4",
          variant === "modal" && !resized && "max-h-[70vh]",
          variant === "drawer" && "flex flex-col",
          bodyClassName,
        )}
      >
        {children}
      </div>
      {footer && (
        <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-line px-4 py-3">{footer}</footer>
      )}
      {RESIZE_HANDLES.map((handle) => (
        <div
          key={handle.edge}
          aria-hidden
          title="拖动调整大小"
          onPointerDown={(event) => begin(event, handle.edge)}
          className={cn("absolute touch-none", handle.className)}
        />
      ))}
    </div>
  );

  return variant === "modal" ? (
    <div
      className="animate-fade fixed inset-0 z-[60] flex items-start justify-center overflow-y-auto bg-scrim px-4 py-10"
      onClick={dismissable ? onClose : undefined}
    >
      {panel}
    </div>
  ) : (
    <div className={cn("fixed inset-0 z-[60]", backdrop ? "bg-scrim" : "pointer-events-none")} onClick={backdrop ? onClose : undefined}>
      {panel}
    </div>
  );
}

export function Modal({
  width = "max-w-[640px]",
  ...props
}: OverlayProps) {
  return <DialogFrame variant="modal" width={width} {...props} />;
}

export function Drawer({
  width = "w-full max-w-[560px]",
  ...props
}: OverlayProps) {
  return <DialogFrame variant="drawer" width={width} {...props} />;
}

/* ------------------------------- Confirm ------------------------------- */

export interface ConfirmOptions {
  title: string;
  description?: ReactNode;
  confirmText?: string;
  cancelText?: string;
  /** 破坏性操作用 danger，普通确认用 primary */
  tone?: "danger" | "primary";
  /** 高危操作：点击确认后先校验审核口令，通过才继续。 */
  audit?: boolean;
  /** 标题与描述之外的补充内容（受影响对象清单等）。 */
  content?: ReactNode;
  /** 存在引用时列出的阻断原因；非空则确认按钮禁用。 */
  blockedReasons?: string[];
  /**
   * 「必须明确表态」的闸门：给一段文案，用户在弹窗里勾选后才能按确认。
   *
   * 发布、回滚这类会重启网关的动作，光点「确定」太轻了；文案写清后果，
   * 勾选状态随确认框生命周期复位，不跨对象沿用。
   */
  requireCheck?: string;
  /** 确认后要执行的动作；页面自行持有确认框时在这里提交，失败自行 toast。 */
  onConfirm?: () => void | Promise<void>;
  /** 调用方正在加载（例如阻断原因还没查回来），确认按钮转圈。 */
  loading?: boolean;
}

/**
 * 确认弹窗的唯一实现。
 *
 * 两种用法共用同一份交互：`useConfirm()`（Provider 持有一个，Promise 结算）；
 * 页面需要自己持有状态、或要在确认框里塞额外内容时，直接用 `<ConfirmDialog>`。
 */
export function ConfirmDialog({ options, onClose }: { options: ConfirmOptions | null; onClose: (confirmed: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState(false);
  const [auditPassword, setAuditPassword] = useState("");
  const [auditError, setAuditError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 换了一个确认对象（删 A 改成删 B）时清掉上一轮的口令与错误，不能带过去复用。
  useEffect(() => {
    if (options) {
      setAuditPassword("");
      setAuditError(null);
      setVerifying(false);
      setBusy(false);
      setChecked(false);
    }
  }, [options]);

  if (!options) return null;
  const blocked = options.blockedReasons?.length ? options.blockedReasons : undefined;

  const close = () => {
    // 审核中关闭后，异步校验成功仍会继续往下执行，因此必须同时禁止关闭并在 await 后复核。
    if (!busy && !verifying) onClose(false);
  };

  /** 声明了 requireCheck 就必须先勾选，否则确认按钮不可用。 */
  const unchecked = Boolean(options.requireCheck) && !checked;

  const run = async () => {
    if (blocked || busy || verifying || unchecked) return;
    if (options.audit) {
      setVerifying(true);
      setAuditError(null);
      try {
        await verifyAuditPassword(auditPassword);
      } catch (error) {
        if (mountedRef.current && optionsRef.current === options) {
          setAuditError(error instanceof Error ? error.message : "审核口令校验失败");
        }
        return;
      } finally {
        if (mountedRef.current && optionsRef.current === options) setVerifying(false);
      }
      // 父级可能在校验途中关闭、替换确认框或卸载页面；过期请求不得执行删除。
      if (!mountedRef.current || optionsRef.current !== options) return;
    }
    setBusy(true);
    try {
      await options.onConfirm?.();
      onClose(true);
    } catch {
      // 调用方已 toast 具体原因；保持弹窗让用户看到上下文，不再抛未处理拒绝。
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <Modal
      open
      title={options.title}
      description={typeof options.description === "string" ? options.description : undefined}
      onClose={close}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={busy || verifying}>
            {options.cancelText ?? "取消"}
          </Button>
          <Button
            variant={options.tone === "danger" ? "danger" : "primary"}
            loading={busy || verifying || options.loading}
            disabled={Boolean(blocked) || verifying || unchecked || (options.audit === true && !auditPassword.trim())}
            onClick={() => void run()}
          >
            {verifying ? "校验中…" : options.confirmText ?? "确定"}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {typeof options.description !== "string" && options.description ? (
          <div className="text-[12.5px] leading-5 text-ink-soft">{options.description}</div>
        ) : null}
        {options.requireCheck ? (
          <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-warn/35 bg-warn-soft px-2.5 py-2 text-[12.5px] leading-5 text-ink">
            <input
              type="checkbox"
              className="mt-0.5 accent-warn"
              checked={checked}
              onChange={(event) => setChecked(event.target.checked)}
              disabled={busy || verifying}
            />
            <span>{options.requireCheck}</span>
          </label>
        ) : null}
        {options.content}
        {options.audit ? (
          <AuditPasswordField
            value={auditPassword}
            onChange={(value) => {
              setAuditPassword(value);
              if (auditError) setAuditError(null);
            }}
            error={auditError ?? undefined}
            disabled={busy || verifying}
            autoFocus
          />
        ) : null}
        {blocked ? (
          <div className="rounded-lg border border-danger/25 bg-danger-soft px-2.5 py-2 text-[12.5px] leading-5 text-danger">
            <p className="mb-1 flex items-center gap-1 font-medium">
              <AlertTriangle className="size-3.5" /> 存在引用，无法删除
            </p>
            <ul className="list-disc pl-4">
              {blocked.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

interface PendingConfirm extends ConfirmOptions {
  resolve: (confirmed: boolean) => void;
}

type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;

const ConfirmContext = createContext<ConfirmFn | null>(null);

/**
 * 全应用统一的确认弹窗，替换 `window.confirm`。
 *
 * 用法：`if (!(await confirm({ title: "删除…", tone: "danger" }))) return;`
 * 同一时刻只允许一个确认框；新的确认会先把旧的按「取消」结算，避免遗留一个
 * 永远不 resolve 的 Promise。
 */
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<PendingConfirm | null>(null);
  const pendingRef = useRef<PendingConfirm | null>(null);

  const confirm = useCallback<ConfirmFn>((options) => {
    return new Promise<boolean>((resolve) => {
      pendingRef.current?.resolve(false);
      const next: PendingConfirm = { ...options, resolve };
      pendingRef.current = next;
      setState(next);
    });
  }, []);

  const settle = useCallback((confirmed: boolean) => {
    const current = pendingRef.current;
    pendingRef.current = null;
    setState(null);
    current?.resolve(confirmed);
  }, []);

  // Provider 卸载（例如整页刷新前的路由切换）时也要结算，别让调用方挂住。
  useEffect(() => {
    return () => {
      const current = pendingRef.current;
      pendingRef.current = null;
      current?.resolve(false);
    };
  }, []);

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <ConfirmDialog options={state} onClose={settle} />
    </ConfirmContext.Provider>
  );
}

export function useConfirm(): ConfirmFn {
  const context = useContext(ConfirmContext);
  if (!context) throw new Error("useConfirm 必须在 ConfirmProvider 内使用");
  return context;
}
