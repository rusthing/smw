import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { CSSProperties, FormEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, GripVertical, Plus, ShieldAlert, SquarePen, Trash2, X } from "lucide-react";
import { crudApi } from "@/lib/crud-api";
import type { CrudApi } from "@/lib/crud-api";
import { ApiError, downloadFile } from "@/lib/http";
import type { FormValues, PageQuery, TreeDeletePreview } from "@/lib/api-types";
import { cn } from "@/lib/utils";
import { formatKeywordQuery } from "@/lib/keyword";
import { useAuth } from "@/auth/AuthContext";
import { ExportMenu } from "./export-menu";
import { ImportMenu } from "./import-menu";
import type { ListImportConfig } from "@/lib/list-import";
import type { ExportFormat } from "./export-menu";
import type { TableRowSelection } from "@/components/table-types";
import { SpecTable } from "@/components/SpecTable";
import type { SpecColumn } from "@/components/SpecTable";
import { Button, EmptyState, ErrorBlock, Field, Input, PageHeader, PasswordInput, ResetFiltersButton, SearchInput, Select, Switch, Textarea } from "@/components/ui/primitives";
import { TabBar } from "@/components/ui/tabs";
import { Modal, useToast } from "@/components/ui/overlay";
import { OptionButtons } from "@/components/ui/OptionButtons";
import { TreeExpandControls } from "@/components/ui/tree-expand-controls";
import { ResizeHandle, usePaneRatio, usePaneSize } from "@/components/ui/split-pane";
import { DateRangePicker } from "@/components/ui/date-range-picker";
import { readTablePrefs, writeTablePrefs, type TablePrefs } from "./table-prefs";
import { columnSortFieldList, formatOrderByList, removeColumnSort, toSnakeCase } from "./column-sort";
import type { ColumnSort } from "./column-sort";
import { AuditPasswordField, verifyAuditPassword } from "@/components/ui/audit-password";
import { usePaletteActions } from "@/components/layout/CommandPalette";
import { ScopePanel } from "./scope-panel";
import { effectiveScopeValue, scopeCreateValue, scopeOptionIsLeaf, scopePanelVisible } from "./scope";
import type { CrudScopeDef } from "./scope";
import { CellValue } from "./cells";
import type { BooleanCellLabels, CrudCellType } from "./cells";
import {
  buildFilterParams,
  datePrecisionOf,
  hasActiveFilterValues,
  keywordParamName,
  keywordPlaceholder,
  isValidDateRange,
} from "./filters";
import type { CrudDateRange, CrudFilterDef, CrudFilterValue, CrudFilterValues } from "./filters";
import {
  activeColumnFilters,
  buildColumnFilterParams,
  hasActiveColumnFilters,
  isColumnFilterActive,
} from "./column-filter";
import type {
  ColumnFilterValue,
  ColumnFilterValues,
  ColumnValuesLoader,
  CrudColumnFilter,
} from "./column-filter";
import {
  applySortPreview,
  buildSortOrderMap,
  buildSortSequence,
  buildTreeSequence,
  moveSortIdTo,
  sortGroupKey,
  swapSortId,
} from "./sort";
import type { CrudSortable } from "./sort";
import {
  applyFieldChange,
  defaultsOf,
  fieldKey,
  optionLabel,
  resolveFieldOptions,
  selectableOptions,
  validateForm,
  visibleFieldsOf,
} from "./fields";
import type { CrudField, FormMode } from "./fields";

export type { CrudCellType } from "./cells";
export type { ColumnFilterValue, ColumnFilterValues, CrudColumnFilter } from "./column-filter";
export type { CrudFilterDef, CrudFilterType, CrudFilterOption } from "./filters";
export type { CrudSortable } from "./sort";
export type { CrudField, CrudFieldOption, FormMode } from "./fields";
export type { CrudScopeDef, CrudScopeOption } from "./scope";

export interface CrudColumn<T> {
  key: string;
  label: string;
  /**
   * 是否允许点表头排序，默认允许。
   *
   * 计算列（URN 列表、权限数、登录时长等）不是数据库列，后端会静默忽略排序字段，
   * 必须显式设 `false`；手动排序的树形表整表关闭表头排序（按列重排会打乱层级）。
   */
  sortable?: boolean;
  /** 服务端排序字段，默认把 key 由 camelCase 转 snake_case（`updateMs` → `update_ms`）。 */
  sortKey?: string;
  /**
   * 组合列（一列多字段）的排序字段，按列内展示顺序排列；点表头时整组同向升降
   * （`_orderBy=字段1:asc,字段2:asc`），不支持拆开单个子字段独立排序。
   * 缺省从 `filter.fields` 的顺序派生（组合列筛选、排序与展示同序）；单字段列不用写。
   */
  sortFields?: string[];
  /**
   * 表头列筛选（漏斗）。`true` 按列类型推断控件与运算符；对象形式覆盖字段名、
   * 枚举选项与时间精度。只对真实数据库列开放：计算列（URN、权限数、登录时长）
   * 后端解析不出列名会静默忽略，不要声明。
   */
  filter?: boolean | CrudColumnFilter;
  /** 不写时走统一单元格渲染；需要自定义徽标/组合展示时再使用 render。 */
  render?: (row: T) => ReactNode;
  /** 统一格式化类型，默认 text。日期毫秒、布尔、长 ID 一律声明类型，不要每页手写 formatMs。 */
  type?: CrudCellType;
  /** `type: "boolean"` 时的文案，默认「是 / 否」。 */
  booleanLabels?: BooleanCellLabels;
  /**
   * 状态列：单元格内联开关，直接走 modify 落库并刷新列表。
   * 仅用于实体启停状态（enabled / visible 等）；业务配置布尔字段不要用。
   */
  toggle?: { labels?: { on: string; off: string } };
  className?: string;
  align?: "left" | "right";
  /**
   * 超长文案（备注、路径等）设为 true：单元格内单行省略并带 title 悬浮全文，
   * 避免撑宽表格导致横向滚动失控。
   */
  truncate?: boolean;
  /** `truncate` 时的最大宽度类，默认 `max-w-[320px]`；窄屏需要收窄时传响应式类。 */
  truncateClassName?: string;
  /**
   * 列宽（像素）。规范 §2.1：类型、编码这类内容长度稳定的列要写死宽度，
   * 否则自适应布局会把剩余空间全塞给它，同屏几列忽宽忽窄。
   */
  width?: number;
  /** 最小宽度：保证内容不被压扁（长按/拖拽列宽时也不会低于它）。 */
  minWidth?: number;
  /**
   * 按内容实测宽度（规范 §6b）：字典列 key 不是 status/type 这类语义名时用它，
   * 让表头加内容刚好展开，不多留空白。
   */
  fitWidth?: boolean;
}

/* 开关列与操作列不再写死宽度：宽度由 SpecTable 按内容实测（规范 6b），
   右固定的偏移也跟着实测宽度累积，页面不需要知道具体像素。 */

/**
 * 顶部 tab 的一个选项（领域 / 应用）。`value` 为具体 id；「全部」由组件固定渲染，不在 options 里。
 * 只传启用项：停用主体在维护页以外一律不展示，tab 不再提供「停用仍可见」的形态。
 */
export interface CrudTabOption {
  value: string;
  label: string;
}

/**
 * 顶部 tab 栏。与左侧分组栏（scope）互斥使用：菜单按应用、组织/用户按领域。
 * 选择状态由页面持有，收窄条件由页面折进 `extraQuery`，CrudPage 只负责渲染与切换回调。
 */
const ALL_TAB = "__all__";

export interface CrudTabsDef {
  ariaLabel: string;
  options: CrudTabOption[];
  /** null = 全部 */
  selected: string | null;
  onSelect: (value: string | null) => void;
}

/**
 * 行操作能拿到的能力。`openCreate` 用于树形实体「在此节点下添加子节点」：
 * 传入预填值后直接打开新建表单，不必先点新建、再逐个手选父节点与所属应用/分组。
 */
export interface CrudRowHelpers<T = unknown> {
  reload: () => void;
  /** 打开新建表单；`values` 覆盖默认值，`note` 显示在弹窗说明里。 */
  openCreate: (values?: FormValues, note?: string) => void;
  /** 同步搜索行的某个筛选值，例如创建子节点后自动切到它所属的应用。 */
  setFilter: (name: string, value: CrudFilterValue) => void;
  /** 切换左侧分组栏，例如「添加子级」时先切到父节点所属应用。 */
  setScope: (value: string | null) => void;
  /**
   * 触发内置删除流程（审核口令预检 + 确认弹窗）。页面若把删除收进自定义
   * 「更多操作」菜单并把 canDelete 设为 false，就用它接住删除动作。
   */
  remove: (row: T) => Promise<void>;
  canCreate: boolean;
}

/** 列表多选与批量操作条配置；传入即开启行多选。 */
export interface CrudSelection<T> {
  /** 返回批量操作按钮节点；已选条数、清空与刷新由母版工具栏承载。 */
  batchActions?: (context: {
    keys: string[];
    rows: T[];
    clear: () => void;
    reload: () => void;
  }) => ReactNode;
  /** 翻页时保留已选（默认 true），批量操作按选中 ID 作用于跨页结果。 */
  preserveSelectedRowKeys?: boolean;
  /** 按行禁用勾选（如当前登录账号不允许被批量停用）。 */
  getCheckboxProps?: (row: T) => { disabled?: boolean };
}

