/**
 * 全站统一的高密度列表表格（母版：adm，经 frontend-kit 分发到各应用）。
 * 保留序号、吸顶/固定列、三态排序、表头列筛选、列宽/列偏好、密度、全屏、分页、
 * 行选择与树形/详情展开；不再依赖 kit Table，也不要在各应用里各自维护一份。
 *
 * ## 列表一律服务端分页
 *
 * 业务列表的分页、排序、关键字（`_keyword`）、列筛选（`字段-op`）全部交给后端
 * `search/page` 计算：`dataSource` 只放**当前页**，`pagination.total` 只放后端返回的
 * `total`。页面不要 `list()` 拉全量再 `filter` / `sort` / `slice` —— 数据一多就是
 * 请求慢、内存涨、翻页数据不全三件事一起发生，而且筛选口径会与后端不一致。
 *
 * 例外只有一种：**没有分页器的全量快照**（仪表盘统计、下拉候选、字号/字典这类
 * 天然小表）。那种视图可以本地筛，但要说清它是快照而不是列表；选择器
 * （`picker/ManagedPicker`）属于候选集合，不在列表口径内。
 *
 * ## 列表页布局规范（各端一致，不要在页面里另立一套）
 *
 * 1. **固定列名行**：表头吸顶（`position: sticky; top: 0`），纵向滚动时列名行不跟着走。
 * 2. **自适应宽度**：`.spec-table{width:100%}`，容器比 `minWidth` 宽时按列宽比例撑满，
 *    不在右侧留一块空白；容器更窄时才出现横向滚动 + 固定列。
 * 3. **工具栏**：搜索/筛选条与表格工具同一行，条件靠左可横向滚动，工具靠右常驻。
 *    工具一律图标按钮 + `aria-label`；有多档取值的（密度三档）用「一个图标 + 下拉菜单」，
 *    不平铺成一排按钮，也不留原生 `<select>`。
 * 3b. **条件行末尾固定一颗「重置」**：图标用 `FilterX`（过滤 + 叉）并带文案，不能用回转箭头
 *    ——那和工具栏的刷新撞脸；无条件时置灰而不是消失，位置固定才不用找。
 * 4. **树表展开/收缩**放在右侧工具栏的**左部**，与列排序条件、列设置同一组。
 * 5. **列过滤优先**：能在表头列筛选里表达的条件，就不要再在搜索行重复给一个控件
 *    ——`CrudPage` 会自动跳过同名字段（见 `barFilters`）。
 * 6. **操作列**：主操作（`rowActions`，直接按钮）→ 编辑 → 删除 →「更多」
 *    （`rowMore`，`RowActionsMenu`）。「更多」永远是最后一颗，页面不得把它塞进
 *    `rowActions`。
 * 6b. **结构列按内容定宽**：操作列、启用/开关列、枚举（状态、类型、级别这类字典列）一律
 *    用离屏探针量出「刚好放下自己内容」的宽度，不再写死数字、也不再夹到网格区间——
 *    按钮多就宽、只有一个图标就窄，既不挤成两行也不白占一格。枚举列没声明
 *    `filter.options` 时，页面写 `fitWidth: true` 即可纳入。
 * 6c. **固定列是默认，不是可选项**：多选列永远在最左，其后依次是行拖拽、序号、展开列，
 *    全部左固定；序号后面那一列默认左固定；操作列与开关列默认右固定。页面只在需要额外
 *    固定列时才写 `fixed`，「忘了写」不会再让首列、操作列跟着横向滚动跑掉。
 * 7. **左右 / 上下结构**中间要有可拖动隔离栏，见 `ui/split-pane`：尺寸持久化、
 *    双击复位、聚焦后方向键微调。
 */
