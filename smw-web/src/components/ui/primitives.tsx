import {
  Children,
  forwardRef,
  isValidElement,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Eraser,
  Eye,
  EyeOff,
  Loader2,
  Search,
  X,
} from "lucide-react";
import { cn, copyText } from "@/lib/utils";
import { readableTextColor } from "@/lib/color";
import { parseKeywords } from "@/lib/keyword";

/* ---------------------------------------------------------------- Button */

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "soft";
type ButtonSize = "xs" | "sm" | "md";

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary:
    "bg-accent text-on-accent shadow-[0_1px_0_rgb(255_255_255/20%)_inset] hover:bg-accent-strong disabled:bg-accent/55",
  secondary:
    "border border-line-strong bg-surface text-ink hover:border-line-strong hover:bg-sunken disabled:text-muted",
  ghost: "text-ink-soft hover:bg-sunken disabled:text-muted",
  danger: "border border-danger/25 bg-danger-soft text-danger hover:border-danger/45",
  soft: "bg-accent-soft text-accent hover:bg-accent/15",
};

const BUTTON_SIZES: Record<ButtonSize, string> = {
  xs: "h-7 gap-1 rounded-md px-2 text-[12.5px]",
  sm: "h-8 gap-1.5 rounded-md px-2.5 text-[12.5px]",
  md: "h-9 gap-2 rounded-lg px-3.5 text-[13px]",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: ReactNode;
  /** 后置图标（如「下一步 →」）；loading 时不会被替代 */
  iconRight?: ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", size = "sm", loading, icon, iconRight, className, children, disabled, type = "button", ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      className={cn(
        "inline-flex select-none items-center justify-center whitespace-nowrap font-medium transition-[background,border-color,color,box-shadow] duration-150 disabled:cursor-not-allowed",
        BUTTON_VARIANTS[variant],
        BUTTON_SIZES[size],
        className,
      )}
      {...rest}
    >
      {loading ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : icon}
      {children}
      {iconRight}
    </button>
  );
});

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** 无障碍名称，同时作为 title */
  label: string;
  tone?: "default" | "danger";
  size?: "sm" | "md";
}

/** 表格操作列 / 行尾的小图标按钮：只有图标，靠 label 说明用途 */
export function IconButton({
  label,
  tone = "default",
  size = "sm",
  className,
  children,
  type = "button",
  ...rest
}: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={cn(
        "inline-flex items-center justify-center rounded-md border border-transparent text-muted transition-colors",
        size === "sm" ? "size-7" : "size-8",
        tone === "danger" ? "hover:bg-danger-soft hover:text-danger" : "hover:bg-ink/[0.06] hover:text-ink",
        "disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent",
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

/** 复制按钮：ID / cron / JSON 到处都需要，点一下给个明确反馈 */
export function CopyButton({ value, label = "复制", className }: { value: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);

  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={async (event) => {
        event.stopPropagation();
        if (await copyText(value)) setCopied(true);
      }}
      className={cn(
        "inline-flex size-5 items-center justify-center rounded text-muted/70 transition-colors hover:bg-ink/[0.06] hover:text-ink",
        className,
      )}
    >
      {copied ? <Check size={12} className="text-success" /> : <Copy size={12} />}
    </button>
  );
}

/* ---------------------------------------------------------------- Inputs */

/** 原生输入框的统一描边与尺寸；自研输入类组件（日期、数字等）复用同一份。 */
export const INPUT_CLASS =
  "h-8 w-full rounded-md border border-line bg-surface px-2.5 text-[13px] text-ink transition-colors placeholder:text-muted/80 hover:border-line-strong focus:border-accent focus:outline-none disabled:cursor-not-allowed disabled:bg-sunken disabled:text-muted";

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  /** 回车提交（表单里的即时查询与「输入即提交」场景共用） */
  onPressEnter?: (event: KeyboardEvent<HTMLInputElement>) => void;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { className, onPressEnter, onKeyDown, ...rest },
  ref,
) {
  return (
    <input
      ref={ref}
      className={cn(INPUT_CLASS, className)}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.key === "Enter") onPressEnter?.(event);
      }}
      {...rest}
    />
  );
});

export type PasswordInputProps = Omit<InputProps, "type">;

/**
 * 口令输入：右侧带「显示 / 隐藏」眼睛按钮。登录页除外，全站口令框都用它
 * （改了 ProfilePage、CrudPage 的 password 字段、audit-password 三处）。
 * `className` 作用于外层包装（宽度由调用方决定）；其余属性透传给内层 input。
 */
export const PasswordInput = forwardRef<HTMLInputElement, PasswordInputProps>(function PasswordInput(
  { className, disabled, onPressEnter, onKeyDown, ...rest },
  ref,
) {
  const [visible, setVisible] = useState(false);
  const label = visible ? "隐藏口令" : "显示口令";
  return (
    <span className={cn("relative block w-full", className)}>
      <input
        ref={ref}
        type={visible ? "text" : "password"}
        disabled={disabled}
        className={cn(INPUT_CLASS, "pr-9")}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (event.key === "Enter") onPressEnter?.(event);
        }}
        {...rest}
      />
      <button
        type="button"
        disabled={disabled}
        aria-label={label}
        title={label}
        aria-pressed={visible}
        onClick={() => setVisible((v) => !v)}
        className="absolute inset-y-0 right-0 flex w-8 items-center justify-center rounded-r-md text-muted transition-colors hover:text-ink disabled:cursor-not-allowed disabled:text-muted/50"
      >
        {visible ? <EyeOff size={14} /> : <Eye size={14} />}
      </button>
    </span>
  );
});

/** 小数输入的合法中间态：空串、单独负号、前/后置小数点、结尾小数点都放行；提交时再由业务校验数值。 */
export function isDecimalDraft(text: string): boolean {
  return /^-?(?:\d+\.?\d*|\.\d*)?$/.test(text);
}

/** 中文输入法下常被敲成全角的小数相关字符；网页无法切系统输入法，这里直接归一成半角。 */
const DECIMAL_FULLWIDTH: Record<string, string> = {
  "０": "0", "１": "1", "２": "2", "３": "3", "４": "4",
  "５": "5", "６": "6", "７": "7", "８": "8", "９": "9",
  "．": ".", "。": ".", "－": "-", "−": "-", "﹣": "-",
};

