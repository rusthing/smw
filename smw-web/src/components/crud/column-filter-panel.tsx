import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ListFilter, Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { overlayPortalTarget } from "@/components/ui/overlay";
import { DateRangePicker } from "@/components/ui/date-range-picker";
import { OptionButtons } from "@/components/ui/OptionButtons";
import { Button, Input } from "@/components/ui/primitives";
import type { DateRangeValue } from "@/lib/date-range";
import {
  isColumnFilterActive,
  resolveColumnFilter,
} from "./column-filter";
import type {
  ColumnFilterableColumn,
  ColumnFilterValue,
  ResolvedColumnFilter,
  ResolvedColumnSubFilter,
} from "./column-filter";

/**
 * 表头列筛选的入口与面板。
 *
 * 交互（与表格工具、时间范围选择器保持同一语汇）：
 * - 漏斗图标常显但低对比，与未激活的排序箭头一致；有值时变强调色并带一个小圆点；
 * - 点开走 Portal（表头在横向滚动容器里，原地展开会被裁掉），层级 `z-58`：
 *   在固定表头之上、Modal 之下；Esc / 面板外收起；页面或表格滚动时面板跟着触发按钮走，
 *   只有触发按钮被滚出视口才收起——不能一有滚动事件就关，否则点漏斗时浏览器把按钮
 *   滚进视野（或筛选后列表回滚）产生的滚动事件会把刚打开的面板瞬间关掉；
 * - 顶部三档「按值 / 为空 / 不为空」：空值是一等条件，不是输入框里的一种特例；
 *   枚举列把空值收进同一个选项清单（「（为空）」一项 + 全选 / 清空），
 *   因为枚举的值本来就是从列表里挑，多一排档位反而多一次点击；
 * - 文本与数值停顿 350ms 自动生效，其余控件改完即生效，不放「确定」按钮；
 * - 一列只有一个条件（枚举多选仍是一个条件），清除即回到「不限」。
 */

type PanelPosition = Pick<CSSProperties, "left" | "top" | "bottom">;

const PANEL_WIDTH = 272;

/** 值变化后延迟提交；首次渲染不提交，避免打开面板就改一次查询。 */
function useDebouncedCommit<T>(value: T, commit: (value: T) => void, delay = 350) {
  const first = useRef(true);
  const commitRef = useRef(commit);
  commitRef.current = commit;
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const timer = window.setTimeout(() => commitRef.current(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay]);
}

function PanelHint({ children }: { children: ReactNode }) {
  return <span className="text-[11px] leading-4 text-muted">{children}</span>;
}

function TextBody({
  resolved,
  label,
  value,
  onChange,
  autoFocus = true,
}: {
  resolved: ResolvedColumnFilter;
  label: string;
  value: ColumnFilterValue | undefined;
  onChange: (value: ColumnFilterValue | undefined) => void;
  /** 组合列里只有第一个子字段抢焦点，其余输入框不滚页面。 */
  autoFocus?: boolean;
}) {
  const [text, setText] = useState(value?.kind === "text" ? value.text : "");
  useDebouncedCommit(text, (next) => onChange({ kind: "text", text: next }));

  return (
    <div className="space-y-2">
      <Input
        autoFocus={autoFocus}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") onChange({ kind: "text", text });
        }}
        onBlur={() => onChange({ kind: "text", text })}
        placeholder={resolved.placeholder ?? (resolved.exact ? "输入完整值" : "输入关键词")}
        aria-label={`按「${label}」筛选`}
        className="h-8 text-[12.5px]"
      />
      <PanelHint>
        {resolved.exact ? "完全一致才命中。" : "包含即命中，忽略大小写。"}停顿 350ms 自动生效。
      </PanelHint>
    </div>
  );
}

