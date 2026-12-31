/**
 * 列筛选（表头漏斗）的类型、参数拼装与文案。
 *
 * 与 `filters.ts` 的分工已经收敛：能对应到数据库列的筛选条件一律做成列筛选，
 * 筛选行只留「跨列关键字」这类没有单独列的条件。
 *
 * 两者最后落到同一套 Bean Searcher 参数（`字段-op` / `字段-0…`），由 `search/page` 承载。
 * 后端解析不出数据库列的字段会被静默忽略，所以计算列（URN、权限数、登录时长）不要声明 `filter`。
 *
 * 列表的筛选参数一律随分页请求发给后端（`specColumnFilterParams`），页面上不要再用
 * `filterRowsByColumnFilters` 过滤一页数据 —— 那样只能筛当前页，`total` 也会说谎。
 * `filterRowsByColumnFilters` 只服务于「不分页的全量快照」视图（统计卡片、下拉候选）。
 */

import type { PageQuery } from "@/lib/api-types";
import { formatRangeText, parseRangeValue, rangeValueToMs } from "@/lib/date-range";
import { toSnakeCase } from "./column-sort";
import type { CrudDateRange, CrudFilterOption } from "./filters";

/**
 * 列筛选的声明。
 *
 * - 布尔简写 `filter: true`：字段名按 `sortKey` → key→snake_case 推断，控件与运算符按列类型推断；
 * - 对象形式：覆盖字段名、静态/异步枚举选项、时间精度、文本匹配方式与空值口径。
 *
 * 同一字段不要在 `filters` 与列筛选里重复声明：参数同名，后合并的列筛选会覆盖筛选行的值。
 */
/** 列类型：决定列筛选控件与运算符，也用于单元格渲染。 */
export type ColumnFilterType = "text" | "code" | "datetime" | "date" | "boolean" | "id" | "number" | "tree";

/**
 * 「数据库值筛选」声明：列筛选面板从服务端按当前范围取该列的去重值供勾选。
 *
 * 需要后端 DTO 字段标注 `@values` 白名单，且页面用 `CrudPage`（注入 `loadColumnValues`）；
 * 不满足时面板自动退回原有的条件输入，不影响原行为。
 */
export interface CrudColumnDbValues {
  /** 一次取回的值上限，缺省 50，服务端最大 200。 */
  limit?: number;
  /** 是否返回并显示每个值的命中行数，缺省 false。 */
  withCount?: boolean;
}

/** 解析后的数据库值筛选配置。 */
export interface ResolvedDbValues {
  limit: number;
  withCount: boolean;
}

/**
 * 数据库值筛选返回的单个值 / 值清单。
 *
 * 与 `@/lib/crud-api` 的 `ColumnValuesResult` 结构一致；这里单独声明而不 import，
 * 是因为 uiam-web 只同步共享元件（components profile）不带 `crud-api.ts`。
 */
export interface ColumnValueOption {
  value: string;
  count?: number;
}

export interface ColumnValuesResult {
  field: string;
  values: ColumnValueOption[];
  hasEmpty: boolean;
  truncated: boolean;
}

/** 列筛选「数据库值筛选」的取数适配器：由 `CrudPage` 注入（已绑定资源前缀与页面固定范围）。 */
export type ColumnValuesLoader = (query: {
  field: string;
  keyword?: string;
  limit?: number;
  withCount?: boolean;
}) => Promise<ColumnValuesResult>;

/**
 * 合并「数据库值筛选」关键字搜索命中的候选值。
 *
 * - 基值清单（当前范围前 `limit` 条）里同时按数据库原值与 `options` 展示标签匹配；
 * - 基值被截断时，当前范围的实际值没有取全，单靠基值会漏掉展示标签命中但不在前 `limit`
 *   条里的值（例如「人员档案」列的值是人员 ID，按姓名搜「张」时张姓人员的 ID 可能排在 50 条之后）。
 *   这时用完整的 `options` 标签 / 原值匹配补齐，保证按名称搜得到；
 * - 基值未截断时，当前范围的值已经全在基值里，不再引入范围外的 `options` 项，避免把库里
 *   没出现过的值列出来；
 * - 最后并入服务端按数据库原值 `_value` 命中的结果，按 value 去重；同一值的基值命中带 count 时保留。
 */
