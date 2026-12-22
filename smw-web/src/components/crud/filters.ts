/**
 * CrudPage 搜索行的筛选 schema、状态与查询参数拼装。
 *
 * 扩展点：新增筛选控件时只需在 {@link CrudFilterDef} 的联合类型里加一个分支，
 * 并在这里补上 `buildFilterParams` 的序列化规则；页面侧只声明 schema，不写请求拼装。
 *
 * 后端契约（`adm-svr` / robotech）：
 * - `${prefix}/page` 走 QueryDto，只支持等值字段；
 * - `${prefix}/search/page` 走 Bean Searcher 参数，支持 `字段-op` 运算符，
 *   例如 `login_ms-op=bt&login_ms-0=...&login_ms-1=...`。
 * 因此带运算符的筛选统一由 `search/page` 承载（见 lib/api 的 `searchPage`）。
 */

import type { PageQuery } from "@/lib/api-types";
import { rangeValueToMs } from "@/lib/date-range";

/** 筛选控件类型。 */
export type CrudFilterType = "keyword" | "select" | "boolean" | "date-range" | "entity";

export interface CrudFilterOption {
  value: string;
  label: string;
}

/** 日期范围控件的 UI 状态：两端都可单独留空。 */
export interface CrudDateRange {
  /** `YYYY-MM-DDTHH:mm:ss`；兼容旧状态里的 `YYYY-MM-DD`。 */
  start?: string;
  end?: string;
}

/** 筛选状态的统一值类型（keyword 不落在这里，见下方说明）。 */
export type CrudFilterValue = string | CrudDateRange | undefined;

/** 按筛选 name 索引的 UI 状态。 */
export type CrudFilterValues = Record<string, CrudFilterValue>;

/**
 * 搜索行筛选定义（判别联合）。
 *
 * - `keyword`：声明内置关键字搜索框的参数名 / 占位文案；不占筛选状态，值是独立输入框。
 * - `select`：后端等值枚举，`name` 即数据库列名（如 `status`）。
 * - `boolean`：后端布尔列，发出 `true` / `false`。
 * - `date-range`：按 `name` 指定的毫秒时间戳列发出 `bt` / `ge` / `le`
 *   （两端都选 → `bt`，只选开始 → `ge`，只选结束 → `le`）。
 *   `precision` 决定控件与边界：`date` 选到天，结束按当天 23:59:59.999；
 *   `datetime` 选到时分，结束按该分钟的末毫秒，适配 `*_ms` 这类毫秒时间戳业务。
 *   **未声明 `precision` 时按字段名推导：`*_ms` 一律 `datetime`，其余 `date`**
 *   （见 {@link datePrecisionOf}）。这条是默认值而不是建议值——`_ms` 列写成 `date`
 *   会把「查 10:30 之后」放大成整天，所以只在确实按整天筛选时才显式写 `date`。
 * - `entity`：关联实体选择，等值查询；选项可静态给 `options`，也可给异步 `loadOptions`。
 *
 * 新增页面照抄示例（`create_ms` 自动按 `datetime`，纯日期字段才写 `precision: "date"`）：
 * ```tsx
 * filters={[
 *   { type: "select", name: "status", label: "状态", options: [...] },
 *   { type: "boolean", name: "enabled", label: "启用" },
 *   { type: "date-range", name: "create_ms", label: "创建时间" },
 *   { type: "date-range", name: "birthday", label: "生日", precision: "date" },
 *   { type: "entity", name: "user_id", label: "用户", loadOptions: loadUsers },
 * ]}
 * ```
 */