function NumberBody({
  label,
  value,
  onChange,
}: {
  label: string;
  value: ColumnFilterValue | undefined;
  onChange: (value: ColumnFilterValue | undefined) => void;
}) {
  const range = value?.kind === "number" ? value.range : {};
  const [draft, setDraft] = useState({ start: range.start ?? "", end: range.end ?? "" });
  useDebouncedCommit(draft, (next) => onChange({ kind: "number", range: next }));

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <Input
          autoFocus
          type="number"
          inputMode="decimal"
          value={draft.start}
          onChange={(event) => setDraft((current) => ({ ...current, start: event.target.value }))}
          placeholder="最小值"
          aria-label={`「${label}」最小值`}
          className="h-8 text-[12.5px]"
        />
        <Input
          type="number"
          inputMode="decimal"
          value={draft.end}
          onChange={(event) => setDraft((current) => ({ ...current, end: event.target.value }))}
          placeholder="最大值"
          aria-label={`「${label}」最大值`}
          className="h-8 text-[12.5px]"
        />
      </div>
      <PanelHint>两端都填按区间，只填一端按大于等于 / 小于等于；留空表示不限。</PanelHint>
    </div>
  );
}

function DateBody({
  resolved,
  label,
  value,
  onChange,
  portalContainer,
}: {
  resolved: ResolvedColumnFilter;
  label: string;
  value: ColumnFilterValue | undefined;
  onChange: (value: ColumnFilterValue | undefined) => void;
  /** 外层筛选面板的 DOM 节点：日期弹层挂在它里面，点日期面板才不算「点了面板外部」。 */
  portalContainer?: HTMLElement | null;
}) {
  const range: DateRangeValue = value?.kind === "date" ? value.range : {};
  return (
    <div className="space-y-2">
      <DateRangePicker
        value={range}
        onChange={(next) => onChange({ kind: "date", range: next })}
        precision={resolved.precision}
        label={label}
        portalContainer={portalContainer}
        className="w-full"
      />
      <PanelHint>选完即生效；只选一端表示「该时刻之后 / 之前」。</PanelHint>
    </div>
  );
}

function BooleanBody({
  label,
  value,
  onChange,
  labels,
}: {
  label: string;
  value: ColumnFilterValue | undefined;
  onChange: (value: ColumnFilterValue | undefined) => void;
  labels: { on: string; off: string };
}) {
  const current = value?.kind === "boolean" ? value.value : "";
  return (
    <div className="space-y-2">
      <OptionButtons
        ariaLabel={`按「${label}」筛选`}
        options={[
          { value: "", label: "全部" },
          { value: "true", label: labels.on },
          { value: "false", label: labels.off },
        ]}
        value={current}
        onChange={(next) => onChange(next ? { kind: "boolean", value: next } : undefined)}
      />
      <PanelHint>选「全部」等于清除该列条件。</PanelHint>
    </div>
  );
}

/** 超过这个数量就给枚举列表加一个搜索框：用户、组织这类选项一眼扫不完。 */
const ENUM_SEARCH_THRESHOLD = 12;