import {
  Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { AlignJustify, Check, ChevronDown, ChevronRight, Columns3, List, Maximize2, Minimize2, RefreshCw, Rows3 } from "lucide-react";
import { Button, EmptyState, LoadingBlock } from "@/components/ui/primitives";
import { overlayPortalTarget, useToastOptional } from "@/components/ui/overlay";
import { ExportMenu } from "@/components/crud/export-menu";
import { ImportMenu } from "@/components/crud/import-menu";
import type { ListImportConfig } from "@/lib/list-import";
import { listMetaForRows, listQuerySignature } from "@/lib/list-meta";
import {
  MAX_LIST_EXPORT_ROWS,
  exportCellText,
  exportFileTitle,
  exportMatrixViaAdm,
  exportRawText,
  fetchAllListRows,
  type AutoExportColumn,
  type AutoExportFormat,
} from "@/lib/list-export";
import type { ColumnType, TablePaginationConfig, TableProps, TableRowSelection } from "./table-types";
import {
  activeColumnFilters, buildColumnFilterParams, filterRowsByColumnFilters,
} from "./crud/column-filter";
import type {
  ColumnFilterType,
  ColumnFilterValues,
  ColumnFilterableColumn,
  ColumnValuesLoader,
  CrudColumnFilterTree,
  CrudColumnSubFilter,
  ResolvedColumnSubFilter,
} from "./crud/column-filter";
import { ColumnFilterTrigger } from "./crud/column-filter-panel";
import { normalizeSortFields } from "./crud/column-sort";
import type { PageQuery } from "@/lib/api-types";
import { cn } from "@/lib/utils";
import "@/styles/spec-table.css";

/**
 * 序号列宽：表头「序号」11.5px 约 23px，加 `.spec-seq-cell` 左右各 6px 内边距正好 35px；
 * 三位数（每页 ≤100 行）tabular-nums 约 22px，40 留 5px 余量。再窄表头就会被截。
 */
const SEQ_WIDTH = 40;
/**
 * 多选列与序号列合并成一格时的宽度：复选框 14 + 间距 4 + 三位数 22 + 左右各 6 内边距 = 52，
 * 取 56 留 4px（表头是全选 + 「序号」，约 55）。比原来拆成 32 + 40 = 72 省 16px。
 */
const LEAD_CELL_WIDTH = 56;
/** 多选列：只给复选框留必要宽度，表头与数据行都紧贴内容居中（见 .spec-select-cell）。 */
const SELECT_WIDTH = 32;
const EXPAND_WIDTH = 34;
const ROW_DRAG_WIDTH = 44;
/** 结构列（操作、开关、枚举）按内容定宽：实测值加 2px 亚像素容错，窄列不低于 44。 */
const FIT_EXTRA_PX = 2;
const FIT_MIN_WIDTH = 44;
/** 结构列实测宽度的上限：操作列按钮较多时放宽一点，但没有无限宽的说法。 */
const FIT_MAX_WIDTH = 320;
export const MIN_WIDTH = 72;
export const MAX_WIDTH = 720;

export type Density = "small" | "middle" | "default";
/** 表格密度三档：图标 + 文案同源，工具栏与提示语不会各说一套。 */
const DENSITY_ITEMS: Array<{ value: Density; label: string; icon: typeof List }> = [
  { value: "small", label: "紧凑", icon: List },
  { value: "middle", label: "中等", icon: AlignJustify },
  { value: "default", label: "宽松", icon: Rows3 },
];
/** 列偏好：隐藏列、列宽、密度三件套，本地与服务端两种存法共用一份结构。 */
export interface SpecPrefs {
  hidden?: string[];
  widths?: Record<string, number>;
  density?: Density;
  /** 业务列展示顺序（列 key）；未出现的列按声明顺序排在后面。 */
  order?: string[];
}
/**
 * 表头排序项。
 *
 * - 单字段列：`{ field, dir }`；
 * - 组合列（一列多字段）：`field` 是列内第一个字段（状态标识，排序标签/激活态都按它匹配），
 *   `fields` 是按列内展示顺序排列的完整字段组，升降序时整组同向生效
 *   （下发 `_orderBy=字段1:asc,字段2:asc`），不支持拆开单个子字段独立升降。
 */
export type SpecSort = { field: string; dir: "asc" | "desc"; fields?: string[] };
export type SpecTool = "refresh" | "columns" | "density" | "fullscreen";

/**
 * 列筛选声明：与 adm 的 `CrudColumnFilter` 同一套语义，只是挂在 SpecTable 的列上。
 *
 * 取值、运算符、空值口径、必填判定全部复用 `crud/column-filter.ts`，
 * 这里只补齐「SpecTable 的列长什么样」这一层映射（dataIndex → 后端字段名）。
 */
export interface SpecColumnFilter {
  /** 后端字段名，缺省按 `sortFields[dataIndex]` → dataIndex 转 snake_case。 */
  field?: string;
  /** 控件与运算符按此类型推断；枚举列有 `options` 时按枚举处理。 */
  type?: ColumnFilterType;
  /** 枚举列的静态选项。 */
  options?: { value: string; label: string }[];
  /** 枚举列的异步选项。 */
  loadOptions?: () => Promise<{ value: string; label: string }[]>;
  /**
   * 开启「数据库值筛选」：列筛选面板从服务端取该列去重值供勾选。
   * 需要页面同时给 SpecTable 传 `loadColumnValues`，否则自动退回原控件。
   */
  dbValues?: boolean | { limit?: number; withCount?: boolean };
  precision?: "date" | "datetime";
  placeholder?: string;
  /** 必填列（含开关列）不提供「为空 / 不为空」。 */
  required?: boolean;
  emptyOp?: "blank" | "null";
  ignoreCase?: boolean;
  exact?: boolean;
  /** 布尔列两个取值的中文文案（开关列用「启用 / 停用」），缺省「是 / 否」。 */
  booleanLabels?: { on: string; off: string };
  /**
   * 一列展示多个后端字段时的子条件（如「名称 / 事件编码」同时筛 `name` 与 `event_code`）。
   * 每个子项必须显式写 `field` 与 `label`，顺序必须与列标题、单元格展示顺序一致；
   * 子项之间 AND，未填写的子项不下发。组合列的排序字段默认也按此顺序派生。
   */
  fields?: CrudColumnSubFilter[];
  /**
   * 树形筛选：与 `type: "tree"` 搭配（写了它也可省略 type）。树数据与值→参数映射由页面给，
   * 面板渲染带搜索的层级单选树；值用 `{ kind: "tree", value }` 保存。
   */
  tree?: CrudColumnFilterTree;
}

export type SpecColumn<T> = ColumnType<T> & {
  sortable?: boolean;
  /**
   * 组合列（一列多字段）的排序字段，按列内展示顺序排列，整组同向升降。
   * 缺省从 `filter.fields` 的字段顺序派生；单字段列不用写。
   */
  sortFields?: string[];
  /** `true` 表示按列类型推断；对象形式覆盖字段名、选项与空值口径。 */
  filter?: boolean | SpecColumnFilter;
  /**
   * 该列宽度按内容实测（规范 6b）。状态、类型、级别这类枚举列若没在 `filter` 里写
   * `options`，用这个标记把它们也纳入「刚好展开内容」；操作列、开关列自动纳入。
   */
  fitWidth?: boolean;
};

/** 把声明了 `filter` 的列映射成列筛选所需的形状，供表格渲染与页面拼参数共用。 */
export function specFilterableColumns<T>(
  columns: SpecColumn<T>[],
  sortFields?: Record<string, string>,
): { key: string; column: ColumnFilterableColumn }[] {
  const result: { key: string; column: ColumnFilterableColumn }[] = [];
  columns.forEach((column, index) => {
    if (!column.filter) return;
    const key = columnKey(column, index);
    const def = column.filter === true ? {} : column.filter;
    const dataIndex = column.dataIndex;
    const sortKey = dataIndex == null
      ? undefined
      : sortFields?.[String(dataIndex)] ?? toSnake(String(dataIndex));
    result.push({
      key,
      column: {
        key,
        label: typeof column.title === "string" ? column.title : key,
        // 列自己的 `type` 要透传：开关列（`toggle`）通常不写 `type`，靠 `toggle` 判定布尔，
        // 这里若一律兜底成 "text"，「启用」这类列就退化成文本框，等于没有开关列筛选。
        type: def.type ?? (column.type as ColumnFilterType | undefined),
        toggle: column.toggle,
        sortKey,
        filter: column.filter,
      },
    });
  });
  return result;
}

/** 列筛选 → `search/page` 参数（`字段-op` / `字段-0…`），页面在自己的查询里展开即可。 */
export function specColumnFilterParams<T>(
  columns: SpecColumn<T>[],
  values: ColumnFilterValues,
  sortFields?: Record<string, string>,
): PageQuery {
  return buildColumnFilterParams(
    specFilterableColumns(columns, sortFields).map((item) => item.column),
    values,
  );
}

export interface SpecTableProps<T> extends Omit<TableProps<T>, "columns" | "pagination"> {
  pageKey: string;
  columns: SpecColumn<T>[];
  sortable?: boolean;
  seq?: boolean;
  /**
   * 列偏好受控：传了就完全以外部值为准（例如 adm 存服务端的用户列偏好），
   * 不再读写 localStorage；不传则沿用本地偏好。
   */
  prefs?: SpecPrefs;
  onPrefsChange?: (next: SpecPrefs) => void;
  /** 列设置面板里的「保存为我的默认」；不传则隐藏该按钮。 */
  onSavePrefs?: () => void;
  /** 恢复默认列；不传则只清本地偏好。 */
  onResetPrefs?: () => void;
  /**
   * 行拖拽排序：开启后左侧出现排序列，把行拖到另一行上回调 `onReorder(源下标, 目标下标)`。
   * 排序落库与树形重排规则由调用方决定，母版只负责手势与列样式。
   */
  rowDrag?: {
    /** 排序单元格内容由调用方渲染：序号口径、树形展开、上移下移都在业务侧，母版只给列与固定样式。 */
    render: (record: T, index: number) => ReactNode;
    /** 不传就只展示排序列（拖拽手势由 render 里的手柄自己实现）。 */
    onReorder?: (from: number, to: number) => void;
    label?: string;
    /**
     * 排序列宽度，默认 44（只有一枚拖拽手柄）。
     * 单元格里还要放序号与上移/下移时按内容定宽（规范 §1：排序列 112、树形表 150），
     * 44 装不下就会横向挤压、把业务列挤成一条缝。
     */
    width?: number;
  };
  fill?: boolean;
  onReload?: () => void;
  /** 刷新中：图标转圈并禁用，避免重复点击（规范 4）。 */
  refreshing?: boolean;
  toolbarLeft?: ReactNode;
  /** 工具栏右角、在常驻工具四件套之前插入的业务操作（如导出、批量操作条）。 */
  toolbarRight?: ReactNode;
  /**
   * 表格左下角、与总数同一区的业务统计（状态 / 类别 / 人 / 车等计数）。
   * 规范 4.2：业务计数不散落工具栏右侧、卡片标题旁或表格下方说明行，统一放此槽；
   * 不传则只显示母版自带的「共 N 条」。
   */
  footerStats?: ReactNode;
  /**
   * 工具行的形态：
   * - `inline`（默认）：表格内部的一条轻量行，给只放按钮的页面用；
   * - `panel`：作为列表面板的表头行（带分隔线与内边距），配合 `toolbarLeft` 把
   *   条件栏与工具合并成同一行，不要页面里再单独排一行。
   */
  toolbarRow?: "inline" | "panel";
  tools?: SpecTool[];
  sort?: SpecSort | null;
  onSortChange?: (next: SpecSort | null) => void;
  /** 多字段排序（按数组顺序作为优先级）；与旧 `sort` 二选一，传了它优先用多字段回调。 */
  sorts?: SpecSort[];
  onSortsChange?: (next: SpecSort[]) => void;
  sortFields?: Record<string, string>;
  minWidth?: number;
  pagination?: TablePaginationConfig;
  /** 当前列筛选值（按列 key 索引）。 */
  columnFilters?: ColumnFilterValues;
  /** 是否由 SpecTable 自己渲染表头下方的列筛选标签行；CrudPage 已在条件行内渲染标签，传 false 避免重复。 */
  showActiveFilterChips?: boolean;
  /**
   * 列筛选变化。传了才会出现表头漏斗；参数请用 `specColumnFilterParams(columns, values)` 拼，
   * 与表头显示的条件保持同一口径。
   */
  onColumnFiltersChange?: (next: ColumnFilterValues) => void;
  /**
   * 列筛选「数据库值筛选」的取数函数：列声明 `dbValues` 时面板用它按当前范围取该列去重值。
   * 由 `CrudPage` 注入（已绑定资源前缀与页面固定范围）；不传时 `dbValues` 自动忽略、退回原控件。
   */
  loadColumnValues?: ColumnValuesLoader;
  /**
   * 自动导出：默认开启。只要表格数据来自 kit HTTP 层的分页响应，且页面没有另行
   * 提供导出入口，就在工具栏提供「导出」，按同一筛选口径拉全量后经 adm/IEH 渲染。
   * 页面已有自己的导出（如 CrudPage 的 exportEndpoint）时传 false 避免重复按钮。
   */
  autoExport?: boolean;
  /**
   * 列表导入：传了就在工具栏「导出」右侧出现导入图标下拉（模板下载 / 导入数据…）。
   * 列声明对齐该列表的新增接口字段，导入时经 adm 代理走 IEH 逐行调用新增接口；
   * 只读 / 审计列表不传。
   */
  importConfig?: ListImportConfig | null;
  /**
   * 自动多选（未显式传 rowSelection）时，已选条数 > 0 时显示在「已选 N 条」汇总条里的
   * 批量操作（如批量修改 / 批量删除）。导出不在汇总条出现，统一并入工具条唯一「导出」菜单。
   */
  batchActions?: (context: SpecBatchContext<T>) => ReactNode;
  /**
   * 显式 rowSelection 模式（页面接管多选）下，把跨页已选行交给表格，工具条统一「导出」
   * 菜单的「已选 N 条」范围据此按当前可见列导出；不传则菜单只导出当前筛选结果。
   */
  selectedRows?: T[];
  /**
   * 自动多选：默认开启。带分页的数据表自动出现多选列；已选按 rowKey 跨页保留
   * （翻页 / 改排序都不清空，筛选口径变化才清空），选中有可执行动作（自动导出或
   * batchActions）时显示「已选 N 条」汇总条。页面显式传 rowSelection 时由页面接管，
   * 不再叠加自动多选。
   */
  autoSelect?: boolean;
}

/** 自动多选汇总条交给页面批量操作的上下文；失败重试可用 setKeys 只保留失败行。 */
export interface SpecBatchContext<T> {
  keys: string[];
  rows: T[];
  clear: () => void;
  setKeys: (keys: string[]) => void;
  reload: () => void;
}

function readJson<T>(key: string, fallback: T): T {
  try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) as T : fallback; } catch { return fallback; }
}
function writeJson(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 偏好失败不影响表格 */ }
}
function columnKey<T>(column: ColumnType<T>, index: number): string {
  if (column.key != null) return String(column.key);
  if (column.dataIndex != null) return Array.isArray(column.dataIndex) ? column.dataIndex.join(".") : String(column.dataIndex);
  return `col-${index}`;
}
export function toSnake(field: string): string {
  return field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}
/** 固定列之外至少保留的可滚动内容宽度；小窗口/高缩放时也不轻易整体关掉默认固定列。 */
const PIN_MIN_CONTENT_WIDTH = 48;
export function shouldCompactPins(leftWidth: number, rightWidth: number, availableWidth: number): boolean {
  return leftWidth + rightWidth + PIN_MIN_CONTENT_WIDTH > availableWidth;
}
/**
 * 放不下左右两组时的让位顺序（规范 6c）：
 * `none` 两组都钉；`right` 右固定组让位、**行身份（首列 + 序号）继续钉**；
 * `left` 左组太宽时反过来只保留右组（操作/开关）；`both` 连一组都放不下才整体放弃。
 *
 * 以前只有「全钉 / 全不钉」两档：操作列宽的页面（角色管理 授权/菜单/应用范围 + 编辑/删除
 * 五颗按钮）在 1152px 视口下 `222 + 397 + 48 > 606`，整张表的固定列一起失效，用户看到
 * 的就是「列跟着横向滚动跑掉」。行身份列绝对不能跟着跑，所以先让右组，再让左组。
 */
export type PinSides = "none" | "right" | "left" | "both";
export function pinnedSides(leftWidth: number, rightWidth: number, availableWidth: number): PinSides {
  if (!shouldCompactPins(leftWidth, rightWidth, availableWidth)) return "none";
  const fits = (width: number) => width + PIN_MIN_CONTENT_WIDTH <= availableWidth;
  if (fits(leftWidth)) return "right";
  if (fits(rightWidth)) return "left";
  return "both";
}