export function normalizeDecimalText(text: string): string {
  return text.replace(/[０-９．。－−﹣]/g, (char) => DECIMAL_FULLWIDTH[char] ?? char);
}

export interface DecimalInputProps extends Omit<InputProps, "type" | "value" | "onChange" | "inputMode"> {
  value: string;
  onChange?: (value: string) => void;
}

/**
 * 小数输入：受控值保持字符串，允许 "12." / "-.5" 等编辑中间态。
 * 不用 type="number"：Chrome 对 "12." 这类值会把 DOM value 清成空串，
 * 受控回写后从末尾删过小数点就再也输不进小数点了。
 */
export const DecimalInput = forwardRef<HTMLInputElement, DecimalInputProps>(function DecimalInput(
  { value, onChange, ...rest },
  ref,
) {
  return (
    <Input
      ref={ref}
      type="text"
      inputMode="decimal"
      autoComplete="off"
      {...rest}
      value={value}
      onChange={(event) => {
        const next = normalizeDecimalText(event.target.value);
        if (isDecimalDraft(next)) onChange?.(next);
      }}
    />
  );
});

export interface NumberInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type" | "min" | "max" | "step"> {
  value?: number | null;
  /** 清空时回调 `null`（不是 0），调用方据此区分「没填」与「填了 0」。 */
  onChange?: (value: number | null) => void;
  min?: number;
  max?: number;
  step?: number;
  /** 兼容旧调用方保留；现在输入按文本处理，不再推导原生 step。 */
  precision?: number;
}

/** 编辑草稿是否仍对应当前数值；允许 "12." / "01" 这类同值写法，外部改写数值后回到格式化文本。 */
function draftMatchesNumber(draft: string, value: number | null | undefined): boolean {
  if (draft === "") return value == null;
  if (draft === "-" || draft === "." || draft === "-.") return value == null;
  const parsed = Number(draft);
  return Number.isFinite(parsed) && value != null && parsed === value;
}

/**
 * 数字输入：对外仍收 `number | null`，内部用 `DecimalInput` 暂存编辑草稿，
 * 避免输入 "1." 时数值立刻归一成 1 把小数点抹掉；失焦后回到格式化数值。
 */
export const NumberInput = forwardRef<HTMLInputElement, NumberInputProps>(function NumberInput(
  { value, onChange, min, max, step: _step, precision: _precision, className, onBlur, ...rest },
  ref,
) {
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft !== null && draftMatchesNumber(draft, value)
    ? draft
    : value == null
      ? ""
      : String(value);
  return (
    <DecimalInput
      ref={ref}
      role="spinbutton"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value ?? undefined}
      className={className}
      {...rest}
      value={text}
      onChange={(next) => {
        setDraft(next);
        if (next === "") {
          onChange?.(null);
          return;
        }
        const parsed = Number(next);
        onChange?.(Number.isFinite(parsed) ? parsed : null);
      }}
      onBlur={(event) => {
        setDraft(null);
        onBlur?.(event);
      }}
    />
  );
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
  function Textarea({ className, ...rest }, ref) {
    return (
      <textarea
        ref={ref}
        className={cn(
          "w-full resize-y rounded-md border border-line bg-surface px-2.5 py-2 font-mono text-[12.5px] leading-5 text-ink transition-colors placeholder:text-muted/80 hover:border-line-strong focus:border-accent focus:outline-none disabled:bg-sunken",
          className,
        )}
        {...rest}
      />
    );
  },
);

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  /** 空值占位：渲染为首个空选项（选中即「未选择 / 全部」），与 antd 的 placeholder 语义对齐 */
  placeholder?: string;
}

export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { className, children, placeholder, value, ...rest },
  ref,
) {
  return (
    <select
      ref={ref}
      value={value}
      className={cn(
        "h-8 w-full appearance-none rounded-md border border-line bg-surface bg-[url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%237c828d' stroke-width='2'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")] bg-[right_8px_center] bg-no-repeat px-2.5 pr-7 text-[13px] text-ink transition-colors hover:border-line-strong focus:border-accent focus:outline-none disabled:bg-sunken disabled:text-muted",
        className,
      )}
      {...rest}
    >
      {placeholder ? <option value="">{placeholder}</option> : null}
      {children}
    </select>
  );
});

/** 关键字搜索框的即时查询防抖时长（全站统一）。 */
export const SEARCH_DEBOUNCE_MS = 350;

/** 搜索框关键字语法提示（hover / 无障碍文案共用；多关键字口径见 `@/lib/keyword`）。 */
export const SEARCH_KEYWORD_HINT =
  '多个关键字用空格分隔，需全部命中；含空格的关键字用双引号括起，如 "张 三"';

/**
 * 关键字搜索框（全站唯一共用组件，经 frontend-kit 分发）：放大镜 + × 清除 + 多关键字提示。
 *
 * 输入即查（规范 §4.2）：关键字查询输入就立即查，不用等回车，也不需要「查询」按钮。
 * - 输入停顿 350ms 自动调用 `onEnter(next)` 提交；
 * - 回车立即提交（取消在途定时器；中文输入法确认候选词的回车不触发）；
 * - Esc / 清除按钮立即清空并提交空串，同时取消在途定时器；
 * - 定时器回调读取最新的 `onEnter`（ref），调用方即使忽略入参也不会读到旧闭包里的 state；
 *   推荐按 `onEnter(value?: string)` 使用入参兜底（state 尚未更新时入参就是最新值）。
 * - 多关键字（支持输入多个关键字搜索，语义为 AND）：输入按空白拆分，每个关键字都要命中；
 *   解析出 ≥2 个关键字时输入框右侧显示「N 个关键字」徽标（悬停列出关键字清单），
 *   单关键字不占位；提交给后端的仍是原始输入串，由后端 `robotech::keyword` 统一解析。
 */