export function mergeColumnValueSearchMatches(params: {
  base: { values: ColumnValueOption[]; truncated: boolean } | null;
  options?: ReadonlyArray<{ value: string; label: string }>;
  keyword: string;
  serverValues: ColumnValueOption[];
}): ColumnValueOption[] {
  const needle = params.keyword.trim().toLowerCase();
  if (!needle) return [];
  const labelOf = new Map<string, string>();
  for (const option of params.options ?? []) {
    if (!labelOf.has(option.value)) labelOf.set(option.value, option.label);
  }
  const matches = (value: string) =>
    value.toLowerCase().includes(needle) ||
    (labelOf.get(value)?.toLowerCase().includes(needle) ?? false);
  const merged: ColumnValueOption[] = [];
  const seen = new Set<string>();
  const push = (item: ColumnValueOption) => {
    if (seen.has(item.value)) return;
    seen.add(item.value);
    merged.push(item);
  };
  for (const item of params.base?.values ?? []) {
    if (matches(item.value)) push(item);
  }
  if (params.base?.truncated) {
    for (const [value, label] of labelOf) {
      if (matches(value) || label.toLowerCase().includes(needle)) push({ value });
    }
  }
  for (const item of params.serverValues) push(item);
  return merged;
}

/** 树形筛选节点：`value` 是页面自定义的不透明字符串，`label` 用于面板与条件标签展示。 */
export interface ColumnFilterTreeNode {
  value: string;
  label: string;
  children?: ColumnFilterTreeNode[];
  /** 仅作分组标题、不可选中（例如按来源分组时的来源节点）；缺省可选。 */
  selectable?: boolean;
  disabled?: boolean;
}

/**
 * 树形筛选配置（`type: "tree"` 时生效，写了它也可省略 type）。
 *
 * 适用于「分级体系 / 级别」「来源 / 分组」这类有层级、且选中不同层级要落到不同查询字段
 * 的条件：面板内是带搜索的树，单选，选中值是页面自定义的不透明字符串；
 * 值 → 后端参数由 `toParams` 决定，因此不绑定某一种编码规则。
 */
export interface CrudColumnFilterTree {
  /** 树数据；页面按当前范围（来源、租户等）构建，列每次渲染重建即可。 */
  data: ColumnFilterTreeNode[];
  /** 选中值 → 后端查询参数；缺省 `params[field] = value`。 */
  toParams?: (value: string) => PageQuery;
  /** 条件标签里的展示文案；缺省从 `data` 按 value 查 label，再退回原值。 */
  valueLabel?: (value: string) => string;
  /** 本地行过滤（全量快照视图）：选中值是否命中该行；缺省 `String(raw) === value`。 */
  match?: (value: string, raw: unknown) => boolean;
  /** 面板底部说明；缺省「单选；点已选节点可取消。」。 */
  hint?: string;
  /** 面板搜索框占位文案；缺省「搜索节点」。 */
  placeholder?: string;
  /** 默认展开全部节点，缺省 true。 */
  defaultExpandAll?: boolean;
}

export interface CrudColumnFilter {
  /** 后端字段名，缺省 `sortKey` → key 转 snake_case。 */
  field?: string;
  /** 该条件的列类型：覆盖列自身的 `type`，组合列的子项必须靠它声明各自控件。 */
  type?: ColumnFilterType;
  /** 枚举列的静态选项；与 `loadOptions` 二选一，静态优先。 */
  options?: CrudFilterOption[];
  /** 枚举列的异步选项（应用、角色这类动态数据）。 */
  loadOptions?: () => Promise<CrudFilterOption[]>;
  /**
   * 开启「数据库值筛选」：面板从服务端取该列去重值（可搜索、多选取「或」），
   * 仍按现有等值 / `il` 参数下发。仅对文本类（含编码 / ID）与枚举列生效。
   */
  dbValues?: boolean | CrudColumnDbValues;
  /** 时间列的精度：`datetime` 选到分，缺省按列类型推断（`datetime` 列用分，其余按天）。 */
  precision?: "date" | "datetime";
  /** 文本列是否忽略大小写，缺省 `true`。 */
  ignoreCase?: boolean;
  /** 文本列改成等值匹配；`id` 类型列缺省即等值。 */
  exact?: boolean;
  /** 输入框占位文案，缺省「输入关键词」。 */
  placeholder?: string;
  /**
   * 该列是否必填。必填列不提供「为空 / 不为空」——永远不会命中，只是给面板添乱。
   *
   * 缺省按页面 `fields` 里同名字段的 `required` 判断（表单必填即落库非空），
   * 布尔列（启用 / 显示 / 锁定这类开关）也当作必填，因为只有两态、没有「空」的语义；
   * 确实要留空值条件的列（历史数据可能为空的字符列）显式写 `required: false`。
   */
  required?: boolean;
  /**
   * 布尔列两个取值的中文文案（开关列用「启用 / 停用」这类业务词），缺省「是 / 否」。
   */
  booleanLabels?: { on: string; off: string };
  /**
   * 「为空 / 不为空」的 SQL 口径，缺省按列类型推断：
   * - `blank` → `ey` / `ny`，即 `IS NULL OR = ''`，只对字符列安全；
   * - `null` → `nl` / `nn`，即 `IS NULL`，数值 / 布尔 / 时间列必须走这个口径，
   *   否则 Postgres 会拿 `''` 和整数/时间比较而报错（22007 / 22P02）。
   */
  emptyOp?: "blank" | "null";
  /**
   * 一列展示多个后端字段时的子条件声明（如「事件编码 / 名称」同时挂 `event_code`、`name`）。
   *
   * - 每个子项就是一套完整的单字段筛选声明，必须显式写 `field` 与 `label`，不能从列 key 推断；
   * - 面板里按子字段分区各自出控件，未填写的子项不下发参数（等价于只筛填了的字段）；
   * - 子项之间是 AND（当前后端 Bean Searcher 扁平参数天然按字段 AND），同一枚举子项多选仍是 OR。
   */
  fields?: CrudColumnSubFilter[];
  /** 树形筛选：与 `type: "tree"` 搭配，写了它就按树筛选。 */
  tree?: CrudColumnFilterTree;
}

