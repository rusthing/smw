import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronRight, ListFilter, Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { overlayPortalTarget } from "@/components/ui/overlay";
import { DateRangePicker } from "@/components/ui/date-range-picker";
import { OptionButtons } from "@/components/ui/OptionButtons";
import { Button, Input } from "@/components/ui/primitives";
import type { DateRangeValue } from "@/lib/date-range";
import {
  isColumnFilterActive,
  mergeColumnValueSearchMatches,
  resolveColumnFilter,
} from "./column-filter";
import type {
  ColumnFilterableColumn,
  ColumnFilterTreeNode,
  ColumnFilterValue,
  ColumnValuesLoader,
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
 * - 一列只有一个条件（枚举多选仍是一个条件），清除即回到「不限」；
 * - 列声明 `dbValues` 且由 `CrudPage` 注入 `loadValues` 时，「按值」改用服务端数据库值
 *   （`GET {prefix}/search/values`）：可搜索、多选取「或」、按当前数据范围去重；
 *   文本列保留「数据库值 / 条件」切换，出错或不支持时退回原有输入，不改变拼参口径。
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
  count,
}: {
  label: string;
  checked: boolean;
  onClick: () => void;
  /** 可选计数（数据库值筛选开启 withCount 时显示）。 */
  count?: number;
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
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count !== undefined && (
        <span className="shrink-0 text-[11px] tabular-nums text-muted">{count}</span>
      )}
    </button>
  );
}

/** 数据库值筛选的搜索防抖：与列筛选文本输入保持同一节奏。 */
const DB_VALUES_DEBOUNCE_MS = 350;

/**
 * 数据库值筛选：从服务端按当前数据范围取该列去重值供勾选。
 *
 * - 选中值保留：换关键字 / 再搜索只影响列表展示，不会丢掉之前勾的值；
 * - 为空：只有服务端确认当前范围存在空值、且列允许为空时才出现；
 * - 截断：只展示前 limit 项并提示输入关键字缩小范围，「全选」只作用于已列出项；
 * - 失败：就地提示并可重试，文本列仍可切回「条件」输入。
 */