export type CrudFilterDef =
  | {
      type: "keyword";
      /** 查询参数名，默认 `_keyword`。 */
      name?: string;
      label?: string;
      placeholder?: string;
    }
  | {
      type: "select";
      /** 后端字段名，同时作为 UI 状态 key。 */
      name: string;
      label: string;
      options: CrudFilterOption[];
    }
  | {
      type: "boolean";
      name: string;
      label: string;
    }
  | {
      type: "date-range";
      /** 后端毫秒时间戳字段名。 */
      name: string;
      label: string;
      /**
       * 业务时间精度；省略时由 {@link datePrecisionOf} 按字段名推导：
       * `*_ms` 为 `datetime`，其余为 `date`。
       * 纯日期字段（生日、生效日）用 `date`；`create_ms` / `login_ms` 这类毫秒时间戳用 `datetime`。
       */
      precision?: "date" | "datetime";
    }
  | {
      type: "entity";
      /** 后端外键字段名。 */
      name: string;
      label: string;
      /** 静态选项；与 `loadOptions` 二选一，静态优先。 */
      options?: CrudFilterOption[];
      /** 异步选项加载（例如关联用户列表）。 */
      loadOptions?: () => Promise<CrudFilterOption[]>;
    };

/** 空筛选状态。 */
export const EMPTY_FILTER_VALUES: CrudFilterValues = {};

/** 取关键字筛选的查询参数名（默认 `_keyword`）。 */
export function keywordParamName(filters?: CrudFilterDef[]): string {
  const def = filters?.find((item) => item.type === "keyword");
  return def?.type === "keyword" ? def.name ?? "_keyword" : "_keyword";
}

/** 取关键字筛选的占位文案（未声明时回退到页面传入的 searchPlaceholder）。 */
export function keywordPlaceholder(
  filters: CrudFilterDef[] | undefined,
  fallback: string,
): string {
  const def = filters?.find((item) => item.type === "keyword");
  return def?.type === "keyword" ? def.placeholder ?? fallback : fallback;
}

function isDateRange(value: CrudFilterValue): value is CrudDateRange {
  return typeof value === "object" && value !== null;
}

/** 单个筛选是否处于激活状态；空字符串、空日期、未选都算未激活。 */
export function isFilterActive(def: CrudFilterDef, value: CrudFilterValue): boolean {
  if (def.type === "keyword") return false;
  if (def.type === "date-range") {
    if (!isDateRange(value)) return false;
    return Boolean(value.start || value.end);
  }
  return typeof value === "string" && value !== "";
}

/** 搜索行里是否存在任意激活的非关键字筛选。 */
export function hasActiveFilterValues(
  filters: CrudFilterDef[] | undefined,
  values: CrudFilterValues,
): boolean {
  return (filters ?? []).some(
    (def) => def.type !== "keyword" && isFilterActive(def, values[def.name]),
  );
}

/**
 * 解析本地日期/日期时间。支持：
 * - `YYYY-MM-DD`（旧筛选状态或纯日期字段）
 * - `YYYY-MM-DDTHH:mm`（兼容省略秒的浏览器值）
 * - `YYYY-MM-DDTHH:mm:ss`（秒级筛选）
 *
 * 非法日期、24 点、60 秒均返回 undefined，避免 Date 自动进位后悄悄扩大范围。
 */
function parseDateTime(
  value: string | undefined,
): { ms: number; hasSeconds: boolean; dateOnly: boolean } | undefined {
  if (!value) return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(value);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4] ?? 0);
  const minute = Number(match[5] ?? 0);
  const second = Number(match[6] ?? 0);
  const check = new Date(year, month - 1, day, hour, minute, second, 0);
  if (
    check.getFullYear() !== year ||
    check.getMonth() !== month - 1 ||
    check.getDate() !== day ||
    check.getHours() !== hour ||
    check.getMinutes() !== minute ||
    check.getSeconds() !== second
  ) {
    return undefined;
  }
  return { ms: check.getTime(), hasSeconds: match[6] !== undefined, dateOnly: match[4] === undefined };
}

/** 日期起点：当天 00:00:00.000；若传入完整时间则取所选时刻。 */
export function startOfDayMs(date: string | undefined): number | undefined {
  return parseDateTime(date)?.ms;
}