function EnumBody({
  resolved,
  label,
  value,
  onChange,
}: {
  resolved: ResolvedColumnFilter;
  label: string;
  value: ColumnFilterValue | undefined;
  onChange: (value: ColumnFilterValue | undefined) => void;
}) {
  // 静态选项直接从声明里取：页面每次渲染都会重建 columns，放进 state 依赖会造成 setState 自激。
  const staticOptions = resolved.options;
  const [asyncState, setAsyncState] = useState<{
    options: { value: string; label: string }[];
    error?: string;
    loading: boolean;
  }>({ options: [], loading: false });
  const [keyword, setKeyword] = useState("");
  const requested = useRef(false);

  useEffect(() => {
    if (staticOptions?.length || !resolved.loadOptions || requested.current) return;
    requested.current = true;
    let cancelled = false;
    setAsyncState({ options: [], loading: true });
    void resolved
      .loadOptions()
      .then((options) => {
        if (!cancelled) setAsyncState({ options, loading: false });
      })
      .catch(() => {
        if (!cancelled) setAsyncState({ options: [], loading: false, error: "选项加载失败，稍后重试" });
      });
    return () => {
      cancelled = true;
    };
  }, [staticOptions, resolved.loadOptions]);

  const loaded = staticOptions?.length
    ? { options: staticOptions, loading: false, error: undefined }
    : asyncState;

  const selected = value?.kind === "enum" ? value.values : [];
  const emptyMode = value?.kind === "empty" ? value.mode : undefined;
  const options = useMemo(() => {
    const text = keyword.trim().toLowerCase();
    if (!text) return loaded.options;
    return loaded.options.filter((option) => option.label.toLowerCase().includes(text));
  }, [loaded.options, keyword]);

  const toggle = (item: string) => {
    const next = selected.includes(item)
      ? selected.filter((current) => current !== item)
      : [...selected, item];
    onChange(next.length ? { kind: "enum", values: next } : undefined);
  };

  if (loaded.loading) return <PanelHint>选项加载中…</PanelHint>;
  if (loaded.error) return <PanelHint>{loaded.error}</PanelHint>;
  if (!loaded.options.length && !emptyMode) return <PanelHint>没有可选项。</PanelHint>;

  // 全选按「全部选项」算，不受搜索框过滤影响：搜索只是找得快一点，不改选择范围。
  const allValues = loaded.options.map((option) => option.value);
  const allSelected = allValues.length > 0 && allValues.every((item) => selected.includes(item));
  const touched = allSelected || selected.length > 0 || emptyMode !== undefined;

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between px-0.5">
        <PanelHint>多选取「或」</PanelHint>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={!allValues.length}
            onClick={() =>
              onChange(allSelected ? undefined : { kind: "enum", values: allValues })
            }
            className="rounded px-1 text-[11px] text-accent-strong transition-colors hover:bg-accent-soft disabled:opacity-40"
          >
            {allSelected ? "取消全选" : "全选"}
          </button>
          <button
            type="button"
            disabled={!touched}
            onClick={() => onChange(undefined)}
            className="rounded px-1 text-[11px] text-muted transition-colors hover:bg-sunken disabled:opacity-40"
          >
            清空
          </button>
        </div>
      </div>
      {loaded.options.length > ENUM_SEARCH_THRESHOLD && (
        <div className="relative">
          <Search size={12} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-muted" />
          <Input
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索选项"
            aria-label={`搜索「${label}」选项`}
            className="h-7 pl-6 text-[12.5px]"
          />
        </div>
      )}
      <div role="group" aria-label={`按「${label}」筛选`} className="max-h-[228px] space-y-0.5 overflow-auto pr-0.5">
        {/*
          枚举只给「（为空）」：值域就这几项，「不为空」等于全选，没有额外信息；
          真要看有值的记录，勾全选或勾具体选项就行。
        */}
        {resolved.allowEmpty && (
          <EnumRow
            label="（为空）"
            checked={emptyMode === "blank"}
            onClick={() =>
              onChange(emptyMode === "blank" ? undefined : { kind: "empty", mode: "blank" })
            }
          />
        )}
        {resolved.allowEmpty && <div aria-hidden className="my-1 border-t border-line" />}
        {options.length === 0 ? (
          <PanelHint>没有匹配的选项。</PanelHint>
        ) : (
          options.map((option) => (
            <EnumRow
              key={option.value}
              label={option.label}
              checked={selected.includes(option.value)}
              onClick={() => toggle(option.value)}
            />
          ))
        )}
      </div>
      <PanelHint>
        {resolved.allowEmpty
          ? "勾「（为空）」只按空值筛，不能和选项同时生效。"
          : "必填列不会有空值，所以不提供「为空」条件。"}
      </PanelHint>
    </div>
  );
}

function EnumRow({
  label,
  checked,
  onClick,
}: {
  label: string;
  checked: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-[12.5px] transition-colors",
        checked ? "bg-accent-soft text-accent-strong" : "text-ink-soft hover:bg-sunken",
      )}
    >
      <span
        className={cn(
          "inline-flex size-3.5 shrink-0 items-center justify-center rounded border",
          checked ? "border-accent bg-accent text-white" : "border-line",
        )}
      >
        {checked && <Check size={10} strokeWidth={3} />}
      </span>
      <span className="truncate">{label}</span>
    </button>
  );
}

