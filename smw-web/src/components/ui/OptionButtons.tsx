import { useRef, type KeyboardEvent, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * 少量选项的选择控件（按钮组）。
 *
 * 规范（见 `docs/ui-spec.md`）：固定枚举 2–5 个用按钮组，≥6 或用接口返回的列表仍用下拉；
 * 选中项强调色描边 + 浅强调底，未选中为中性描边；容器 `radiogroup`，每项 `radio`，
 * 方向键 / Home / End 在启用项之间移动并同步选中；窄屏 `flex-wrap` 换行，高度不低于 32px。
 *
 * ## 清空项（`allowClear`）
 *
 * 筛选场景常常需要「不限」这一档，于是清空项是**组里的第 0 项**而不是额外的小按钮：
 * 它和普通项一样参与键盘导航与高亮，`value` 传 `""` 时即表示当前不限。
 * 选中清空项回调 `onClear`（业务上通常就是 `undefined`），其余项照旧回调 `onChange`；
 * 两者分开是因为 `onChange` 的入参是业务类型 `T`，`number` 这类类型塞不进 `""`。
 */
export interface OptionButtonsOption<T extends string | number = string> {
  value: T;
  label: ReactNode;
  /** 选项图标；尺寸由组件统一给，调用方只传组件。 */
  icon?: LucideIcon;
  disabled?: boolean;
  /** 悬停提示：选项文字被截断或含义需要补充时使用。 */
  title?: string;
}

export function OptionButtons<T extends string | number = string>({
  options,
  value,
  onChange,
  ariaLabel,
  /** 整组只读：保留选中样式，不响应鼠标与键盘。 */
  readOnly = false,
  /** 整组禁用（CrudPage 兼容签名）：不可聚焦并降透明度。 */
  disabled = false,
  /** 组首补一个「不限」项；选中它回调 `onClear`，`value` 传 `""` 即高亮它。 */
  allowClear = false,
  clearLabel = "全部",
  onClear,
  className,
}: {
  options: OptionButtonsOption<T>[];
  value: T | "";
  onChange: (value: T) => void;
  ariaLabel: string;
  readOnly?: boolean;
  disabled?: boolean;
  allowClear?: boolean;
  clearLabel?: ReactNode;
  onClear?: () => void;
  className?: string;
}) {
  const groupDisabled = readOnly || disabled;
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  /** 清空项内部用 `""` 当值，业务值不可能是空串，所以不会与真实选项撞车。 */
  const CLEAR = "";
  const entries: Array<OptionButtonsOption<T | "">> = allowClear
    ? [{ value: CLEAR, label: clearLabel }, ...options]
    : options;

  const selectAt = (index: number) => {
    const option = entries[index];
    if (!option || option.disabled || groupDisabled) return;
    if (option.value === CLEAR && allowClear) onClear?.();
    else onChange(option.value as T);
    buttons.current[index]?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (groupDisabled) return;
    const enabled = entries
      .map((option, itemIndex) => ({ option, itemIndex }))
      .filter(({ option }) => !option.disabled)
      .map(({ itemIndex }) => itemIndex);
    if (enabled.length === 0) return;
    const current = Math.max(0, enabled.indexOf(index));

    let next: number | undefined;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = enabled[(current + 1) % enabled.length];
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = enabled[(current - 1 + enabled.length) % enabled.length];
    if (event.key === "Home") next = enabled[0];
    if (event.key === "End") next = enabled[enabled.length - 1];
    if (next === undefined) return;
    event.preventDefault();
    selectAt(next);
  };

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      aria-disabled={groupDisabled || undefined}
      className={cn("flex flex-wrap gap-1.5", className)}
    >
      {entries.map((option, index) => {
        const isClear = allowClear && option.value === CLEAR;
        const active = option.value === value;
        const optionDisabled = groupDisabled || option.disabled;
        const Icon = option.icon;
        return (
          <button
            key={isClear ? "__clear" : String(option.value)}
            ref={(element) => {
              buttons.current[index] = element;
            }}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={typeof option.label === "string" ? option.label : undefined}
            aria-disabled={readOnly || undefined}
            disabled={optionDisabled}
            title={option.title}
            tabIndex={groupDisabled ? -1 : active ? 0 : -1}
            onClick={() => selectAt(index)}
            onKeyDown={(event) => onKeyDown(event, index)}
            className={cn(
              "inline-flex h-8 min-h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 text-[12.5px] transition-colors",
              "cursor-pointer disabled:cursor-not-allowed",
              active
                ? "border-accent/45 bg-accent-soft font-medium text-accent-strong"
                : "border-line-strong bg-surface text-ink-soft hover:border-line-strong hover:bg-sunken",
              optionDisabled && "cursor-not-allowed opacity-50",
            )}
          >
            {Icon ? <Icon className="size-3.5 shrink-0" /> : null}
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