export function SearchInput({
  value,
  onChange,
  placeholder = "搜索…",
  className,
  onEnter,
  onEscape,
  ariaLabel,
  size = "sm",
  live = true,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  /** 高度档：`sm`（工具栏，32px）/ `md`（表单行，36px，与 Input 默认高度齐平） */
  size?: "sm" | "md";
  /** 提交查询（输入停顿 / 回车 / 清空时调用）；入参是最新输入值，调用方 state 尚未更新时用它兜底 */
  onEnter?: (value?: string) => void;
  /** Esc 清空：键盘用户不必去够右上角的清除按钮 */
  onEscape?: () => void;
  ariaLabel?: string;
  /** 输入停顿即提交（默认开）；确认类输入框可关掉，只用回车提交。 */
  live?: boolean;
}) {
  const timerRef = useRef<number | null>(null);
  /** 在途定时器准备提交的值：外部把受控值改走（重置按钮）时据此识别并取消。 */
  const pendingRef = useRef<string | null>(null);
  /** 定时器 350ms 后才触发，必须调用最新渲染的 onEnter，不能用调度时的旧闭包。 */
  const onEnterRef = useRef(onEnter);
  useEffect(() => {
    onEnterRef.current = onEnter;
  });
  /** 中文输入法组词期间不查（拼音串不是用户要搜的关键字），组词结束再触发。 */
  const composingRef = useRef(false);
  const cancelTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pendingRef.current = null;
  };
  useEffect(() => cancelTimer, []);
  useEffect(() => {
    // 输入引起的重渲染 value === pendingRef；外部重置（重置按钮把值清空）不相等，取消在途定时器，
    // 避免旧关键字在 350ms 后又把重置后的查询覆盖回去。
    if (timerRef.current !== null && pendingRef.current !== value) cancelTimer();
    // cancelTimer 只操作 ref
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  const schedule = (next: string) => {
    if (!live || !onEnterRef.current) return;
    cancelTimer();
    pendingRef.current = next;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      pendingRef.current = null;
      onEnterRef.current?.(next);
    }, SEARCH_DEBOUNCE_MS);
  };
  const change = (next: string) => {
    onChange(next);
    if (composingRef.current) {
      cancelTimer();
      return;
    }
    schedule(next);
  };
  // 多关键字提示：仅展示用，不改变提交值（原始输入串原样交给后端统一解析）
  const keywords = parseKeywords(value);
  const keywordCount = keywords.length;
  const showKeywordCount = keywordCount >= 2;
  return (
    <div className={cn("relative", className)}>
      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted" aria-hidden />
      <input
        value={value}
        aria-label={ariaLabel ?? placeholder}
        title={SEARCH_KEYWORD_HINT}
        onChange={(event) => change(event.target.value)}
        onCompositionStart={() => {
          composingRef.current = true;
          cancelTimer();
        }}
        onCompositionEnd={(event) => {
          composingRef.current = false;
          schedule(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            cancelTimer();
            onEscape?.();
            return;
          }
          // 中文输入法回车是「确认候选词」，不该顺带查一次
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            cancelTimer();
            onEnterRef.current?.(event.currentTarget.value);
          }
        }}
        placeholder={placeholder}
        className={cn(
          "w-full border bg-surface pl-8 text-[13px] text-ink transition-colors placeholder:text-muted/80 hover:border-line-strong focus:border-accent focus:outline-none",
          showKeywordCount ? "pr-24" : "pr-8",
          size === "sm" ? "h-8 rounded-md border-line" : "h-9 rounded-lg border-line-strong",
        )}
      />
      {showKeywordCount ? (
        <span
          data-keyword-count={keywordCount}
          title={`多关键字（全部命中）：${keywords.join("、")}`}
          className="absolute right-8 top-1/2 max-w-[5.25rem] -translate-y-1/2 cursor-help truncate rounded bg-accent-soft px-1.5 py-0.5 text-[10px] leading-none font-medium text-accent-strong tabular-nums"
        >
          {keywordCount} 个关键字
        </span>
      ) : null}
      {value ? (
        <button
          type="button"
          aria-label="清除搜索"
          onClick={() => {
            cancelTimer();
            onChange("");
            onEscape?.();
            onEnterRef.current?.("");
          }}
          className="absolute right-1 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded text-muted transition-colors hover:bg-sunken hover:text-ink"
        >
          <X className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}

export function Checkbox({
  checked,
  indeterminate = false,
  onChange,
  label,
  disabled,
  className,
}: {
  checked: boolean;
  /** 半选：树节点部分选中时由 ref 设置原生 indeterminate。 */
  indeterminate?: boolean;
  onChange: (checked: boolean) => void;
  label?: ReactNode;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <label className={cn("inline-flex cursor-pointer items-center gap-2 text-[13px] text-ink-soft", disabled && "cursor-not-allowed opacity-60", className)}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        ref={(node) => {
          if (node) node.indeterminate = indeterminate && !checked;
        }}
        onChange={(event) => onChange(event.target.checked)}
        className="size-3.5 rounded border-line accent-[var(--color-accent)]"
      />
      {label}
    </label>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  ariaLabel,
  onText,
  offText,
  disabled,
  size = "md",
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  /** 无障碍名称：没有可见文字标签（只放在表格单元格里）时必填。 */
  ariaLabel?: string;
  /** 开关轨道上的文字；不传则用 label。 */
  onText?: string;
  offText?: string;
  disabled?: boolean;
  /** sm 给表格单元格里成排出现的开关用，视觉更紧凑 */
  size?: "sm" | "md";
}) {
  // 文字直接渲染在轨道内，按钮后面不再有独立文字节点；label 仍用于无障碍名称。
  const text = checked ? (onText ?? label) : (offText ?? label);
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel ?? label ?? text}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center rounded-full border font-medium leading-none transition-colors disabled:opacity-60",
        size === "sm" ? "h-[18px] min-w-[48px] text-[11px]" : "h-5 min-w-[56px] text-[11px]",
        checked
          ? "border-accent bg-accent pl-1.5 pr-5 text-on-accent"
          : "border-line-strong bg-line-strong/50 pl-5 pr-1.5 text-ink-soft",
      )}
    >
      {text && <span className="pointer-events-none whitespace-nowrap">{text}</span>}
      <span
        className={cn(
          "absolute top-1/2 -translate-y-1/2 rounded-full bg-switch-knob shadow transition-[left,right]",
          size === "sm" ? "h-3.5 w-3.5" : "h-4 w-4",
          checked ? "right-[2px]" : "left-[2px]",
        )}
      />
    </button>
  );
}