/** 组合列里的单个子字段筛选声明：沿用单字段列筛选的全部选项，字段名与标签必填。 */
export interface CrudColumnSubFilter extends Omit<CrudColumnFilter, "field" | "fields"> {
  /** 面板里的子字段标签（如「名称」「事件编码」）。 */
  label: string;
  /** 子项的后端字段名（DB 列名 snake_case）。 */
  field: string;
}

/** 一列筛选取值。每种取值自带 `kind`，与解析出的列种类对不上时整列跳过。 */
export type ColumnFilterValue =
  | { kind: "text"; text: string }
  | { kind: "number"; range: CrudDateRange }
  | { kind: "date"; range: CrudDateRange }
  | { kind: "enum"; values: string[] }
  /** 文本类列（编码 / ID）勾选服务端去重值：拼参口径与 `enum` 完全一致。 */
  | { kind: "values"; values: string[] }
  | { kind: "boolean"; value: string }
  | { kind: "empty"; mode: "blank" | "filled" }
  /** 树形筛选：选中节点的不透明值。 */
  | { kind: "tree"; value: string }
  /** 组合列：按子字段 `field` 索引各自的条件，只保留生效的子项。 */
  | { kind: "multi"; values: Record<string, ColumnFilterValue> };

/** 按列 key 索引的列筛选状态。 */
export type ColumnFilterValues = Record<string, ColumnFilterValue>;

export type ColumnFilterKind = "text" | "number" | "date" | "boolean" | "enum" | "tree" | "multi";

/** 组合列里解析好的单个子字段筛选。 */
export interface ResolvedColumnSubFilter {
  /** 子项键：后端字段名（`value.values` 按它索引）。 */
  key: string;
  label: string;
  resolved: ResolvedColumnFilter;
}

/** 解析后的树形筛选配置。 */
export interface ResolvedColumnFilterTree {
  nodes: ColumnFilterTreeNode[];
  defaultExpandAll: boolean;
  hint?: string;
  placeholder?: string;
  toParams?: (value: string) => PageQuery;
  valueLabel?: (value: string) => string;
  match?: (value: string, raw: unknown) => boolean;
}

/** 解析后的列筛选：只保留拼参数与渲染控件需要的信息。 */
export interface ResolvedColumnFilter {
  kind: ColumnFilterKind;
  field: string;
  precision: "date" | "datetime";
  ignoreCase: boolean;
  exact: boolean;
  emptyOp: "blank" | "null";
  booleanLabels: { on: string; off: string };
  /** 是否提供「为空 / 不为空」，由 `required` 与页面必填字段推断。 */
  allowEmpty: boolean;
  options?: CrudFilterOption[];
  loadOptions?: () => Promise<CrudFilterOption[]>;
  /** 数据库值筛选配置；未声明或列类型不支持时为 undefined。 */
  dbValues?: ResolvedDbValues;
  placeholder?: string;
  /** `kind === "tree"` 时的树数据与映射。 */
  tree?: ResolvedColumnFilterTree;
  /** `kind === "multi"` 时的子字段筛选（按声明顺序）。 */
  parts?: ResolvedColumnSubFilter[];
}

/** `buildColumnFilterParams` / `hasActiveColumnFilters` 只需要列上的这几个字段，避免依赖整个 CrudColumn。 */
export interface ColumnFilterableColumn {
  /** 列的键；与 `ColumnType.key` 同口径（数字 key 也允许，内部按字符串处理）。 */
  key: string | number;
  label?: string;
  type?: ColumnFilterType;
  sortKey?: string;
  /** 状态开关列（启用 / 显示这类）：声明了 toggle 就是布尔列，即使没写 `type`。 */
  toggle?: unknown;
  filter?: boolean | CrudColumnFilter;
}