/**
 * 工具条下拉面板的定位（规范 4）：走 Portal 贴着触发按钮右对齐，
 * 靠近视口底部放不下时向上翻，面板永远盖在固定表头之上（`z-[58]`）。
 */
function dropdownStyle(trigger: HTMLElement | null, width: number, height: number): CSSProperties | undefined {
  if (!trigger || typeof window === "undefined") return undefined;
  const rect = trigger.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
  const roomBelow = window.innerHeight - rect.bottom - 14;
  const flip = roomBelow < height && rect.top - 14 > roomBelow;
  const top = Math.max(8, flip ? rect.top - 8 - height : rect.bottom + 6);
  return { left, top, width };
}
function valueAt<T>(record: T, dataIndex: ColumnType<T>["dataIndex"]): unknown {
  if (dataIndex == null) return undefined;
  const parts = Array.isArray(dataIndex) ? dataIndex : [dataIndex];
  let value: unknown = record;
  for (const part of parts) value = (value as Record<string | number, unknown>)?.[part as string | number];
  return value;
}
function keyOf<T>(record: T, rowKey: SpecTableProps<T>["rowKey"]): string {
  if (typeof rowKey === "function") return String(rowKey(record));
  return String((record as Record<string, unknown>)[String(rowKey ?? "id")]);
}

interface FlatRow<T> { record: T; depth: number; hasChildren: boolean; }

/**
 * 余量分配目标（规范 §2.2）：
 * 1. 优先补给未声明宽度且未被用户拖过的弹性内容列；
 * 2. 没有弹性列时，补给第一个未被用户拖过的内容列；
 * 3. 所有可吸收列都被用户拖过时返回 allSized，由表格按列宽之和定宽，绝不改回用户拖出的宽度。
 */
export function pickResidualTargets<
  T,
  V extends { key: string; width: number; pin?: "left" | "right"; column: SpecColumn<T> },
>(
  visible: V[],
  widths: Record<string, number>,
  isStruct: (column: SpecColumn<T>, key: string) => boolean,
): { targets: V[]; allSized: boolean } {
  const elastic = visible.filter((item) => item.pin !== "right"
    && !isStruct(item.column, item.key)
    && typeof item.column.width !== "number"
    && widths[item.key] === undefined);
  if (elastic.length > 0) return { targets: elastic, allSized: false };
  const content = visible.filter((item) =>
    !isStruct(item.column, item.key)
    && widths[item.key] === undefined);
  if (content.length > 0) return { targets: [content[0]], allSized: false };
  const fallback = visible.filter((item) => item.pin !== "right" && widths[item.key] === undefined).slice(0, 1);
  return { targets: fallback, allSized: fallback.length === 0 };
}

/**
 * 表头点击排序的纯状态机：未排序追加（升序）→ 同列切降序 → 再点移除。
 * 组合列传 `fields` 整组升降并保持主字段 `fields[0]` 作为状态标识；单字段列不写 `fields`。
 */
export function nextSpecSorts(activeSorts: readonly SpecSort[], fields: readonly string[]): SpecSort[] {
  const group = normalizeSortFields(fields) ?? [];
  const field = group[0];
  if (!field) return [...activeSorts];
  const make = (dir: "asc" | "desc"): SpecSort =>
    group.length > 1 ? { field, dir, fields: group } : { field, dir };
  const current = activeSorts.find((item) => item.field === field);
  if (!current) return [...activeSorts, make("asc")];
  if (current.dir === "asc") {
    return activeSorts.map((item) => (item.field === field ? make("desc") : item));
  }
  return activeSorts.filter((item) => item.field !== field);
}