export function Field({
  label,
  hint,
  error,
  required,
  children,
  className,
  htmlFor,
  extra,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  required?: boolean;
  children: ReactNode;
  className?: string;
  htmlFor?: string;
  extra?: ReactNode;
}) {
  return (
    <div className={cn("flex flex-col gap-1", className)}>
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor={htmlFor} className="text-[12.5px] font-medium text-ink-soft">
          {label}
          {required ? <span className="ml-0.5 text-danger">*</span> : null}
        </label>
        {extra}
      </div>
      {children}
      {error ? (
        <p role="alert" className="text-[12px] leading-4 text-danger">{error}</p>
      ) : hint ? (
        <p className="text-[12px] leading-4 text-muted">{hint}</p>
      ) : null}
    </div>
  );
}

/* ---------------------------------------------------------------- Badge */

export type Tone = "neutral" | "accent" | "success" | "warn" | "danger" | "info" | "violet";

const TONES: Record<Tone, string> = {
  neutral: "border-line bg-sunken text-ink-soft",
  accent: "border-accent/20 bg-accent-soft text-accent",
  success: "border-success/20 bg-success-soft text-success",
  warn: "border-warn/20 bg-warn-soft text-warn",
  danger: "border-danger/20 bg-danger-soft text-danger",
  info: "border-info/20 bg-info-soft text-info",
  violet: "border-violet/20 bg-violet-soft text-violet",
};

export function Badge({
  tone = "neutral",
  style,
  children,
  className,
  dot,
  pulse,
  mono,
  color,
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
  /** 前置状态圆点，颜色跟随 tone */
  dot?: boolean;
  /** 圆点呼吸扩散，给「运行中」这类实时状态用 */
  pulse?: boolean;
  /** 内容是 ID / cron / 字段名时用等宽字体 */
  mono?: boolean;
  /** 规范聚集三色等固定语义色：合法 CSS 色值时内联覆盖 tone，非法则忽略。 */
  color?: string;
  style?: CSSProperties;
}) {
  const safeColor = color && /^#[0-9a-fA-F]{3,8}$/.test(color) ? color : undefined;
  return (
    <span
      className={cn(
        "inline-flex h-5 items-center gap-1 rounded border px-1.5 leading-none font-medium",
        mono ? "font-mono text-[11px]" : "text-[11px]",
        TONES[tone],
        className,
      )}
      style={
        safeColor
          ? { color: safeColor, borderColor: `${safeColor}55`, background: `${safeColor}1a`, ...style }
          : style
      }
    >
      {dot ? (
        <span className="relative inline-flex size-1.5">
          <span className={cn("size-1.5 rounded-full bg-current opacity-70", pulse && "live-dot relative")} />
        </span>
      ) : null}
      {children}
    </span>
  );
}

/**
 * 标签渲染：
 * - `color` 是标签字典颜色，作用在文字/描边/底色上（选择界面展示用）；
 * - `swatch` 是区域颜色，显示为右侧色块（给 Unity 按标签渲染区域用），可空；为空时显示斜杠占位。
 */
export function TagPill({ label, color, swatch }: { label: string; color?: string; swatch?: string }) {
  const safe = color && /^#[0-9a-f]{3,8}$/i.test(color) ? color : undefined;
  const swatchSafe = swatch && /^#[0-9a-f]{3,8}$/i.test(swatch) ? swatch : undefined;
  return (
    <span
      className={cn(
        "inline-flex h-5 items-center rounded border px-1.5 text-[11px] leading-none font-medium",
        !safe && "border-line bg-sunken text-ink-soft",
      )}
      style={safe ? { color: readableTextColor(safe), borderColor: `${safe}33`, backgroundColor: `${safe}14` } : undefined}
    >
      {label}
      {swatch !== undefined ? (
        <span
          className="relative ml-1 flex size-2.5 shrink-0 items-center justify-center overflow-hidden rounded-sm border border-line-strong"
          style={swatchSafe ? { backgroundColor: swatchSafe, borderColor: swatchSafe } : undefined}
          title={swatchSafe ? `区域颜色 ${swatchSafe}` : "未设置区域颜色"}
        >
          {!swatchSafe ? <span className="absolute h-px w-[150%] rotate-45 bg-muted" /> : null}
        </span>
      ) : null}
    </span>
  );
}

/* ---------------------------------------------------------------- Layout bits */

/**
 * 面板：两种用法并存——
 * - 带 `title` / `actions`：渲染内置头部 + 统一 `p-4` 内边距（adm-web 的用法）；
 * - 只给 `children`：不接管内边距，由调用方自己排（表格页常在 `<Panel className="p-4">` 里再套表格）。
 */