/**
 * 未声明的列返回 null；声明了才可能出现漏斗。
 *
 * `requiredFields` 是页面表单里必填字段的 snake_case 名，用来推断「这一列允不允许为空」；
 * 不传时按列自身声明判断（拼参数与条件标签不需要这个信息）。
 */
function resolveSingleColumnFilter(options: {
  def: CrudColumnFilter;
  columnType?: ColumnFilterType;
  toggle?: unknown;
  fallbackField: string;
  context?: { requiredFields?: ReadonlySet<string> };
}): ResolvedColumnFilter {
  const { def, columnType, toggle, fallbackField, context } = options;
  const type = def.type ?? columnType ?? "text";
  const enumLike = Boolean(def.options?.length || def.loadOptions);
  // 树形筛选优先于枚举推断：树节点本身也是一组取值，但面板要展示层级而不是平铺勾选。
  const treeLike = Boolean(def.tree) || type === "tree";
  // 开关列（`toggle`）在表格里被挑出来右固定，页面通常不写 `type`：它一定是布尔列。
  const booleanLike =
    !treeLike &&
    (type === "boolean" ||
      (columnType === undefined && def.type === undefined && toggle !== undefined));
  const kind: ColumnFilterKind = treeLike
    ? "tree"
    : enumLike
      ? "enum"
      : booleanLike
        ? "boolean"
        : type === "number"
          ? "number"
          : type === "datetime" || type === "date"
            ? "date"
            : "text";
  const numericLike = type === "number" || type === "datetime" || type === "date" || booleanLike;
  // 数据库值筛选只对离散值列有意义：纯数值范围（无 options/loadOptions）、时间与布尔列不看值清单。
  // 数值型 ID / 编码 / 枚举列（带 options 或 loadOptions 做值→名称映射，如 person_type、group_id）
  // 仍按枚举列处理，允许数据库值筛选并提供「为空」条件。树形筛选自己取树节点，不走值清单。
  const rangeOnly = (type === "number" && !enumLike) || type === "datetime" || type === "date" || booleanLike;
  const dbValues =
    def.dbValues && !rangeOnly && !treeLike
      ? {
          limit: Math.min(200, Math.max(1, Math.trunc(def.dbValues === true ? 50 : (def.dbValues.limit ?? 50)))),
          withCount: def.dbValues !== true && Boolean(def.dbValues.withCount),
        }
      : undefined;
  const field = def.field ?? fallbackField;
  /**
   * 静态枚举列不给「为空 / 不为空」：取值只能落在有限集合里，写「不为空」等价于全选，
   * 写「为空」等价于查一条脏数据，两个选项都只是给面板添乱。布尔列同理。
   * 树形筛选的值是节点编码，空值口径由节点值自行表达，不提供空值档位。
   * 声明了 `dbValues` 的列不在此列：`options` 只用于值→名称映射，空值是否出现以
   * 服务端 `hasEmpty` 为准，可空列仍需提供「（为空）」。
   */
  const allowEmpty =
    kind === "tree" || (kind === "enum" && !dbValues)
      ? false
      : def.required === undefined
        ? !(kind === "boolean" || context?.requiredFields?.has(toSnakeCase(field)))
        : !def.required;
  return {
    kind,
    allowEmpty,
    field,
    precision: def.precision ?? (type === "datetime" ? "datetime" : "date"),
    ignoreCase: def.ignoreCase ?? true,
    exact: def.exact ?? type === "id",
    emptyOp: def.emptyOp ?? (numericLike ? "null" : "blank"),
    booleanLabels: def.booleanLabels ?? { on: "是", off: "否" },
    options: def.options,
    loadOptions: def.loadOptions,
    dbValues,
    placeholder: def.placeholder,
    tree: treeLike
      ? {
          nodes: def.tree?.data ?? [],
          defaultExpandAll: def.tree?.defaultExpandAll ?? true,
          hint: def.tree?.hint,
          placeholder: def.tree?.placeholder,
          toParams: def.tree?.toParams,
          valueLabel: def.tree?.valueLabel,
          match: def.tree?.match,
        }
      : undefined,
  };
}