export function SpecTable<T extends object>({
  pageKey, columns, sortable = true, seq = true, fill = true, onReload, refreshing = false, toolbarLeft, toolbarRight, footerStats, toolbarRow = "inline",
  tools = ["refresh", "columns", "density", "fullscreen"], sort = null, onSortChange, sorts, onSortsChange,
  sortFields, minWidth = 960, pagination, loading, dataSource = [], rowKey, locale, showActiveFilterChips = true,
  rowSelection, selectedRows, batchActions, onRow, expandable, rowClassName, className, style,
  columnFilters = {}, onColumnFiltersChange, loadColumnValues,
  prefs, onPrefsChange, onSavePrefs, onResetPrefs, rowDrag,
  autoExport = true, autoSelect = true, importConfig = null,
}: SpecTableProps<T>) {
  const toast = useToastOptional();
  const [autoSelectedKeys, setAutoSelectedKeys] = useState<string[]>([]);
  /** 跨页已选行的缓存（只存被选中的行），导出所选时不必回到原页取数据。 */
  const autoRowsRef = useRef<Map<string, T>>(new Map());
  const autoSignatureRef = useRef("");
  const [autoExporting, setAutoExporting] = useState<AutoExportFormat | null>(null);
  const listMeta = useMemo(() => listMetaForRows(dataSource), [dataSource]);
  const listSignature = listQuerySignature(listMeta);
  const effectiveRowSelection: TableRowSelection<T> | undefined = rowSelection ?? (
    autoSelect && Boolean(pagination) && listMeta && (autoExport || Boolean(batchActions))
      ? {
          type: "checkbox",
          selectedRowKeys: autoSelectedKeys,
          preserveSelectedRowKeys: true,
          onChange: (keys) => setAutoSelectedKeys(keys.map(String)),
        }
      : undefined
  );
  const autoSelectionActive = !rowSelection && Boolean(effectiveRowSelection);
  const clearAutoSelection = () => {
    autoRowsRef.current.clear();
    setAutoSelectedKeys([]);
  };
  const replaceAutoSelection = (keys: string[]) => {
    const wanted = new Set(keys);
    for (const id of [...autoRowsRef.current.keys()]) {
      if (!wanted.has(id)) autoRowsRef.current.delete(id);
    }
    setAutoSelectedKeys(keys);
  };
  const [localDensity, setLocalDensity] = useState<Density>(() => readJson<Density>(`${pageKey}.density`, "default"));
  const [fullscreen, setFullscreen] = useState(false);
  const [columnMenu, setColumnMenu] = useState(false);
  const [densityMenu, setDensityMenu] = useState(false);
  const [localWidths, setLocalWidths] = useState<Record<string, number>>(() => readJson(`${pageKey}.table.widths`, {}));
  const [localHidden, setLocalHidden] = useState<string[]>(() => readJson(`${pageKey}.table.hidden`, []));
  const [localOrder, setLocalOrder] = useState<string[]>(() => readJson(`${pageKey}.table.order`, []));
  const rowDragWidth = rowDrag?.width ?? ROW_DRAG_WIDTH;
  const density = prefs?.density ?? localDensity;
  /** 当前密度对应的图标与文案：触发按钮显示「现在是什么」，菜单里再选。 */
  const densityItem = DENSITY_ITEMS.find((item) => item.value === density) ?? DENSITY_ITEMS[0];
  const densityLabel = densityItem.label;
  const DensityIcon = densityItem.icon;
  const widths = prefs?.widths ?? localWidths;
  const hidden = prefs?.hidden ?? localHidden;
  const order = prefs?.order ?? localOrder;
  /** 偏好写入：受控时交给外部持久化，本地模式直接落 localStorage。 */
  const applyWidths = (updater: (prev: Record<string, number>) => Record<string, number>) => {
    const next = updater(widths);
    if (prefs) { onPrefsChange?.({ ...prefs, widths: next }); return; }
    setLocalWidths(next);
    writeJson(`${pageKey}.table.widths`, next);
  };
  const applyHidden = (next: string[]) => {
    if (prefs) { onPrefsChange?.({ ...prefs, hidden: next }); return; }
    setLocalHidden(next);
    writeJson(`${pageKey}.table.hidden`, next);
  };
  const applyOrder = (next: string[]) => {
    if (prefs) { onPrefsChange?.({ ...prefs, order: next }); return; }
    setLocalOrder(next);
    writeJson(`${pageKey}.table.order`, next);
  };
  const applyDensity = (next: Density) => {
    if (prefs) { onPrefsChange?.({ ...prefs, density: next }); return; }
    setLocalDensity(next);
    writeJson(`${pageKey}.density`, next);
  };
  const [, setResizing] = useState<string | null>(null);
  const dragRef = useRef<{ key: string; startX: number; startWidth: number } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  /** 表格可视宽度：算出「像素宽之和 < 容器」的余量，见下面的「余量归弹性列」。 */
  const [viewportW, setViewportW] = useState(0);
  /** 行拖拽的源下标；拖拽不跨表格，放在组件内即可。 */
  const dragRowRef = useRef<number | null>(null);
  const columnTriggerRef = useRef<HTMLButtonElement>(null);
  const columnPanelRef = useRef<HTMLDivElement>(null);
  const columnPanelId = `${pageKey}-columns`;
  const densityTriggerRef = useRef<HTMLButtonElement>(null);
  const densityPanelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!columnMenu) return;
    const timer = window.setTimeout(() => columnPanelRef.current?.focus({ preventScroll: true }), 0);
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (columnPanelRef.current?.contains(target) || columnTriggerRef.current?.contains(target)) return;
      setColumnMenu(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setColumnMenu(false);
      columnTriggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [columnMenu]);

  useEffect(() => {
    if (!densityMenu) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (densityPanelRef.current?.contains(target) || densityTriggerRef.current?.contains(target)) return;
      setDensityMenu(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setDensityMenu(false);
      densityTriggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [densityMenu]);

  useEffect(() => {
    const move = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(drag.startWidth + event.clientX - drag.startX)));
      applyWidths((prev) => ({ ...prev, [drag.key]: width }));
    };
    const up = () => {
      if (!dragRef.current) return;
      dragRef.current = null;
      setResizing(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
  }, [pageKey, widths]);

  /**
   * 操作列的识别：表头写「操作」为准，其次看 key（`__actions` / `actions`）。
   * 它决定了两件事——按内容定宽（6b）与默认右固定（6c）。
   */
  const actionKey = useMemo(() => {
    let found: string | null = null;
    columns.forEach((column, index) => {
      if (found) return;
      const key = columnKey(column, index);
      if (String(column.title ?? "").trim() === "操作" || /^(__)?actions?$/i.test(key)) found = key;
    });
    return found;
  }, [columns]);

  /**
   * 结构列判定（规范 6b）：这些列的宽度由内容决定，不参与均分剩余空间。
   * - 页面显式 `fitWidth`
   * - 操作列、开关列
   * - 声明了 `options` / `loadOptions` 的字典列
   * - key 就是字典语义、且页面没写宽度/`minWidth`、没开 `ellipsis` 的列（状态 / 类型 /
   *   级别……）。这类列内容就是「一个徽标几个字」，写死 150 或均分会留出一大片空白；
   *   但页面已经量过宽度的（比如两行的活动状态差异列）按页面写的走，不被自动收窄。
   */
  const ENUM_WORDS = new Set([
    "status", "state", "type", "kind", "level", "enabled", "disabled", "active",
    "flag", "category", "mode", "scope", "result", "severity", "priority", "format",
  ]);

  /**
   * 取 key 的**词尾单词**（规范 §2.2「…及其 `…Id` 形式」）：
   * `alertStatus` → status、`connectorStatus` → status、`orgTypeId` → type、
   * `vehicle_type` → type、`alert_status` → status。
   *
   * 早先按「整段等于 status/type」匹配，导致 `alertStatus`、`sendStatus`、
   * `connectorStatus` 这类驼峰复合 key 全部漏判——线上表现就是同一张表里
   * 「状态」能拖、旁边的字典列不能拖。按词尾判定既覆盖复合 key，又不会把
   * `template` / `prototype` / `person` 误判成字典列。
   */
  const keyTailWord = (key: string): string => {
    const segment = key.split(".").pop() ?? key;
    const words = segment
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .split(/[_\s-]+/)
      .filter(Boolean)
      .map((word) => word.toLowerCase());
    if (words.length > 1 && words[words.length - 1] === "id") words.pop();
    return words[words.length - 1] ?? "";
  };
  const isEnumKey = (key: string): boolean => ENUM_WORDS.has(keyTailWord(key));

  /**
   * 自动定宽的字典列（规范 §2.2）：类型 / 状态 / 级别 / 开关这些列的内容是「一个徽标几个字」，
   * 一律按实测内容宽度定，页面写没写 `width` 都不采纳——各端历史上给状态列写过 92 之类的
   * 死宽度，导致同一张表里「状态」能拖、别的字典列不能拖。
   */
  const isAutoEnumColumn = (column: SpecColumn<T>, key: string): boolean => {
    if (!isEnumKey(key)) return false;
    if (key === actionKey) return false;
    return column.toggle === undefined || column.fitWidth === true;
  };

  /**
   * 结构列：按内容实测定宽、不给拖拽手柄。
   * 只看「这一列的内容是不是固定形态」——显式 `fitWidth`、操作列、开关列、字典语义列。
   * **不能因为「这列带筛选项」就判成结构列**：分类路径、业务编号这类列既有下拉筛选又是
   * 长文本，判成结构列会把 110 的宽度压成内容宽度，多出来的字全被截掉。
   */
  const isStructColumn = (column: SpecColumn<T>, key: string): boolean => {
    if (column.fitWidth === true) return true;
    if (key === actionKey) return true;
    if (column.toggle !== undefined) return true;
    if (isAutoEnumColumn(column, key)) return true;
    // 带枚举筛选项的列多半也是字典列（结束原因、人员档案），但**页面写死了宽度就听页面的**：
    // 分类路径、业务编号这类列同样带下拉筛选，却是长文本，按内容压窄会把字截掉。
    const def = column.filter && typeof column.filter === "object" ? column.filter : undefined;
    if (def && ((def.options?.length ?? 0) > 0 || def.loadOptions)) {
      return column.width === undefined && column.minWidth === undefined && !column.ellipsis;
    }
    return false;
  };

  /** 自动字典列的实测宽度上限：内容再长也不许把中间可滚区挤没。 */
  const FIT_AUTO_MAX_WIDTH = 200;

  const fitProbeRef = useRef<HTMLDivElement>(null);
  const [fitWidths, setFitWidths] = useState<Record<string, number>>({});

  const allColumns = useMemo(() => columns.map((column, index) => {
    const key = columnKey(column, index);
    const dataIndex = column.dataIndex;
    // 组合列排序字段：显式 sortFields 优先，否则按组合列 filter.fields 的展示顺序派生，
    // 最后才是单字段 dataIndex → snake_case。组合列整组同向排序，主字段为首项。
    const declaredSortFields = normalizeSortFields(column.sortFields);
    const derivedSortFields = !declaredSortFields && column.filter && typeof column.filter === "object"
      ? normalizeSortFields(column.filter.fields?.map((part) => part.field))
      : undefined;
    const sortFieldList = column.sortable === false || !sortable
      ? undefined
      : declaredSortFields ?? derivedSortFields ?? (
        dataIndex == null ? undefined : [sortFields?.[String(dataIndex)] ?? toSnake(String(dataIndex))]
      );
    const sortField = sortFieldList?.[0];
    const declared = typeof column.width === "number" ? column.width : 150;
    /** 固定侧：页面声明优先；否则操作列 / 开关列默认右固定（首列的默认左固定见 `visible`）。 */
    const pin = column.fixed === "left" || column.fixed === "right"
      ? column.fixed
      : column.fixed === true
        ? "left"
        : key === actionKey || column.toggle !== undefined
          ? "right"
          : undefined;
    // 结构列用实测的内容宽度；用户拖过的宽度优先级最高，其次页面声明的宽度
    // 结构列按内容实测定宽，用户拖出来的宽度对它无效（规范 §2.2：结构列不许拖）
    const width = isStructColumn(column, key)
      ? fitWidths[key] ?? declared
      : widths[key] ?? declared;
    return { column, key, sortField, sortFieldList, width, index, pin };
  }), [columns, widths, sortFields, sortable, actionKey, fitWidths]);

  /** 按用户保存的顺序排；没排过的列保持声明顺序追加在后，页面增删列不会打乱已有列。 */
  const ranked = <V extends { key: string }>(list: V[]): V[] => {
    if (order.length === 0) return list;
    const rank = new Map(order.map((key, index) => [key, index]));
    return [...list].sort((a, b) => (rank.get(a.key) ?? order.length) - (rank.get(b.key) ?? order.length));
  };
  // 结构列（开关列、操作列）始终显示；第一列业务列也不可隐藏（规范 4「至少保留一列」）。
  const structuralKeys = new Set(allColumns.filter(({ column }) => column.hideable === false).map(({ key }) => key));
  const firstBusinessKey = allColumns.find(({ key }) => !structuralKeys.has(key))?.key;
  const visibleBase = ranked(allColumns.filter(({ key, column }) =>
    column.hideable === false || key === firstBusinessKey || !hidden.includes(key)));
  // 右固定组永远贴表格最右：开关列等右固定列紧邻操作列，操作列固定最后一列（规范 §1 第5条）。
  // 页面声明顺序把更新时间等列夹在启用/操作之间也不影响渲染顺序。
  const visible = [
    ...visibleBase.filter((item) => item.pin !== "right"),
    ...visibleBase.filter((item) => item.pin === "right" && item.key !== actionKey),
    ...visibleBase.filter((item) => item.pin === "right" && item.key === actionKey),
  ];
  /**
   * 首列默认左固定（规范 6c）：序号后面那一列跟着横向滚动跑掉是常见事故，所以不依赖
   * 页面写 `fixed`。左右都钉会让中间可滚区域太窄，列数少于 4 时不钉。
   */
  if (visible.length >= 4 && !visible.some((item) => item.pin === "left")) {
    const firstIndex = visible.findIndex((item) => item.pin !== "right");
    if (firstIndex >= 0) visible[firstIndex].pin = "left";
  }

  /**
   * 余量归弹性列（规范 §2.2）：列宽全写成像素、总和又小于容器时，`table-layout: fixed`
   * 会把多出来的那几十像素**按比例摊给每一列**——序号列于是从 40 变成 48，字典列从
   * 67 变成 90，看上去就是「列宽不受控」。这里把余量只补给没有声明宽度的弹性列
   * （都被钉住或都写了宽度时给第一个非固定列），结构列与序号列保持自己的像素宽。
   */
  /** 当前可见业务列转导出列：跳过操作列，优先取单元格渲染文本，再兜底原始字段。 */
  const autoExportColumns = visible
    .filter(({ key, column }) => {
      if (key === actionKey) return false;
      if (String(column.title ?? "").trim() === "操作") return false;
      return column.dataIndex != null || typeof column.render === "function";
    })
    .map(({ key, column }): AutoExportColumn<T> => ({
      key,
      label: typeof column.title === "string" ? column.title : key,
      read: (record, rowIndex) => {
        const value = valueAt(record, column.dataIndex);
        if (column.render) {
          const rendered = exportCellText(column.render(value, record, rowIndex));
          if (rendered) return rendered;
        }
        return exportRawText(value);
      },
    }));
  const autoExportAvailable = autoExport && Boolean(listMeta) && autoExportColumns.length > 0;
  const importAvailable = Boolean(importConfig && importConfig.columns.length > 0);
  const autoSelectedRows = autoSelectionActive
    ? autoSelectedKeys
        .map((id) => autoRowsRef.current.get(id) ?? dataSource.find((record) => keyOf(record, rowKey) === id))
        .filter((record): record is T => record !== undefined)
    : [];
  const handleAutoExport = async (format: AutoExportFormat) => {
    if (!listMeta || autoExporting) return;
    setAutoExporting(format);
    try {
      const all = await fetchAllListRows(listMeta, MAX_LIST_EXPORT_ROWS);
      const exported = await exportMatrixViaAdm(exportFileTitle(pageKey), autoExportColumns, all.rows as T[], format);
      toast?.success(
        `已导出「${exported.filename}」`,
        all.truncated ? `结果超过 ${MAX_LIST_EXPORT_ROWS} 行，已按上限截断` : `共 ${exported.rowCount} 行`,
      );
    } catch (error) {
      toast?.error("导出失败", error instanceof Error ? error.message : "请稍后重试");
    } finally {
      setAutoExporting(null);
    }
  };
  const externalSelectedRows = rowSelection ? selectedRows ?? [] : [];
  const exportSelectedRows = autoSelectionActive ? autoSelectedRows : externalSelectedRows;
  const handleSelectedExport = async (format: AutoExportFormat) => {
    const rows = exportSelectedRows;
    if (autoExporting || rows.length === 0) return;
    setAutoExporting(format);
    try {
      const exported = await exportMatrixViaAdm(exportFileTitle(pageKey), autoExportColumns, rows, format);
      toast?.success(`已导出「${exported.filename}」`, `共 ${exported.rowCount} 行（已选）`);
    } catch (error) {
      toast?.error("导出失败", error instanceof Error ? error.message : "请稍后重试");
    } finally {
      setAutoExporting(null);
    }
  };
  const exportSelected = autoExportAvailable && exportSelectedRows.length > 0
    ? { count: exportSelectedRows.length, onExport: (format: AutoExportFormat) => void handleSelectedExport(format) }
    : undefined;
  const autoToolbar = autoSelectionActive && autoSelectedKeys.length > 0 || autoExportAvailable || importAvailable ? (
    <div className="mr-1 flex min-w-0 flex-wrap items-center gap-1.5">
      {autoSelectionActive && autoSelectedKeys.length > 0 ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1 rounded-md border border-accent/30 bg-accent-soft px-2 py-0.5 text-[12px] text-accent-strong">
          <span className="whitespace-nowrap">
            已选 <b className="tnum">{autoSelectedKeys.length}</b> 条
          </span>
          {batchActions?.({
            keys: autoSelectedKeys,
            rows: autoSelectedRows,
            clear: clearAutoSelection,
            setKeys: replaceAutoSelection,
            reload: () => onReload?.(),
          })}
          <button
            type="button"
            onClick={clearAutoSelection}
            className="rounded px-1 text-[12px] text-muted transition-colors hover:bg-surface hover:text-ink"
            title="清空已选"
          >
            清空
          </button>
        </div>
      ) : null}
      {autoExportAvailable ? (
        <ExportMenu
          onExport={(format) => void handleAutoExport(format)}
          exporting={autoExporting}
          selected={exportSelected}
        />
      ) : null}
      {importAvailable && importConfig ? (
        <ImportMenu config={importConfig} onImported={() => onReload?.()} />
      ) : null}
    </div>
  ) : undefined;

  const selectWidth = effectiveRowSelection ? effectiveRowSelection.columnWidth ?? SELECT_WIDTH : 0;
  const showExpandColumn = Boolean(expandable) && expandable?.showColumn !== false;
  const indentFirstColumn = !expandable || expandable.indentFirstColumn !== false;
  /**
   * 多选列与序号列合并成一格（规范 §4.1.2）：复选框在左、序号数字在右，
   * 「32 + 40」两个结构列压成一列 56，宽度和观感都是「一列」。
   * 与行拖拽列并存时不合并——那里的序号是拖拽排序体系的一部分，自成一组。
   */
  const mergesLeadCells = Boolean(effectiveRowSelection && seq && !rowDrag);
  /** 首业务列让位的总宽：合并时只有一格，未合并时是多选列（含序号列）之后。 */
  const leadTailWidth = mergesLeadCells ? LEAD_CELL_WIDTH : selectWidth + (seq ? SEQ_WIDTH : 0);
  const structuralWidth = mergesLeadCells
    ? LEAD_CELL_WIDTH + (showExpandColumn ? EXPAND_WIDTH : 0) + (rowDrag ? rowDragWidth : 0)
    : selectWidth
      + (seq ? SEQ_WIDTH : 0)
      + (showExpandColumn ? EXPAND_WIDTH : 0)
      + (rowDrag ? rowDragWidth : 0);
  const visibleSum = visible.reduce((sum, item) => sum + item.width, 0);
  const residual = viewportW > 0 ? viewportW - structuralWidth - visibleSum : 0;
  let fixedTableWidth: number | undefined;
  if (residual > 4) {
    // 用户拖过的列（widths 有值）不再吸收余量，否则拖窄后余量又把它撑回原宽，表现为「拖动不了」。
    const { targets, allSized } = pickResidualTargets(visible, widths, isStructColumn);
    if (allSized) {
      fixedTableWidth = structuralWidth + visibleSum;
    } else {
      const each = Math.floor(residual / targets.length);
      for (const item of targets) {
        const index = visible.indexOf(item);
        if (index >= 0) visible[index] = { ...item, width: item.width + each };
      }
    }
  }

  // 多字段排序（数组）与旧单字段 sort 共用一套激活态；新页面传 sorts / onSortsChange。
  const activeSorts: SpecSort[] = sorts ?? (sort ? [sort] : []);
  const sortableApi = Boolean(onSortsChange || onSortChange);
  const applySortClick = (fields: string[]) => {
    const group = normalizeSortFields(fields) ?? [];
    const field = group[0];
    if (!field) return;
    // 组合列带 fields 整组升降；单字段列保持旧的 { field, dir } 形状，兼容所有调用方。
    const make = (dir: "asc" | "desc"): SpecSort =>
      group.length > 1 ? { field, dir, fields: group } : { field, dir };
    if (onSortsChange) {
      onSortsChange(nextSpecSorts(activeSorts, group));
      return;
    }
    if (!onSortChange) return;
    const current = activeSorts.find((item) => item.field === field);
    if (!current) onSortChange(make("asc"));
    else if (current.dir === "asc") onSortChange(make("desc"));
    else onSortChange(null);
  };

  // 当前排序的列名，工具条下方用它显示一枚可清除的排序条件（仅旧单字段调用方使用）
  const sortTitle = useMemo(() => {
    if (!sort) return "";
    const hit = allColumns.find((item) => item.sortField && item.sortField === sort.field);
    return hit && typeof hit.column.title === "string" ? hit.column.title : "";
  }, [allColumns, sort]);

  // 声明了 filter 的列（按列 key 索引），表头漏斗与条件标签都用这一份
  const filterables = useMemo(() => {
    const map = new Map<string, ColumnFilterableColumn>();
    for (const item of specFilterableColumns(columns, sortFields)) map.set(item.key, item.column);
    return map;
  }, [columns, sortFields]);
  const activeFilters = useMemo(
    () => (onColumnFiltersChange ? activeColumnFilters([...filterables.values()], columnFilters) : []),
    [filterables, columnFilters, onColumnFiltersChange],
  );

  const updateFilter = (key: string, next: ColumnFilterValues[string] | undefined) => {
    if (!onColumnFiltersChange) return;
    const copy: ColumnFilterValues = { ...columnFilters };
    if (next) copy[key] = next;
    else delete copy[key];
    onColumnFiltersChange(copy);
  };

  const rows = useMemo<Array<FlatRow<T>>>(() => {
    if (!expandable) return dataSource.map((record) => ({ record, depth: 0, hasChildren: false }));
    const expanded = new Set((expandable.expandedRowKeys ?? []).map(String));
    const result: FlatRow<T>[] = [];
    const walk = (records: T[], depth: number) => {
      for (const record of records) {
        const children = ((record as Record<string, unknown>).children as T[] | undefined) ?? [];
        const hasChildren = children.length > 0;
        result.push({ record, depth, hasChildren });
        if (hasChildren && expanded.has(keyOf(record, rowKey))) walk(children, depth + 1);
      }
    };
    walk(dataSource, 0);
    return result;
  }, [dataSource, expandable, rowKey]);

  /**
   * 结构列定宽：读离屏探针里每一块（表头 + 前 12 行）的真实宽度，取最宽值即为列宽。
   * 只比数值、不变就返回旧引用，避免「测量 → setState → 再测量」的自激循环。
   */
  useLayoutEffect(() => {
    const node = fitProbeRef.current;
    if (!node) return;
    const autoEnumKeys = new Set(
      visible.filter(({ column, key }) => isAutoEnumColumn(column, key)).map(({ key }) => key),
    );
    const next: Record<string, number> = {};
    for (const block of Array.from(node.children) as HTMLElement[]) {
      const key = block.dataset.fitKey;
      if (!key) continue;
      let widest = 0;
      for (const child of Array.from(block.children) as HTMLElement[]) {
        widest = Math.max(widest, child.offsetWidth);
      }
      if (widest > 0) {
        const auto = autoEnumKeys.has(key);
        next[key] = Math.min(
          auto ? FIT_AUTO_MAX_WIDTH : FIT_MAX_WIDTH,
          Math.max(FIT_MIN_WIDTH, Math.ceil(widest + FIT_EXTRA_PX)),
        );
      }
    }
    setFitWidths((prev) => {
      const keys = Object.keys(next);
      if (keys.length === Object.keys(prev).length && keys.every((key) => prev[key] === next[key])) return prev;
      return next;
    });
  }, [columns, rows, density, fitWidths]);

  // 跨页保留已选：翻页 / 改排序都不丢，只有筛选口径变化（剔除分页与排序后的查询串变了）才清空。
  useEffect(() => {
    if (!autoSelectionActive || !listSignature) return;
    if (autoSignatureRef.current && autoSignatureRef.current !== listSignature) {
      autoRowsRef.current.clear();
      setAutoSelectedKeys((prev) => (prev.length === 0 ? prev : []));
    }
    autoSignatureRef.current = listSignature;
  }, [autoSelectionActive, listSignature]);

  // 把当前页里被选中的行记进缓存（按 rowKey），取消勾选或清空时同步移除。
  useEffect(() => {
    if (!autoSelectionActive) return;
    const cache = autoRowsRef.current;
    const wanted = new Set(autoSelectedKeys);
    for (const id of [...cache.keys()]) {
      if (!wanted.has(id)) cache.delete(id);
    }
    for (const record of dataSource) {
      const id = keyOf(record, rowKey);
      if (wanted.has(id)) cache.set(id, record);
    }
  }, [autoSelectionActive, dataSource, autoSelectedKeys, rowKey]);

  const page: Exclude<TablePaginationConfig, false> | null = pagination ? pagination as Exclude<TablePaginationConfig, false> : null;
  const current = page?.current ?? 1;
  const pageSize = page?.pageSize ?? 10;
  const total = page?.total ?? dataSource.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const selected = new Set((effectiveRowSelection?.selectedRowKeys ?? []).map(String));
  const checkboxDisabled = (record: T) =>
    Boolean(effectiveRowSelection?.getCheckboxProps?.(record)?.disabled);
  // 被禁用的行（例如当前登录账号不允许停用）不参与全选与计数。
  const selectableRecords = rows.filter(({ record }) => !checkboxDisabled(record));
  const selectableIds = selectableRecords.map(({ record }) => keyOf(record, rowKey));
  const selectedOnPage = selectableIds.filter((id) => selected.has(id)).length;
  const allSelected = selectableIds.length > 0 && selectedOnPage === selectableIds.length;
  const someSelected = selectedOnPage > 0 && !allSelected;
  /** 表头全选：合并格里它与「序号」并排（左勾选、右标题），未合并时独占一格。 */
  const selectAllCheckbox = effectiveRowSelection?.type === "checkbox" ? (
    <input
      type="checkbox"
      aria-label="全选当前页"
      title={allSelected ? "取消全选当前页" : "全选当前页"}
      checked={allSelected}
      ref={(element) => {
        if (element) element.indeterminate = someSelected;
      }}
      onChange={() => {
        const next = allSelected
          ? [...selected].filter((selectedId) => !selectableIds.includes(selectedId))
          : Array.from(new Set([...selected, ...selectableIds]));
        const nextRows = rows
          .filter(({ record }) => next.includes(keyOf(record, rowKey)))
          .map(({ record }) => record);
        effectiveRowSelection.onChange?.(next, nextRows);
      }}
    />
  ) : null;
  /** 行内勾选/单选：结构列与「多选 + 序号」合并格共用同一份，避免两处逻辑漂移。 */
  const rowSelectInput = (record: T, id: string) => {
    if (!effectiveRowSelection) return null;
    const disabled = checkboxDisabled(record);
    const labelSource = record as Record<string, unknown>;
    const displayName = ["name", "title", "label", "account", "userName"]
      .map((field) => labelSource[field])
      .find((value): value is string => typeof value === "string" && value.trim().length > 0);
    return (
      <input
        type={effectiveRowSelection.type === "checkbox" ? "checkbox" : "radio"}
        aria-label={`选择${displayName ? ` ${displayName}` : `行 ${id}`}`}
        checked={selected.has(id)}
        disabled={disabled}
        title={disabled ? "该行不允许批量操作" : undefined}
        onChange={() => {
          if (disabled) return;
          const next = effectiveRowSelection.type === "checkbox"
            ? (selected.has(id) ? [...selected].filter((selectedId) => selectedId !== id) : [...selected, id])
            : [id];
          const nextRows = rows
            .filter(({ record: item }) => next.includes(keyOf(item, rowKey)))
            .map(({ record: item }) => item);
          effectiveRowSelection.onChange?.(next, nextRows);
        }}
      />
    );
  };
  const leftOffsets = useMemo(() => {
    let offset = 0;
    if (mergesLeadCells) offset += LEAD_CELL_WIDTH;
    else {
      if (effectiveRowSelection) offset += selectWidth;
      if (seq) offset += SEQ_WIDTH;
    }
    if (rowDrag) offset += rowDragWidth;
    if (showExpandColumn) offset += EXPAND_WIDTH;
    return visible.map((item) => {
      const left = item.pin === "left" ? offset : undefined;
      if (left !== undefined) offset += item.width;
      return left;
    });
  }, [visible, seq, effectiveRowSelection, selectWidth, showExpandColumn, rowDrag, rowDragWidth, mergesLeadCells]);
  const rightOffsets = useMemo(() => {
    let offset = 0;
    return [...visible].reverse().map((item) => {
      const right = item.pin === "right" ? offset : undefined;
      if (right !== undefined) offset += item.width;
      return right;
    }).reverse();
  }, [visible]);

  const toggleExpand = (record: T) => {
    if (!expandable?.onExpandedRowsChange) return;
    const id = keyOf(record, rowKey);
    const currentKeys = (expandable.expandedRowKeys ?? []).map(String);
    const next = currentKeys.includes(id) ? currentKeys.filter((key) => key !== id) : [...currentKeys, id];
    expandable.onExpandedRowsChange(next);
  };

  const beginResize = (event: React.PointerEvent, key: string, width: number) => {
    event.preventDefault(); event.stopPropagation();
    dragRef.current = { key, startX: event.clientX, startWidth: width };
    setResizing(key);
  };

  /** 密度只改 th/td 的上下内边距（规范 4：宽松 8px、中等 6px、紧凑 4px），由 CSS 变量统一生效。 */
  const rowPy = density === "default" ? 8 : density === "middle" ? 6 : 4;
  const portalTarget = typeof document === "undefined" ? null : overlayPortalTarget();
  /** 面板跟着触发按钮走：滚动与缩放时重算位置，避免面板和按钮错位。 */
  const [, setPanelTick] = useState(0);
  useEffect(() => {
    if (!columnMenu && !densityMenu) return;
    const sync = () => setPanelTick((value) => value + 1);
    window.addEventListener("resize", sync);
    window.addEventListener("scroll", sync, true);
    return () => {
      window.removeEventListener("resize", sync);
      window.removeEventListener("scroll", sync, true);
    };
  }, [columnMenu, densityMenu]);
  const colCount = visible.length
    + (mergesLeadCells ? 1 : (seq ? 1 : 0) + (effectiveRowSelection ? 1 : 0))
    + (showExpandColumn ? 1 : 0)
    + (rowDrag ? 1 : 0);

  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const sync = () => {
      const pinnedWidth = (selector: string) => [...scroll.querySelectorAll<HTMLElement>(selector)].reduce(
        (sum, cell) => sum + (getComputedStyle(cell).display === "none" ? 0 : cell.getBoundingClientRect().width),
        0,
      );
      const leftWidth = pinnedWidth("thead th.spec-sticky-left");
      const rightWidth = pinnedWidth("thead th.spec-sticky-right");
      // 让位分档：宽度只放得下一组时，右固定组（操作/开关）先让位，行身份列继续钉。
      const sides = pinnedSides(leftWidth, rightWidth, scroll.clientWidth);
      scroll.toggleAttribute("data-compact-pins", sides === "both");
      scroll.toggleAttribute("data-compact-right", sides === "right");
      scroll.toggleAttribute("data-compact-left", sides === "left");
    };
    sync();
    setViewportW(scroll.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      sync();
      setViewportW(scroll.clientWidth);
    });
    observer.observe(scroll);
    const head = scroll.querySelector("thead tr");
    if (head) observer.observe(head);
    return () => observer.disconnect();
  }, [hidden, widths, seq, effectiveRowSelection, expandable, fullscreen]);

  return (
    <div
      className={cn("spec-table-root flex min-h-0 flex-col", fill && "min-h-[260px] flex-1", fullscreen && "fixed inset-0 z-[70] bg-canvas p-4", className)}
      style={{ ...style, "--spec-row-py": `${rowPy}px` } as CSSProperties}
      data-spec-table={pageKey}
    >
      <div
        className={cn(
          "flex shrink-0 items-center gap-2",
          toolbarRow === "panel"
            ? /* 宽屏保持单行（与表头对齐），窄屏允许换行，避免筛选控件被挤成竖排文字 */
              "flex-wrap border-b border-line bg-sunken/40 px-3 py-2.5 lg:flex-nowrap"
            : "flex-wrap pb-2",
        )}
      >
        {toolbarLeft}
        <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1 text-[12px] text-muted">
          {/*
            规范 4.2：右角常驻块顺序固定 —— 排序状态胶囊 → 共 N 条 → 工具四件套。
            表头被滚出视口后，排序口径仍要看得见；条数不再只挂在页脚。
          */}
          {sort && onSortChange && !sorts ? (
            <button
              type="button"
              title="点击清除排序"
              onClick={() => onSortChange(null)}
              className="hidden items-center gap-1 whitespace-nowrap rounded-full border border-line bg-sunken px-2 py-0.5 text-[12px] text-ink-soft transition-colors hover:border-accent hover:text-accent-strong sm:inline-flex"
            >
              排序：{sortTitle || sort.field}{sort.dir === "asc" ? " ↑" : " ↓"}
              <span aria-hidden className="text-muted">×</span>
            </button>
          ) : null}
          {/* 总数只在左下角分页栏展示（规范 4.2），工具栏右侧不再重复放「共 N 条」。 */}
          {/* 业务操作（导出 / 批量条）在常驻工具四件套之前，位置固定且不挤压条件栏。 */}
          {toolbarRight}
          {autoToolbar}
          {/* 位置固定才不用找：页面没接刷新时置灰，不许整颗按钮消失（规范 4 工具四件套）。 */}
          {tools.includes("refresh") && (
            <Button
              size="xs"
              variant="ghost"
              aria-label="刷新数据"
              aria-busy={refreshing || undefined}
              title={onReload ? "刷新数据" : "该列表没有可刷新的数据源"}
              icon={<RefreshCw size={13} className={refreshing ? "animate-spin" : undefined} />}
              onClick={onReload}
              disabled={!onReload || refreshing}
            />
          )}
          {tools.includes("density") && (
            // 密度是「一个图标 + 下拉」：平铺三颗按钮会占掉工具栏位置，也和列设置/全屏的图标语言不一致。
            <div className="relative">
              <button
                ref={densityTriggerRef}
                type="button"
                aria-label={`表格密度：${densityLabel}`}
                aria-haspopup="menu"
                aria-expanded={densityMenu}
                title={`表格密度：${densityLabel}`}
                onClick={() => setDensityMenu((open) => !open)}
                className="inline-flex h-7 items-center gap-0.5 rounded-md border border-transparent px-1 text-ink-soft transition-colors hover:bg-sunken"
              >
                <DensityIcon size={14} />
                <ChevronDown size={10} className="opacity-55" />
              </button>
              {densityMenu && portalTarget ? createPortal(
                <div
                  ref={densityPanelRef}
                  role="menu"
                  aria-label="表格密度"
                  style={dropdownStyle(densityTriggerRef.current, 112, 116)}
                  className="fixed z-[58] w-28 overflow-hidden rounded-lg border border-line bg-surface p-1 shadow-float"
                >
                  {DENSITY_ITEMS.map((item) => (
                    <button
                      key={item.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={density === item.value}
                      onClick={() => {
                        applyDensity(item.value);
                        setDensityMenu(false);
                      }}
                      className={cn(
                        "flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-[12.5px] transition-colors hover:bg-sunken",
                        density === item.value ? "text-accent-strong" : "text-ink-soft",
                      )}
                    >
                      <item.icon size={13} />
                      <span className="flex-1">{item.label}</span>
                      {density === item.value && <Check size={12} />}
                    </button>
                  ))}
                </div>,
                portalTarget,
              ) : null}
            </div>
          )}
          {tools.includes("columns") && (
            <div className="relative">
              <button
                ref={columnTriggerRef}
                type="button"
                aria-label="列设置"
                aria-haspopup="dialog"
                aria-expanded={columnMenu}
                aria-controls={columnPanelId}
                className="inline-flex h-7 select-none items-center size-7 justify-center rounded-md border border-transparent text-ink-soft transition-colors hover:bg-sunken cursor-pointer"
                onClick={() => setColumnMenu((open) => !open)}
                title="列设置"
              ><Columns3 size={14} /></button>
              {columnMenu && portalTarget ? createPortal(
                <div
                  ref={columnPanelRef}
                  id={columnPanelId}
                  role="dialog"
                  aria-label="列设置"
                  tabIndex={-1}
                  style={dropdownStyle(columnTriggerRef.current, 208, 352)}
                  className="fixed z-[58] max-h-80 w-52 overflow-auto rounded-lg border border-line bg-surface p-2 shadow-float outline-none"
                >
                  {(() => {
                    // 规范 4：列设置只列业务列（结构列固定不出现）；至少保留一列，第一列不可隐藏。
                    const rankedColumns = ranked(allColumns);
                    const structural = new Set(rankedColumns.filter(({ column }) => column.hideable === false).map(({ key }) => key));
                    const entries = rankedColumns.filter(({ key }) => !structural.has(key));
                    const keys = rankedColumns.map((item) => item.key);
                    const firstKey = entries[0]?.key;
                    /** 上下移按「全部列 key 顺序」换位，跳过结构列：隐藏列也参与，避免恢复显示后跳到末尾。 */
                    const move = (key: string, delta: -1 | 1) => {
                      const from = keys.indexOf(key);
                      let to = from + delta;
                      while (to >= 0 && to < keys.length && structural.has(keys[to])) to += delta;
                      if (from < 0 || to < 0 || to >= keys.length) return;
                      const next = [...keys];
                      const [moved] = next.splice(from, 1);
                      next.splice(to, 0, moved);
                      applyOrder(next);
                    };
                    return entries.map(({ key, column }, index) => {
                      const locked = key === firstKey;
                      return (
                        <div key={key} className="flex items-center gap-1 rounded px-1 py-1 text-[12.5px] text-ink-soft hover:bg-sunken">
                          <label className="flex min-w-0 flex-1 items-center gap-2 px-1">
                            <input
                              type="checkbox"
                              checked={locked || !hidden.includes(key)}
                              disabled={locked}
                              title={locked ? "第一列固定显示（规范 4）" : undefined}
                              onChange={() => {
                                applyHidden(hidden.includes(key) ? hidden.filter((item) => item !== key) : [...hidden, key]);
                              }}
                            />
                            <span className="truncate">{typeof column.title === "string" ? column.title : key}</span>
                          </label>
                          <button
                            type="button"
                            aria-label={`上移「${typeof column.title === "string" ? column.title : key}」`}
                            disabled={index === 0}
                            onClick={() => move(key, -1)}
                            className="inline-flex size-5 items-center justify-center rounded text-muted transition-colors hover:bg-surface hover:text-ink disabled:opacity-30"
                          >↑</button>
                          <button
                            type="button"
                            aria-label={`下移「${typeof column.title === "string" ? column.title : key}」`}
                            disabled={index === entries.length - 1}
                            onClick={() => move(key, 1)}
                            className="inline-flex size-5 items-center justify-center rounded text-muted transition-colors hover:bg-surface hover:text-ink disabled:opacity-30"
                          >↓</button>
                        </div>
                      );
                    });
                  })()}
                  <button
                    type="button"
                    className="mt-1 flex w-full items-center justify-center gap-1 rounded border border-line px-2 py-1 text-[12px] text-muted transition-colors hover:border-accent hover:text-accent-strong"
                    onClick={() => {
                      if (onResetPrefs) { onResetPrefs(); return; }
                      applyHidden([]);
                      applyWidths(() => ({}));
                      applyOrder([]);
                    }}
                  >恢复默认列</button>
                  {onSavePrefs && (
                    <button
                      type="button"
                      className="mt-1 flex w-full items-center justify-center gap-1 rounded border border-accent/40 bg-accent-soft px-2 py-1 text-[12px] text-accent-strong transition-colors hover:border-accent"
                      onClick={onSavePrefs}
                    >保存为我的默认</button>
                  )}
                </div>,
                portalTarget,
              ) : null}
            </div>
          )}
          {tools.includes("fullscreen") && (
            <Button size="xs" variant="ghost" aria-label={fullscreen ? "退出全屏" : "全屏"} title={fullscreen ? "退出全屏" : "全屏"} icon={fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />} onClick={() => setFullscreen((value) => !value)} />
          )}
        </div>
      </div>

      {showActiveFilterChips && (activeFilters.length > 0 || activeSorts.length > 0) && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 pb-2">
          {activeFilters.map((item) => (
            <button
              key={item.key}
              type="button"
              title="点击清除该列条件"
              onClick={() => updateFilter(item.key, undefined)}
              className="inline-flex items-center gap-1 rounded-full border border-line bg-sunken px-2 py-0.5 text-[12px] text-ink-soft transition-colors hover:border-accent hover:text-accent-strong"
            >
              {item.label}<span aria-hidden className="text-muted">×</span>
            </button>
          ))}
          {activeSorts.map((item) => {
            const hit = allColumns.find((entry) => entry.sortField === item.field);
            const label = hit && typeof hit.column.title === "string" ? hit.column.title : item.field;
            return (
              <button
                key={`sort-${item.field}`}
                type="button"
                title={`清除排序：${label}`}
                aria-label={`清除排序：${label}`}
                onClick={() => {
                  if (onSortsChange) onSortsChange(activeSorts.filter((entry) => entry.field !== item.field));
                  else if (onSortChange && sort?.field === item.field) onSortChange(null);
                }}
                className="inline-flex max-w-[220px] items-center gap-1 rounded-full border border-accent/30 bg-accent-soft px-2 py-0.5 text-[11px] text-accent-strong transition-colors hover:border-accent/50"
              >
                {item.dir === "asc" ? "↑" : "↓"}
                <span className="truncate">{label} {item.dir === "asc" ? "升序" : "降序"}</span>
                <span aria-hidden className="shrink-0 opacity-60">×</span>
              </button>
            );
          })}
        </div>
      )}

      <div ref={scrollRef} className="spec-scroll min-h-0 flex-1 overflow-auto rounded-lg border border-line bg-surface [container-type:inline-size]">
        {/* minWidth 只是「横向至少要有多宽」的下限，不能大于列宽之和：
            否则表格被撑到 minWidth，差额又会被按比例摊给每一列，序号列就不再是 40。
            空态行靠 100cqw 的粘性容器对齐到滚动视口宽度，不按整张宽表居中。 */}
        <table
          className="spec-table border-separate border-spacing-0 table-fixed"
          style={{
            minWidth: Math.min(minWidth, structuralWidth + visibleSum),
            ...(fixedTableWidth !== undefined ? { width: fixedTableWidth } : null),
          }}
        >
          <colgroup>
            {/* 行拖拽列必须占一个 <col>：漏掉它，colgroup 与表头就整体错位一格，
                拖「组织」列改到的是「排序」列的宽度。 */}
            {mergesLeadCells
              ? <col style={{ width: LEAD_CELL_WIDTH }} />
              : (effectiveRowSelection ? <col style={{ width: selectWidth }} /> : null)}
            {rowDrag && <col style={{ width: rowDragWidth }} />}
            {seq && !mergesLeadCells && <col style={{ width: SEQ_WIDTH }} />}
            {showExpandColumn && <col style={{ width: EXPAND_WIDTH }} />}
            {visible.map(({ key, width }) => <col key={key} style={{ width }} />)}
          </colgroup>
          <thead className="spec-head">
            <tr>
              {mergesLeadCells ? (
                <th className="spec-th spec-lead-cell spec-sticky-left" style={{ left: 0, width: LEAD_CELL_WIDTH }}>
                  <span className="spec-lead-inner">
                    {selectAllCheckbox}
                    <span className="spec-lead-seq">序号</span>
                  </span>
                </th>
              ) : effectiveRowSelection ? (
                <th className="spec-th spec-select-cell text-center spec-sticky-left" style={{ left: 0, width: selectWidth }}>
                  {selectAllCheckbox}
                </th>
              ) : null}
              {rowDrag && (
                <th className="spec-th spec-sticky-left text-center" style={{ left: selectWidth, width: rowDragWidth }}>
                  {rowDrag.label ?? "序号"}
                </th>
              )}
              {seq && !mergesLeadCells && <th className="spec-th spec-seq-cell spec-sticky-left text-right" style={{ left: selectWidth + (rowDrag ? rowDragWidth : 0), width: SEQ_WIDTH }}>序号</th>}
              {showExpandColumn && <th className="spec-th spec-sticky-left" style={{ left: leadTailWidth + (rowDrag ? rowDragWidth : 0) }} />}
              {visible.map(({ column, key, sortField, sortFieldList, width }, index) => {
                const activeSort = sortField ? activeSorts.find((item) => item.field === sortField) : undefined;
                const active = Boolean(activeSort);
                const state = activeSort ? activeSort.dir : null;
                const sortable = Boolean(sortFieldList?.length && sortableApi);
                const activateSort = () => {
                  if (!sortFieldList?.length || !sortableApi) return;
                  applySortClick(sortFieldList);
                };
                const style: CSSProperties = {
                  // 用户拖拽宽度优先于列声明；与 <col> 使用同一值，避免刷新后 th 覆盖 col。
                  width,
                  left: leftOffsets[index],
                  right: rightOffsets[index],
                  textAlign: column.align ?? (key === actionKey ? "right" : "left"),
                };
                const sticky = style.left !== undefined ? "spec-sticky-left" : style.right !== undefined ? "spec-sticky-right" : "";
                return (
                  <th
                    key={key}
                    aria-sort={state === "asc" ? "ascending" : state === "desc" ? "descending" : sortable ? "none" : undefined}
                    tabIndex={sortable ? 0 : undefined}
                    className={cn("spec-th select-none", sticky, sortable && "cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent")}
                    style={style}
                    onClick={sortable ? activateSort : undefined}
                    onKeyDown={sortable ? (event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        activateSort();
                      }
                    } : undefined}
                    {...column.onHeaderCell?.()}
                  >
                    <span className="flex min-w-0 items-center gap-1">
                      <span className="min-w-0 flex-1 truncate">{column.title}</span>
                      {sortField && sortableApi && <span className={cn("text-[11px]", active ? "text-accent" : "text-muted/40")}>{state === "asc" ? "▲" : state === "desc" ? "▼" : "↕"}</span>}
                      {/* 漏斗自己吃掉点击：表头本身就绑了排序 */}
                      {onColumnFiltersChange && filterables.has(key) && (
                        <span className="shrink-0" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
                          <ColumnFilterTrigger
                            column={filterables.get(key)!}
                            value={columnFilters[key]}
                            onChange={(next) => updateFilter(key, next)}
                            loadValues={loadColumnValues}
                          />
                        </span>
                      )}
                    </span>
                    {!isStructColumn(column, key) && <span
                      role="separator" aria-orientation="vertical" aria-label="调整列宽" title="拖拽调整列宽"
                      className="absolute inset-y-0 right-0 z-10 w-2 cursor-col-resize touch-none"
                      onClick={(event) => event.stopPropagation()}
                      onPointerDown={(event) => {
                        event.stopPropagation();
                        beginResize(event, key, width);
                      }}
                      onDoubleClick={(event) => { event.stopPropagation(); applyWidths((prev) => { const next = { ...prev }; delete next[key]; return next; }); }}
                    />}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={colCount}><LoadingBlock /></td></tr>
            ) : rows.length === 0 ? (
              <tr><td colSpan={colCount}>
                {/* emptyText 允许直接给节点（CrudPage 的 403 无权限态、错误重试块、带操作的
                    空态都靠它）；以前非字符串一律退化成「暂无数据」，这些节点从来没显示过。
                    外层按滚动容器可视宽度（100cqw）粘在左侧，宽表横向溢出时提示也不会被裁掉。 */}
                <div className="sticky left-0 flex justify-center" style={{ width: "100cqw" }}>
                  {locale?.emptyText == null ? (
                    <EmptyState title="暂无数据" />
                  ) : typeof locale.emptyText === "string" ? (
                    <EmptyState title={locale.emptyText} />
                  ) : (
                    locale.emptyText
                  )}
                </div>
              </td></tr>
            ) : rows.map(({ record, depth, hasChildren }, rowIndex) => {
              const id = keyOf(record, rowKey);
              const rowProps = onRow?.(record, rowIndex);
              const rowExpanded = Boolean(expandable?.expandedRowKeys?.map(String).includes(id));
              const detail = rowExpanded && expandable?.expandedRowRender
                ? expandable.expandedRowRender(record, rowIndex)
                : null;
              return (
                <Fragment key={id}>
                <tr
                  className={cn("spec-row group", rowClassName?.(record, rowIndex))}
                  style={rowProps?.style}
                  onClick={rowProps?.onClick}
                >
                  {mergesLeadCells ? (
                    <td className="spec-td spec-lead-cell spec-sticky-left" style={{ left: 0, width: LEAD_CELL_WIDTH }} onClick={(event) => event.stopPropagation()}>
                      <span className="spec-lead-inner">
                        {rowSelectInput(record, id)}
                        <span className="tnum text-muted">{rowIndex + 1}</span>
                      </span>
                    </td>
                  ) : effectiveRowSelection ? (
                    <td className="spec-td spec-select-cell text-center spec-sticky-left" style={{ left: 0, width: selectWidth }} onClick={(event) => event.stopPropagation()}>
                      {rowSelectInput(record, id)}
                    </td>
                  ) : null}
                  {rowDrag && (
                    <td
                      className="spec-td spec-sticky-left whitespace-nowrap"
                      style={{ left: selectWidth, width: rowDragWidth }}
                      draggable={Boolean(rowDrag.onReorder)}
                      onDragStart={(event) => {
                        if (!rowDrag.onReorder) return;
                        dragRowRef.current = rowIndex;
                        event.dataTransfer.effectAllowed = "move";
                      }}
                      onDragOver={(event) => { if (dragRowRef.current !== null) event.preventDefault(); }}
                      onDrop={(event) => {
                        if (!rowDrag.onReorder) return;
                        event.preventDefault();
                        const from = dragRowRef.current;
                        dragRowRef.current = null;
                        if (from === null || from === rowIndex) return;
                        rowDrag.onReorder(from, rowIndex);
                      }}
                      onDragEnd={() => { dragRowRef.current = null; }}
                      onClick={(event) => event.stopPropagation()}
                      title={rowDrag.onReorder ? "拖动调整顺序" : undefined}
                    >
                      {rowDrag.render(record, rowIndex)}
                    </td>
                  )}
                  {seq && !mergesLeadCells && <td className="spec-td spec-seq-cell tnum text-right text-muted spec-sticky-left" style={{ left: selectWidth + (rowDrag ? rowDragWidth : 0) }}>{rowIndex + 1}</td>}
                  {showExpandColumn && expandable && (
                    <td className="spec-td spec-sticky-left" style={{ left: leadTailWidth + (rowDrag ? rowDragWidth : 0) }}>
                      {hasChildren ? (
                        <button type="button" aria-label={expandable.expandedRowKeys?.includes(id) ? "收起子级" : "展开子级"} onClick={(event) => { event.stopPropagation(); toggleExpand(record); }}>
                          {expandable.expandedRowKeys?.includes(id) ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        </button>
                      ) : null}
                    </td>
                  )}
                  {visible.map(({ column, key, width }, index) => {
                    const value = valueAt(record, column.dataIndex);
                    const content = column.render ? column.render(value, record, rowIndex) : value == null ? "--" : String(value);
                    const style: CSSProperties = {
                      width,
                      left: leftOffsets[index], right: rightOffsets[index],
                      textAlign: column.align ?? (key === actionKey ? "right" : "left"),
                      paddingLeft: index === 0 && depth && indentFirstColumn ? 10 + depth * 18 : undefined,
                    };
                    const sticky = style.left !== undefined ? "spec-sticky-left" : style.right !== undefined ? "spec-sticky-right" : "";
                    return (
                      <td
                        key={key}
                        className={cn("spec-td", key === actionKey && "spec-action-cell", column.ellipsis && "truncate", sticky)}
                        style={style}
                        title={column.ellipsis ? (value == null ? undefined : String(value)) : undefined}
                      >
                        {index === 0 && depth > 0 && !expandable ? <span style={{ marginLeft: depth * 16 }} /> : null}
                        {content}
                      </td>
                    );
                  })}
                </tr>
                {detail ? (
                  <tr className="spec-detail">
                    <td className="spec-detail-cell" colSpan={colCount}>{detail}</td>
                  </tr>
                ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {!page && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-line px-1 py-2 text-[12.5px] text-muted">
          <span>共 {total} 条</span>
          {footerStats}
        </div>
      )}

      {page && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-line px-1 py-2 text-[12.5px] text-muted">
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>
              {page?.showTotal
                ? page.showTotal(total, [(current - 1) * pageSize + 1, Math.min(current * pageSize, total)])
                : `共 ${total} 条`}
              {" · "}第 {current} / {pages} 页
            </span>
            {footerStats}
          </span>
          <div className="flex items-center gap-2">
            {page.showSizeChanger && (
              <select aria-label="每页条数" value={pageSize} className="h-7 rounded-md border border-line bg-surface px-1" onChange={(event) => page.onChange?.(1, Number(event.target.value))}>
                {[10, 20, 50, 100].map((size) => <option key={size} value={size}>{size} 条/页</option>)}
              </select>
            )}
            <Button size="xs" variant="secondary" disabled={current <= 1} onClick={() => page.onChange?.(current - 1, pageSize)}>上一页</Button>
            <Button size="xs" variant="secondary" disabled={current >= pages} onClick={() => page.onChange?.(current + 1, pageSize)}>下一页</Button>
          </div>
        </div>
      )}
      {/*
        离屏探针：结构列（操作 / 开关 / 枚举）按真实渲染内容量宽度。
        表是 table-fixed，声明值不会自适应内容，只能量一遍再写回 <col>。
        表头块把排序箭头与漏斗的空位一起算进去，列名和图标不会被自己挤掉。
      */}
      {/* 探针自身必须 0 高并裁剪：联邦窗口的 `.federation-app` 带 transform，会成为 fixed
          后代的包含块；这一整列测量内容（可高达上千 px）会把 `.win-body` 的滚动区撑开，
          窗口就能滚到下方大片空白。height:0 + overflow:hidden 不影响子元素布局尺寸，
          offsetWidth 照常可量。 */}
      <div ref={fitProbeRef} aria-hidden className="pointer-events-none fixed top-0 left-[-99999px] opacity-0" style={{ height: 0, overflow: "hidden" }}>
        {visible.filter(({ column, key }) => isStructColumn(column, key)).map(({ column, key, sortField }) => (
          <div key={key} data-fit-key={key}>
            <div className="spec-th flex w-max items-center gap-1">
              <span className="whitespace-nowrap">{column.title}</span>
              {sortField && sortableApi ? <span className="text-[11px]">↕</span> : null}
              {onColumnFiltersChange && filterables.has(key) ? <span className="inline-block h-[18px] w-[18px]" /> : null}
            </div>
            {rows.slice(0, 12).map(({ record }, rowIndex) => (
              <div key={rowIndex} className={cn("spec-td", "w-max whitespace-nowrap")}>
                {column.render ? column.render(valueAt(record, column.dataIndex), record, rowIndex) : null}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

export default SpecTable;

/**
 * 本地行过滤：直接吃 `SpecColumn` 声明，判定仍走 `crud/column-filter` 那一套。
 *
 * 客户端已全量取数的表（桌面宿主这类一次拉全的列表）用它：表头漏斗改 `columnFilters`，
 * 这里出结果，不经过后端。`read` 缺省按列 key 取同名字段；派生列（地址展开、计数）传 `read`。
 */
export function filterSpecRows<T extends object>(
  rows: readonly T[],
  columns: SpecColumn<T>[],
  values: ColumnFilterValues,
  read?: (row: T, key: string, part?: ResolvedColumnSubFilter) => unknown,
): T[] {
  const filterable = specFilterableColumns(columns).map((item) => item.column);
  return filterRowsByColumnFilters(
    rows,
    filterable,
    values,
    read ? (row, column, part) => read(row, String(column.key), part) : undefined,
  );
}