export function Panel({
  title,
  description,
  actions,
  className,
  bodyClassName,
  fill,
  fullscreen,
  children,
  style,
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
  bodyClassName?: string;
  style?: CSSProperties;
  /** 列表页主卡片：吃掉 main 的剩余高度，表格区在卡片内部滚动。 */
  fill?: boolean;
  /** 表格工具条上的「全屏」：卡片铺满视口，退出后回到原位。 */
  fullscreen?: boolean;
  children: ReactNode;
}) {
  const framed = Boolean(title || description || actions);
  return (
    <section
      style={style}
      className={cn(
        "rounded-[var(--radius-panel)] border border-line bg-surface shadow-[var(--shadow-panel)]",
        (fill || fullscreen) && "flex min-h-0 flex-1 flex-col",
        // 规范 §2：全屏容器 z-55，必须压在 Modal / Drawer（z-60）之下，否则全屏里开弹窗会被整块盖住。
        fullscreen && "fixed inset-0 z-[55] rounded-none border-0 shadow-none",
        className,
      )}
    >
      {framed ? (
        <>
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
            <div className="min-w-0">
              {title ? <h2 className="text-[14px] font-semibold text-ink">{title}</h2> : null}
              {description ? <p className="mt-0.5 text-[12px] text-muted">{description}</p> : null}
            </div>
            {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
          </header>
          <div className={cn("min-h-0 p-4", fill && "flex flex-1 flex-col", bodyClassName)}>{children}</div>
        </>
      ) : (
        children
      )}
    </section>
  );
}

/**
 * 面板头（独立组件）：给「面板自己排版、不走 Panel 的 title 属性」的页面用，
 * 例如表格工具栏、带图标的标题。与 Panel 的内置头部视觉一致。
 */
export function PanelHeader({
  title,
  subtitle,
  icon,
  actions,
  className,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  icon?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <header className={cn("flex items-start justify-between gap-4 border-b border-line px-4 py-3", className)}>
      <div className="flex min-w-0 items-start gap-2.5">
        {icon ? <span className="mt-[1px] text-muted">{icon}</span> : null}
        <div className="min-w-0">
          <h2 className="truncate text-[14px] font-semibold text-ink">{title}</h2>
          {subtitle ? <p className="mt-0.5 truncate text-[12px] text-muted">{subtitle}</p> : null}
        </div>
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-1.5">{actions}</div> : null}
    </header>
  );
}

/** 面板内的空态 / 错误态 / 加载态统一长相 */
export function PanelState({
  icon,
  title,
  description,
  action,
  compact,
}: {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
}) {
  return (
    <div className={cn("flex flex-col items-center justify-center gap-2 text-center", compact ? "px-4 py-8" : "px-6 py-14")}>
      {icon ? <span className="mb-1 flex size-9 items-center justify-center rounded-full bg-sunken text-muted">{icon}</span> : null}
      <p className="text-[13px] font-medium text-ink-soft">{title}</p>
      {description ? <p className="max-w-[360px] text-[12.5px] leading-relaxed text-muted">{description}</p> : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}

/** 加载占位块；高度 / 圆角由调用方给 */
export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("animate-pulse rounded-md bg-sunken", className)} aria-hidden />;
}

/** 指标卡：label + 大号数值 + 可选后缀 / 图标 / 脚注 */
export function StatCard({
  label,
  value,
  denominator,
  suffix,
  icon,
  footer,
  accent = "default",
  className,
  onPress,
  active = false,
}: {
  label: string;
  value: ReactNode;
  /** 分母：恒为全表 / 全范围无条件总数（不随当前筛选收窄），弱化展示；不传则只显示分子。 */
  denominator?: ReactNode;
  suffix?: ReactNode;
  icon?: ReactNode;
  footer?: ReactNode;
  accent?: "default" | "success" | "warn" | "danger";
  className?: string;
  /** 传入即成为可点快捷筛选卡：点击触发，再点一次由调用侧取消；选中态见 active。 */
  onPress?: () => void;
  /** 选中（筛选中）态：强调色描边 + 底色，aria-pressed 同步。 */
  active?: boolean;
}) {
  const valueTone = {
    default: "text-ink",
    success: "text-success",
    warn: "text-warn",
    danger: "text-danger",
  }[accent];
  // 图标：无底色、无描边、无框图，纯彩色大图标（默认蓝 / 成功绿 / 警示橙 / 危险红）；
  // 内嵌 svg 统一放大到 40px（覆盖各页传入的 14~16px size，整站统计卡观感统一）。
  const iconTone = {
    default: "text-accent",
    success: "text-success",
    warn: "text-warn",
    danger: "text-danger",
  }[accent];
  const clickable = typeof onPress === "function";
  // 卡片根节点本身是容器查询容器（`@container`）：卡片被挤窄时内部自动降一档密度
  // （内边距 / 图标 / 字号 / 脚注），而不是把卡片行折成两行、第二行只剩一张孤卡。
  // 148px 与 StatCardRow 的单卡下限 112px 配套，口径见《前端表格统一规范》§4.2.1。
  const cardClass = cn(
    "@container flex flex-col rounded-[var(--radius-panel)] border shadow-[var(--shadow-panel)] text-left",
    active ? "border-accent/60 bg-accent-soft" : "border-line bg-surface",
    clickable && !active && "cursor-pointer hover:border-accent/40 hover:bg-sunken",
    clickable && "focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent/50",
    className,
  );
  const iconBadge = icon ? (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 items-center justify-center [&_svg]:size-10 @max-[148px]:[&_svg]:size-6",
        iconTone,
      )}
    >
      {icon}
    </span>
  ) : null;
  const footerText = typeof footer === "string" || typeof footer === "number" ? String(footer) : undefined;
  const body = (
    <div className="flex flex-1 flex-col justify-between gap-0 px-4 py-3.5 @max-[148px]:px-2.5 @max-[148px]:py-2.5">
      <div className="flex items-center justify-between gap-3 @max-[148px]:gap-1.5">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12px] font-medium text-muted @max-[148px]:text-[11px]">{label}</div>
          <div className="mt-2 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 @max-[148px]:mt-1">
            <span
              className={cn(
                "tnum shrink-0 text-[27px] leading-none font-semibold tracking-[-0.02em] @max-[148px]:text-[20px]",
                valueTone,
              )}
            >
              {value}
            </span>
            {denominator != null ? (
              // 「/ 分母 单位」作为一个 nowrap 整体：卡片被挤窄时整组一起换行，不让斜杠 / 分母 / 单位拆散
              <span className="inline-flex items-baseline gap-1 whitespace-nowrap">
                <span className="tnum text-[14px] font-medium text-muted/60 @max-[148px]:text-[12px]">
                  / {denominator}
                </span>
                {suffix ? <span className="text-[12px] text-muted @max-[148px]:text-[11px]">{suffix}</span> : null}
              </span>
            ) : suffix ? (
              <span className="whitespace-nowrap text-[12px] text-muted @max-[148px]:text-[11px]">{suffix}</span>
            ) : null}
          </div>
        </div>
        {iconBadge}
      </div>
      {footer ? (
        // 紧凑档脚注只留一行（整句挂 title，悬停看全），否则窄卡里三行说明会把整行卡片撑高。
        <div
          className="mt-3 text-[11px] text-muted @max-[148px]:mt-1.5 @max-[148px]:line-clamp-1 @max-[148px]:text-[10px]"
          title={footerText}
        >
          {footer}
        </div>
      ) : null}
    </div>
  );
  if (!clickable) return <section className={cardClass}>{body}</section>;
  return (
    <button type="button" aria-pressed={active} onClick={onPress} className={cardClass}>
      {body}
    </button>
  );
}

/**
 * 表格上方的统计卡片行（规范 4.2.1）：整体可收起，收起状态按 storageKey 落 localStorage，
 * 刷新 / 重进沿用。卡片本身是否可点过滤由各页通过 StatCard 的 onPress / active 决定。
 */
