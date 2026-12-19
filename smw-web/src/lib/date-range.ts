/**
 * 时间范围的纯逻辑：快捷预设、输入值格式化、范围校验与展示文案。
 *
 * 交互参照 antd `RangePicker` 的预设面板（今天 / 昨天 / 近 7 天 / 近 30 天 / 本月 / 上月），
 * 但不引入任何日期库：只处理本地时区的 `YYYY-MM-DD` 与 `YYYY-MM-DDTHH:mm` 字符串，
 * 与 `components/crud/filters.ts` 的 `CrudDateRange` 结构一致，便于单测和跨端复用。
 *
 * 约定：
 * - `date` 精度只到天，预设的结束日就是当天（含当天整天，后端按 23:59:59.999 放大）；
 * - `datetime` 精度到分，相对预设（今天 / 近 N 天 / 本月）的结束取「现在」，
 *   自然日预设（昨天 / 上月）取当天或当月末的 23:59，避免把未来时间也查进来。
 */

export type TimePrecision = "date" | "datetime";

/** 两端都可单独留空；与 `CrudDateRange` 同构，页面可直接透传。 */
export interface DateRangeValue {
  start?: string;
  end?: string;
}

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const pad = (value: number) => String(value).padStart(2, "0");

/** 当天 00:00:00 的新 Date（不改原对象）。 */
export function startOfDay(base: Date): Date {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate(), 0, 0, 0, 0);
}

/** 当天 23:59 的新 Date；`datetime` 预设用它收尾，`date` 精度用不到。 */
export function endOfDay(base: Date): Date {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate(), 23, 59, 0, 0);
}

/** 往前推 `days` 天的同一时刻（按自然日减，不受夏令时影响本地日期）。 */
export function addDays(base: Date, days: number): Date {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + days, base.getHours(), base.getMinutes(), 0, 0);
}

/** `YYYY-MM-DD` */
export function dateText(value: Date): string {
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

/** `YYYY-MM-DDTHH:mm`（原生 datetime-local 的分钟精度值） */
export function minuteText(value: Date): string {
  return `${dateText(value)}T${pad(value.getHours())}:${pad(value.getMinutes())}`;
}

/** 按精度输出筛选状态里的字符串。 */
export function rangeValueOf(value: Date, precision: TimePrecision): string {
  return precision === "datetime" ? minuteText(value) : dateText(value);
}

/** 把 `YYYY-MM-DD` / `YYYY-MM-DDTHH:mm[:ss]` 解析成本地 Date；非法值返回 null。 */
export function parseRangeValue(raw: string | undefined): Date | null {
  if (!raw) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(raw);
  if (!match) return null;
  const parts = [
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4] ?? 0),
    Number(match[5] ?? 0),
    Number(match[6] ?? 0),
  ] as const;
  const date = new Date(parts[0], parts[1], parts[2], parts[3], parts[4], parts[5], 0);
  if (
    date.getFullYear() !== parts[0] ||
    date.getMonth() !== parts[1] ||
    date.getDate() !== parts[2] ||
    date.getHours() !== parts[3] ||
    date.getMinutes() !== parts[4] ||
    date.getSeconds() !== parts[5]
  ) {
    return null;
  }
  return date;
}

/** 端点是否是合法值；空串视为「未选」。 */
function endpointOk(raw: string | undefined): boolean {
  return raw === undefined || raw === "" || parseRangeValue(raw) !== null;
}

/** 两端都不晚于对方；空端不参与比较（只选一端是合法用法）。 */
export function rangeIsValid(range: DateRangeValue): boolean {
  if (!endpointOk(range.start) || !endpointOk(range.end)) return false;
  if (!range.start || !range.end) return true;
  // 同格式本地时间字符串可直接按字典序比较：YYYY-MM-DD[THH:mm]
  return range.start.slice(0, 16) <= range.end.slice(0, 16);
}

export function rangeIsEmpty(range: DateRangeValue): boolean {
  return !range.start && !range.end;
}

