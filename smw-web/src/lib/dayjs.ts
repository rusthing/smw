/**
 * 轻量 Dayjs 兼容层：只覆盖平台前端实际用到的日期能力，替代 npm `dayjs` 依赖。
 *
 * 口径：
 * - 所有实例不可变，`add`/`subtract`/`startOf`/`endOf` 都返回新实例；
 * - 内部只保存毫秒时间戳，`datetime-local` 字符串按浏览器本地时间解析（无时区后缀）；
 * - `format` 只实现本平台用到的 token，遇到未知 token 原样保留，不做静默替换。
 */

const DEFAULT_FORMAT = "YYYY-MM-DD HH:mm:ss";

const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
const WEEKDAYS_SHORT = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

export type DateUnit =
  | "millisecond"
  | "second"
  | "minute"
  | "hour"
  | "day"
  | "week"
  | "month"
  | "quarter"
  | "year";

const UNIT_ALIASES: Record<string, DateUnit> = {
  ms: "millisecond",
  millisecond: "millisecond",
  milliseconds: "millisecond",
  s: "second",
  second: "second",
  seconds: "second",
  m: "minute",
  minute: "minute",
  minutes: "minute",
  h: "hour",
  hour: "hour",
  hours: "hour",
  d: "day",
  day: "day",
  days: "day",
  w: "week",
  week: "week",
  weeks: "week",
  M: "month",
  month: "month",
  months: "month",
  q: "quarter",
  quarter: "quarter",
  quarters: "quarter",
  y: "year",
  year: "year",
  years: "year",
};

function unitOf(unit: string | undefined): DateUnit {
  return UNIT_ALIASES[unit ?? "millisecond"] ?? "millisecond";
}

function pad(value: number, length = 2): string {
  return String(value).padStart(length, "0");
}

/** `datetime-local` 没有时区后缀，按浏览器本地时间解析；纯日期按当天零点。 */
export function parseDate(value: string | number | Date): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  const text = value.trim();
  if (!text) return Number.NaN;
  if (/^\d+$/.test(text)) return Number(text);
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(text)
    ? `${text}T00:00:00`
    : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text)
      ? text
      : text.replace(" ", "T");
  return new Date(normalized).getTime();
}

function startOfMs(ms: number, unit: DateUnit): number {
  const date = new Date(ms);
  switch (unit) {
    case "millisecond":
      return ms;
    case "second":
      date.setMilliseconds(0);
      return date.getTime();
    case "minute":
      date.setSeconds(0, 0);
      return date.getTime();
    case "hour":
      date.setMinutes(0, 0, 0);
      return date.getTime();
    case "day":
      date.setHours(0, 0, 0, 0);
      return date.getTime();
    case "week": {
      const offset = (date.getDay() + 6) % 7;
      date.setHours(0, 0, 0, 0);
      date.setDate(date.getDate() - offset);
      return date.getTime();
    }
    case "month":
      date.setHours(0, 0, 0, 0);
      date.setDate(1);
      return date.getTime();
    case "quarter":
      date.setHours(0, 0, 0, 0);
      date.setDate(1);
      date.setMonth(Math.floor(date.getMonth() / 3) * 3);
      return date.getTime();
    case "year":
      date.setHours(0, 0, 0, 0);
      date.setMonth(0, 1);
      return date.getTime();
  }
}

function endOfMs(ms: number, unit: DateUnit): number {
  const next = addMs(startOfMs(ms, unit), 1, unit);
  return next - 1;
}

function addMs(ms: number, amount: number, unit: DateUnit): number {
  const date = new Date(ms);
  switch (unit) {
    case "millisecond":
      return ms + amount;
    case "second":
      return ms + amount * 1000;
    case "minute":
      return ms + amount * 60_000;
    case "hour":
      return ms + amount * 3_600_000;
    case "day":
      date.setDate(date.getDate() + amount);
      return date.getTime();
    case "week":
      date.setDate(date.getDate() + amount * 7);
      return date.getTime();
    case "month":
      date.setMonth(date.getMonth() + amount);
      return date.getTime();
    case "quarter":
      date.setMonth(date.getMonth() + amount * 3);
      return date.getTime();
    case "year":
      date.setFullYear(date.getFullYear() + amount);
      return date.getTime();
  }
}

function diffMs(a: number, b: number, unit: DateUnit, float = false): number {
  const delta = a - b;
  const ratio: Record<DateUnit, number> = {
    millisecond: 1,
    second: 1000,
    minute: 60_000,
    hour: 3_600_000,
    day: 86_400_000,
    week: 604_800_000,
    month: 2_592_000_000,
    quarter: 7_776_000_000,
    year: 31_536_000_000,
  };
  const months = (left: number, right: number) => {
    const l = new Date(left);
    const r = new Date(right);
    return (l.getFullYear() - r.getFullYear()) * 12 + (l.getMonth() - r.getMonth());
  };
  if (unit === "month" || unit === "quarter" || unit === "year") {
    const monthsDelta = months(a, b);
    const value = unit === "month" ? monthsDelta : unit === "quarter" ? monthsDelta / 3 : monthsDelta / 12;
    return float ? value : Math.trunc(value);
  }
  const value = delta / ratio[unit];
  return float ? value : Math.trunc(value);
}

export class Dayjs {
  constructor(private readonly ms: number = Number.NaN) {}

  /** 毫秒时间戳，与原生 Date#getTime 一致。 */
  valueOf(): number {
    return this.ms;
  }

  unix(): number {
    return Math.floor(this.ms / 1000);
  }

  isValid(): boolean {
    return Number.isFinite(this.ms);
  }