const STATS_COLLAPSE_PREFIX = "spec.stats.";
/**
 * 统计卡行：单卡理想宽度 / 可压到的下限 / 卡片间距（与 gap-3 一致，改一处要同时改另一处）。
 * 下限 112px 配套 StatCard 的紧凑档（`@container` 断点 148px）：112px 时标题仍不截断、
 * 分子 + 后缀不折行、脚注收成一行，再窄就该减列折行。
 */
const STATS_CARD_IDEAL_PX = 190;
const STATS_CARD_MIN_PX = 112;
const STATS_GAP_PX = 12;

/**
 * 一行放几张卡：容器宽度 ÷（单卡下限 + 间距），下限到 1、上限到卡片数。
 * 一行放不下时按「行数均衡」减列——6 张在 646px 里折成 3+3，而不是 `repeat(auto-fit, …)`
 * 那样把最后一张甩到第二行、右边空一大片。纯 CSS 表达不了这种均衡折行，所以这里要实测宽度。
 */
export function statCardColumns(width: number, count: number): number {
  if (count <= 1) return 1;
  if (!Number.isFinite(width) || width <= 0) return count;
  const fit = Math.max(1, Math.floor((width + STATS_GAP_PX) / (STATS_CARD_MIN_PX + STATS_GAP_PX)));
  if (fit >= count) return count;
  const rows = Math.ceil(count / fit);
  return Math.ceil(count / rows);
}

/**
 * 统计卡行列数：按容器实测宽度算，返回 0 表示还没测到（用 CSS 模板兜底）。
 * 在 layout 阶段就测量定稿，首帧即为最终列数、不会看到列数跳变；
 * 窗口缩放、侧栏收起、uiam 窗口拖动都会经 ResizeObserver 重算。
 */
function useStatCardCols(
  ref: { current: HTMLDivElement | null },
  count: number,
  overridden: boolean,
  collapsed: boolean,
): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (overridden || collapsed) return;
    const el = ref.current;
    if (!el) return;
    const read = () => setWidth(el.getBoundingClientRect().width);
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, overridden, collapsed, count]);
  if (overridden || collapsed) return 0;
  return width > 0 ? statCardColumns(width, count) : 0;
}

function readCollapsed(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(STATS_COLLAPSE_PREFIX + key);
    return raw === null ? fallback : raw === "1";
  } catch {
    return fallback;
  }
}

export function StatCardRow({
  storageKey,
  title = "统计概览",
  cols,
  defaultCollapsed = false,
  children,
}: {
  /** 持久化键：同一页面唯一，建议沿用表格 pageKey。 */
  storageKey: string;
  title?: string;
  /**
   * 列模板覆盖。**默认不要传**：卡片列数由容器实测宽度决定（按卡数等分铺满一行，
   * 单卡下限 112px + 紧凑档，见 §4.2.1），视口再窄也不会因为断点掉档把一行拆成两行。
   * 只有特殊排布（单行横向滚动、容器查询分档小卡）才显式传。
   */
  cols?: string;
  defaultCollapsed?: boolean;
  children: ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(() => readCollapsed(storageKey, defaultCollapsed));
  const toggle = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(STATS_COLLAPSE_PREFIX + storageKey, next ? "1" : "0");
      } catch {
        /* 偏好失败不影响列表 */
      }
      return next;
    });
  };

  // 收起态压缩成一行文字摘要：从各卡片的 props 取标签 / 数值 / 分母 / 后缀 / 选中态 / 点击回调。
  // 兼容本地包装件用 title 传标签的写法；可点卡收起后仍是可点快捷筛选入口，点图标才切换展开。
  const summary = Children.toArray(children)
    .filter(isValidElement)
    .map((el) => {
      const p = el.props as {
        label?: ReactNode;
        title?: ReactNode;
        value?: ReactNode;
        denominator?: ReactNode;
        suffix?: ReactNode;
        active?: boolean;
        accent?: "default" | "success" | "warn" | "danger";
        onPress?: () => void;
      };
      return {
        label: p.label ?? p.title,
        value: p.value,
        denominator: p.denominator,
        suffix: p.suffix,
        active: Boolean(p.active),
        accent: p.accent ?? "default",
        onPress: typeof p.onPress === "function" ? p.onPress : undefined,
      };
    });

  const toneOf = (accent: "default" | "success" | "warn" | "danger") =>
    ({ default: "text-ink", success: "text-success", warn: "text-warn", danger: "text-danger" })[accent];

  // 卡片列数由容器实测宽度决定（hooks 必须在收起态的提前 return 之前调用，顺序不能挪）。
  const cardCount = Math.max(1, summary.length);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const measuredCols = useStatCardCols(gridRef, cardCount, Boolean(cols), collapsed);

  const renderSummaryItem = (item: (typeof summary)[number], index: number) => {
    const valueTone = item.active ? "text-accent" : toneOf(item.accent);
    const inner = (
      <>
        <span>{item.label}</span>
        <span className={cn("tnum ml-1 font-medium", valueTone)}>{item.value}</span>
        {item.denominator != null && (
          <span className="tnum ml-0.5 text-muted/60">/ {item.denominator}</span>
        )}
        {item.suffix ? <span className="ml-0.5 text-muted">{item.suffix}</span> : null}
      </>
    );
    const base = "flex shrink-0 items-baseline whitespace-nowrap rounded px-1.5 py-0.5 text-[12px] text-muted";
    if (item.onPress) {
      // 摘要条整条可点（展开/收起），可点统计项必须画成明显的 chip，否则用户分不清
      // 点哪里是筛选、点哪里是展开；title 同时说明点下去会发生什么。
      const labelText = typeof item.label === "string" || typeof item.label === "number" ? String(item.label) : "";
      const actionTitle = item.active
        ? labelText ? `取消筛选「${labelText}」` : "取消筛选"
        : labelText ? `按「${labelText}」筛选` : "筛选";
      return (
        <button
          key={index}
          type="button"
          aria-pressed={item.active}
          title={actionTitle}
          onClick={(event) => {
            // 阻止冒泡到摘要条：点统计项只走快捷筛选，不触发条上的展开。
            event.stopPropagation();
            item.onPress?.();
          }}
          className={cn(
            base,
            "cursor-pointer border transition-colors",
            item.active
              ? "border-accent/60 bg-accent-soft font-medium text-accent hover:border-accent"
              : "border-accent/25 bg-accent-soft/50 hover:border-accent/50 hover:bg-accent-soft hover:text-ink",
          )}
        >
          {inner}
        </button>
      );
    }
    return (
      <span key={index} className={base}>
        {inner}
      </span>
    );
  };

  if (collapsed) {
    return (
      <div
        onClick={toggle}
        className="mb-3 flex h-9 w-full shrink-0 cursor-pointer items-center gap-2 rounded-[var(--radius-panel)] border border-line bg-surface px-3 shadow-[var(--shadow-panel)]"
      >
        <span className="shrink-0 text-[12px] text-muted/70">{title}</span>
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">{summary.map(renderSummaryItem)}</div>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            toggle();
          }}
          aria-expanded={false}
          title="展开统计卡片"
          aria-label="展开统计卡片"
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-sunken hover:text-ink"
        >
          <ChevronDown className="size-4" />
        </button>
      </div>
    );
  }

  // 列宽口径：按卡片数量等分铺满一行；一行真放不下时按「行数均衡」折，不再让第二行剩下孤卡。
  // 单卡下限 112px 是紧凑档（见 StatCard 的 @container 断点 148px）实测出来的：112px 时
  // 标题 5 个 11px 汉字不截断、分子 + 后缀不折行、脚注压成一行。gap 必须与下面的 gap-3(12px) 一致。
  // 首帧 / 无 ResizeObserver（jsdom 测试）时退回同口径的纯 CSS 模板，避免卡片列数跳变。
  const equalShare = `calc((100% - ${(cardCount - 1) * STATS_GAP_PX}px) / ${cardCount})`;
  const autoTemplate = `repeat(auto-fit, minmax(min(${STATS_CARD_IDEAL_PX}px, max(${STATS_CARD_MIN_PX}px, ${equalShare})), 1fr))`;
  const columnTemplate = measuredCols ? `repeat(${measuredCols}, minmax(0, 1fr))` : autoTemplate;

  return (
    <div className="mb-4 flex shrink-0 items-stretch gap-3">
      {/* 列数跟容器宽度走，不用视口断点：视口断点（sm/xl）在窄窗口、浏览器缩放、uiam 桌面小窗里都会凭空掉档。 */}
      <div
        ref={gridRef}
        className={cn("grid min-w-0 flex-1 gap-3", cols)}
        style={cols ? undefined : { gridTemplateColumns: columnTemplate }}
      >
        {children}
      </div>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={true}
        title="收起统计卡片"
        aria-label="收起统计卡片"
        className="flex w-9 shrink-0 items-center justify-center self-stretch rounded-[var(--radius-panel)] border border-line bg-surface text-muted transition-colors hover:border-accent/40 hover:text-ink"
      >
        <ChevronUp className="size-4" />
      </button>
    </div>
  );
}

