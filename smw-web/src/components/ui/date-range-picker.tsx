import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { createPortal } from "react-dom";
import { CalendarRange, ChevronDown, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { overlayPortalTarget } from "@/components/ui/overlay";
import {
  formatRangeText,
  inputValueOf,
  matchingPreset,
  nowValue,
  presetGroups,
  presetRange,
  rangeIsEmpty,
  rangeIsValid,
  rangeValueFromInput,
  type DateRangeValue,
  type RangePreset,
  type TimePrecision,
} from "@/lib/date-range";

/**
 * 统一的时间范围选择器（列表筛选、报表条件、轨迹回放都用这一个）。
 *
 * 交互照 antd `RangePicker` 的人性化部分做，而不是两个并排的原生输入框：
 * - 收起态只占一个按钮：图标 + 当前区间（未选显示「全部时间」），筛选行不再被四个输入框撑爆；
 * - 展开后左列是快捷区间：业务自定义的（最近 15 分钟…）在上，通用自然日口径在下；
 *   鼠标悬停即在右侧预览该区间，点击立即生效并收起，不需要再点「确定」；
 * - 右侧仍可手填起止：两端互相约束（min / max），终点早于起点时给出提示并禁用「确定」；
 * - 「清除」随时可用，Esc / 点击外部收起并把焦点还给触发按钮。
 *
 * 面板走 Portal：筛选行本身是横向滚动容器，原地展开会被裁掉。
 */
export interface DateRangePreset {
  label: string;
  /** 允许传函数：相对区间（最近 1 小时）在点选时才算，避免面板打开久了区间过期。 */
  value: DateRangeValue | (() => DateRangeValue);
}

export interface DateRangePickerProps {
  /** 表单内嵌时可省略：`Form.Item` 会把值注入进来。 */
  value?: DateRangeValue;
  onChange?: (next: DateRangeValue) => void;
  /** `date` 选到天（生日、生效日）；`datetime` 选到分（毫秒时间戳，如登录时间）。 */
  precision?: TimePrecision;
  /** 业务名，用于触发器与面板的无障碍标签，例如「登录时间」。 */
  label?: string;
  disabled?: boolean;
  className?: string;
  /** 外层容器样式（兼容老页面把宽度写在 RangePicker 上的用法）。 */
  style?: CSSProperties;
  /** 收起态占位文案，默认「全部时间」。 */
  placeholder?: string;
  /** 业务自定义快捷项，排在通用「今天 / 昨天 / 近 7 天…」之上。 */
  presets?: DateRangePreset[];
  /**
   * 弹层挂载容器，缺省走全局 Portal。嵌套在别的弹层面板里时传外层面板节点，
   * 让这个面板留在外层的 DOM 树里，外层判断「点击面板外」时才不会把它当外部点击关掉。
   */
  portalContainer?: HTMLElement | null;
}

type PanelPosition = Pick<CSSProperties, "top" | "left">;

interface Draft {
  start: string;
  end: string;
}

interface ResolvedPreset {
  key: string;
  label: string;
  value: DateRangeValue;
}

const sameRange = (a: DateRangeValue, b: DateRangeValue) =>
  (a.start ?? "") === (b.start ?? "") && (a.end ?? "") === (b.end ?? "");

export function DateRangePicker({
  value: valueProp,
  onChange: onChangeProp,
  precision = "date",
  label,
  disabled = false,
  className,
  style,
  placeholder = "全部时间",
  presets,
  portalContainer,
}: DateRangePickerProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<PanelPosition | null>(null);
  const [draft, setDraft] = useState<Draft>({ start: "", end: "" });
  /** 悬停快捷项时在输入框里预览；点选后才真正生效。 */
  const [preview, setPreview] = useState<DateRangeValue | null>(null);

  const datetime = precision === "datetime";
  const inputType = datetime ? "datetime-local" : "date";
  const value = valueProp ?? {};
  const onChange = onChangeProp ?? (() => undefined);
  const text = formatRangeText(value, precision);
  const active = !rangeIsEmpty(value);

  const resolve = (preset: DateRangePreset): DateRangeValue =>
    typeof preset.value === "function" ? preset.value() : preset.value;
  const custom: ResolvedPreset[] = (presets ?? []).map((preset, index) => ({
    key: `custom-${index}`,
    label: preset.label,
    value: resolve(preset),
  }));
  const builtinOf = (list: RangePreset[]): ResolvedPreset[] =>
    list.map((preset) => ({
      key: `builtin-${preset.key}`,
      label: preset.label,
      value: presetRange(preset.key, new Date(), precision),
    }));
  /** 业务自定义档并入第一组（相对现在）最前面，通用档跟在后面。 */
  const groups = presetGroups(precision).map((group, index) => ({
    label: group.label,
    presets: index === 0 ? [...custom, ...builtinOf(group.presets)] : builtinOf(group.presets),
  }));

  /** 按触发按钮当前位置算弹层坐标；按钮已不在视口内（滚出 / 宽高塌陷）返回 null。 */
  const computePosition = (): PanelPosition | null => {
    const node = triggerRef.current;
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return null;
    if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) return null;
    // 面板约 300px 高（两组快捷档横排 + 起止输入）：下方放不下、上方更宽裕时向上翻。
    const height = 300;
    const flip = rect.bottom + 6 + height > window.innerHeight && rect.top > height + 24;
    const left = Math.max(8, Math.min(rect.left, Math.max(8, window.innerWidth - 420)));
    return flip ? { top: Math.max(8, rect.top - 6 - height), left } : { top: rect.bottom + 6, left };
  };

  const openPanel = () => {
    if (disabled) return;
    const node = triggerRef.current;
    if (!node) return;
    setDraft({ start: inputValueOf(value.start, precision), end: inputValueOf(value.end, precision) });
    setPreview(null);
    const next = computePosition();
    if (!next) return;
    setPosition(next);
    setOpen(true);
  };

  const closeAndFocus = () => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  const apply = (next: DateRangeValue) => {
    const normalized: DateRangeValue = {};
    if (next.start) normalized.start = next.start;
    if (next.end) normalized.end = next.end;
    onChange(normalized);
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  const typed: DateRangeValue = {
    start: rangeValueFromInput(draft.start, precision),
    end: rangeValueFromInput(draft.end, precision),
  };
  const current = preview ?? typed;
  const invalid = !rangeIsValid(current);
  /** 面板里高亮「与当前草稿完全一致」的快捷项（含自定义）。 */
  const activeKey =
    custom.find((preset) => sameRange(preset.value, typed))?.key ??
    (matchingPreset(typed, new Date(), precision)
      ? `builtin-${matchingPreset(typed, new Date(), precision)}`
      : null);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => panelRef.current?.focus({ preventScroll: true }), 0);
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // 面板可能开在弹窗里：Esc 只收面板，不把底层弹窗一起关掉。
      event.stopPropagation();
      closeAndFocus();
    };
    // 滚动 / 改尺寸只让弹层重新贴住触发按钮；触发按钮真的滚出视口才收起。
    // 不能一有滚动事件就关：点触发按钮时浏览器把它滚进视野、面板里输入框聚焦滚动等
    // 都会产生滚动事件，弹层会「莫名其妙」瞬间消失。
    let frame = 0;
    const sync = () => {
      frame = 0;
      const next = computePosition();
      if (!next) {
        setOpen(false);
        return;
      }
      setPosition((prev) => (prev && prev.top === next.top && prev.left === next.left ? prev : next));
    };
    const onViewportChange = (event: Event) => {
      if (panelRef.current?.contains(event.target as Node)) return;
      if (!frame) frame = window.requestAnimationFrame(sync);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      window.clearTimeout(timer);
      if (frame) window.cancelAnimationFrame(frame);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [open]);

  const renderPreset = (preset: ResolvedPreset, selected: boolean) => (
    <button
      key={preset.key}
      type="button"
      role="option"
      aria-selected={selected}
      onMouseEnter={() => setPreview(preset.value)}
      onMouseLeave={() => setPreview((currentPreview) => (currentPreview && sameRange(currentPreview, preset.value) ? null : currentPreview))}
      onFocus={() => setPreview(preset.value)}
      onBlur={() => setPreview((currentPreview) => (currentPreview && sameRange(currentPreview, preset.value) ? null : currentPreview))}
      onClick={() => apply(preset.value)}
      className={cn(
        "truncate rounded-md border px-1 py-1.5 text-center text-[11.5px] transition-colors",
        selected
          ? "border-accent/50 bg-accent-soft text-accent-strong"
          : "border-line text-ink-soft hover:border-accent/40 hover:bg-sunken hover:text-ink",
      )}
    >
      {preset.label}
    </button>
  );

  const inputClass =
    "h-8 w-full rounded-md border border-line-strong bg-surface px-2 text-[12.5px] text-ink focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15";

  return (
    <>
      <div className={cn("inline-flex shrink-0 items-center", className)} style={style}>
        {label && <span className="mr-1.5 whitespace-nowrap text-[11.5px] text-muted">{label}</span>}
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={label ? `${label}：${text || placeholder}` : text || placeholder}
          title={text ? `${label ? `${label} ` : ""}${text}（点击修改）` : `${label ?? "时间范围"}：全部时间（点击选择）`}
          onClick={() => (open ? closeAndFocus() : openPanel())}
          className={cn(
            "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[12.5px] transition-colors",
            "focus-visible:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/15",
            active
              ? "border-accent/60 bg-accent-soft text-ink"
              : "border-line-strong bg-surface text-muted hover:text-ink",
            open && "border-accent ring-2 ring-accent/15",
            active && !disabled && "-mr-px rounded-r-none",
            disabled && "cursor-not-allowed opacity-50",
          )}
        >
          <CalendarRange size={14} className={active ? "text-accent-strong" : "text-muted"} />
          <span className={cn("whitespace-nowrap tabular-nums", active ? "text-ink" : "text-muted")}>
            {text || placeholder}
          </span>
          <ChevronDown size={12} className={cn("text-muted transition-transform", open && "rotate-180")} />
        </button>
        {active && !disabled && (
          <button
            type="button"
            aria-label={label ? `清除${label}` : "清除时间范围"}
            title="清除时间范围"
            onClick={() => onChange({})}
            className="inline-flex h-8 items-center rounded-r-lg border border-accent/60 bg-accent-soft px-1.5 text-muted transition-colors hover:bg-sunken hover:text-ink focus-visible:border-accent focus-visible:outline-none"
          >
            <X size={12} />
          </button>
        )}
      </div>

      {open &&
        position &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-label={label ? `${label}时间范围` : "选择时间范围"}
            tabIndex={-1}
            style={position}
            className="fixed z-[58] w-[404px] rounded-xl border border-line bg-surface p-2.5 shadow-float outline-none"
          >
            <div className="mb-1.5 flex items-baseline justify-between px-0.5">
              <span className="text-[11px] font-semibold text-muted">快捷选择</span>
              <span className="text-[10.5px] text-muted">点选立即生效</span>
            </div>

            {/* 快捷档按组横排（6 列一行）：档位从 6 个加到 12 个后仍只占两三行，
                不再靠纵向滚动去翻；业务自定义档排在第一组最前面。 */}
            <div role="listbox" aria-label="快捷时间范围" className="flex flex-col gap-1.5">
              {groups.map((group, index) => (
                <div key={group.label}>
                  <div className="mb-1 flex items-center gap-1.5 px-0.5">
                    <span className="text-[10.5px] text-muted">{group.label}</span>
                    {index === 0 && <span className="text-[10px] text-muted/60">按当前时刻折算</span>}
                  </div>
                  <div className="grid grid-cols-6 gap-1">
                    {group.presets.map((preset) => renderPreset(preset, activeKey === preset.key))}
                  </div>
                </div>
              ))}
            </div>

            <div className="my-2 border-t border-line/70" />

            <div className="flex flex-col gap-1.5">
              <label className="flex items-center gap-2 text-[11.5px] text-muted">
                <span className="w-8 shrink-0">开始</span>
                <input
                  type={inputType}
                  step={datetime ? 60 : undefined}
                  aria-label={label ? `${label}开始` : "开始时间"}
                  value={preview ? inputValueOf(preview.start, precision) : draft.start}
                  max={preview ? undefined : draft.end || undefined}
                  onChange={(event) => {
                    setPreview(null);
                    setDraft((currentDraft) => ({ ...currentDraft, start: event.target.value }));
                  }}
                  className={inputClass}
                />
              </label>
              <div className="flex items-center gap-1.5">
                <label className="flex min-w-0 flex-1 items-center gap-2 text-[11.5px] text-muted">
                  <span className="w-8 shrink-0">结束</span>
                  <input
                    type={inputType}
                    step={datetime ? 60 : undefined}
                    aria-label={label ? `${label}结束` : "结束时间"}
                    value={preview ? inputValueOf(preview.end, precision) : draft.end}
                    min={preview ? undefined : draft.start || undefined}
                    onChange={(event) => {
                      setPreview(null);
                      setDraft((currentDraft) => ({ ...currentDraft, end: event.target.value }));
                    }}
                    className={inputClass}
                  />
                </label>
                {/* 追查类场景最常用的一步：结束时间直接落到此刻，省得手输分钟 */}
                <button
                  type="button"
                  onClick={() => {
                    setPreview(null);
                    setDraft((currentDraft) => ({ ...currentDraft, end: nowValue(precision) }));
                  }}
                  title="把结束时间设为当前时刻"
                  className="h-8 shrink-0 rounded-md border border-line-strong px-2 text-[11.5px] text-ink-soft transition-colors hover:border-accent/50 hover:text-ink"
                >
                  现在
                </button>
              </div>

              <div className={cn("min-h-[18px] text-[11.5px]", invalid ? "text-danger" : "text-muted")}>
                {invalid ? "结束时间不能早于开始时间" : "只填一端表示单边条件"}
              </div>

              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setDraft({ start: "", end: "" });
                    setPreview(null);
                  }}
                  className="rounded-md px-2 py-1 text-[12px] text-muted transition-colors hover:bg-sunken hover:text-ink"
                >
                  清除
                </button>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={closeAndFocus}
                    className="rounded-md border border-line-strong px-2.5 py-1 text-[12px] text-ink-soft transition-colors hover:bg-sunken"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={invalid}
                    onClick={() => apply(current)}
                    className={cn(
                      "rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors",
                      invalid
                        ? "cursor-not-allowed bg-sunken text-muted"
                        : "bg-accent text-white hover:bg-accent-strong",
                    )}
                  >
                    确定
                  </button>
                </div>
              </div>
            </div>
          </div>,
          portalContainer ?? overlayPortalTarget(),
        )}
    </>
  );
}
