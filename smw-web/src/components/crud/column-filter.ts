/**
 * 列筛选（表头漏斗）的类型、参数拼装与文案。
 *
 * 与 `filters.ts` 的分工已经收敛：能对应到数据库列的筛选条件一律做成列筛选，
 * 筛选行只留「跨列关键字」这类没有单独列的条件。
 *
 * 两者最后落到同一套 Bean Searcher 参数（`字段-op` / `字段-0…`），由 `search/page` 承载。
 * 后端解析不出数据库列的字段会被静默忽略，所以计算列（URN、权限数、登录时长）不要声明 `filter`。
 */

import type { PageQuery } from "@/lib/api-types";
import { formatRangeText, rangeValueToMs } from "@/lib/date-range";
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
export type ColumnFilterType = "text" | "code" | "datetime" | "date" | "boolean" | "id" | "number";

export interface CrudColumnFilter {
  /** 后端字段名，缺省 `sortKey` → key 转 snake_case。 */
  field?: string;
  /** 枚举列的静态选项；与 `loadOptions` 二选一，静态优先。 */
  options?: CrudFilterOption[];
  /** 枚举列的异步选项（应用、角色这类动态数据）。 */
  loadOptions?: () => Promise<CrudFilterOption[]>;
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
   * 「为空 / 不为空」的 SQL 口径，缺省按列类型推断：
   * - `blank` → `ey` / `ny`，即 `IS NULL OR = ''`，只对字符列安全；
   * - `null` → `nl` / `nn`，即 `IS NULL`，数值 / 布尔 / 时间列必须走这个口径，
   *   否则 Postgres 会拿 `''` 和整数/时间比较而报错（22007 / 22P02）。
   */
  emptyOp?: "blank" | "null";
}

/** 一列筛选取值。每种取值自带 `kind`，与解析出的列种类对不上时整列跳过。 */
export type ColumnFilterValue =
  | { kind: "text"; text: string }
  | { kind: "number"; range: CrudDateRange }
  | { kind: "date"; range: CrudDateRange }
  | { kind: "enum"; values: string[] }
  | { kind: "boolean"; value: string }
  | { kind: "empty"; mode: "blank" | "filled" };

/** 按列 key 索引的列筛选状态。 */
export type ColumnFilterValues = Record<string, ColumnFilterValue>;

export type ColumnFilterKind = "text" | "number" | "date" | "boolean" | "enum";

/** 解析后的列筛选：只保留拼参数与渲染控件需要的信息。 */
export interface ResolvedColumnFilter {
  kind: ColumnFilterKind;
  field: string;
  precision: "date" | "datetime";
  ignoreCase: boolean;
  exact: boolean;
  emptyOp: "blank" | "null";
  /** 是否提供「为空 / 不为空」，由 `required` 与页面必填字段推断。 */
  allowEmpty: boolean;
  options?: CrudFilterOption[];
  loadOptions?: () => Promise<CrudFilterOption[]>;
  placeholder?: string;
}

/** `buildColumnFilterParams` / `hasActiveColumnFilters` 只需要列上的这几个字段，避免依赖整个 CrudColumn。 */
export interface ColumnFilterableColumn {
  key: string;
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
export function resolveColumnFilter(
  column: ColumnFilterableColumn,
  context?: { requiredFields?: ReadonlySet<string> },
): ResolvedColumnFilter | null {
  if (!column.filter) return null;
  const def = column.filter === true ? {} : column.filter;
  const type = column.type ?? "text";
  const enumLike = Boolean(def.options?.length || def.loadOptions);
  // 开关列（`toggle`）在表格里被挑出来右固定，页面通常不写 `type`：它一定是布尔列。
  const booleanLike = type === "boolean" || (column.type === undefined && column.toggle !== undefined);
  const kind: ColumnFilterKind = enumLike
    ? "enum"
    : booleanLike
      ? "boolean"
      : type === "number"
        ? "number"
        : type === "datetime" || type === "date"
          ? "date"
          : "text";
  const numericLike = type === "number" || type === "datetime" || type === "date" || booleanLike;
  const field = def.field ?? column.sortKey ?? toSnakeCase(column.key);
  const allowEmpty =
    def.required === undefined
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
    options: def.options,
    loadOptions: def.loadOptions,
    placeholder: def.placeholder,
  };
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
      return value.values.length > 0;
    case "boolean":
      return value.value !== "";
    case "empty":
      return true;
  }
}

/** 是否有任意列处于筛选状态；与筛选行共用「重置」与手动排序禁用逻辑。 */
export function hasActiveColumnFilters(
  columns: ColumnFilterableColumn[],
  values: ColumnFilterValues,
): boolean {
  return columns.some(
    (column) => resolveColumnFilter(column) !== null && isColumnFilterActive(values[column.key]),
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
    const text = describeColumnFilter(column, values[column.key]);
    if (!text) continue;
    result.push({ key: column.key, label: `${column.label ?? column.key}${text}` });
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
export function buildColumnFilterParams(
  columns: ColumnFilterableColumn[],
  values: ColumnFilterValues,
): PageQuery {
  const params: PageQuery = {};
  for (const column of columns) {
    const resolved = resolveColumnFilter(column);
    if (!resolved) continue;
    const value = values[column.key];
    if (!isColumnFilterActive(value)) continue;
    // 列种类变了（页面改了 type / options）时旧状态不再适用，直接丢弃
    if (value.kind !== "empty" && value.kind !== resolved.kind) continue;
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
      case "enum": {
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
    }
  }
  return params;
}

/** 枚举值转成可读文案：有选项时用选项名，没有时退回原值。 */
function enumLabels(resolved: ResolvedColumnFilter, values: string[]): string[] {
  return values.map((value) => resolved.options?.find((item) => item.value === value)?.label ?? value);
}

/** 条件标签里的一句话说明，例如「包含「abc」」「属于「启用、停用」」「为空」。 */
export function describeColumnFilter(
  column: ColumnFilterableColumn,
  value: ColumnFilterValue | undefined,
): string | null {
  const resolved = resolveColumnFilter(column);
  if (!resolved || !isColumnFilterActive(value)) return null;
  if (value.kind !== "empty" && value.kind !== resolved.kind) return null;

  switch (value.kind) {
    case "empty":
      return value.mode === "blank" ? "为空" : "不为空";
    case "text":
      return `${resolved.exact ? "等于" : "包含"}「${value.text}」`;
    case "enum": {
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
  }
}