/**
 * 页面标题：与 adm-web 同一套字阶（21px / 12.5px）。
 * `subtitle` 与 `description` 是同一个位置，history 上两端各用了一个名字，都保留。
 */
export function PageHeader({
  eyebrow,
  title,
  subtitle,
  description,
  actions,
}: {
  eyebrow?: string;
  title: string;
  subtitle?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  const note = subtitle ?? description;
  return (
    <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        {eyebrow ? <p className="mb-1 text-[11px] font-medium tracking-[0.14em] text-muted uppercase">{eyebrow}</p> : null}
        <h1 className="text-[21px] leading-tight font-semibold tracking-[-0.015em] text-ink">{title}</h1>
        {note ? <p className="mt-1 text-[12.5px] leading-relaxed text-muted">{note}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}


/**
 * 列表工具栏：条件、关键字与「查询 / 重置」摆一行。
 *
 * 用 nowrap + 横向滚动而不是 flex-wrap：换行会把工具栏压成两三行、把表格往下挤，
 * 且条件顺序一眼看不全；放不下时滚一下比折行好读（从 dtw-web 回灌）。
 */
export function Toolbar({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-nowrap items-center gap-2 overflow-x-auto [&>*]:shrink-0 [&>*]:whitespace-nowrap", className)}>
      {children}
    </div>
  );
}

export function Divider({ className }: { className?: string }) {
  return <div className={cn("h-px w-full bg-line", className)} />;
}

/**
 * 列表工具栏的重置按钮。
 *
 * 统一规范（TABLE-TOOLS §7 第 2 条）：筛选条件与关键字都是「改了即查」——下拉 / 日期
 * 改了就生效，关键字停顿 350ms 或回车即提交，因此工具栏不再有「查询」按钮。重置紧跟
 * 在条件最后一项之后，只留回转箭头图标 + hint，不写字；hint 同时给 title 与 aria-label，
 * 禁用态表示当前没有可重置的条件。
 */
export function ResetFiltersButton({
  onReset,
  disabled,
  label = "重置关键字与筛选条件",
  className,
}: {
  onReset: () => void;
  disabled?: boolean;
  label?: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onReset}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={cn(
        // 28×28、图标 14px：与工具栏其它图标按钮同尺寸；靠 hint 区分「重置」与「刷新」。
        "inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-transparent text-muted transition-colors hover:bg-sunken hover:text-ink disabled:cursor-default disabled:text-muted/40 disabled:hover:bg-transparent disabled:hover:text-muted/40",
        className,
      )}
    >
      <Eraser className="size-3.5" />
    </button>
  );
}

export function QueryActions({
  onReset,
  resetDisabled,
  className,
}: {
  onReset: () => void;
  resetDisabled?: boolean;
  className?: string;
}) {
  return (
    // 跟在条件区最后一项之后（不吸右、不盖内容）：工具栏换行后条件全部可见，
    // 吸右只会把最后一行的条件压在按钮底下。
    <div className={cn("flex shrink-0 items-center pl-1", className)}>
      <ResetFiltersButton onReset={onReset} disabled={resetDisabled} />
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col items-center justify-center gap-2 px-6 py-12 text-center", className)}>
      {icon ? <div className="grid size-9 place-items-center rounded-full border border-line bg-sunken text-muted">{icon}</div> : null}
      <p className="text-[13px] font-medium text-ink">{title}</p>
      {description ? <p className="max-w-sm text-[12.5px] leading-5 text-muted">{description}</p> : null}
      {action ? <div className="mt-1">{action}</div> : null}
    </div>
  );
}

export function Spinner({ className, label }: { className?: string; label?: string }) {
  if (!label) return <Loader2 className={cn("size-4 animate-spin text-muted", className)} aria-hidden />;
  return (
    <div className="flex items-center justify-center gap-2 py-10 text-[12.5px] text-muted">
      <Loader2 className={cn("size-4 animate-spin", className)} aria-hidden />
      {label}
    </div>
  );
}

export function LoadingBlock({ label = "加载中…" }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-12 text-[12.5px] text-muted">
      <Spinner />
      {label}
    </div>
  );
}

export function ErrorBlock({ error, onRetry, title = "读取失败" }: { error: unknown; onRetry?: () => void; title?: string }) {
  const message = error instanceof Error ? error.message : String(error);
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
      <p className="text-[13px] font-medium text-danger">{title}</p>
      <p className="max-w-lg text-[12.5px] leading-5 break-words text-muted">{message}</p>
      {onRetry ? (
        <Button size="xs" variant="secondary" onClick={onRetry}>
          重试
        </Button>
      ) : null}
    </div>
  );
}