/** 触发器上的展示文案：`2026-12-01 08:00 ~ 2026-12-19 10:30`。 */
export function formatRangeText(range: DateRangeValue, precision: TimePrecision): string {
  const format = (raw: string) => {
    const date = parseRangeValue(raw);
    if (!date) return raw;
    return precision === "datetime" ? dateText(date) + " " + minuteText(date).slice(11) : dateText(date);
  };
  if (range.start && range.end) return `${format(range.start)} ~ ${format(range.end)}`;
  if (range.start) return `${format(range.start)} 起`;
  if (range.end) return `截至 ${format(range.end)}`;
  return "";
}

/** 面板里输入框的 `value`：原生控件只认 `YYYY-MM-DD` / `YYYY-MM-DDTHH:mm`。 */
export function inputValueOf(raw: string | undefined, precision: TimePrecision): string {
  const date = parseRangeValue(raw);
  if (!date) return "";
  return precision === "datetime" ? minuteText(date) : dateText(date);
}

/** 输入框回填到状态：datetime 统一补成 `YYYY-MM-DDTHH:mm`，date 原样。 */
export function rangeValueFromInput(raw: string, precision: TimePrecision): string {
  if (!raw) return "";
  const date = parseRangeValue(raw);
  if (!date) return raw;
  return precision === "datetime" ? minuteText(date) : dateText(date);
}

export type RangePresetKey =
  | "last30m"
  | "last1h"
  | "last2h"
  | "last3h"
  | "last6h"
  | "last12h"
  | "today"
  | "yesterday"
  | "last7"
  | "last30"
  | "thisMonth"
  | "lastMonth";

export interface RangePreset {
  key: RangePresetKey;
  label: string;
}

/**
 * 相对「现在」的小时档：起点 = 现在 - N，终点 = 现在。
 *
 * 只在 `datetime` 精度下提供——按天精度里「半小时前」和「今天」没有区别，
 * 摆出来只会增加噪音。半小时档是历史轨迹、告警追查最常用的入口。
 */
export const RANGE_HOUR_PRESETS: RangePreset[] = [
  { key: "last30m", label: "半小时" },
  { key: "last1h", label: "1 小时" },
  { key: "last2h", label: "2 小时" },
  { key: "last3h", label: "3 小时" },
  { key: "last6h", label: "6 小时" },
  { key: "last12h", label: "12 小时" },
];

/** 自然周期档：与 antd 预设面板同序。 */
export const RANGE_PRESETS: RangePreset[] = [
  { key: "today", label: "今天" },
  { key: "yesterday", label: "昨天" },
  { key: "last7", label: "近 7 天" },
  { key: "last30", label: "近 30 天" },
  { key: "thisMonth", label: "本月" },
  { key: "lastMonth", label: "上月" },
];

/** 各档位数（分钟）：相对档折算与「当前选中哪一档」都读这张表。 */
const PRESET_MINUTES: Partial<Record<RangePresetKey, number>> = {
  last30m: 30,
  last1h: 60,
  last2h: 120,
  last3h: 180,
  last6h: 360,
  last12h: 720,
};

/** 该精度下可用的快捷档，按分组给面板渲染（相对现在一组、自然日一组）。 */
export function presetGroups(precision: TimePrecision): Array<{ label: string; presets: RangePreset[] }> {
  return precision === "datetime"
    ? [
        { label: "相对现在", presets: RANGE_HOUR_PRESETS },
        { label: "按自然日", presets: RANGE_PRESETS },
      ]
    : [{ label: "按自然日", presets: RANGE_PRESETS }];
}

/** 当前时刻：面板里「现在」按钮与相对档共用同一口径（分钟精度）。 */
export function nowValue(precision: TimePrecision): string {
  return rangeValueOf(new Date(), precision);
}

/** 当前精度下全部可用的快捷档，用于匹配高亮。 */
function presetsOf(precision: TimePrecision): RangePreset[] {
  return precision === "datetime" ? [...RANGE_HOUR_PRESETS, ...RANGE_PRESETS] : RANGE_PRESETS;
}

/**
 * 计算预设对应的区间。
 *
 * `now` 由调用方传入，便于单测；`date` 精度的结束日包含当天，
 * `datetime` 精度的相对区间结束到「现在」，自然日区间结束到 23:59。
 */