  format(template: string = DEFAULT_FORMAT): string {
    if (!this.isValid()) return "--";
    if (template === "x") return String(this.ms);
    if (template === "X") return String(Math.floor(this.ms / 1000));
    const date = new Date(this.ms);
    const hours = date.getHours();
    const tokens: Record<string, string> = {
      YYYY: String(date.getFullYear()),
      YY: pad(date.getFullYear() % 100),
      MM: pad(date.getMonth() + 1),
      M: String(date.getMonth() + 1),
      DD: pad(date.getDate()),
      D: String(date.getDate()),
      HH: pad(hours),
      H: String(hours),
      hh: pad(hours % 12 === 0 ? 12 : hours % 12),
      mm: pad(date.getMinutes()),
      m: String(date.getMinutes()),
      ss: pad(date.getSeconds()),
      s: String(date.getSeconds()),
      SSS: pad(date.getMilliseconds(), 3),
      A: hours < 12 ? "AM" : "PM",
      a: hours < 12 ? "am" : "pm",
      dddd: WEEKDAYS[date.getDay()],
      ddd: WEEKDAYS_SHORT[date.getDay()],
    };
    return template.replace(/\[([^\]]+)]|YYYY|YY|MM|M|DD|D|HH|H|hh|mm|m|ss|s|SSS|A|a|dddd|ddd/g,
      (token, literal: string | undefined) => literal ?? tokens[token] ?? token);
  }

  add(amount: number, unit: string = "millisecond"): Dayjs {
    return new Dayjs(addMs(this.ms, amount, unitOf(unit)));
  }

  subtract(amount: number, unit: string = "millisecond"): Dayjs {
    return new Dayjs(addMs(this.ms, -amount, unitOf(unit)));
  }

  startOf(unit: string): Dayjs {
    return new Dayjs(startOfMs(this.ms, unitOf(unit)));
  }

  endOf(unit: string): Dayjs {
    return new Dayjs(endOfMs(this.ms, unitOf(unit)));
  }

  diff(other: Dayjs | number | Date | string, unit: string = "millisecond", float = false): number {
    return diffMs(this.ms, toMs(other), unitOf(unit), float);
  }

  isBefore(other: Dayjs | number | Date | string): boolean {
    return this.ms < toMs(other);
  }

  isAfter(other: Dayjs | number | Date | string): boolean {
    return this.ms > toMs(other);
  }

  /** 传 unit 时按该粒度比较（`isSame(other, 'day')`）。 */
  isSame(other: Dayjs | number | Date | string, unit?: string): boolean {
    if (!unit) return this.ms === toMs(other);
    const granularity = unitOf(unit);
    if (granularity === "millisecond") return this.ms === toMs(other);
    return startOfMs(this.ms, granularity) === startOfMs(toMs(other), granularity);
  }

  isSameOrBefore(other: Dayjs | number | Date | string): boolean {
    return this.ms <= toMs(other);
  }

  isSameOrAfter(other: Dayjs | number | Date | string): boolean {
    return this.ms >= toMs(other);
  }

  toDate(): Date {
    return new Date(this.ms);
  }

  toISOString(): string {
    return new Date(this.ms).toISOString();
  }

  clone(): Dayjs {
    return new Dayjs(this.ms);
  }

  /** antd 旧代码里的读写器；带参数时返回新实例，保持不可变语义。 */
  hour(): number;
  hour(value: number): Dayjs;
  hour(value?: number): number | Dayjs {
    return this.unitValue("hour", value);
  }

  minute(): number;
  minute(value: number): Dayjs;
  minute(value?: number): number | Dayjs {
    return this.unitValue("minute", value);
  }

  second(): number;
  second(value: number): Dayjs;
  second(value?: number): number | Dayjs {
    return this.unitValue("second", value);
  }

  date(): number;
  date(value: number): Dayjs;
  date(value?: number): number | Dayjs {
    return this.unitValue("date", value);
  }

  month(): number;
  month(value: number): Dayjs;
  month(value?: number): number | Dayjs {
    return this.unitValue("month", value);
  }

  year(): number;
  year(value: number): Dayjs;
  year(value?: number): number | Dayjs {
    return this.unitValue("year", value);
  }

  day(): number {
    return new Date(this.ms).getDay();
  }

  private unitValue(part: "hour" | "minute" | "second" | "date" | "month" | "year", value?: number) {
    if (value === undefined) {
      const date = new Date(this.ms);
      if (part === "hour") return date.getHours();
      if (part === "minute") return date.getMinutes();
      if (part === "second") return date.getSeconds();
      if (part === "date") return date.getDate();
      if (part === "month") return date.getMonth();
      return date.getFullYear();
    }
    const date = new Date(this.ms);
    if (part === "hour") date.setHours(value);
    else if (part === "minute") date.setMinutes(value);
    else if (part === "second") date.setSeconds(value);
    else if (part === "date") date.setDate(value);
    else if (part === "month") date.setMonth(value);
    else date.setFullYear(value);
    return new Dayjs(date.getTime());
  }
}

function toMs(value: Dayjs | number | Date | string): number {
  if (value instanceof Dayjs) return value.valueOf();
  return parseDate(value);
}

export default function dayjs(value?: string | number | Date | null): Dayjs {
  if (value === undefined || value === null || value === "") return new Dayjs(Number.NaN);
  return new Dayjs(parseDate(value));
}

dayjs.isDayjs = (value: unknown): value is Dayjs => value instanceof Dayjs;
dayjs.unix = (seconds: number): Dayjs => new Dayjs(seconds * 1000);
dayjs.extend = (): void => undefined;
dayjs.locale = (): string => "zh-cn";