/* ---------------------------------------------------------------- Table */

/**
 * 表格语义标签：`TableWrap` 提供、`Table` 消费。
 *
 * 规范要求「表格 aria-label=<实体>列表」+「滚动区 role=region 且带 aria-label」，
 * 两处都写一遍容易漏一处，这里由 TableWrap 一处声明、Table 自动继承。
 */


/** 序号列宽度：所有列表表格的第一列，跨端一致，第二个左固定列用它做 left 偏移。 */
/** 序号列宽 40：表头「序号」+ 左右各 6px 内边距 35，三位数 22，见 SpecTable 同名常量。 */
export const SEQ_WIDTH = 40;





/**
 * 在表头/表体每行首部插入序号列，并按列设置隐藏列。
 *
 * 页面只写业务列，序号与列显隐由 `Table` 统一处理：序号按当前页顺序 1..N，
 * 表头与单元格同一索引，隐藏时一起隐藏，不会错位。
 */

/** 列宽手柄的指针回调集合：由 `Table` 生成，`Th` 只负责把手柄画在右缘。 */

/** 只取用得到的指针事件字段，React 的 PointerEvent 与原生事件都能直接传。 */






/* ---------------------------------------------------------------- Pagination */

export function Pagination({
  page,
  size,
  total,
  onPage,
  onSize,
  onChange,
  onSizeChange,
  sizeOptions = [10, 20, 50, 100],
  compact = false,
}: {
  page: number;
  size: number;
  total: number;
  /** dtw 旧签名；与 `onChange` 等价，二选一 */
  onPage?: (page: number) => void;
  onSize?: (size: number) => void;
  /** adm-web 签名 */
  onChange?: (page: number) => void;
  onSizeChange?: (size: number) => void;
  sizeOptions?: number[];
  /** 窄容器（地图浮窗等）用单行紧凑样式：去掉「1-10」区间与翻页文字，永不折行 */
  compact?: boolean;
}) {
  const goPage = onPage ?? onChange;
  const goSize = onSize ?? onSizeChange;
  const pages = Math.max(1, Math.ceil(total / size));
  const from = total === 0 ? 0 : (page - 1) * size + 1;
  const to = Math.min(total, page * size);
  return (
    <div
      className={cn(
        "flex shrink-0 items-center justify-between gap-2 border-t border-line text-[12.5px] text-muted",
        compact ? "flex-nowrap px-2.5 py-1.5" : "flex-wrap px-3 py-2",
      )}
    >
      <span className="tnum shrink-0 whitespace-nowrap">
        共 {total} 条{compact ? "" : ` · ${from}-${to}`}
      </span>
      <div className={cn("flex items-center", compact ? "shrink-0 gap-1" : "gap-1.5")}>
        {goSize ? (
          <select
            value={size}
            onChange={(event) => goSize(Number(event.target.value))}
            aria-label="每页条数"
            className={cn(
              "rounded border border-line bg-surface text-ink-soft",
              compact ? "h-6 px-1 text-[11px]" : "h-7 px-1.5 text-[12.5px]",
            )}
          >
            {sizeOptions.map((option) => (
              <option key={option} value={option}>
                {option} / 页
              </option>
            ))}
          </select>
        ) : null}
        <Button
          size="xs"
          variant="ghost"
          disabled={page <= 1}
          onClick={() => goPage?.(page - 1)}
          icon={<ChevronLeft className="size-3.5" />}
          aria-label="上一页"
        >
          {compact ? null : "上一页"}
        </Button>
        <span className="tnum whitespace-nowrap px-1 text-ink-soft">
          {page} / {pages}
        </span>
        <Button
          size="xs"
          variant="ghost"
          disabled={page >= pages}
          onClick={() => goPage?.(page + 1)}
          aria-label="下一页"
        >
          {compact ? null : "下一页"}
          <ChevronRight className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- Misc */

export function Mono({ children, className, title }: { children: ReactNode; className?: string; title?: string }) {
  return (
    <span title={title} className={cn("font-mono text-[12px] text-ink-soft", className)}>
      {children}
    </span>
  );
}

const HINT_TONES: Record<Tone, string> = {
  neutral: "border-line bg-sunken text-ink-soft",
  accent: "border-accent/25 bg-accent-soft text-accent",
  success: "border-success/25 bg-success-soft text-success",
  warn: "border-warn/25 bg-warn-soft text-warn",
  danger: "border-danger/25 bg-danger-soft text-danger",
  info: "border-info/25 bg-info-soft text-info",
  violet: "border-violet/25 bg-violet-soft text-violet",
};

/** 行内提示条：用于表单校验、加载失败、权限不足等说明性文案。 */
export function Hint({
  children,
  tone = "neutral",
  className,
  style,
}: {
  children?: ReactNode;
  tone?: Tone;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <div
      className={cn("rounded-lg border px-2.5 py-2 text-[12.5px] leading-5", HINT_TONES[tone], className)}
      style={style}
    >
      {children}
    </div>
  );
}