export function presetRange(
  key: RangePresetKey,
  now: Date,
  precision: TimePrecision,
): DateRangeValue {
  const today = startOfDay(now);
  const endOf = (date: Date) => (precision === "datetime" ? date : startOfDay(date));
  const minutes = PRESET_MINUTES[key];
  if (minutes !== undefined) {
    // 相对档：终点一律是「现在」，分钟精度落地时会被截到整分
    return {
      start: rangeValueOf(new Date(now.getTime() - minutes * MINUTE_MS), precision),
      end: rangeValueOf(now, precision),
    };
  }
  switch (key) {
    case "today":
      return {
        start: rangeValueOf(today, precision),
        end: rangeValueOf(endOf(now), precision),
      };
    case "yesterday": {
      const day = addDays(today, -1);
      return {
        start: rangeValueOf(day, precision),
        end: rangeValueOf(precision === "datetime" ? endOfDay(day) : day, precision),
      };
    }
    case "last7":
    case "last30": {
      const days = key === "last7" ? 6 : 29;
      return {
        start: rangeValueOf(addDays(today, -days), precision),
        end: rangeValueOf(endOf(now), precision),
      };
    }
    case "thisMonth": {
      const first = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
      return {
        start: rangeValueOf(first, precision),
        end: rangeValueOf(endOf(now), precision),
      };
    }
    case "lastMonth": {
      const first = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
      // 上月末 = 本月 1 日往前一天
      const last = addDays(new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0), -1);
      return {
        start: rangeValueOf(first, precision),
        end: rangeValueOf(precision === "datetime" ? endOfDay(last) : last, precision),
      };
    }
    default:
      return {};
  }
}

/** 当前值是否正好等于某个预设（用于面板里高亮已选中的快捷项）。 */
export function matchingPreset(
  range: DateRangeValue,
  now: Date,
  precision: TimePrecision,
): RangePresetKey | null {
  if (rangeIsEmpty(range)) return null;
  for (const preset of presetsOf(precision)) {
    const candidate = presetRange(preset.key, now, precision);
    if (candidate.start === range.start && candidate.end === range.end) return preset.key;
  }
  return null;
}

/** 区间跨了多少天（首尾都算）；用于触发器 hint 与面板说明。 */
export function rangeDaySpan(range: DateRangeValue): number | null {
  const start = parseRangeValue(range.start);
  const end = parseRangeValue(range.end);
  if (!start || !end) return null;
  const days = Math.round((startOfDay(end).getTime() - startOfDay(start).getTime()) / DAY_MS) + 1;
  return days > 0 ? days : null;
}

const hasTimePart = (raw: string) => raw.includes("T") || raw.includes(" ");

/**
 * 毫秒时间戳 → 筛选状态字符串（列表页把后端字段存成 ms 时用）。
 * 非法或空值返回 `""`，调用方据此显示「全部时间」。
 */
export function msToRangeValue(
  ms: string | number | null | undefined,
  precision: TimePrecision,
): string {
  if (ms === null || ms === undefined || ms === "") return "";
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return "";
  return rangeValueOf(new Date(value), precision);
}

/**
 * 筛选状态字符串 → 毫秒。`edge` 决定边界放大方式，与 `crud/filters.ts` 的下发口径一致：
 * - 起点：取所选时刻的 00.000；
 * - 终点：纯日期补到当天 23:59:59.999，分钟精度补到该分钟末，带秒的补到该秒末；
 * - `datetime` 精度下只给了日期（没给时分）视为非法，避免把「10:30 之后」放大成整天。
 */
export function rangeValueToMs(
  raw: string | undefined,
  precision: TimePrecision,
  edge: "start" | "end",
): number | undefined {
  const parsed = parseRangeValue(raw);
  if (!parsed) return undefined;
  if (precision === "datetime" && !hasTimePart(raw as string)) return undefined;
  if (edge === "start") return parsed.getTime();
  if (!hasTimePart(raw as string)) return parsed.getTime() + DAY_MS - 1;
  if (precision === "date") return parsed.getTime() + 999;
  const hasSeconds = /:\d{2}:\d{2}/.test(raw as string);
  return parsed.getTime() + (hasSeconds ? 999 : MINUTE_MS - 1);
}