export function resolveColumnFilter(
  column: ColumnFilterableColumn,
  context?: { requiredFields?: ReadonlySet<string> },
): ResolvedColumnFilter | null {
  if (!column.filter) return null;
  const def = column.filter === true ? {} : column.filter;
  if (def.fields) {
    const parts: ResolvedColumnSubFilter[] = [];
    const seen = new Set<string>();
    for (const sub of def.fields) {
      const field = sub.field?.trim();
      // 组合列的子项必须显式给字段名；同字段重复声明以后出现的为准会互相覆盖，直接去重
      if (!field || seen.has(field)) continue;
      seen.add(field);
      parts.push({
        key: field,
        label: sub.label?.trim() || field,
        resolved: resolveSingleColumnFilter({
          def: sub,
          columnType: column.type,
          fallbackField: field,
          context,
        }),
      });
    }
    if (parts.length === 0) return null;
    const head = parts[0].resolved;
    return {
      kind: "multi",
      field: head.field,
      precision: head.precision,
      ignoreCase: head.ignoreCase,
      exact: head.exact,
      emptyOp: head.emptyOp,
      booleanLabels: head.booleanLabels,
      allowEmpty: false,
      tree: head.tree,
      parts,
    };
  }
  return resolveSingleColumnFilter({
    def,
    columnType: column.type,
    toggle: column.toggle,
    fallbackField: def.field ?? column.sortKey ?? toSnakeCase(String(column.key)),
    context,
  });
}

/** 单个取值是否生效；空白文本、空数组、两端皆空的区间都不算。 */
export function isColumnFilterActive(
  value: ColumnFilterValue | undefined,
): value is ColumnFilterValue {
  if (value === undefined) return false;
  switch (value.kind) {
    case "text":
      return value.text.trim() !== "";
    case "number":
    case "date":
      return Boolean(value.range.start || value.range.end);
    case "enum":
    case "values":
      return value.values.length > 0;
    case "boolean":
      return value.value !== "";
    case "empty":
      return true;
    case "tree":
      return value.value !== "";
    case "multi":
      return Object.values(value.values).some((item) => isColumnFilterActive(item));
  }
}

/** 是否有任意列处于筛选状态；与筛选行共用「重置」与手动排序禁用逻辑。 */
export function hasActiveColumnFilters(
  columns: ColumnFilterableColumn[],
  values: ColumnFilterValues,
): boolean {
  return columns.some(
    (column) => resolveColumnFilter(column) !== null && isColumnFilterActive(values[String(column.key)]),
  );
}

/** 当前激活的列筛选（按列声明顺序），用于筛选行上的条件标签。 */
export function activeColumnFilters(
  columns: ColumnFilterableColumn[],
  values: ColumnFilterValues,
): { key: string; label: string }[] {
  const result: { key: string; label: string }[] = [];
  for (const column of columns) {
    if (!resolveColumnFilter(column)) continue;
    const text = describeColumnFilter(column, values[String(column.key)]);
    if (!text) continue;
    result.push({ key: String(column.key), label: `${column.label ?? column.key}${text}` });
  }
  return result;
}

