import { useId } from "react";
import type { CSSProperties } from "react";
import { cn } from "@/lib/utils";
import { INPUT_CLASS } from "@/components/ui/primitives";
import { msToRangeValue, rangeValueToMs, type TimePrecision } from "@/lib/date-range";

/**
 * 单个日期/时刻输入（到期时间、生效时间、某个时间点），与 `DateRangePicker` 互补：
 * 区间用 `DateRangePicker`，单个时刻用本组件，两者共用 `lib/date-range` 的解析口径，
 * 所以「本地时区 → 毫秒时间戳」的换算只有一份实现。
 *
 * 值统一是**毫秒时间戳**（`null`/`undefined` 表示未设置，例如「不过期」）；表单里直接用
 * `Form.Item` 包住即可，`value` / `onChange` 由表单注入。
 */
export interface DateTimeInputProps {
  value?: number | null;
  onChange?: (next: number | null) => void;
  /** `datetime` 选到分（毫秒时间戳）；`date` 只选到天（当天 00:00）。 */
  precision?: Exclude<TimePrecision, never>;
  disabled?: boolean;
  className?: string;
  style?: CSSProperties;
  /** 无障碍标签；有可见 label 时可省略。 */
  ariaLabel?: string;
  /** 空值时的占位文案（例如「留空表示不过期」）。 */
  placeholder?: string;
  /** 原生 `min` / `max`（毫秒时间戳），用于约束可选范围。 */
  min?: number | null;
  max?: number | null;
}

export function DateTimeInput({
  value,
  onChange,
  precision = "datetime",
  disabled,
  className,
  style,
  ariaLabel,
  placeholder,
  min,
  max,
}: DateTimeInputProps) {
  const id = useId();
  const text = msToRangeValue(value, precision);
  const toInput = (ms?: number | null) => msToRangeValue(ms ?? null, precision);

  return (
    <input
      id={id}
      type={precision === "datetime" ? "datetime-local" : "date"}
      className={cn(INPUT_CLASS, "w-full", className)}
      style={style}
      value={text}
      aria-label={ariaLabel}
      placeholder={placeholder}
      disabled={disabled}
      min={toInput(min) || undefined}
      max={toInput(max) || undefined}
      onChange={(event) => {
        const raw = event.target.value;
        onChange?.(raw ? rangeValueToMs(raw, precision, "start") ?? null : null);
      }}
    />
  );
}