/** 日期终点：纯日期取当天 23:59:59.999；完整时间取该秒末尾 999ms。 */
export function endOfDayMs(date: string | undefined): number | undefined {
  const parsed = parseDateTime(date);
  if (!parsed) return undefined;
  if (parsed.dateOnly) return parsed.ms + 24 * 60 * 60 * 1000 - 1;
  return parsed.ms + 999;
}

/** 把 input 的值规范成带秒形式；空值保留空串。 */
export function normalizeDateTimeInput(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return `${value}:00`;
  return value;
}

/**
 * 日期范围起点 / 终点：边界放大规则与时间范围组件共用一份实现（`lib/date-range.ts`），
 * 避免「控件显示的区间」和「实际下发的区间」各写一套后对不上。
 */
/**
 * 日期范围筛选的时间精度：显式声明优先，未声明时按字段名推导。
 *
 * 规范口径（《前端列表表格统一规范》§5）：字段名带 `_ms` 一律 `datetime`。
 * 把这条做成默认值，页面漏写 `precision` 也不会把「10:30 之后」放大成整天；
 * 需要按整天筛选的 `_ms` 字段显式写 `precision: "date"` 即可。
 */
export function datePrecisionOf(def: { name: string; precision?: "date" | "datetime" }): "date" | "datetime" {
  if (def.precision === "date" || def.precision === "datetime") return def.precision;
  return /_ms$/i.test(def.name) ? "datetime" : "date";
}

function rangeStart(value: string | undefined, precision: "date" | "datetime"): number | undefined {
  return rangeValueToMs(value, precision, "start");
}

function rangeEnd(value: string | undefined, precision: "date" | "datetime"): number | undefined {
  return rangeValueToMs(value, precision, "end");
}

/** 校验范围：两端都合法且开始不晚于结束。空端不参与比较。 */
export function isValidDateRange(
  range: CrudDateRange,
  precision: "date" | "datetime" = "datetime",
): boolean {
  const start = rangeStart(range.start, precision);
  const end = rangeEnd(range.end, precision);
  if (range.start && start === undefined) return false;
  if (range.end && end === undefined) return false;
  return start === undefined || end === undefined || start <= end;
}

/**
 * 把筛选状态序列化成后端可识别的 query 参数。
 *
 * - 未激活的筛选不写参数（不会把 `""` 传给后端）。
 * - 日期范围按 `bt` / `ge` / `le` 三种运算符输出；后端 `SearchParams` 据此构建条件。
 * - keyword 不在这里处理：它是独立输入框，由 CrudPage 用 `keywordParamName` 拼装。
 */
export function buildFilterParams(
  filters: CrudFilterDef[] | undefined,
  values: CrudFilterValues,
): PageQuery {
  const params: PageQuery = {};
  for (const def of filters ?? []) {
    // keyword 是独立输入框，没有筛选状态，也不需要拼参数。
    if (def.type === "keyword") continue;
    const value = values[def.name];
    switch (def.type) {
      case "select":
      case "entity": {
        if (typeof value === "string" && value !== "") params[def.name] = value;
        break;
      }
      case "boolean": {
        if (value === "true" || value === "false") params[def.name] = value === "true";
        break;
      }
      case "date-range": {
        if (!isDateRange(value)) break;
        const precision = datePrecisionOf(def);
        const start = rangeStart(value.start, precision);
        const end = rangeEnd(value.end, precision);
        if (start !== undefined && end !== undefined) {
          params[`${def.name}-op`] = "bt";
          params[`${def.name}-0`] = start;
          params[`${def.name}-1`] = end;
        } else if (start !== undefined) {
          params[`${def.name}-op`] = "ge";
          params[`${def.name}-0`] = start;
        } else if (end !== undefined) {
          params[`${def.name}-op`] = "le";
          params[`${def.name}-0`] = end;
        }
        break;
      }
    }
  }
  return params;
}