interface CrudPageProps<T extends { id: string }> {
  title: string;
  subtitle?: ReactNode;
  prefix: string;
  /**
   * 表格工具（紧凑程度 / 列设置）的偏好键，默认取 `prefix`。
   * 只有同一接口下存在两张结构不同的表时才需要显式区分。
   */
  tableId?: string;
  columns: CrudColumn<T>[];
  fields: CrudField[];
  itemLabel: (row: T) => string;
  defaultOrderBy?: string;
  searchPlaceholder?: string;
  createLabel?: string;
  toolbarExtra?: ReactNode;
  extraQuery?: PageQuery;
  canCreate?: boolean;
  canEdit?: boolean;
  canDelete?: boolean;
  toForm: (row: T) => FormValues;
  toPayload: (values: FormValues, mode: FormMode, row?: T) => Record<string, unknown>;
  /**
   * 新建成功后拿到服务端回传的实体，用来补建关联（例如组织 ↔ 领域绑定）。
   * 表单本体已提交完成；这里失败不应把用户挡在已关闭的弹窗里，调用方自行提示。
   */
  afterCreate?: (values: FormValues, created: T) => void | Promise<void>;
  /**
   * 行内主操作（编辑/删除之前的直接按钮）。
   * 次级操作一律走 {@link rowMore}：操作列的「更多」必须是整列的最后一个，不能被
   * 编辑/删除挤到中间。
   */
  rowActions?: (row: T, helpers: CrudRowHelpers<T>) => ReactNode;
  /**
   * 行内次级操作，渲染成操作列末尾的「更多」内容（通常是一个 `RowActionsMenu`）。
   * 一旦提供 rowMore，删除属于低频高危操作，必须同时传 `canDelete={false}` 并把删除项
   * 收进 rowMore（调用 `helpers.remove(row)` 保留审核口令确认），操作列不再直接渲染删除按钮。
   */
  rowMore?: (row: T, helpers: CrudRowHelpers<T>) => ReactNode;
  emptyDescription?: string;
  /**
   * 左侧分组栏：菜单按应用、权限按权限分组……
   * 选项数少于两个时自动隐藏（见 `./scope.ts`），但不会隐式收窄列表。
   */
  scope?: CrudScopeDef;
  /**
   * 搜索行的筛选 schema。声明后控件会与关键字搜索框排在同一行，并共享「重置」按钮。
   * 类型与拼接规则见 `./filters.ts`；页面只声明 schema，不写查询参数拼装。
   */
  filters?: CrudFilterDef[];
  /**
   * 排序模式。声明后列表出现「排序」列：组内序号 + 上移/下移 + 拖拽。
   * 排序值由服务端维护，前端只提交同组完整 id 顺序。
   * 日志类实体不要声明。
   */
  sortable?: CrudSortable<T>;
  /** 是否显示页头；外层需要在多个常驻 Tab 间共享一个标题时设为 false。 */
  showHeader?: boolean;
  /**
   * 顶部 tab 栏（领域 / 应用）。仅在选项数 > 1 时由页面传入；第一个 tab 固定为「全部」。
   * 与 `scope` 二选一：tab 的收窄条件由页面折进 `extraQuery`，这里只管渲染与切换。
   */
  tabs?: CrudTabsDef;
  /** 自定义左侧面板（如用户页的组织树）。与 `scope` 一样占据主体左侧，渲染内容由页面决定。 */
  sidePanel?: ReactNode;
  /** 可选行选中：不传时保持普通表格行为。登录日志等联动页使用。 */
  selectedRowId?: string | null;
  /** 传 null 表示当前页已没有原选中行；仍在当前页时回传刷新后的行。 */
  onRowSelect?: (row: T | null) => void;
  /** 筛选行末尾的业务扩展控件（如领域/组织/用户选择器）。 */
  filterBarExtra?: ReactNode;
  /**
   * 表格上方的统计卡片行：由页面包好母版 `StatCardRow` 传入（可收起、可点联动）。
   * 渲染在页头 / 顶部 tab 之下、表格主体之上；不传则不占位。
   */
  statCards?: ReactNode;
  /** 条件区「重置」触发时回调：页面借此一并清空统计卡选中桶等外部筛选态。 */
  onResetFilters?: () => void;
  /** 外部筛选（如统计卡选中桶）是否生效：影响重置按钮可用态与空态文案。 */
  extraFilterActive?: boolean;
  /**
   * 当前活跃筛选条件（页面外部收窄 / 关键字 / 条件行 / 表头列筛选 / 分组栏）变化时回传，
   * 供页面统计卡逐桶 count 与列表同源叠加；不含分页、排序。
   */
  onStatFiltersChange?: (query: PageQuery) => void;
  /** 左侧分组栏当前收窄条件变化时回传（供统计卡分母按范围收窄计算）。 */
  onScopeChange?: (query: PageQuery) => void;
  /** 审计日志导出端点（如 `/adm/op-log/export`）；传入且当前账号有导出权限时工具栏出现「导出」。 */
  exportEndpoint?: string;
  /**
   * 列表导入：传了且当前账号能新建时，工具栏「导出」右侧出现导入图标下拉
   * （下载导入模板 / 导入数据…），导入走 adm 代理经 IEH 逐行调用新增接口。
   * 一般用 `listImportConfig({ prefix, title, columns })` 生成；只读列表不传。
   */
  importConfig?: ListImportConfig | null;
  /** 多选与批量操作配置；不传则不显示勾选列。 */
  selection?: CrudSelection<T>;
  /** 表格与分页之下的详情/联动区域；不影响其他页面布局。 */
  footerPanel?: ReactNode;
  /** 新建表单的额外预填值（如当前 tab 选中的应用），优先级低于行内「添加子级」带来的预填。 */
  createDefaults?: FormValues;
  /**
   * 树形表格默认收起：只显示一级节点，展开后才露出子孙。搜索 / 筛选激活时自动展开以免藏住命中行。
   * 默认开启，树形列表不需要逐页声明。
   */
  treeDefaultCollapsed?: boolean;
}

/**
 * 单个筛选控件的渲染。
 *
 * 扩展点：先在 `./filters.ts` 的 `CrudFilterDef` 增加类型，再在这里补一个控件分支。
 * 关联实体（entity）静态选项与异步 `loadOptions` 都支持，异步结果按页面 prefix 缓存。
 */