function DbValuesBody({
  resolved,
  label,
  value,
  onChange,
  loadValues,
  valueKind,
  autoFocus = true,
}: {
  resolved: ResolvedColumnFilter;
  label: string;
  value: ColumnFilterValue | undefined;
  onChange: (value: ColumnFilterValue | undefined) => void;
  loadValues: ColumnValuesLoader;
  /** 选中值写回的形态：枚举列沿用 `enum`，文本类列用 `values`。 */
  valueKind: "enum" | "values";
  autoFocus?: boolean;
}) {
  // 兼容列种类由 text 演化为 enum（options 异步到达）时已选的 `values`。
  const selected = value?.kind === "enum" || value?.kind === "values" ? value.values : [];
  const emptyMode = value?.kind === "empty" ? value.mode : undefined;
  const [keyword, setKeyword] = useState("");
  const [debounced, setDebounced] = useState("");
  const [reload, setReload] = useState(0);
  const [state, setState] = useState<{
    values: { value: string; count?: number }[];
    hasEmpty: boolean;
    truncated: boolean;
    loading: boolean;
    error?: string;
  }>({ values: [], hasEmpty: false, truncated: false, loading: true });
  // 父组件每次渲染都会重建 loader：放 ref 里避免重复请求，请求只由字段、上限、关键字驱动。
  const loaderRef = useRef(loadValues);
  loaderRef.current = loadValues;
  const limit = resolved.dbValues?.limit;
  const withCount = resolved.dbValues?.withCount;

  const labelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const option of resolved.options ?? []) map.set(option.value, option.label);
    return map;
  }, [resolved.options]);
  const options = resolved.options;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  // 选项映射异步到达（或替换）时重算标签命中；数量不变的重渲染不触发重复请求。
  const optionsCount = options?.length ?? 0;

  const [base, setBase] = useState<{
    values: { value: string; count?: number }[];
    hasEmpty: boolean;
    truncated: boolean;
    error?: string;
  } | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(keyword.trim()), DB_VALUES_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [keyword]);

  // 当前数据范围的全量去重值（未带关键字），用于「为空」提示、初次展示与标签本地匹配。
  useEffect(() => {
    let cancelled = false;
    setBase(null);
    void loaderRef
      .current({ field: resolved.field, limit, withCount })
      .then((result) => {
        if (cancelled) return;
        setBase({
          values: result.values ?? [],
          hasEmpty: Boolean(result.hasEmpty),
          truncated: Boolean(result.truncated),
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message = error instanceof Error && error.message ? error.message : "加载失败";
        setBase({ values: [], hasEmpty: false, truncated: false, error: message });
      });
    return () => {
      cancelled = true;
    };
  }, [resolved.field, limit, withCount, reload]);

  useEffect(() => {
    if (!debounced) {
      if (!base) {
        setState((prev) => ({ ...prev, loading: true, error: undefined }));
        return;
      }
      if (base.error) {
        setState({ values: [], hasEmpty: false, truncated: false, loading: false, error: base.error });
        return;
      }
      setState({
        values: base.values,
        hasEmpty: base.hasEmpty,
        truncated: base.truncated,
        loading: false,
      });
      return;
    }
    // 服务端 `_value` 只能匹配数据库原值；映射了展示标签的列（人员姓名、操作类型名）
    // 由 mergeColumnValueSearchMatches 在基值 + 截断时的完整 options 里按标签匹配，
    // 再与服务端原值命中合并去重。
    let cancelled = false;
    setState((prev) => ({ ...prev, loading: true, error: undefined }));
    void loaderRef
      .current({ field: resolved.field, keyword: debounced, limit, withCount })
      .then((result) => {
        if (cancelled) return;
        const serverValues = result.values ?? [];
        const values = mergeColumnValueSearchMatches({
          base,
          options: optionsRef.current,
          keyword: debounced,
          serverValues,
        });
        setState({
          values,
          hasEmpty: Boolean(result.hasEmpty || base?.hasEmpty),
          truncated: Boolean(result.truncated),
          loading: false,
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message = error instanceof Error && error.message ? error.message : "加载失败";
        setState({ values: [], hasEmpty: false, truncated: false, loading: false, error: message });
      });
    return () => {
      cancelled = true;
    };
  }, [resolved.field, limit, withCount, debounced, reload, base, optionsCount]);

  const setSelected = (next: string[]) => {
    onChange(next.length ? { kind: valueKind, values: next } : undefined);
  };
  const toggle = (item: string) => {
    setSelected(
      selected.includes(item) ? selected.filter((current) => current !== item) : [...selected, item],
    );
  };
  const listed = state.values.map((item) => item.value);
  const listedAllSelected = listed.length > 0 && listed.every((item) => selected.includes(item));
  const touched = selected.length > 0 || emptyMode !== undefined;
  const showEmpty = resolved.allowEmpty && state.hasEmpty;

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-1 px-0.5">
        <PanelHint>
          {selected.length ? `多选取「或」· 已选 ${selected.length} 项` : "多选取「或」"}
        </PanelHint>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={!listed.length || state.loading}
            onClick={() =>
              setSelected(
                listedAllSelected
                  ? selected.filter((item) => !listed.includes(item))
                  : Array.from(new Set([...selected, ...listed])),
              )
            }
            className="rounded px-1 text-[11px] text-accent-strong transition-colors hover:bg-accent-soft disabled:opacity-40"
          >
            {listedAllSelected
              ? "取消全选"
              : state.truncated
                ? `全选已列出的 ${listed.length} 项`
                : "全选"}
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
      <div className="relative">
        <Search size={12} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-muted" />
        <Input
          autoFocus={autoFocus}
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
          placeholder="搜索数据库值"
          aria-label={`搜索「${label}」数据库值`}
          className="h-7 pl-6 text-[12.5px]"
        />
      </div>
      <div
        role="group"
        aria-label={`按「${label}」筛选`}
        className="max-h-[228px] space-y-0.5 overflow-auto pr-0.5"
      >
        {showEmpty && (
          <>
            <EnumRow
              label="（为空）"
              checked={emptyMode === "blank"}
              onClick={() =>
                onChange(emptyMode === "blank" ? undefined : { kind: "empty", mode: "blank" })
              }
            />
            <div aria-hidden className="my-1 border-t border-line" />
          </>
        )}
        {state.error ? (
          <div className="space-y-1 px-0.5 py-1">
            <PanelHint>数据库值加载失败：{state.error}</PanelHint>
            <button
              type="button"
              onClick={() => setReload((count) => count + 1)}
              className="rounded px-1 text-[11px] text-accent-strong transition-colors hover:bg-accent-soft"
            >
              重试
            </button>
          </div>
        ) : state.loading && !state.values.length ? (
          <PanelHint>数据库值加载中…</PanelHint>
        ) : state.values.length === 0 ? (
          <PanelHint>{debounced ? "没有匹配的值。" : "该列没有可选项。"}</PanelHint>
        ) : (
          state.values.map((item) => (
            <EnumRow
              key={item.value}
              label={labelMap.get(item.value) ?? item.value}
              count={typeof item.count === "number" ? item.count : undefined}
              checked={selected.includes(item.value)}
              onClick={() => toggle(item.value)}
            />
          ))
        )}
      </div>
      {state.truncated && !state.error ? (
        <PanelHint>还有更多值，输入关键字缩小范围；「全选」只作用于已列出项。</PanelHint>
      ) : showEmpty ? (
        <PanelHint>勾「（为空）」只按空值筛，不能和选项同时生效。</PanelHint>
      ) : resolved.allowEmpty ? (
        <PanelHint>值清单按当前页面范围从数据库去重取值；没有空值时不提供「为空」。</PanelHint>
      ) : (
        <PanelHint>必填列不会有空值，所以不提供「为空」条件。</PanelHint>
      )}
    </div>
  );
}

/** 树形筛选的搜索框阈值：节点不多时不占一行。 */
const TREE_SEARCH_THRESHOLD = 8;

function countTreeNodes(nodes: ColumnFilterTreeNode[]): number {
  return nodes.reduce((sum, node) => sum + 1 + countTreeNodes(node.children ?? []), 0);
}

/** 搜索时按 label 过滤：命中节点保留整棵子树，未命中节点只保留仍有命中的祖先链。 */
function filterTreeNodes(nodes: ColumnFilterTreeNode[], needle: string): ColumnFilterTreeNode[] {
  if (!needle) return nodes;
  const result: ColumnFilterTreeNode[] = [];
  for (const node of nodes) {
    if (node.label.toLowerCase().includes(needle)) {
      result.push(node);
      continue;
    }
    const children = node.children ? filterTreeNodes(node.children, needle) : [];
    if (children.length > 0) result.push({ ...node, children });
  }
  return result;
}

/** 树形筛选项：分组标题不可选时点它只展开 / 收起；可选节点单选，再点已选节点取消。 */
function TreeRows({
  nodes,
  depth,
  selected,
  isExpanded,
  onToggle,
  onSelect,
}: {
  nodes: ColumnFilterTreeNode[];
  depth: number;
  selected: string;
  isExpanded: (key: string) => boolean;
  onToggle: (key: string) => void;
  onSelect: (node: ColumnFilterTreeNode) => void;
}) {
  return (
    <>
      {nodes.map((node) => {
        const hasChildren = Boolean(node.children?.length);
        const open = hasChildren && isExpanded(node.value);
        const selectable = node.selectable !== false && !node.disabled;
        const active = selectable && selected === node.value;
        return (
          <div key={node.value}>
            <div className="flex items-center gap-0.5" style={{ paddingLeft: depth * 12 }}>
              {hasChildren ? (
                <button
                  type="button"
                  aria-label={open ? `收起「${node.label}」` : `展开「${node.label}」`}
                  onClick={() => onToggle(node.value)}
                  className="inline-flex size-[18px] shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-sunken hover:text-ink"
                >
                  {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                </button>
              ) : (
                <span aria-hidden className="inline-block size-[18px] shrink-0" />
              )}
              <button
                type="button"
                disabled={node.disabled}
                aria-pressed={selectable ? active : undefined}
                title={node.label}
                onClick={() =>
                  selectable ? onSelect(node) : hasChildren ? onToggle(node.value) : undefined
                }
                className={cn(
                  "flex min-w-0 flex-1 items-center gap-1.5 rounded px-1.5 py-1 text-left text-[12.5px] transition-colors",
                  active
                    ? "bg-accent-soft text-accent-strong"
                    : selectable
                      ? "text-ink-soft hover:bg-sunken"
                      : "cursor-default font-medium text-muted",
                  node.disabled && "cursor-not-allowed opacity-50",
                )}
              >
                <span className="min-w-0 flex-1 truncate">{node.label}</span>
                {active && <Check size={11} strokeWidth={3} className="shrink-0" />}
              </button>
            </div>
            {open && hasChildren && (
              <TreeRows
                nodes={node.children!}
                depth={depth + 1}
                selected={selected}
                isExpanded={isExpanded}
                onToggle={onToggle}
                onSelect={onSelect}
              />
            )}
          </div>
        );
      })}
    </>
  );
}

/**
 * 树形筛选：搜索 + 层级展开，单选。
 *
 * 树数据随列声明传入（页面按当前来源 / 范围构建），选中值是页面自定义的不透明字符串，
 * 值 → 查询参数由 `tree.toParams` 决定；面板只负责把节点选出来。
 */
function TreeBody({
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
  const tree = resolved.tree;
  const nodes = tree?.nodes ?? [];
  const selected = value?.kind === "tree" ? value.value : "";
  const [keyword, setKeyword] = useState("");
  // 记录「与默认展开状态相反」的节点：树数据随来源切换重建时，展开状态自动跟着新树走。
  const [toggled, setToggled] = useState<Set<string>>(new Set());
  const needle = keyword.trim().toLowerCase();
  const visibleNodes = useMemo(() => filterTreeNodes(nodes, needle), [nodes, needle]);
  const total = useMemo(() => countTreeNodes(nodes), [nodes]);
  const defaultExpandAll = tree?.defaultExpandAll ?? true;
  const searching = needle !== "";
  const isExpanded = (key: string) =>
    searching || (defaultExpandAll ? !toggled.has(key) : toggled.has(key));
  const toggleExpanded = (key: string) =>
    setToggled((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const select = (node: ColumnFilterTreeNode) => {
    if (node.disabled || node.selectable === false) return;
    onChange(selected === node.value ? undefined : { kind: "tree", value: node.value });
  };

  if (!nodes.length) return <PanelHint>没有可选项。</PanelHint>;

  return (
    <div className="space-y-1.5">
      {total > TREE_SEARCH_THRESHOLD && (
        <div className="relative">
          <Search
            size={12}
            className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-muted"
          />
          <Input
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder={tree?.placeholder ?? "搜索节点"}
            aria-label={`搜索「${label}」节点`}
            className="h-7 pl-6 text-[12.5px]"
          />
        </div>
      )}
      <div
        role="group"
        aria-label={`按「${label}」筛选`}
        className="max-h-[228px] space-y-0.5 overflow-auto pr-0.5"
      >
        {visibleNodes.length === 0 ? (
          <PanelHint>没有匹配的节点。</PanelHint>
        ) : (
          <TreeRows
            nodes={visibleNodes}
            depth={0}
            selected={selected}
            isExpanded={isExpanded}
            onToggle={toggleExpanded}
            onSelect={select}
          />
        )}
      </div>
      <PanelHint>{tree?.hint ?? "单选；点已选节点可取消。"}</PanelHint>
    </div>
  );
}

/** 文本类列声明了 `dbValues`：默认列出数据库值，保留「条件」输入作为切换与降级出口。 */
function TextValuesSwitch({
  resolved,
  label,
  value,
  onChange,
  loadValues,
  autoFocus = true,
}: {
  resolved: ResolvedColumnFilter;
  label: string;
  value: ColumnFilterValue | undefined;
  onChange: (value: ColumnFilterValue | undefined) => void;
  loadValues: ColumnValuesLoader;
  autoFocus?: boolean;
}) {
  const [variant, setVariant] = useState<"db" | "cond">(value?.kind === "text" ? "cond" : "db");
  return (
    <div className="space-y-2">
      <OptionButtons
        ariaLabel={`「${label}」取值方式`}
        options={[
          { value: "db", label: "数据库值" },
          { value: "cond", label: "条件" },
        ]}
        value={variant}
        onChange={(next) => {
          if (next !== "db" && next !== "cond") return;
          if (next === variant) return;
          setVariant(next);
          onChange(undefined);
        }}
        className="w-full [&>button]:flex-1 [&>button]:justify-center"
      />
      {variant === "db" ? (
        <DbValuesBody
          resolved={resolved}
          label={label}
          value={value}
          onChange={onChange}
          loadValues={loadValues}
          valueKind="values"
          autoFocus={autoFocus}
        />
      ) : (
        <TextBody
          resolved={resolved}
          label={label}
          value={value}
          onChange={onChange}
          autoFocus={autoFocus}
        />
      )}
    </div>
  );
}

/**
 * 单个（或组合列子字段）「按值」控件的统一入口：按解析后的列种类选控件；
 * 声明了 `dbValues` 且拿到 `loadValues` 时走数据库值筛选，否则保持原控件。
 */
function ValueControl({
  resolved,
  label,
  value,
  onChange,
  loadValues,
  autoFocus = true,
  portalContainer,
}: {
  resolved: ResolvedColumnFilter;
  label: string;
  value: ColumnFilterValue | undefined;
  onChange: (value: ColumnFilterValue | undefined) => void;
  loadValues?: ColumnValuesLoader;
  autoFocus?: boolean;
  portalContainer?: HTMLElement | null;
}) {
  if (resolved.kind === "tree") {
    return <TreeBody resolved={resolved} label={label} value={value} onChange={onChange} />;
  }
  if (resolved.kind === "enum") {
    if (resolved.dbValues && loadValues) {
      return (
        <DbValuesBody
          resolved={resolved}
          label={label}
          value={value}
          onChange={onChange}
          loadValues={loadValues}
          valueKind="enum"
          autoFocus={autoFocus}
        />
      );
    }
    return <EnumBody resolved={resolved} label={label} value={value} onChange={onChange} />;
  }
  if (resolved.kind === "text") {
    if (resolved.dbValues && loadValues) {
      return (
        <TextValuesSwitch
          resolved={resolved}
          label={label}
          value={value}
          onChange={onChange}
          loadValues={loadValues}
          autoFocus={autoFocus}
        />
      );
    }
    return (
      <TextBody
        resolved={resolved}
        label={label}
        value={value}
        onChange={onChange}
        autoFocus={autoFocus}
      />
    );
  }
  if (resolved.kind === "number") {
    return <NumberBody label={label} value={value} onChange={onChange} />;
  }
  if (resolved.kind === "date") {
    return (
      <DateBody
        resolved={resolved}
        label={label}
        value={value}
        onChange={onChange}
        portalContainer={portalContainer}
      />
    );
  }
  if (resolved.kind === "boolean") {
    return (
      <BooleanBody
        label={label}
        value={value}
        onChange={onChange}
        labels={resolved.booleanLabels}
      />
    );
  }
  return null;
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
  if (resolved.kind === "tree") return "树选择";
  return "等于";
}

/** 组合列里的单个子字段分区：复用单字段列的全部控件，只是条件落在子字段自己身上。 */
function MultiPartSection({
  part,
  value,
  onChange,
  autoFocus,
  portalContainer,
  loadValues,
}: {
  part: ResolvedColumnSubFilter;
  value: ColumnFilterValue | undefined;
  onChange: (value: ColumnFilterValue | undefined) => void;
  autoFocus: boolean;
  portalContainer?: HTMLElement | null;
  loadValues?: ColumnValuesLoader;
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
        <ValueControl
          resolved={resolved}
          label={label}
          value={value}
          onChange={onChange}
          loadValues={loadValues}
          autoFocus={autoFocus}
          portalContainer={portalContainer}
        />
      )}
      {mode === "value" && resolved.kind !== "enum" && (
        <ValueControl
          resolved={resolved}
          label={label}
          value={value}
          onChange={onChange}
          loadValues={loadValues}
          autoFocus={autoFocus}
          portalContainer={portalContainer}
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
  loadValues,
}: {
  resolved: ResolvedColumnFilter;
  value: ColumnFilterValue | undefined;
  onChange: (value: ColumnFilterValue | undefined) => void;
  portalContainer?: HTMLElement | null;
  loadValues?: ColumnValuesLoader;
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
          loadValues={loadValues}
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
  loadValues,
}: {
  column: ColumnFilterableColumn;
  value: ColumnFilterValue | undefined;
  onChange: (value: ColumnFilterValue | undefined) => void;
  /** 页面表单里必填字段（snake_case）：必填列不提供空值条件。 */
  requiredFields?: ReadonlySet<string>;
  /** 数据库值筛选取数函数（CrudPage 注入，已绑定资源前缀与页面固定范围）。 */
  loadValues?: ColumnValuesLoader;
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
      resolved?.kind === "multi"
        ? 140 + 110 * (resolved.parts?.length ?? 1)
        : resolved?.kind === "tree"
          ? 360
          : 260;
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
                loadValues={loadValues}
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
                  <ValueControl
                    resolved={resolved}
                    label={label}
                    value={value}
                    onChange={onChange}
                    loadValues={loadValues}
                    portalContainer={panelEl}
                  />
                )}
                {mode === "value" && resolved.kind !== "enum" && (
                  <ValueControl
                    resolved={resolved}
                    label={label}
                    value={value}
                    onChange={onChange}
                    loadValues={loadValues}
                    portalContainer={panelEl}
                  />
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