function numberOrUndefined(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/** 「为空 / 不为空」对应的运算符：el 口径看解析结果，不在这里判断列类型。 */
function emptyOperator(emptyOp: "blank" | "null", mode: "blank" | "filled"): string {
  if (emptyOp === "null") return mode === "blank" ? "nl" : "nn";
  return mode === "blank" ? "ey" : "ny";
}

/**
 * 把列筛选序列化成 `search/page` 的参数。
 *
 * - 文本：默认 `ct` + `ic=true`，`exact` 时直接等值；
 * - 数值 / 时间：两端都有 → `bt`，只有一端降级为 `ge` / `le`（与筛选行的时间范围同口径）；
 * - 枚举：一个值直接等值，多个值走 `il` + `字段-0…N`（同字段多值即 IN，语义为「或」）；
 * - 布尔：等值；
 * - 为空 / 不为空：`ey`/`ny`（字符列）或 `nl`/`nn`（数值、时间、布尔列），不带值。
 *
 * 非法输入（数值列里写了非数字、时间范围只有非法值）整列跳过，不把必然失败的查询发出去。
 */
function applySingleColumnFilterParams(
  params: PageQuery,
  resolved: ResolvedColumnFilter,
  value: ColumnFilterValue | undefined,
): void {
  if (resolved.kind === "multi" || !isColumnFilterActive(value)) return;
  // 列种类变了（页面改了 type / options）时旧状态不再适用，直接丢弃；
  // `values` 是文本类列的数据库值多选，与 `enum` 共用同一套「等值 / il」拼参。
  const valuesKind = value.kind === "values" && (resolved.kind === "text" || resolved.kind === "enum");
  if (value.kind !== "empty" && value.kind !== resolved.kind && !valuesKind) return;
  const field = resolved.field;

  switch (value.kind) {
    case "empty": {
      params[`${field}-op`] = emptyOperator(resolved.emptyOp, value.mode);
      break;
    }
    case "text": {
      if (resolved.exact) {
        params[field] = value.text;
        break;
      }
      params[`${field}-op`] = "ct";
      if (resolved.ignoreCase) params[`${field}-ic`] = "true";
      params[`${field}-0`] = value.text;
      break;
    }
    case "enum":
    case "values": {
      if (value.values.length === 1) {
        params[field] = value.values[0];
        break;
      }
      params[`${field}-op`] = "il";
      value.values.forEach((item, index) => {
        params[`${field}-${index}`] = item;
      });
      break;
    }
    case "boolean": {
      params[field] = value.value;
      break;
    }
    case "number": {
      const start = numberOrUndefined(value.range.start);
      const end = numberOrUndefined(value.range.end);
      if (start !== undefined && end !== undefined) {
        params[`${field}-op`] = "bt";
        params[`${field}-0`] = start;
        params[`${field}-1`] = end;
      } else if (start !== undefined) {
        params[`${field}-op`] = "ge";
        params[`${field}-0`] = start;
      } else if (end !== undefined) {
        params[`${field}-op`] = "le";
        params[`${field}-0`] = end;
      }
      break;
    }
    case "date": {
      const start = rangeValueToMs(value.range.start, resolved.precision, "start");
      const end = rangeValueToMs(value.range.end, resolved.precision, "end");
      if (start !== undefined && end !== undefined) {
        params[`${field}-op`] = "bt";
        params[`${field}-0`] = start;
        params[`${field}-1`] = end;
      } else if (start !== undefined) {
        params[`${field}-op`] = "ge";
        params[`${field}-0`] = start;
      } else if (end !== undefined) {
        params[`${field}-op`] = "le";
        params[`${field}-0`] = end;
      }
      break;
    }
    case "tree": {
      if (resolved.tree?.toParams) {
        Object.assign(params, resolved.tree.toParams(value.value));
      } else {
        params[field] = value.value;
      }
      break;
    }
  }
}

export function buildColumnFilterParams(
  columns: ColumnFilterableColumn[],
  values: ColumnFilterValues,
): PageQuery {
  const params: PageQuery = {};
  for (const column of columns) {
    const resolved = resolveColumnFilter(column);
    if (!resolved) continue;
    const value = values[String(column.key)];
    if (!isColumnFilterActive(value)) continue;
    if (resolved.kind === "multi") {
      if (value.kind !== "multi") continue;
      for (const part of resolved.parts ?? []) {
        applySingleColumnFilterParams(params, part.resolved, value.values[part.key]);
      }
      continue;
    }
    applySingleColumnFilterParams(params, resolved, value);
  }
  return params;
}

/** 枚举值转成可读文案：有选项时用选项名，没有时退回原值。 */
function enumLabels(resolved: ResolvedColumnFilter, values: string[]): string[] {
  return values.map((value) => resolved.options?.find((item) => item.value === value)?.label ?? value);
}

/** 在树里按 value 找 label；找不到返回 undefined。 */
function findTreeLabel(nodes: ColumnFilterTreeNode[] | undefined, value: string): string | undefined {
  if (!nodes) return undefined;
  for (const node of nodes) {
    if (node.value === value) return node.label;
    const hit = findTreeLabel(node.children, value);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** 树形筛选选中值的展示文案：优先页面给的 valueLabel，其次从树节点里查，最后退回原值。 */
export function treeFilterValueLabel(tree: ResolvedColumnFilterTree | undefined, value: string): string {
  return tree?.valueLabel?.(value) ?? findTreeLabel(tree?.nodes, value) ?? value;
}

/** 条件标签里的一句话说明，例如「包含「abc」」「属于「启用、停用」」「为空」。 */
/** 单个（非组合）筛选条件的一句话说明。 */
function describeResolvedColumnFilter(
  resolved: ResolvedColumnFilter,
  value: ColumnFilterValue | undefined,
): string | null {
  if (resolved.kind === "multi" || !isColumnFilterActive(value)) return null;
  if (value.kind === "multi") return null;
  const valuesKind = value.kind === "values" && (resolved.kind === "text" || resolved.kind === "enum");
  if (value.kind !== "empty" && value.kind !== resolved.kind && !valuesKind) return null;

  switch (value.kind) {
    case "empty":
      return value.mode === "blank" ? "为空" : "不为空";
    case "text":
      return `${resolved.exact ? "等于" : "包含"}「${value.text}」`;
    case "enum":
    case "values": {
      const labels = enumLabels(resolved, value.values);
      if (labels.length === 1) return `等于「${labels[0]}」`;
      const head = labels.slice(0, 3).join("、");
      return labels.length > 3 ? `属于「${head}」等 ${labels.length} 项` : `属于「${head}」`;
    }
    case "boolean":
      return `等于「${value.value === "true" ? "是" : "否"}」`;
    case "number": {
      const start = value.range.start?.trim();
      const end = value.range.end?.trim();
      if (start && end) return ` ${start} ~ ${end}`;
      if (start) return ` ≥ ${start}`;
      if (end) return ` ≤ ${end}`;
      return null;
    }
    case "date": {
      const text = formatRangeText(value.range, resolved.precision);
      return text ? ` ${text}` : null;
    }
    case "tree":
      return `等于「${treeFilterValueLabel(resolved.tree, value.value)}」`;
  }
}

/** 条件标签里的一句话说明，例如「包含「abc」」「属于「启用、停用」」「为空」。 */
export function describeColumnFilter(
  column: ColumnFilterableColumn,
  value: ColumnFilterValue | undefined,
): string | null {
  const resolved = resolveColumnFilter(column);
  if (!resolved || !isColumnFilterActive(value)) return null;
  if (resolved.kind === "multi") {
    if (value.kind !== "multi") return null;
    const texts = (resolved.parts ?? []).flatMap((part) => {
      const text = describeResolvedColumnFilter(part.resolved, value.values[part.key]);
      return text ? [`${part.label}${text}`] : [];
    });
    // 以冒号接在列名后：「事件编码 / 名称：事件编码包含「x」 且 名称包含「y」」
    return texts.length ? `：${texts.join(" 且 ")}` : null;
  }
  return describeResolvedColumnFilter(resolved, value);
}

/* ------------------------- 本地（客户端）过滤 ------------------------- */

/** 单元格值 → 毫秒；认毫秒时间戳、ISO 串与 `YYYY-MM-DD HH:mm` 这几类落库前的模样。 */
function cellMs(raw: unknown): number | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  const text = String(raw).trim();
  if (!text) return undefined;
  if (/^\d{10,}$/.test(text)) return Number(text);
  const parsed = parseRangeValue(text);
  return parsed ? parsed.getTime() : undefined;
}

/** 布尔单元格：后端可能给真布尔、0/1 或 "true"/"1" 这几种。 */
function cellBoolean(raw: unknown): boolean | undefined {
  if (raw === null || raw === undefined || raw === "") return undefined;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0;
  const text = String(raw).trim().toLowerCase();
  if (text === "true" || text === "1") return true;
  if (text === "false" || text === "0") return false;
  return undefined;
}

/** 子字段的 snake_case 字段名 → 内存行常用的 camelCase 键。 */
function camelCaseKey(field: string): string {
  return field.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

/** 组合列在内存行里取子字段值：先认 DB 列名（snake_case），再认 camelCase。 */
function valueFromRow(row: unknown, field: string): unknown {
  if (row === null || typeof row !== "object") return undefined;
  const record = row as Record<string, unknown>;
  if (field in record) return record[field];
  const camel = camelCaseKey(field);
  return camel !== field && camel in record ? record[camel] : undefined;
}

/** 单个解析好的筛选条件对内存单元格值的判定。 */
function matchResolvedColumnFilter(
  resolved: ResolvedColumnFilter,
  value: ColumnFilterValue | undefined,
  raw: unknown,
): boolean {
  if (resolved.kind === "multi" || !isColumnFilterActive(value)) return true;
  if (value.kind === "multi") return true;
  if (value.kind === "empty") {
    const blank = raw === null || raw === undefined || String(raw).trim() === "";
    return value.mode === "blank" ? blank : !blank;
  }
  if (resolved.kind === "text" && value.kind === "text") {
    const needle = value.text.trim();
    const haystack = raw === null || raw === undefined ? "" : String(raw);
    if (resolved.exact) {
      return resolved.ignoreCase
        ? haystack.toLowerCase() === needle.toLowerCase()
        : haystack === needle;
    }
    return resolved.ignoreCase
      ? haystack.toLowerCase().includes(needle.toLowerCase())
      : haystack.includes(needle);
  }
  if (
    (resolved.kind === "enum" || resolved.kind === "text") &&
    (value.kind === "enum" || value.kind === "values")
  ) {
    const text = raw === null || raw === undefined ? "" : String(raw);
    return value.values.includes(text);
  }
  if (resolved.kind === "tree" && value.kind === "tree") {
    if (resolved.tree?.match) return resolved.tree.match(value.value, raw);
    return raw !== null && raw !== undefined && String(raw) === value.value;
  }
  if (resolved.kind === "boolean" && value.kind === "boolean") {
    const actual = cellBoolean(raw);
    if (actual === undefined) return false;
    return actual === (value.value === "true");
  }
  if (resolved.kind === "number" && value.kind === "number") {
    const actual = Number(raw);
    if (!Number.isFinite(actual)) return false;
    const low = value.range.start?.trim() ? Number(value.range.start) : undefined;
    const high = value.range.end?.trim() ? Number(value.range.end) : undefined;
    if (low !== undefined && Number.isFinite(low) && actual < low) return false;
    if (high !== undefined && Number.isFinite(high) && actual > high) return false;
    return true;
  }
  if (resolved.kind === "date" && value.kind === "date") {
    const actual = cellMs(raw);
    if (actual === undefined) return false;
    // `datetime` 列上只写了日期（没有时分）时按整天算边界：`rangeValueToMs` 对这种值返回
    // undefined（它拼的是查询参数，缺时分就发不出去），本地过滤要的是"当天全落进来"。
    const dayEdge = (raw: string | undefined, edge: "start" | "end") => {
      if (!raw || !raw.trim()) return undefined;
      const exact = rangeValueToMs(raw, resolved.precision, edge);
      if (exact !== undefined) return exact;
      const parsed = parseRangeValue(raw);
      if (!parsed) return undefined;
      const startOfDay = new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()).getTime();
      return edge === "start" ? startOfDay : startOfDay + 86_400_000 - 1;
    };
    const low = dayEdge(value.range.start, "start");
    const high = dayEdge(value.range.end, "end");
    if (low !== undefined && actual < low) return false;
    if (high !== undefined && actual > high) return false;
    return true;
  }
  return true;
}

/**
 * 单列的单值匹配：与 `buildColumnFilterParams` 同一套语义，只是作用在**内存里的行**上。
 *
 * 客户端已全量取数的列表（桌面宿主、网关控制台这类一次拉全的页面）不能拼查询参数，
 * 但列筛选的「包含 / 等值 / 区间 / 属于 / 为空」口径必须和后端查询完全一致，否则同一个
 * 表头漏斗换个页面就换了含义。所以判定留在这里，页面只声明列。
 *
 * 组合列（声明了 `fields`）时 `raw` 传整行对象：按子字段的 snake_case / camelCase 键取值，
 * 子项之间 AND；单字段列仍传单元格值。列没声明筛选、取值未生效、或取值种类与该列种类
 * 对不上时返回 `true`（不参与过滤）。
 */
export function matchColumnFilter(
  column: ColumnFilterableColumn,
  value: ColumnFilterValue | undefined,
  raw: unknown,
): boolean {
  const resolved = resolveColumnFilter(column);
  if (!resolved || !isColumnFilterActive(value)) return true;
  if (resolved.kind === "multi") {
    if (value.kind !== "multi") return true;
    return (resolved.parts ?? []).every((part) => {
      const subValue = value.values[part.key];
      if (!isColumnFilterActive(subValue)) return true;
      return matchResolvedColumnFilter(part.resolved, subValue, valueFromRow(raw, part.resolved.field));
    });
  }
  return matchResolvedColumnFilter(resolved, value, raw);
}

/**
 * 按列筛选过滤内存行。缺省按列的 `key` 取同名字段（内存数据通常是 camelCase，与列 key 同名）；
 * 数据形状与列 key 不一致时传 `read`。组合列的子字段缺省按字段名的 snake_case / camelCase
 * 从行里取，需要自定义时 `read` 的第三个参数会拿到子字段信息。
 *
 * 与 `SpecTable` 的 `columnFilters` 配对使用：表头漏斗改状态，这里出结果，
 * 中间不经过后端，口径却与拼参数那条路共用同一份判定。
 */
export function filterRowsByColumnFilters<T>(
  rows: readonly T[],
  columns: ColumnFilterableColumn[],
  values: ColumnFilterValues,
  read?: (row: T, column: ColumnFilterableColumn, part?: ResolvedColumnSubFilter) => unknown,
): T[] {
  const active = columns.filter(
    (column) => resolveColumnFilter(column) !== null && isColumnFilterActive(values[String(column.key)]),
  );
  if (active.length === 0) return [...rows];
  return rows.filter((row) =>
    active.every((column) => {
      const resolved = resolveColumnFilter(column);
      if (!resolved) return true;
      const value = values[String(column.key)];
      if (resolved.kind === "multi") {
        if (value?.kind !== "multi") return true;
        return (resolved.parts ?? []).every((part) => {
          const subValue = value.values[part.key];
          if (!isColumnFilterActive(subValue)) return true;
          const raw = read ? read(row, column, part) : valueFromRow(row, part.resolved.field);
          return matchResolvedColumnFilter(part.resolved, subValue, raw);
        });
      }
      const raw = read
        ? read(row, column)
        : (row as Record<string, unknown>)[String(column.key)];
      return matchResolvedColumnFilter(resolved, value, raw);
    }),
  );
}