function FilterControl({
  def,
  value,
  prefix,
  onChange,
}: {
  def: CrudFilterDef;
  value: CrudFilterValue;
  prefix: string;
  onChange: (value: CrudFilterValue) => void;
}) {
  if (def.type === "date-range") {
    const range = typeof value === "object" && value !== null ? value : {};
    // 统一的时间范围选择器：收起时只占一个按钮，展开后是快捷区间 + 起止输入，
    // 不再并排摆两个原生 input（筛选行里会被撑爆，且无法表达「近 7 天」这类常用区间）。
    return (
      <DateRangePicker
        label={def.label}
        precision={datePrecisionOf(def)}
        value={range}
        onChange={(next) => onChange(next)}
      />
    );
  }

  if (def.type === "boolean") {
    // 启用 / 显示这类布尔条件统一用下拉：按钮组在筛选行里占宽且和多选筛选控件不同构，
    // 下拉能保持所有筛选项同一形态；序列化仍走 boolean 分支，false 不会被吞掉。
    return (
      <label className="flex items-center gap-1.5 text-[12px] text-muted">
        <span className="whitespace-nowrap">{def.label}</span>
        <Select
          aria-label={def.label}
          value={typeof value === "string" ? value : ""}
          onChange={(event) => onChange(event.target.value)}
          className="h-8 w-auto min-w-[92px] text-[12.5px]"
        >
          <option value="">全部</option>
          <option value="true">是</option>
          <option value="false">否</option>
        </Select>
      </label>
    );
  }

  if (def.type === "entity") {
    return (
      <EntityFilterControl def={def} value={value} prefix={prefix} onChange={onChange} />
    );
  }

  if (def.type === "keyword") return null;

  // def.type === "select"
  // 规范：0–1 个选项不渲染选择控件，2–5 个用按钮组，≥6 个仍用下拉。
  if (def.options.length <= 1) {
    return (
      <div className="flex items-center gap-1.5 text-[12px] text-muted">
        <span className="whitespace-nowrap">{def.label}</span>
        <span className="text-[12.5px] text-ink-soft">{def.options[0]?.label ?? "无"}</span>
      </div>
    );
  }

  if (def.options.length <= 5) {
    return (
      <div className="flex items-center gap-1.5 text-[12px] text-muted">
        <span className="whitespace-nowrap">{def.label}</span>
        <OptionButtons
          ariaLabel={def.label}
          value={typeof value === "string" ? value : ""}
          onChange={onChange}
          options={[{ value: "", label: "全部" }, ...def.options]}
        />
      </div>
    );
  }

  return (
    <label className="flex items-center gap-1.5 text-[12px] text-muted">
      <span className="whitespace-nowrap">{def.label}</span>
      <Select
        value={typeof value === "string" ? value : ""}
        onChange={(event) => onChange(event.target.value)}
        className="h-8 w-auto min-w-[92px] text-[12.5px]"
      >
        <option value="">全部</option>
        {def.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </Select>
    </label>
  );
}

/** 关联实体筛选：静态 options 优先，否则用 loadOptions 异步加载。 */
function EntityFilterControl({
  def,
  value,
  prefix,
  onChange,
}: {
  def: Extract<CrudFilterDef, { type: "entity" }>;
  value: CrudFilterValue;
  prefix: string;
  onChange: (value: CrudFilterValue) => void;
}) {
  const needsLoad = def.options === undefined && Boolean(def.loadOptions);
  const optionsQuery = useQuery({
    queryKey: ["crud-filter-options", prefix, def.name],
    queryFn: () => (def.loadOptions ? def.loadOptions() : Promise.resolve([])),
    enabled: needsLoad,
    staleTime: 60_000,
  });
  const options = def.options ?? optionsQuery.data ?? [];

  return (
    <label className="flex items-center gap-1.5 text-[12px] text-muted">
      <span className="whitespace-nowrap">{def.label}</span>
      <Select
        value={typeof value === "string" ? value : ""}
        onChange={(event) => onChange(event.target.value)}
        disabled={optionsQuery.isLoading}
        className="h-8 w-auto min-w-[120px] text-[12.5px]"
      >
        <option value="">{optionsQuery.isLoading ? "加载中…" : "全部"}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </Select>
    </label>
  );
}

export function CrudPage<T extends { id: string }>({
  title,
  showHeader = true,
  subtitle,
  prefix,
  tableId,
  columns,
  fields,
  itemLabel,
  defaultOrderBy,
  searchPlaceholder = "输入关键字搜索，支持模糊匹配",
  createLabel = "新建",
  toolbarExtra,
  extraQuery,
  canCreate = true,
  canEdit = true,
  canDelete = true,
  toForm,
  toPayload,
  afterCreate,
  rowActions,
  rowMore,
  emptyDescription,
  scope,
  filters,
  sortable,
  tabs,
  sidePanel,
  selectedRowId,
  onRowSelect,
  filterBarExtra,
  statCards,
  onResetFilters,
  extraFilterActive,
  onStatFiltersChange,
  onScopeChange,
  exportEndpoint,
  importConfig = null,
  selection,
  footerPanel,
  createDefaults,
  treeDefaultCollapsed = true,
}: CrudPageProps<T>) {
  const api = useMemo<CrudApi<T>>(() => crudApi<T>(prefix), [prefix]);
  /** 树形表一次取全量、默认收起、不分页；分页只服务于平铺列表。 */
  const isTreeTable = sortable?.kind === "tree";
  const queryClient = useQueryClient();
  const toast = useToast();
  const { hasPerm } = useAuth();
  const formId = useId();

  const [page, setPage] = useState(1);
  const [size, setSize] = useState(20);
  const [exporting, setExporting] = useState<ExportFormat | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const selectedRowsRef = useRef<Map<string, T>>(new Map());
  const [keyword, setKeyword] = useState("");
  const [appliedKeyword, setAppliedKeyword] = useState("");
  const [reloadTick, setReloadTick] = useState(0);

  /** 表格工具偏好键：默认就是接口前缀，同一实体只有一张表时不必额外声明。 */
  const tablePrefsKey = tableId ?? prefix;
  const [tablePrefs, setTablePrefs] = useState<TablePrefs>(() => readTablePrefs(tablePrefsKey));
  /**
   * 底部详情面板高度（规范 §7）：表格与详情是上下两块结构，中间必须有可拖动隔离栏。
   * 用「占容器高度的比重」而不是写死像素：窗口变高/变矮时上下两块自动按比例分配，
   * 拖动隔离栏也实时换算成新的比重，上下始终联动且刷新沿用。
   */
  const layoutRef = useRef<HTMLDivElement>(null);
  const [layoutHeight, setLayoutHeight] = useState(0);
  useEffect(() => {
    const node = layoutRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setLayoutHeight(entry.contentRect.height));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const {
    ratio: footerRatio,
    setRatio: setFooterRatio,
    reset: resetFooterRatio,
  } = usePaneRatio({
    storageKey: `${prefix}-footer-panel-ratio`,
    initial: 0.45,
    min: 0.15,
    max: 0.8,
  });
  // 上方表格至少保留 SpecTable 的 260px 最小高度（再留出隔离栏与间距），
  // 避免小窗口下详情把列表挤出容器。
  const effectiveFooterRatio =
    layoutHeight > 0 ? Math.min(footerRatio, Math.max(0.15, 1 - 282 / layoutHeight)) : footerRatio;
  const [refreshing, setRefreshing] = useState(false);

  /** 表头点击排序状态（按点击顺序支持多字段）；空数组表示按页面声明的 defaultOrderBy 排。 */
  const [columnSorts, setColumnSorts] = useState<ColumnSort[]>([]);
  /** 列宽拖拽：拖拽中只走本地状态，松手才落 localStorage，避免每一帧都写存储。 */

  // 同一路由切换实体（组件复用）时重新读偏好，避免把上一张表的列设置串过来。
  useEffect(() => {
    setTablePrefs(readTablePrefs(tablePrefsKey));
    setColumnSorts([]);
  }, [tablePrefsKey]);


  const [filterValues, setFilterValues] = useState<CrudFilterValues>({});
  /** 表头列筛选：一列一个条件，与筛选行的业务条件合并后一起下发。 */
  const [columnFilters, setColumnFilters] = useState<ColumnFilterValues>({});

  const [editing, setEditing] = useState<{
    mode: FormMode;
    row?: T;
    values: FormValues;
    /** 由行操作带过来的上下文说明，例如「将在 X 下创建子节点」。 */
    note?: string;
  } | null>(null);
  /** null = 自动默认；"" = 用户显式选了「全部」；其余为具体分组 id。 */
  const [scopeSelected, setScopeSelected] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  /** 树形实体的删除确认：先查服务端预检，再让用户确认级联范围 */
  const [deleteTarget, setDeleteTarget] = useState<{
    row: T;
    preview?: TreeDeletePreview;
    loading: boolean;
    error?: string;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);
  /** 删除弹窗里的审核口令：删除属于高危操作，必须校验后再调接口。 */
  const [auditPassword, setAuditPassword] = useState("");
  const [auditError, setAuditError] = useState<string | null>(null);
  /** 树形表格里被收起的节点（`作用域#treeCode`），只影响当前展示，不改数据。 */
  const [collapsedTree, setCollapsedTree] = useState<Set<string>>(() => new Set());
  /** 默认收起模式下被显式展开的节点；与 collapsedTree 互斥使用（见 effectiveDefaultCollapsed）。 */
  const [expandedTree, setExpandedTree] = useState<Set<string>>(() => new Set());
  /** 正在切换状态的行：避免同一行重复提交，也让开关有禁用反馈。 */
  const [togglingId, setTogglingId] = useState<string | null>(null);

  /** 详情/删除预检是异步请求，用递增令牌丢弃“后发先至”的旧响应。 */
  const detailRequestRef = useRef(0);
  const previewRequestRef = useRef(0);
  /** 排序提交串行化，避免连续点击上移/下移时两个 reorder 并发覆盖。 */
  const sortBusyRef = useRef(false);

  const keywordName = keywordParamName(filters);
  const filterParams = useMemo(() => buildFilterParams(filters, filterValues), [filters, filterValues]);
  const filterKey = JSON.stringify(filterParams);
  /**
   * 表单里必填的字段 = 落库非空；这类列不提供「为空 / 不为空」，筛了也不会命中。
   * 用 snake_case 名与列筛选取的数据库字段对齐（`toSnakeCase` 在 resolveColumnFilter 里）。
   */
  const requiredFilterFields = useMemo(
    () => new Set(fields.filter((field) => field.required).map((field) => toSnakeCase(field.name))),
    [fields],
  );
  /**
   * 已经在表头列筛选声明的字段（数据库列名）：搜索行不再重复给同一个条件。
   * 用户要求「能列过滤的条件就放在列过滤」，两个入口并存只会让人猜哪个生效。
   */
  const columnFilterKeys = useMemo(
    () => new Set(columns.filter((column) => column.filter).map((column) => toSnakeCase(column.key))),
    [columns],
  );
  /** 搜索行要渲染的筛选控件（去掉关键字声明与已由列筛选接管的字段）。 */
  const barFilters = useMemo(
    () =>
      (filters ?? []).filter(
        (def): def is Exclude<CrudFilterDef, { type: "keyword" }> =>
          def.type !== "keyword" && !columnFilterKeys.has(toSnakeCase(def.name)),
      ),
    [filters, columnFilterKeys],
  );
  // 列筛选与筛选行走同一套 `字段-op` 参数：合并时列筛选在后，同名参数以列筛选为准。
  const columnFilterParams = useMemo(
    () => buildColumnFilterParams(columns, columnFilters),
    [columns, columnFilters],
  );
  const columnFilterKey = JSON.stringify(columnFilterParams);
  const columnFilterChips = useMemo(
    () => activeColumnFilters(columns, columnFilters),
    [columns, columnFilters],
  );
  const extraKey = JSON.stringify(extraQuery ?? {});
  const showScope = scopePanelVisible(scope);
  const effectiveScope = effectiveScopeValue(scope, scopeSelected);
  /** 分组栏的选择也是一种收窄；空状态要告知用户，而不是笼统说「服务端没有数据」。 */
  const activeScopeLabel = effectiveScope
    ? scope?.options.find((option) => option.value === effectiveScope)?.label ?? "当前分组"
    : null;
  /** 范围与筛选分开：筛选会让排序失去完整分组，范围与排序分组同键则不会。 */
  const scopeParams: PageQuery =
    scope && effectiveScope
      ? scope.queryFor?.(effectiveScope) ?? { [scope.param]: effectiveScope }
      : {};
  const scopeKey = JSON.stringify(scopeParams);
  /**
   * 列筛选「数据库值筛选」取数：只叠页面固定范围（`extraQuery` + 分组范围），
   * 不跟当前临时筛选/排序/分页，保证值清单在页面范围下稳定；数据范围由后端兜底。
   */
  const loadColumnValues = useCallback<ColumnValuesLoader>(
    (query) =>
      api.searchValues({
        ...(extraQuery ?? {}),
        ...scopeParams,
        _field: query.field,
        _value: query.keyword || undefined,
        _limit: query.limit,
        _withCount: query.withCount ? "1" : undefined,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [api, extraKey, scopeKey],
  );
  /**
   * 分组隔离的平铺实体（角色管理、权限管理）只有选中到具体（末级）分组才开放排序：
   * 「全部」或选中带子分组的父分组时列表跨多个分组，无法按单一分组的完整顺序提交；
   * 此时只展示普通序号列，不显示上移/下移/拖拽。分组栏隐藏（仅 0/1 个分组）时没有可选入口，维持可排序。
   */
  const groupScopedFlatSort = Boolean(sortable && sortable.kind === "number" && sortable.scope && scope);
  const scopeAllowsSort =
    !groupScopedFlatSort || !scope
      ? true
      : scope.loading
        ? false
        : !scopePanelVisible(scope) || (effectiveScope !== null && scopeOptionIsLeaf(scope, effectiveScope));
  useEffect(() => {
    onScopeChange?.(scopeParams);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey]);

  /** 当前活跃筛选条件（供统计卡逐桶 count 与列表同源叠加；不含分页 / 排序）。 */
  const statFilters = useMemo<PageQuery>(
    () => ({
      ...(extraQuery ?? {}),
      [keywordName]: appliedKeyword || undefined,
      ...filterParams,
      ...columnFilterParams,
      ...scopeParams,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [extraKey, keywordName, appliedKeyword, filterKey, columnFilterKey, scopeKey],
  );
  const statFiltersKey = JSON.stringify(statFilters);
  useEffect(() => {
    onStatFiltersChange?.(statFilters);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statFiltersKey]);

  /**
   * 表头排序对平铺表开放；树形表关闭——行序承载层级，按列重排会让子节点排到父节点前面。
   * number 型手动排序表照常开放：按列排序期间隐藏「序号」列，避免序号与展示顺序互相矛盾。
   */
  const headerSortEnabled = sortable?.kind !== "tree";
  /** 列排序激活或未选中具体分组时收起手动排序（序号+手柄）列；清掉排序 / 选中分组后恢复。 */
  const showSortColumn = Boolean(sortable) && scopeAllowsSort && columnSorts.length === 0;

  /**
   * 列 key → 下发给后端的排序字段列表。必须与 `SpecTable` 从列声明里推导出的
   * `sortFieldList` 完全一致：组合列按显式 `sortFields` → `filter.fields` 顺序 → 单字段 snake_case，
   * 否则表头高亮态和 `_orderBy` 会各自对不上。首项是主字段（排序状态标识）。
   */
  const sortFieldsOf = (key: string) => {
    const column = columns.find((item) => item.key === key);
    return columnSortFieldList(column, key);
  };
  const sortFieldOf = (key: string) => sortFieldsOf(key)[0];
  /** 实际下发的 `_orderBy`：按点击顺序拼接多列排序，并把页面默认排序作为末尾次级键保证分页稳定。 */
  const orderBy = useMemo(() => {
    const validSorts = columnSorts.filter((sort) => {
      const column = columns.find((item) => item.key === sort.key);
      return Boolean(column && column.sortable !== false);
    });
    if (validSorts.length === 0) return defaultOrderBy;
    return formatOrderByList(validSorts, sortFieldsOf, defaultOrderBy);
    // sortFieldsOf 只读 columns，列变化时重算即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columnSorts, columns, defaultOrderBy]);


  /** 提交列宽偏好（松手 / 双击复位时调用一次）。 */

  const buildQuery = (): PageQuery => ({
    _page: page,
    _size: size,
    [keywordName]: appliedKeyword || undefined,
    _orderBy: orderBy,
    ...(extraQuery ?? {}),
    ...filterParams,
    // 列筛选跟在筛选行之后：同一字段两处声明时以用户刚改的列筛选为准。
    ...columnFilterParams,
    // 分组栏的选择优先级最高：页面不该再声明同名的普通筛选项。
    ...scopeParams,
  });

  /** 树形表取全量命中行：不带 _page/_size，后端同一套检索运算符。 */
  const buildListQuery = (): PageQuery => ({
    [keywordName]: appliedKeyword || undefined,
    _orderBy: orderBy,
    ...(extraQuery ?? {}),
    ...filterParams,
    ...columnFilterParams,
    ...scopeParams,
  });

  const query = useQuery({
    queryKey: [
      prefix, isTreeTable ? "tree-list" : "page",
      ...(isTreeTable ? [] : [page, size]),
      appliedKeyword, orderBy,
      extraKey, filterKey, columnFilterKey, scopeKey, reloadTick,
    ],
    // search/page 与 search/list 是后端已暴露的检索接口，支持 `字段-op` 运算符（日期范围等）。
    queryFn: async () => {
      if (isTreeTable) {
        return { list: await api.searchList(buildListQuery()), total: 0 };
      }
      const rx = await api.searchPage(buildQuery());
      return { list: rx.list ?? [], total: Number(rx.total ?? 0) };
    },
    staleTime: 5_000,
  });

  const rows = query.data?.list ?? [];
  /**
   * 403 与「查无数据」是两回事：以前都跑进空态，文案还写着「可能没有权限」，
   * 用户分不清是没数据、没权限还是接口坏了。403 单独给「没有查看权限」空态，
   * 且不提供「重试」——重试多少次结果都一样。
   */
  const forbidden = query.isError && query.error instanceof ApiError && query.error.status === 403;
  useEffect(() => {
    if (!onRowSelect || selectedRowId == null || query.isLoading) return;
    const current = rows.find((row) => row.id === selectedRowId);
    // 列表自动刷新后把新行（例如刚回填的 logoutMs）同步给详情；
    // 选中行已不在当前页时清空，避免拿旧记录继续联动。
    onRowSelect(current ?? null);
    // 只在当前页数据或选中 id 变化时校正；回调由页面 useCallback 保持稳定。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, selectedRowId, query.isLoading]);
  /**
   * 任何收窄都算激活：关键字、筛选行、表头列筛选。
   * 这个判定同时控制「重置」按钮、树表自动展开和手动拖拽排序的开关——
   * 列筛选漏算会让用户筛出几行后拖拽，提交的局部顺序把服务端全量顺序覆盖掉。
   */
  const hasActiveFilters =
    Boolean(appliedKeyword) ||
    hasActiveFilterValues(filters, filterValues) ||
    hasActiveColumnFilters(columns, columnFilters);
  /** 含外部筛选（统计卡选中桶）的「条件区是否可重置」口径。 */
  const canResetFilters = hasActiveFilters || Boolean(extraFilterActive) || columnSorts.length > 0;


  // tab / 左侧面板等外部收窄（extraQuery）变化时回到第一页，避免停在旧范围的越界页码上。
  useEffect(() => {
    setPage(1);
  }, [extraKey]);

  // ---- 统一排序模式（仅 sortable 页面启用） ----
  const [sortPreview, setSortPreview] = useState<Record<string, string[]>>({});
  const [sortSaving, setSortSaving] = useState(false);
  const [dragState, setDragState] = useState<{
    pointerId: number;
    id: string;
    group: string;
    startX: number;
    startY: number;
    moved: boolean;
  } | null>(null);

  // 列排序切换时丢弃未提交的拖拽预览：两种顺序不能同时生效。
  useEffect(() => {
    setSortPreview({});
  }, [columnSorts]);

  const sortListQuery = useQuery({
    queryKey: [prefix, "sort-all", sortable?.kind, sortable?.listOrderBy ?? defaultOrderBy],
    queryFn: () => api.list({ _orderBy: sortable?.listOrderBy ?? defaultOrderBy }),
    enabled: Boolean(sortable) && scopeAllowsSort,
    staleTime: 5_000,
  });

  const baseOrderMap = useMemo(
    () => (sortable ? buildSortOrderMap(sortListQuery.data ?? [], sortable) : new Map<string, string[]>()),
    [sortListQuery.data, sortable],
  );

  const displayRows = useMemo(
    () => (sortable ? applySortPreview(rows, sortable, sortPreview) : rows),
    [rows, sortable, sortPreview],
  );

  const total = isTreeTable ? rows.length : Number(query.data?.total ?? 0);
  const pageCount = isTreeTable ? 1 : Math.max(1, Math.ceil(total / size));

  /** 树形表已经是全量行；平铺表按服务端分页直接展示当前页。 */
  const pageRows = displayRows;

  const sortSequence = useMemo(() => {
    const effective = new Map(baseOrderMap);
    for (const [key, ids] of Object.entries(sortPreview)) effective.set(key, ids);
    if (sortable?.kind === "tree") {
      // 树形序号以「当前展示的树」为准：按现有行序分桶，
      // 被领域/搜索收窄后缺失的上级不会把可见根节点顶成 2、3。
      const displayOrder = new Map<string, string[]>();
      for (const row of pageRows) {
        const key = sortGroupKey(row, sortable);
        const ids = displayOrder.get(key);
        if (ids) ids.push(row.id);
        else displayOrder.set(key, [row.id]);
      }
      return buildTreeSequence(pageRows, sortable, displayOrder);
    }
    return buildSortSequence(effective);
  }, [baseOrderMap, sortPreview, sortable, pageRows]);

  // 删除/筛选导致总数缩水时，把越界的页码拉回最后一页；用 isSuccess 避免
  // 加载中 total=0 把用户刚点的第 3 页立刻重置成第 1 页。
  useEffect(() => {
    if (query.isSuccess && page > pageCount) setPage(pageCount);
  }, [query.isSuccess, page, pageCount]);

  // ---- 树形表格折叠：与左侧分组栏、授权树保持同一套交互 ----
  /** 默认收起只在无搜索/筛选时生效；一旦检索就展开，避免把命中行藏在收起的父节点下。 */
  const effectiveDefaultCollapsed = treeDefaultCollapsed && !hasActiveFilters;
  /** 有下级的节点集合（用全量列表判断，避免页码变动导致箭头闪烁）。 */
  const treeParents = useMemo(() => {
    const parents = new Set<string>();
    if (!sortable || sortable.kind !== "tree") return parents;
    for (const row of sortListQuery.data ?? rows) {
      const code = sortable.treeCode?.(row) ?? "";
      const scope = String(sortable.scope?.(row) ?? "");
      for (let length = code.length - 3; length >= 3; length -= 3) {
        parents.add(`${scope}#${code.slice(0, length)}`);
      }
    }
    return parents;
  }, [sortable, sortListQuery.data, rows]);

  const treeKeyOf = (row: T) =>
    `${String(sortable?.scope?.(row) ?? "")}#${sortable?.treeCode?.(row) ?? ""}`;

  /** 某节点的全部祖先键（自父向上到根）。 */
  const ancestorKeysOf = (row: T): string[] => {
    const code = sortable?.treeCode?.(row) ?? "";
    const scope = String(sortable?.scope?.(row) ?? "");
    const keys: string[] = [];
    for (let length = code.length - 3; length >= 3; length -= 3) {
      keys.push(`${scope}#${code.slice(0, length)}`);
    }
    return keys;
  };

  /** 节点自身是否展开（决定箭头朝向）：默认收起模式看 expandedTree，否则看 collapsedTree。 */
  const isNodeOpen = (row: T) =>
    effectiveDefaultCollapsed ? expandedTree.has(treeKeyOf(row)) : !collapsedTree.has(treeKeyOf(row));

  /** 祖先里有被收起的节点就隐藏；默认收起模式则要求所有祖先都已展开。只影响展示，不改数据与排序。
   *  只看「当前页实际存在的祖先」：按领域收窄后可能只剩森林的若干子树，缺失的上级不该把现存节点藏住。 */
  const visibleRows = useMemo(() => {
    if (!sortable || sortable.kind !== "tree") return pageRows;
    const present = new Set(pageRows.map(treeKeyOf));
    return pageRows.filter((row) => {
      const ancestors = ancestorKeysOf(row).filter((key) => present.has(key));
      if (effectiveDefaultCollapsed) return ancestors.every((key) => expandedTree.has(key));
      return !ancestors.some((key) => collapsedTree.has(key));
    });
    // ancestorKeysOf / treeKeyOf / effectiveDefaultCollapsed 由 sortable 与筛选状态推导
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageRows, sortable, collapsedTree, expandedTree, effectiveDefaultCollapsed]);

  // 列顺序：业务列（按用户保存的顺序、剔除隐藏列）→ 开关列（右固定）→ 操作列（右固定）。
  // 页面 columns 中开关列的位置不一，这里统一挪到操作列之前，不改各页面的声明顺序。
  // 排序/序号列、状态列、操作列是表格结构，始终显示，不参与隐藏与排序。
  const businessColumns = columns.filter((column) => !column.toggle);
  const regularColumns = businessColumns;
  const toggleColumns = columns.filter((column) => column.toggle);
  const showActions = canEdit || canDelete || Boolean(rowActions) || Boolean(rowMore);

  /** 单元格渲染顺序与表头一致；附带的固定信息由列在渲染序列中的位置决定。 */

  const toggleTree = (row: T) => {
    const key = treeKeyOf(row);
    const flip = (prev: Set<string>) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    };
    if (effectiveDefaultCollapsed) setExpandedTree(flip);
    else setCollapsedTree(flip);
  };

  /**
   * 一键展开 / 收起整棵树。默认收起模式写 expandedTree（存在＝展开），
   * 检索态（自动展开）写 collapsedTree（存在＝收起），两套状态互不串味。
   */
  const allTreeKeys = useMemo(() => [...treeParents], [treeParents]);
  const isTreeKeyOpen = (key: string) =>
    effectiveDefaultCollapsed ? expandedTree.has(key) : !collapsedTree.has(key);
  const allTreeOpen = allTreeKeys.length > 0 && allTreeKeys.every(isTreeKeyOpen);
  const allTreeClosed = allTreeKeys.length > 0 && allTreeKeys.every((key) => !isTreeKeyOpen(key));
  const expandAllTree = () => {
    if (effectiveDefaultCollapsed) setExpandedTree(new Set(allTreeKeys));
    else setCollapsedTree(new Set());
  };
  const collapseAllTree = () => {
    if (effectiveDefaultCollapsed) setExpandedTree(new Set());
    else setCollapsedTree(new Set(allTreeKeys));
  };

  // 有筛选条件、正在按列排序或未选中具体分组时禁止手动排序：避免只对子集提交完整顺序、或与列排序互相覆盖。
  const sortEnabled =
    Boolean(sortable) && scopeAllowsSort && columnSorts.length === 0 && !hasActiveFilters && !sortSaving;

  const orderOf = (group: string): string[] => sortPreview[group] ?? baseOrderMap.get(group) ?? [];

  const submitSort = async (group: string, ids: string[]) => {
    // 上一个 reorder 未结束时不叠加新请求，避免旧响应覆盖新顺序。
    if (sortBusyRef.current) return;
    sortBusyRef.current = true;
    setSortSaving(true);
    try {
      await api.reorder(ids);
      await sortListQuery.refetch();
      await query.refetch();
      setSortPreview((current) => {
        const next = { ...current };
        delete next[group];
        return next;
      });
      toast.success("排序已保存");
    } catch (error) {
      // 失败回滚：丢弃乐观顺序并重新拉取服务端真实顺序
      setSortPreview((current) => {
        const next = { ...current };
        delete next[group];
        return next;
      });
      await sortListQuery.refetch();
      await query.refetch();
      toast.error(error instanceof Error ? error.message : "排序没有保存成功，已恢复为原来的顺序");
    } finally {
      setSortSaving(false);
      sortBusyRef.current = false;
    }
  };

  const moveRow = (row: T, delta: number) => {
    if (!sortable || !sortEnabled || sortBusyRef.current) return;
    const group = sortGroupKey(row, sortable);
    const ids = orderOf(group);
    const next = swapSortId(ids, row.id, delta);
    if (!next) return;
    setSortPreview((current) => ({ ...current, [group]: next }));
    void submitSort(group, next);
  };

  const beginDrag = (row: T, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!sortable || !sortEnabled) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragState({
      pointerId: event.pointerId,
      id: row.id,
      group: sortGroupKey(row, sortable),
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
    });
  };

  const dragOver = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!sortable || !dragState || event.pointerId !== dragState.pointerId) return;
    if (!dragState.moved && Math.hypot(event.clientX - dragState.startX, event.clientY - dragState.startY) < 6) {
      return;
    }
    const targetElement = document.elementFromPoint(event.clientX, event.clientY)?.closest("[data-sort-row-id]");
    const targetId = targetElement?.getAttribute("data-sort-row-id");
    if (!targetId || targetId === dragState.id) {
      setDragState((current) => (current ? { ...current, moved: true } : current));
      return;
    }
    const targetRow = displayRows.find((row) => row.id === targetId);
    if (!targetRow || sortGroupKey(targetRow, sortable) !== dragState.group) return;
    const ids = orderOf(dragState.group);
    const targetIndex = ids.indexOf(targetId);
    if (targetIndex < 0) return;
    const next = moveSortIdTo(ids, dragState.id, targetIndex);
    if (!next) return;
    setSortPreview((current) => ({ ...current, [dragState.group]: next }));
    setDragState((current) => (current ? { ...current, moved: true } : current));
  };

  const endDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    const { group, moved } = dragState;
    setDragState(null);
    if (!moved) return;
    const next = sortPreview[group];
    const base = baseOrderMap.get(group) ?? [];
    if (!next || next.join(",") === base.join(",")) {
      setSortPreview((current) => {
        const copy = { ...current };
        delete copy[group];
        return copy;
      });
      return;
    }
    setSortPreview((current) => ({ ...current, [group]: next }));
    void submitSort(group, next);
  };

  const cancelDrag = () => {
    setDragState(null);
    setSortPreview({});
  };

  /**
   * 排序单元格：组内序号 + 拖拽手柄 + 上移/下移。
   * 排序值不在这里编辑，只提交顺序；拖拽使用 Pointer Events，鼠标与触摸都可用。
   */
  const renderSortCell = (row: T) => {
    if (!sortable || !showSortColumn) return null;
    const group = sortGroupKey(row, sortable);
    const ids = orderOf(group);
    const index = ids.indexOf(row.id);
    const fallback =
      sortable.kind === "number"
        ? sortable.orderValue?.(row)
        : Number((sortable.treeCode?.(row) ?? "").slice(-3));
    const seq = sortSequence.get(row.id) ?? fallback;
    const depth =
      sortable.kind === "tree"
        ? Math.max(0, Math.floor((sortable.treeCode?.(row) ?? "").length / 3) - 1)
        : 0;
    const pageIndex = pageRows.findIndex((item) => item.id === row.id);
    const label =
      sortable.kind === "number" && sortable.continuous
        ? pageIndex >= 0
          ? String((page - 1) * size + pageIndex + 1)
          : "--"
        : typeof seq === "number"
          ? Number.isFinite(seq)
            ? String(seq)
            : "--"
          : seq ?? "--";
    const disabledTitle = hasActiveFilters ? "清除搜索与筛选条件后可调整排序" : "排序数据加载中";
    return (
        <div className={cn("flex items-center gap-1", !isTreeTable && "justify-end")}>
          {isTreeTable && <span className="shrink-0" style={{ width: depth * 8 }} aria-hidden />}
          {isTreeTable &&
            (treeParents.has(treeKeyOf(row)) ? (
              <button
                type="button"
                aria-label={isNodeOpen(row) ? "收起子节点" : "展开子节点"}
                aria-expanded={isNodeOpen(row)}
                onClick={() => toggleTree(row)}
                className="shrink-0 rounded p-0.5 text-muted hover:bg-sunken hover:text-ink"
              >
                {isNodeOpen(row) ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </button>
            ) : (
              <span className="w-[16px] shrink-0" />
            ))}
          <span className="inline-flex h-5 min-w-7 items-center justify-center rounded bg-sunken px-1 text-[11px] tabular-nums text-muted">
            {label}
          </span>
          <span className={cn("flex items-center gap-1", isTreeTable && "ml-auto")}>
            <button
              type="button"
              aria-label="拖拽调整排序"
              title={sortEnabled ? "按住拖拽到同组目标位置" : disabledTitle}
              disabled={!sortEnabled}
              onPointerDown={(event) => beginDrag(row, event)}
              onPointerMove={dragOver}
              onPointerUp={endDrag}
              onPointerCancel={cancelDrag}
              className={cn(
                "touch-none rounded p-1 text-muted transition-colors",
                sortEnabled ? "cursor-grab hover:bg-sunken hover:text-ink" : "cursor-not-allowed opacity-40",
                dragState?.id === row.id && "bg-sunken text-ink",
              )}
            >
              <GripVertical size={13} />
            </button>
            <span className="flex flex-col leading-none">
              <button
                type="button"
                aria-label="上移"
                title={sortEnabled ? "上移一位" : disabledTitle}
                disabled={!sortEnabled || index <= 0}
                onClick={() => moveRow(row, -1)}
                className="rounded p-0.5 text-muted transition-colors hover:bg-sunken hover:text-ink disabled:cursor-not-allowed disabled:opacity-30"
              >
                <ArrowUp size={10} />
              </button>
              <button
                type="button"
                aria-label="下移"
                title={sortEnabled ? "下移一位" : disabledTitle}
                disabled={!sortEnabled || index < 0 || index >= ids.length - 1}
                onClick={() => moveRow(row, 1)}
                className="rounded p-0.5 text-muted transition-colors hover:bg-sunken hover:text-ink disabled:cursor-not-allowed disabled:opacity-30"
              >
                <ArrowDown size={10} />
              </button>
            </span>
          </span>
        </div>
    );
  };

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: [prefix] });
    void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
  };
  const reload = () => {
    invalidate();
    setReloadTick((tick) => tick + 1);
  };

  /** 表格工具「刷新」：只重取当前表（含排序用的全量列表），不整页重载。 */
  const refreshTable = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await queryClient.invalidateQueries({ queryKey: [prefix] });
    } finally {
      setRefreshing(false);
    }
  };

  // 筛选条件变化时清空多选，避免批量操作误伤已经不在当前筛选结果里的旧选中行。
  useEffect(() => {
    setSelectedKeys([]);
    selectedRowsRef.current.clear();
  }, [statFiltersKey]);

  // 默认跨页保留已选；页面显式 preserveSelectedRowKeys: false 时，翻页 / 改每页条数即清空。
  const preserveSelection = selection?.preserveSelectedRowKeys !== false;
  useEffect(() => {
    if (preserveSelection) return;
    setSelectedKeys([]);
    selectedRowsRef.current.clear();
  }, [preserveSelection, page, size]);

  useEffect(() => {
    if (selectedKeys.length === 0) return;
    const wanted = new Set(selectedKeys);
    for (const row of rows) {
      if (wanted.has(row.id)) selectedRowsRef.current.set(row.id, row);
    }
  }, [rows, selectedKeys]);

  const clearSelection = () => {
    setSelectedKeys([]);
    selectedRowsRef.current.clear();
  };

  const canExport = Boolean(exportEndpoint) && hasPerm(`POST:${exportEndpoint}`);
  /** 按当前显示顺序与隐藏状态收集导出列；开关列放最后，和表格视觉顺序一致。 */
  const exportColumnKeys = (): string[] => {
    const hiddenSet = new Set(tablePrefs.hidden ?? []);
    const byKey = new Map(regularColumns.map((column) => [column.key, column]));
    const ordered: string[] = [];
    for (const key of tablePrefs.order ?? []) {
      if (!byKey.has(key) || hiddenSet.has(key)) continue;
      ordered.push(key);
      byKey.delete(key);
    }
    for (const key of byKey.keys()) {
      if (!hiddenSet.has(key)) ordered.push(key);
    }
    for (const column of toggleColumns) {
      if (!hiddenSet.has(column.key)) ordered.push(column.key);
    }
    return ordered;
  };

  const handleExport = async (format: ExportFormat, scope: "filtered" | "selected" = "filtered") => {
    if (!exportEndpoint || exporting) return;
    if (scope === "selected" && selectedKeys.length === 0) return;
    const columns = exportColumnKeys();
    if (columns.length === 0) {
      toast.error("当前没有可见列，请先在列设置中至少保留一列再导出");
      return;
    }
    const query: Record<string, string> = {};
    const source: PageQuery = { ...statFilters, _orderBy: orderBy };
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined || value === null || value === "") continue;
      if (Array.isArray(value)) {
        value.forEach((item, index) => {
          if (item === undefined || item === null || item === "") return;
          query[`${key}-${index}`] = String(item);
        });
      } else {
        query[key] = String(value);
      }
    }
    if (scope === "selected") {
      // 导出所选：在当前筛选口径上叠加 id IN (已选)，跨页已选同样生效。
      query["id-op"] = "il";
      selectedKeys.forEach((id, index) => {
        query[`id-${index}`] = id;
      });
    }
    setExporting(format);
    try {
      const { blob, filename } = await downloadFile(exportEndpoint, {
        body: { format, columns, query },
        fallbackName: `${title}.${format}`,
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.rel = "noopener";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
      toast.success(`已导出「${filename}」`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "导出失败，请稍后重试");
    } finally {
      setExporting(null);
    }
  };

  const rowSelection: TableRowSelection<T> | undefined = selection
    ? {
        type: "checkbox",
        selectedRowKeys: selectedKeys,
        preserveSelectedRowKeys: selection.preserveSelectedRowKeys !== false,
        onChange: (keys) => setSelectedKeys(keys.map(String)),
        getCheckboxProps: selection.getCheckboxProps,
      }
    : undefined;

  const selectedRows = selectedKeys
    .map((id) => selectedRowsRef.current.get(id))
    .filter((row): row is T => Boolean(row));
  const hasSelectionBar = Boolean(selection) && selectedKeys.length > 0;
  const customExportSelected = canExport && exportEndpoint && hasSelectionBar && selectedRows.length > 0
    ? {
        count: selectedRows.length,
        onExport: (format: ExportFormat) => void handleExport(format, "selected"),
      }
    : undefined;
  // 没有新建权限就不给导入入口；真正的权限仍由 adm 在发起时按新增接口的 URN 再判一次。
  const activeImport = canCreate ? importConfig : null;
  const canImport = Boolean(activeImport && activeImport.columns.length > 0);
  const toolbarRight = canExport || canImport || hasSelectionBar ? (
    <div className="mr-1 flex min-w-0 flex-wrap items-center gap-1.5">
      {hasSelectionBar && selection ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1 rounded-md border border-accent/30 bg-accent-soft px-2 py-0.5 text-[12px] text-accent-strong">
          <span className="whitespace-nowrap">
            已选 <b className="tnum">{selectedKeys.length}</b> 条
          </span>
          {selection.batchActions?.({ keys: selectedKeys, rows: selectedRows, clear: clearSelection, reload: () => void refreshTable() })}
          <button
            type="button"
            onClick={clearSelection}
            className="rounded px-1 text-[12px] text-muted transition-colors hover:bg-surface hover:text-ink"
            title="清空已选"
          >
            清空
          </button>
        </div>
      ) : null}
      {canExport && exportEndpoint ? (
        <ExportMenu
          onExport={(format) => void handleExport(format)}
          exporting={exporting}
          selected={customExportSelected}
        />
      ) : null}
      {canImport && activeImport ? (
        <ImportMenu config={activeImport} onImported={() => void refreshTable()} />
      ) : null}
    </div>
  ) : undefined;

  const saveColumnPrefs = () => {
    writeTablePrefs(tablePrefsKey, tablePrefs);
    toast.success("列设置已保存", "下次打开这张表沿用当前列顺序与显示列");
  };

  const resetColumnPrefs = () => {
    // 只重置列，保留用户已经选好的紧凑程度。
    const next: TablePrefs = { density: tablePrefs.density, hidden: [], order: [], widths: {} };
    setTablePrefs(next);
    writeTablePrefs(tablePrefsKey, next);
    toast.success("已恢复默认列");
  };

  /** 行内状态开关：只提交该状态字段，避免把表单里的其它字段一起写回。 */
  const toggleStatus = async (row: T, column: CrudColumn<T>, next: boolean) => {
    if (!column.toggle) return;
    setTogglingId(row.id);
    try {
      await api.modify({ id: row.id, [column.key]: next } as Partial<T>);
      toast.success(`已${next ? "启用" : "停用"}「${itemLabel(row)}」`);
      reload();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `切换「${itemLabel(row)}」状态失败`);
    } finally {
      setTogglingId(null);
    }
  };

  /**
   * 打开新建表单。`initialValues` 供「在节点下添加子节点」等场景预填父节点与作用域，
   * `note` 把上下文写进弹窗说明，避免用户以为自己点错了按钮。
   */
  const openCreate = (initialValues?: FormValues, note?: string) => {
    // 取消可能仍在途的编辑详情请求，避免旧详情把新建表单顶掉。
    detailRequestRef.current += 1;
    setFormError(null);
    const values: FormValues = { ...defaultsOf(fields) };
    if (scope) values[scope.field] = scopeCreateValue(scope, effectiveScope);
    Object.assign(values, createDefaults ?? {});
    Object.assign(values, initialValues ?? {});
    setEditing({ mode: "create", values, note });
  };

  const openEdit = async (row: T) => {
    const requestId = detailRequestRef.current + 1;
    detailRequestRef.current = requestId;
    setFormError(null);
    try {
      const detail = await api.get(row.id);
      // 用户已点了另一行或新建时，丢弃这次旧响应。
      if (detailRequestRef.current !== requestId) return;
      const source = (detail ?? row) as T;
      setEditing({ mode: "edit", row: source, values: toForm(source) });
    } catch (error) {
      if (detailRequestRef.current !== requestId) return;
      toast.error(error instanceof Error ? error.message : `读取「${itemLabel(row)}」详情失败，请重试`);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!editing) return;

    const error = validateForm(fields, editing.mode, editing.values);
    if (error) {
      setFormError(error);
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      const payload = toPayload(editing.values, editing.mode, editing.row);
      if (editing.mode === "create") {
        const created = await api.add(payload);
        if (created && afterCreate) await afterCreate(editing.values, created);
        toast.success("已创建");
      } else if (editing.row) {
        await api.modify({ id: editing.row.id, ...payload });
        toast.success("已保存");
      }
      setEditing(null);
      reload();
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "保存失败，请稍后重试；持续失败请联系管理员";
      setFormError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const doRemove = async (row: T) => {
    await api.remove(row.id);
    // 删除成功后同步清掉该行的勾选，避免「已选 N 条」把不存在的记录继续算进去。
    setSelectedKeys((keys) => keys.filter((key) => key !== row.id));
    selectedRowsRef.current.delete(row.id);
    toast.success("已删除");
    if (rows.length === 1 && page > 1) setPage(page - 1);
    reload();
  };

  const remove = async (row: T) => {
    // 删除统一走同一个弹窗：树形实体先查服务端预检，展示真实子孙数量与名单；
    // 非树形实体直接确认。两条路径都要输入审核口令，由 confirmRemove 统一校验。
    setAuditPassword("");
    setAuditError(null);
    if (sortable?.kind !== "tree") {
      setDeleteTarget({ row, loading: false });
      return;
    }

    const requestId = previewRequestRef.current + 1;
    previewRequestRef.current = requestId;
    setDeleteTarget({ row, loading: true });
    try {
      const preview = await api.deletePreview(row.id);
      if (previewRequestRef.current !== requestId) return;
      if (!preview) throw new Error("暂时无法确认这条记录能否删除，请稍后重试");
      setDeleteTarget({ row, preview, loading: false });
    } catch (error) {
      if (previewRequestRef.current !== requestId) return;
      setDeleteTarget({
        row,
        loading: false,
        error: error instanceof Error ? error.message : "删除预检失败，请重试或刷新列表",
      });
    }
  };

  /** 关闭删除弹窗时让在途预检失效，避免响应回来后又把弹窗重新打开。 */
  const closeDelete = () => {
    previewRequestRef.current += 1;
    if (!deleting) {
      setDeleteTarget(null);
      setAuditPassword("");
      setAuditError(null);
    }
  };

  /** 删除确认：先校验审核口令，通过后才真正调用删除接口。 */
  const confirmRemove = async () => {
    if (!deleteTarget || deleteTarget.loading || deleteTarget.error) return;
    if (deleteTarget.preview?.blocked) return;
    setDeleting(true);
    setAuditError(null);
    let verified = false;
    try {
      const result = await verifyAuditPassword(auditPassword);
      verified = true;
      // 服务端决定实际比对了哪种口令，这里只用于提示，不参与判定
      if (result?.pswdKind === "login") {
        toast.info("当前账号未设置审核口令，已按登录口令校验通过");
      }
      await doRemove(deleteTarget.row);
      setDeleteTarget(null);
      setAuditPassword("");
    } catch (error) {
      if (!verified) {
        // 口令错误留在弹窗里，让用户直接改口令重试，不关闭预检结果。
        setAuditError(error instanceof Error ? error.message : "审核口令校验失败");
      } else {
        toast.error(
          error instanceof Error
            ? error.message
            : `删除「${itemLabel(deleteTarget.row)}」失败，服务端未返回具体原因`,
        );
      }
    } finally {
      setDeleting(false);
    }
  };

  /**
   * 关键字提交：由共用 `SearchInput` 在「输入停顿 350ms / 回车 / 清除」时调用——
   * 输入即查，不需要按回车。入参是搜索框给出的最新值，优先于尚未更新的 state。
   */
  const applyKeywordNow = (value?: string) => {
    // 多关键字口径统一：规范化空白 / 引号短语后再落查询参数（原始输入框文本保持用户输入不动，
    // 避免输入过程改写光标；真正提交给后端的是规范化后的串，与后端 robotech::keyword 解析一致）。
    setAppliedKeyword(formatKeywordQuery(value ?? keyword));
    setPage(1);
  };

  /** 清空关键字并立即重置查询（Esc / 重置按钮）。 */
  const clearKeyword = () => {
    setKeyword("");
    setAppliedKeyword("");
    setPage(1);
  };

  /** 切换分组栏；同时回到第一页并丢弃未提交的排序预览。 */
  const selectScope = (value: string | null) => {
    setScopeSelected(value);
    setSortPreview({});
    setPage(1);
  };

  /** 重置全部非关键字筛选（含表头列筛选）。 */
  const clearFilters = () => {
    setFilterValues({});
    setColumnFilters({});
    setPage(1);
  };

  /** 更新单个筛选；空值从状态里删除，避免把 `""` / 空日期当成激活条件。 */
  const updateFilter = (name: string, value: CrudFilterValue) => {
    const dateDef = filters?.find((def) => def.name === name && def.type === "date-range");
    if (dateDef?.type === "date-range" && value && typeof value === "object") {
      if (!isValidDateRange(value, datePrecisionOf(dateDef))) {
        toast.error("时间范围不完整或开始时间晚于结束时间，请检查后再查询");
        return;
      }
    }
    setFilterValues((current) => {
      const next = { ...current };
      const emptyRange =
        typeof value === "object" && value !== null && !(value as CrudDateRange).start && !(value as CrudDateRange).end;
      if (value === undefined || value === "" || emptyRange) delete next[name];
      else next[name] = value;
      return next;
    });
    // 与筛选状态同批更新页码，避免先用旧 page + 新条件发一次请求。
    setPage(1);
  };

  /**
   * 更新一列的表头筛选。空白值、两端皆空的区间直接从状态里删除，
   * 否则「清空输入框」会被当成一个激活条件，重置按钮与排序禁用会一直亮着。
   */
  const updateColumnFilter = (key: string, value: ColumnFilterValue | undefined) => {
    setColumnFilters((current) => {
      const next = { ...current };
      if (value === undefined || !isColumnFilterActive(value)) delete next[key];
      else next[key] = value;
      return next;
    });
    setPage(1);
  };

  /** 更新表单字段，并处理 resetOn 声明的依赖字段联动清空。 */
  const setFieldValue = (name: string, value: FormValues[string]) => {
    setEditing((current) =>
      current ? { ...current, values: applyFieldChange(fields, current.values, name, value) } : current,
    );
  };

  const visibleFields = editing ? visibleFieldsOf(fields, editing.mode) : [];
  // 弹窗标题统一由页面标题推导；createLabel 是按钮文案，两者拼在一起会变成
  // 「新建菜单菜单」这种重复，之前就是这样。
  const entityLabel = title.replace(/管理$/, "");

  // 命令面板（⌘K）里可直接「新建」：动作只在当前 CrudPage 挂载期间有效；
  // 不能新建（只读权限）时传空数组，面板里不会出现点了没反应的入口。
  usePaletteActions(
    `crud:${prefix}`,
    canCreate
      ? [
          {
            id: "create",
            // 默认按钮文案只有「新建」两个字，进面板要带上实体名才看得懂；页面自定义的
            // 「新建人员 / 新增任职」本身已完整，不再拼实体名免得重复。
            label: createLabel === "新建" ? `新建${entityLabel}` : createLabel,
            hint: entityLabel,
            icon: Plus,
            keywords: `new create 新建 添加 ${title}`,
            run: () => openCreate(),
          },
        ]
      : [],
  );

  /** 单元格内容仍由页面声明决定（自定义 render / 开关 / 通用文本），母版只管表格骨架。 */
  const renderCell = (column: CrudColumn<T>, row: T) => {
    const text = (row as Record<string, unknown>)[column.key];
    if (column.toggle) {
      return (
        <Switch
          checked={Boolean(text)}
          disabled={togglingId === row.id}
          label={Boolean(text) ? column.toggle.labels?.on ?? "启用" : column.toggle.labels?.off ?? "停用"}
          ariaLabel={`${column.label}：${itemLabel(row)}`}
          onChange={(next) => void toggleStatus(row, column, next)}
        />
      );
    }
    if (column.render) return column.render(row);
    return (
      <span
        className={cn(
          column.truncate && "block truncate",
          column.truncate && (column.truncateClassName ?? "max-w-[320px]"),
        )}
        title={column.truncate && text !== null && text !== undefined ? String(text) : undefined}
      >
        <CellValue value={text} type={column.type} booleanLabels={column.booleanLabels} />
      </span>
    );
  };

  /** 业务列 → SpecColumn：固定、宽度、对齐、排序、列筛选与单元格渲染一次映射完。 */
  const toSpecColumn = (column: CrudColumn<T>, fixed?: "left" | "right"): SpecColumn<T> => ({
    key: column.key,
    dataIndex: column.sortKey ?? column.key,
    title: column.label,
    hideable: fixed !== "right",
    fixed,
    // 列类型与开关标记必须透传给 SpecTable：列筛选靠 `type` 决定控件
    // （时间列走日期区间、数字列走范围、布尔列走三态），靠 `toggle` 把没写 type 的
    // 开关列认成布尔列。漏传会让这些列全退化成「包含」文本框。
    type: column.type,
    toggle: column.toggle,
    align: column.align ?? (column.type === "number" ? "right" : undefined),
    className: column.className,
    width: column.width,
    minWidth: column.minWidth,
    fitWidth: column.fitWidth,
    ellipsis: column.truncate,
    sortFields: column.sortFields,
    sortable: headerSortEnabled && column.sortable !== false,
    filter: (() => {
      // 开关列（启用 / 显示 / 锁定）本身就是最常用的筛选维度，页面没写也要给：
      // 两态布尔，口径固定等值，不提供「为空 / 不为空」；文案优先用开关列的业务词
      // （启用 / 停用、显示 / 隐藏），不能落回「是 / 否」。
      if (column.toggle) {
        const declared = column.filter && column.filter !== true ? column.filter : {};
        return {
          ...declared,
          booleanLabels: declared.booleanLabels ?? {
            on: column.toggle.labels?.on ?? "启用",
            off: column.toggle.labels?.off ?? "停用",
          },
          required: true,
        };
      }
      if (!column.filter) return undefined;
      const declared = column.filter === true ? {} : column.filter;
      // 组合列（一列多字段）：子字段各自按表单必填推断「能不能筛空值」，未显式写 required 才推断。
      if (declared.fields) {
        return {
          ...declared,
          fields: declared.fields.map((sub) => ({
            ...sub,
            required: sub.required ?? requiredFilterFields.has(toSnakeCase(sub.field)),
          })),
        };
      }
      return {
        ...declared,
        // 表单必填即落库非空：这类列不给「为空 / 不为空」，与列筛选口径一致。
        required: Boolean(declared.required) || requiredFilterFields.has(column.key),
      };
    })(),
    render: (_value, row) => renderCell(column, row),
  });

  const specColumns: SpecColumn<T>[] = [
    ...regularColumns.map((column, index) => toSpecColumn(column, index === 0 ? "left" : undefined)),
    ...toggleColumns.map((column) => toSpecColumn(column, "right")),
  ];
  if (showActions) {
    specColumns.push({
      key: "__actions",
      title: "操作",
      fixed: "right",
      align: "right",
      sortable: false,
      hideable: false,
      render: (_value, row) => (
        <div className="flex items-center justify-end gap-1.5">
          {rowActions?.(row, {
            reload,
            openCreate,
            setFilter: updateFilter,
            setScope: selectScope,
            remove,
            canCreate,
          })}
          {canEdit && (
            <button
              type="button"
              onClick={() => void openEdit(row)}
              aria-label={`编辑「${itemLabel(row)}」`}
              title={`编辑「${itemLabel(row)}」`}
              className="inline-flex size-7 items-center justify-center rounded-md border border-transparent text-muted transition-colors hover:bg-sunken hover:text-ink"
            >
              <SquarePen size={14} />
            </button>
          )}
          {canDelete && (
            <button
              type="button"
              onClick={() => void remove(row)}
              aria-label={`删除「${itemLabel(row)}」`}
              title={`删除「${itemLabel(row)}」`}
              className="inline-flex size-7 items-center justify-center rounded-md border border-transparent text-danger transition-colors hover:bg-danger-soft"
            >
              <Trash2 size={14} />
            </button>
          )}
          {/* 「更多」固定在操作列最末，位置不随页面自定义操作数量漂移。 */}
          {rowMore?.(row, {
            reload,
            openCreate,
            setFilter: updateFilter,
            setScope: selectScope,
            remove,
            canCreate,
          })}
        </div>
      ),
    });
  }

  // 左右结构的隔离栏：分组栏与详情栏各自记住宽度，双击手柄回到默认值。
  const scopePane = usePaneSize({ storageKey: `${prefix}-scope-width`, initial: 224, min: 160, max: 420 });
  const sidePane = usePaneSize({ storageKey: `${prefix}-side-width`, initial: 224, min: 160, max: 420 });
  const splitLayout = showScope || Boolean(sidePanel);

  /**
   * 条件栏 + 表格工具栏：合成一个节点交给 SpecTable 的 `toolbarLeft` 渲染。
   * 以前这里是独立的一行，表格工具又在下边一行，等于同一件事占了两行高度。
   * 现在左边条件（可横向滚动）与右边工具（常驻）在同一条 flex 行里。
   */
  const filterToolbar = (
    <>
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <div className="flex min-w-0 flex-initial items-center gap-2 overflow-x-auto">
        <SearchInput
          value={keyword}
          onChange={setKeyword}
          onEnter={applyKeywordNow}
          onEscape={clearKeyword}
          placeholder={keywordPlaceholder(filters, searchPlaceholder)}
          ariaLabel="按关键字搜索"
          className="w-[240px] shrink-0"
        />

        {/* 扩展筛选器：select / boolean / date-range / entity 均由 schema 驱动。
            同一字段已在表头列筛选声明的，这里不再重复渲染——条件只留一个入口。 */}
        {barFilters.map((def) => (
            <FilterControl
              key={def.name}
              def={def}
              value={filterValues[def.name]}
              prefix={prefix}
              onChange={(value) => updateFilter(def.name, value)}
            />
        ))}

        {filterBarExtra}

        {/* 列筛选的条件标签：列被列设置隐藏后，表头入口没了，这里仍能看见并在一步内清掉。 */}
        {columnFilterChips.map((chip) => (
          <button
            key={chip.key}
            type="button"
            onClick={() => updateColumnFilter(chip.key, undefined)}
            title={`清除筛选：${chip.label}`}
            aria-label={`清除筛选：${chip.label}`}
            className="inline-flex max-w-[220px] shrink-0 items-center gap-1 rounded-full border border-accent/30 bg-accent-soft px-2 py-0.5 text-[11px] text-accent-strong transition-colors hover:border-accent/50"
          >
            <span className="truncate">{chip.label}</span>
            <X size={10} className="shrink-0 opacity-60" />
          </button>
        ))}

        {/* 排序条件标签：紧跟列筛选标签、在重置按钮之前；按点击顺序展示多字段排序，
            每枚胶囊的 X 只移除自己这一列，不影响其它排序与筛选。 */}
        {columnSorts.map((sort) => {
          const label = columns.find((column) => column.key === sort.key)?.label ?? sort.key;
          return (
            <button
              key={`sort-${sort.key}`}
              type="button"
              onClick={() => {
                setColumnSorts((prev) => removeColumnSort(prev, sort.key));
                setPage(1);
              }}
              title={`清除排序：${label}`}
              aria-label={`清除排序：${label}`}
              className="inline-flex max-w-[220px] shrink-0 items-center gap-1 rounded-full border border-accent/30 bg-accent-soft px-2 py-0.5 text-[11px] text-accent-strong transition-colors hover:border-accent/50"
            >
              {sort.direction === "asc" ? <ArrowUp size={10} className="shrink-0" /> : <ArrowDown size={10} className="shrink-0" />}
              <span className="truncate">
                {label} {sort.direction === "asc" ? "升序" : "降序"}
              </span>
              <X size={10} className="shrink-0 opacity-60" />
            </button>
          );
        })}

        </div>

        {/* 条件区按内容自适应宽度（flex: 0 1 auto）：条件少时重置紧跟最后一项左侧，
            条件超出可用宽度时条件区收缩并横向滚动，重置仍保持在可视区内。
            点击一并清空关键字、筛选行、列筛选、统计桶和列排序。 */}
        <ResetFiltersButton
          disabled={!canResetFilters}
          onReset={() => {
            clearKeyword();
            clearFilters();
            setColumnSorts([]);
            setPage(1);
            onResetFilters?.();
          }}
        />
      </div>

      <div className="flex shrink-0 items-center gap-2.5 border-l border-line/70 pl-3">
        {/* 树表展开/收缩属于表格视图操作，固定在右侧工具栏的左部。 */}
        {isTreeTable && allTreeKeys.length > 0 && (
          <TreeExpandControls
            allExpanded={allTreeOpen}
            allCollapsed={allTreeClosed}
            onExpandAll={expandAllTree}
            onCollapseAll={collapseAllTree}
          />
        )}
      </div>
    </>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {showHeader && (
        <PageHeader
          title={title}
          subtitle={subtitle}
          actions={
            <>
              {toolbarExtra}
              {canCreate && (
                <Button variant="primary" onClick={() => openCreate()}>
                  <Plus size={15} /> {createLabel}
                </Button>
              )}
            </>
          }
        />
      )}

      {statCards}

      {tabs && tabs.options.length > 0 && (
        <TabBar
          ariaLabel={tabs.ariaLabel}
          className="mb-4"
          items={[
            { key: ALL_TAB, label: "全部" },
            ...tabs.options.map((option) => ({ key: option.value, label: option.label })),
          ]}
          value={tabs.selected ?? ALL_TAB}
          onChange={(value) => tabs.onSelect(value === ALL_TAB ? null : value)}
        />
      )}

      <div
        ref={layoutRef}
        className={cn("flex min-h-0 min-w-0 flex-1 flex-col gap-4", splitLayout && "lg:flex-row lg:gap-0")}
        style={splitLayout ? ({ "--scope-w": `${scopePane.size}px`, "--side-w": `${sidePane.size}px` } as CSSProperties) : undefined}
      >
        {showScope && scope && (
          <>
            <ScopePanel
              scope={scope}
              selected={effectiveScope}
              onSelect={selectScope}
              className="lg:w-[var(--scope-w)] lg:shrink-0"
            />
            <ResizeHandle
              className="lg:mx-2"
              label="调整分组栏宽度"
              onResize={(delta) => scopePane.setSize((current) => current + delta)}
              onReset={scopePane.reset}
            />
          </>
        )}
        {sidePanel && (
          <>
            <div className="flex min-h-0 h-full flex-col lg:w-[var(--side-w)] lg:shrink-0">{sidePanel}</div>
            <ResizeHandle
              className="lg:mx-2"
              label="调整详情栏宽度"
              onResize={(delta) => sidePane.setSize((current) => current + delta)}
              onReset={sidePane.reset}
            />
          </>
        )}
        <section
          aria-label={`${title}表格`}
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border border-line bg-surface",
            "rounded-[14px] shadow-panel",
          )}
        >
          {/* 条件栏与表格工具栏合并成同一行，内容见下方 filterToolbar（交给 SpecTable 渲染） */}

          <SpecTable<T>
            pageKey={`${prefix}-${isTreeTable ? "tree" : "page"}`}
            toolbarLeft={filterToolbar}
            toolbarRight={toolbarRight}
            autoExport={!exportEndpoint}
            toolbarRow="panel"
            fill
            seq={!isTreeTable && !showSortColumn}
            minWidth={760}
            columns={specColumns}
            dataSource={visibleRows}
            rowKey="id"
            loading={query.isLoading}
            refreshing={refreshing || (query.isFetching && !query.isLoading)}
            rowDrag={showSortColumn ? { render: (row) => renderSortCell(row), width: isTreeTable ? 150 : 96 } : undefined}
            onReload={() => void refreshTable()}
            prefs={{
              hidden: tablePrefs.hidden,
              widths: tablePrefs.widths,
              order: tablePrefs.order,
              density: tablePrefs.density,
            }}
            onPrefsChange={(next) => {
              const merged: TablePrefs = {
                ...tablePrefs,
                hidden: next.hidden ?? tablePrefs.hidden,
                widths: next.widths ?? tablePrefs.widths,
                order: next.order ?? tablePrefs.order,
                density: next.density ?? tablePrefs.density,
              };
              setTablePrefs(merged);
              writeTablePrefs(tablePrefsKey, merged);
            }}
            onSavePrefs={saveColumnPrefs}
            onResetPrefs={resetColumnPrefs}
            sorts={columnSorts.map((sort) => {
              const fields = sortFieldsOf(sort.key);
              return fields.length > 1
                ? { field: fields[0], dir: sort.direction, fields }
                : { field: fields[0], dir: sort.direction };
            })}
            onSortsChange={(next) => {
              // SpecTable 的 field 是列的主排序字段（组合列取列内第一个字段），这里反查回列 key 保存。
              const toColumnKey = (field: string) =>
                columns.find((column) => sortFieldOf(column.key) === field || column.key === field)?.key ?? field;
              setColumnSorts(next.map((item) => ({ key: toColumnKey(item.field), direction: item.dir })));
              setPage(1);
            }}
            sortable={headerSortEnabled}
            pagination={
              isTreeTable
                ? false
                : {
                    current: page,
                    pageSize: size,
                    total,
                    showSizeChanger: true,
                    onChange: (nextPage, nextSize) => {
                      if (nextSize !== size) {
                        setSize(nextSize);
                        setPage(1);
                        return;
                      }
                      setPage(nextPage);
                    },
                  }
            }
            columnFilters={columnFilters}
            onColumnFiltersChange={setColumnFilters}
            loadColumnValues={loadColumnValues}
            showActiveFilterChips={false}
            rowSelection={rowSelection}
            selectedRows={selection ? selectedRows : undefined}
            rowClassName={(row) =>
              cn(
                "group transition-colors duration-150 hover:bg-row-hover",
                dragState?.id === row.id && "bg-sunken/70 opacity-70",
                onRowSelect && "cursor-pointer outline-none focus-visible:bg-accent-soft/60",
                selectedRowId === row.id && "bg-accent-soft/70 hover:bg-accent-soft",
              )
            }
            onRow={(row) => ({
              "aria-selected": onRowSelect ? selectedRowId === row.id : undefined,
              tabIndex: onRowSelect ? 0 : undefined,
              onClick: onRowSelect ? () => onRowSelect(row) : undefined,
              onKeyDown: onRowSelect
                ? (event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onRowSelect(row);
                    }
                  }
                : undefined,
            })}
            locale={{
              emptyText: forbidden ? (
                <EmptyState
                  icon={<ShieldAlert size={18} />}
                  title="没有查看权限"
                  description="当前账号没有查看这类数据的权限；如需查看，请联系管理员开通对应的权限点。"
                />
              ) : query.isError ? (
                <ErrorBlock title="列表加载失败" error={query.error} onRetry={() => void query.refetch()} />
              ) : (
                <EmptyState
                  title={canResetFilters || activeScopeLabel ? "没有匹配的记录" : "暂无数据"}
                  description={
                    hasActiveFilters
                      ? [
                          appliedKeyword ? `关键字「${appliedKeyword}」` : null,
                          hasActiveFilterValues(filters, filterValues) ? "当前筛选条件" : null,
                          activeScopeLabel ? `分组「${activeScopeLabel}」` : null,
                        ]
                          .filter(Boolean)
                          .join("与") + "下没有记录；可清空关键字、重置筛选或切换到「全部」。"
                      : activeScopeLabel
                        ? `分组「${activeScopeLabel}」下还没有记录；可以切到「全部」查看其它分组，或在这里直接新建。`
                        : emptyDescription ?? "这里还没有数据；新建或导入后，记录会显示在这里。"
                  }
                  action={
                    activeScopeLabel ? (
                      <Button variant="secondary" onClick={() => selectScope(null)}>
                        查看全部分组
                      </Button>
                    ) : undefined
                  }
                />
              ),
            }}
          />
        </section>
        {footerPanel && (
          <>
            <ResizeHandle
              direction="vertical"
              onResize={(delta) => {
                if (layoutHeight <= 0) return;
                setFooterRatio((current) => current - delta / layoutHeight);
              }}
              onReset={resetFooterRatio}
              label="调整详情面板高度"
            />
            <div
              className="flex min-h-0 shrink-0 flex-col overflow-hidden"
              style={{ flexBasis: `${effectiveFooterRatio * 100}%` }}
            >
              {footerPanel}
            </div>
          </>
        )}
      </div>

      <Modal
        open={Boolean(editing)}
        onClose={() => setEditing(null)}
        title={editing?.mode === "create" ? `新建${entityLabel}` : `编辑${entityLabel}`}
        description={
          editing?.mode === "edit" && editing.row
            ? `ID ${editing.row.id}；只提交表单里可见的字段。`
            : editing?.note ?? "带 * 的字段为必填项。"
        }
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditing(null)} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" onClick={submit} disabled={saving}>
              {saving ? "保存中…" : "保存"}
            </Button>
          </>
        }
      >
        <form onSubmit={submit} className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          {visibleFields.map((field, index) => {
            const inputId = `${formId}-${fieldKey(field, index)}`;
            const value = editing?.values[field.name];
            const options = resolveFieldOptions(field, editing?.values ?? {}, editing?.mode ?? "create");
            const current = String(value ?? "");
            // 停用主体不在下拉里出现，唯一例外是它正是这条记录已保存的值（见 selectableOptions）。
            const shownOptions = selectableOptions(options, current);
            // 已保存但已删除 / 不在当前候选里的值也必须留在下拉中，否则 Select 会静默丢值。
            const staleOption =
              current && !shownOptions.some((option) => option.value === current) ? current : null;
            // 规范：固定枚举 0–1 个不渲染控件，2–5 个用按钮组，≥6 仍用下拉。
            const useOptionButtons =
              field.type === "select" &&
              field.fixedOptions &&
              !staleOption &&
              shownOptions.length >= 2 &&
              shownOptions.length <= 5;
            const staticOption =
              field.type === "select" && field.fixedOptions && !staleOption && shownOptions.length <= 1;
            return (
              <div key={fieldKey(field, index)} className={field.span === 2 || field.type === "textarea" ? "sm:col-span-2" : ""}>
                <Field
                  label={field.label}
                  htmlFor={field.render || field.type === "switch" || useOptionButtons || staticOption ? undefined : inputId}
                  required={field.required}
                  hint={field.hint}
                >
                  {field.render ? (
                    field.render(
                      current,
                      (next) => setFieldValue(field.name, next),
                      editing?.values ?? {},
                      editing?.mode ?? "create",
                    )
                  ) : field.type === "switch" ? (
                    <div className="flex h-9 items-center">
                      <Switch
                        checked={Boolean(value)}
                        disabled={field.disabled}
                        onChange={(checked) => setFieldValue(field.name, checked)}
                        label={Boolean(value) ? "启用" : "停用"}
                      />
                    </div>
                  ) : staticOption ? (
                    <div className="flex h-9 items-center text-[13px] text-ink-soft">
                      {options[0]?.label ?? "无"}
                    </div>
                  ) : useOptionButtons ? (
                    <OptionButtons
                      ariaLabel={field.label}
                      value={current}
                      onChange={(next) => setFieldValue(field.name, next)}
                      disabled={field.disabled}
                      options={shownOptions}
                    />
                  ) : field.type === "select" ? (
                    <Select
                      id={inputId}
                      value={current}
                      onChange={(event) => setFieldValue(field.name, event.target.value)}
                      required={field.required}
                      disabled={field.disabled}
                    >
                      <option value="">请选择</option>
                      {staleOption && (
                        <option value={staleOption}>{staleOption}（当前值，已不在可选列表）</option>
                      )}
                      {shownOptions.map((option) => (
                        <option key={option.value} value={option.value}>
                          {optionLabel(option)}
                        </option>
                      ))}
                    </Select>
                  ) : field.type === "textarea" ? (
                    <Textarea
                      id={inputId}
                      value={current}
                      placeholder={field.placeholder}
                      disabled={field.disabled}
                      onChange={(event) => setFieldValue(field.name, event.target.value)}
                    />
                  ) : field.type === "password" ? (
                    <PasswordInput
                      id={inputId}
                      value={current}
                      placeholder={field.placeholder}
                      required={field.required}
                      disabled={field.disabled}
                      autoComplete="new-password"
                      onChange={(event) => setFieldValue(field.name, event.target.value)}
                    />
                  ) : (
                    <Input
                      id={inputId}
                      type={field.type === "number" ? "number" : "text"}
                      value={current}
                      placeholder={field.placeholder}
                      required={field.required}
                      disabled={field.disabled}
                      autoComplete="off"
                      onChange={(event) => setFieldValue(field.name, event.target.value)}
                    />
                  )}
                </Field>
              </div>
            );
          })}
          {formError && (
            <div role="alert" className="sm:col-span-2 rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-[12.5px] text-danger">
              {formError}
            </div>
          )}
          <button type="submit" className="hidden" />
        </form>
      </Modal>

      <Modal
        open={Boolean(deleteTarget)}
        onClose={closeDelete}
        title={`删除${entityLabel}`}
        description={
          deleteTarget
            ? `确定删除「${itemLabel(deleteTarget.row)}」？此操作不可撤销。`
            : undefined
        }
        footer={
          <>
            <Button variant="ghost" onClick={closeDelete} disabled={deleting}>
              取消
            </Button>
            <Button
              variant="danger"
              onClick={confirmRemove}
              disabled={
                deleting ||
                !auditPassword.trim() ||
                Boolean(deleteTarget?.loading) ||
                Boolean(deleteTarget?.error) ||
                Boolean(deleteTarget?.preview?.blocked)
              }
            >
              {deleting ? "删除中…" : "删除"}
            </Button>
          </>
        }
      >
        {deleteTarget?.loading && (
          <div className="rounded-lg border border-line bg-sunken px-3 py-2 text-[12.5px] text-muted">
            正在检查子节点…
          </div>
        )}
        {deleteTarget?.error && (
          <div className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-[12.5px] text-danger">
            删除预检失败：{deleteTarget.error}
          </div>
        )}
        {deleteTarget && !deleteTarget.loading && !deleteTarget.error && deleteTarget.preview && (
          <div className="space-y-2.5">
            {deleteTarget.preview.blocked ? (
              <div className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-[12.5px] leading-relaxed text-danger">
                无法删除：{deleteTarget.preview.blockReason}
              </div>
            ) : deleteTarget.preview.count > 0 ? (
              <>
                <div className="rounded-lg border border-line bg-sunken px-3 py-2 text-[12.5px] text-ink">
                  将同时删除 {deleteTarget.preview.count} 个子节点，它们也会一并移除。
                </div>
                <div className="max-h-40 overflow-auto rounded-lg border border-line px-3 py-2 text-[12.5px] leading-relaxed text-muted">
                  {deleteTarget.preview.items.map((item) => item.name).join("、")}
                </div>
              </>
            ) : (
              <div className="rounded-lg border border-line bg-sunken px-3 py-2 text-[12.5px] text-muted">
                该节点没有子节点，删除后同父节点下的后续兄弟会自动前移。
              </div>
            )}
          </div>
        )}
        {deleteTarget && !deleteTarget.loading && !deleteTarget.error && (
          <div className={deleteTarget.preview ? "mt-3.5" : ""}>
            {!deleteTarget.preview && (
              <div className="mb-3 rounded-lg border border-line bg-sunken px-3 py-2 text-[12.5px] text-muted">
                删除后该记录不可恢复。
              </div>
            )}
            <AuditPasswordField
              value={auditPassword}
              onChange={setAuditPassword}
              error={auditError ?? undefined}
              disabled={deleting || Boolean(deleteTarget.preview?.blocked)}
              autoFocus
            />
          </div>
        )}
      </Modal>
    </div>
  );
}