function EmptyBody({ mode, label }: { mode: "blank" | "filled"; label: string }) {
  return (
    <div className="space-y-2">
      <p className="rounded-md bg-sunken px-2 py-1.5 text-[12.5px] text-ink-soft">
        {mode === "blank" ? `只列「${label}」为空的行` : `只列「${label}」有值的行`}
      </p>
      <PanelHint>
        {mode === "blank"
          ? "空值含 NULL 与空字符串（数值、时间、布尔列只判 NULL）。"
          : "反过来筛出的就是有空值的行，方便先清理再补录。"}
      </PanelHint>
    </div>
  );
}

/** 面板标题右侧的一句话口径提示。 */
function filterModeHint(resolved: ResolvedColumnFilter, mode: "value" | "blank" | "filled"): string {
  if (mode === "blank") return "为空";
  if (mode === "filled") return "不为空";
  if (resolved.kind === "multi") return "多字段";
  if (resolved.kind === "text") return resolved.exact ? "等于" : "包含";
  if (resolved.kind === "number" || resolved.kind === "date") return "范围";
  if (resolved.kind === "enum") return "可多选";
  return "等于";
}

/** 组合列里的单个子字段分区：复用单字段列的全部控件，只是条件落在子字段自己身上。 */
function MultiPartSection({
  part,
  value,
  onChange,
  autoFocus,
  portalContainer,
}: {
  part: ResolvedColumnSubFilter;
  value: ColumnFilterValue | undefined;
  onChange: (value: ColumnFilterValue | undefined) => void;
  autoFocus: boolean;
  portalContainer?: HTMLElement | null;
}) {
  const resolved = part.resolved;
  const label = part.label;
  const mode: "value" | "blank" | "filled" =
    value?.kind === "empty" ? (value.mode === "blank" ? "blank" : "filled") : "value";

  return (
    <section
      aria-label={`按「${label}」筛选`}
      className="space-y-1.5 rounded-lg border border-line/70 p-2"
    >
      <div className="flex items-center justify-between gap-1">
        <span className="truncate text-[12px] font-medium text-ink-soft">{label}</span>
        <span className="shrink-0 text-[11px] text-muted">{filterModeHint(resolved, mode)}</span>
      </div>
      {resolved.kind !== "enum" && resolved.allowEmpty && (
        <OptionButtons
          ariaLabel={`「${label}」筛选方式`}
          options={[
            { value: "value", label: "按值" },
            { value: "blank", label: "为空" },
            { value: "filled", label: "不为空" },
          ]}
          value={mode}
          onChange={(next) => {
            if (next === "value") onChange(undefined);
            else onChange({ kind: "empty", mode: next });
          }}
          className="w-full [&>button]:flex-1 [&>button]:justify-center"
        />
      )}
      {resolved.kind === "enum" && (
        <EnumBody resolved={resolved} label={label} value={value} onChange={onChange} />
      )}
      {mode === "value" && resolved.kind === "text" && (
        <TextBody
          resolved={resolved}
          label={label}
          value={value}
          onChange={onChange}
          autoFocus={autoFocus}
        />
      )}
      {mode === "value" && resolved.kind === "number" && (
        <NumberBody label={label} value={value} onChange={onChange} />
      )}
      {mode === "value" && resolved.kind === "date" && (
        <DateBody
          resolved={resolved}
          label={label}
          value={value}
          onChange={onChange}
          portalContainer={portalContainer}
        />
      )}
      {mode === "value" && resolved.kind === "boolean" && (
        <BooleanBody
          label={label}
          value={value}
          onChange={onChange}
          labels={resolved.booleanLabels}
        />
      )}
      {mode !== "value" && resolved.kind !== "enum" && <EmptyBody mode={mode} label={label} />}
    </section>
  );
}

/** 组合列面板：按子字段分区，每个子项只写自己的条件；未填的子项不参与筛选。 */
function MultiBody({
  resolved,
  value,
  onChange,
  portalContainer,
}: {
  resolved: ResolvedColumnFilter;
  value: ColumnFilterValue | undefined;
  onChange: (value: ColumnFilterValue | undefined) => void;
  portalContainer?: HTMLElement | null;
}) {
  const composite = value?.kind === "multi" ? value : undefined;
  const parts = resolved.parts ?? [];
  const updatePart = (key: string, next: ColumnFilterValue | undefined) => {
    const map: Record<string, ColumnFilterValue> = { ...(composite?.values ?? {}) };
    if (next && isColumnFilterActive(next)) map[key] = next;
    else delete map[key];
    onChange(Object.keys(map).length ? { kind: "multi", values: map } : undefined);
  };
  return (
    <div className="space-y-2">
      {parts.map((part, index) => (
        <MultiPartSection
          key={part.key}
          part={part}
          value={composite?.values[part.key]}
          onChange={(next) => updatePart(part.key, next)}
          autoFocus={index === 0}
          portalContainer={portalContainer}
        />
      ))}
      <PanelHint>多个字段同时填写按「且」组合；留空的字段不参与筛选。</PanelHint>
    </div>
  );
}

/**
 * 表头右侧的漏斗按钮。`column.filter` 未声明时返回 `null`，页面不需要判断。
 */
export function ColumnFilterTrigger({
  column,
  value,
  onChange,
  requiredFields,
}: {
  column: ColumnFilterableColumn;
  value: ColumnFilterValue | undefined;
  onChange: (value: ColumnFilterValue | undefined) => void;
  /** 页面表单里必填字段（snake_case）：必填列不提供空值条件。 */
  requiredFields?: ReadonlySet<string>;
}) {
  const resolved = resolveColumnFilter(column, { requiredFields });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [panelEl, setPanelEl] = useState<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<PanelPosition | null>(null);
  const active = isColumnFilterActive(value);
  const label = column.label ?? String(column.key);

  const closeAndFocus = () => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  /** 按触发按钮当前的位置算面板坐标；按钮不在视口内（宽高塌陷或已滚出视口）返回 null。 */
  const computePosition = (): PanelPosition | null => {
    const node = triggerRef.current;
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return null;
    if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) return null;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - PANEL_WIDTH - 8));
    const below = rect.bottom + 6;
    // 面板高度按内容估：组合列每个子字段多占一块，下方放不下且上方更宽裕就向上翻。
    const estimate =
      resolved?.kind === "multi" ? 140 + 110 * (resolved.parts?.length ?? 1) : 260;
    const flip = below + estimate > window.innerHeight && rect.top > 300;
    return flip
      ? { left, bottom: Math.max(8, window.innerHeight - rect.top + 6) }
      : { left, top: below };
  };

  const openPanel = () => {
    const next = computePosition();
    if (!next) return;
    setPosition(next);
    setOpen(true);
  };

  // 稳定引用：内联回调每次渲染都会先 null 再 node，setPanelEl 会把组件带进无限重渲染。
  const setPanelNode = useCallback((node: HTMLDivElement | null) => {
    panelRef.current = node;
    setPanelEl(node);
  }, []);

  useEffect(() => {
    if (!open) return;
    const inside = (target: EventTarget | null) => {
      const node = target as Node | null;
      return Boolean(node && panelRef.current?.contains(node));
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // 面板在弹窗里打开时，Esc 只关面板。
      event.stopPropagation();
      closeAndFocus();
    };
    // 滚动 / 改尺寸只重新贴住触发按钮（包括点漏斗时浏览器把按钮滚进视野、筛选后列表回滚
    // 这类不是用户主动关面板的滚动）；触发按钮真的滚出视口才收起。
    let frame = 0;
    const sync = () => {
      frame = 0;
      const next = computePosition();
      if (!next) {
        setOpen(false);
        return;
      }
      setPosition((prev) =>
        prev && prev.left === next.left && prev.top === next.top && prev.bottom === next.bottom ? prev : next,
      );
    };
    const onViewportChange = (event: Event) => {
      if (inside(event.target)) return;
      if (!frame) frame = window.requestAnimationFrame(sync);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [open]);

  if (!resolved) return null;

  const mode: "value" | "blank" | "filled" =
    value?.kind === "empty" ? (value.mode === "blank" ? "blank" : "filled") : "value";
  const title = active ? `「${label}」已有筛选，点击修改` : `按「${label}」筛选`;
  const modeHint = filterModeHint(resolved, mode);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={title}
        title={title}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? closeAndFocus() : openPanel())}
        className={cn(
          "relative inline-flex size-[18px] shrink-0 items-center justify-center rounded border border-transparent text-muted/70 transition-colors",
          "hover:bg-sunken hover:text-ink",
          active && "bg-accent-soft text-accent-strong hover:bg-accent-soft hover:text-accent-strong",
          open && "text-ink",
        )}
      >
        <ListFilter size={12} />
        {active && (
          <span
            aria-hidden
            className="absolute -right-0.5 -top-0.5 size-1 rounded-full bg-accent ring-1 ring-surface"
          />
        )}
      </button>
      {open &&
        position &&
        createPortal(
          <div
            ref={setPanelNode}
            role="dialog"
            aria-label={`按「${label}」筛选`}
            tabIndex={-1}
            style={{ ...position, width: PANEL_WIDTH }}
            className="fixed z-[58] rounded-xl border border-line bg-surface p-2.5 shadow-float outline-none"
          >
            <div className="mb-2 flex items-center justify-between px-0.5">
              <span className="truncate text-[12px] font-medium text-ink-soft">按「{label}」筛选</span>
              <span className="text-[11px] text-muted">{modeHint}</span>
            </div>

            {resolved.kind === "multi" ? (
              <MultiBody
                resolved={resolved}
                value={value}
                onChange={onChange}
                portalContainer={panelEl}
              />
            ) : (
              <>
                {resolved.kind !== "enum" && resolved.allowEmpty && (
                  <div className="mb-2">
                    <OptionButtons
                      ariaLabel={`「${label}」筛选方式`}
                      options={[
                        { value: "value", label: "按值" },
                        { value: "blank", label: "为空" },
                        { value: "filled", label: "不为空" },
                      ]}
                      value={mode}
                      onChange={(next) => {
                        if (next === "value") onChange(undefined);
                        else onChange({ kind: "empty", mode: next });
                      }}
                      className="w-full [&>button]:flex-1 [&>button]:justify-center"
                    />
                  </div>
                )}

                {resolved.kind === "enum" && (
                  <EnumBody resolved={resolved} label={label} value={value} onChange={onChange} />
                )}
                {mode === "value" && resolved.kind === "text" && (
                  <TextBody resolved={resolved} label={label} value={value} onChange={onChange} />
                )}
                {mode === "value" && resolved.kind === "number" && (
                  <NumberBody label={label} value={value} onChange={onChange} />
                )}
                {mode === "value" && resolved.kind === "date" && (
                  <DateBody
                    resolved={resolved}
                    label={label}
                    value={value}
                    onChange={onChange}
                    portalContainer={panelEl}
                  />
                )}
                {mode === "value" && resolved.kind === "boolean" && (
                  <BooleanBody label={label} value={value} onChange={onChange} labels={resolved.booleanLabels} />
                )}
                {mode !== "value" && resolved.kind !== "enum" && (
                  <EmptyBody mode={mode} label={label} />
                )}
              </>
            )}

            {active && (
              <div className="mt-2 flex justify-end border-t border-line pt-2">
                <Button
                  size="xs"
                  variant="ghost"
                  icon={<X size={12} />}
                  onClick={() => {
                    onChange(undefined);
                    closeAndFocus();
                  }}
                >
                  清除
                </Button>
              </div>
            )}
          </div>,
          overlayPortalTarget(),
        )}
    </>
  );
}
