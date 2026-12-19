/** 一些琐碎但处处要用的工具。 */

export function cn(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}

/** 19 位雪花 ID 的展示形式：头 6 位 … 尾 4 位；空值返回 `--` */
export function shortId(id: string | null | undefined): string {
  if (!id) return "--";
  if (id.length <= 10) return id;
  return `${id.slice(0, 6)}…${id.slice(-4)}`;
}

/** 毫秒时间戳（后端是字符串）→ 本地时间文本；空值或非法值返回 `--` */
export function formatMs(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "--";
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return "--";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "--";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 只取日期部分 */
export function formatDate(value: string | number | null | undefined): string {
  const text = formatMs(value);
  return text === "--" ? text : text.slice(0, 10);
}

/** 布尔展示 */
export function boolText(value: boolean | null | undefined, on = "是", off = "否"): string {
  return value ? on : off;
}

/** `|标签A|标签B|` → `["标签A","标签B"]`；兼容逗号分隔的手工输入。 */
export function splitTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[|,，]/)
    .map((value) => value.trim())
    .filter(Boolean);
}

/** 标签数组 → `|标签A|标签B|`；空数组返回 null，让后端显式清空。 */
export function joinTags(values: string[]): string | null {
  const seen = new Set<string>();
  for (const value of values) {
    const name = value.trim().replace(/\|/g, "");
    if (name) seen.add(name);
  }
  return seen.size ? `|${[...seen].join("|")}|` : null;
}

export function copyText(text: string): Promise<boolean> {
  return navigator.clipboard
    .writeText(text)
    .then(() => true)
    .catch(() => false);
}

/**
 * 把后端下发的跳转地址收敛成「可安全交给 Router 的站内绝对路径」。
 *
 * widget 配置由服务端下发、管理员可编辑，直接把任意字符串塞进 `<Link to>`
 * 会把外链、伪协议、`#` 之类的占位值变成可点击跳转。这里只放行站内路径，
 * 无法确认的返回 null，调用方应降级成不可点击的普通元素。
 */
export function safeInternalPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  if (value.includes("\\") || value.includes("://")) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}

/** 简单防抖，用于搜索框 */
export function debounce<T extends (...args: never[]) => void>(fn: T, wait: number): T {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return ((...args: Parameters<T>) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  }) as T;
}

/** 空值统一展示 `--`；有值原样返回（去首尾空白后为空也算空）。 */
export function dash(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "--";
  const text = String(value).trim();
  return text === "" ? "--" : text;
}

/** 树表子树 id：根节点 + 全部子孙（treeCode 每层 3 位，按前缀与层级差判定）。 */
export function subtreeIds<T extends { id: string; treeCode: string }>(items: T[], rootId: string): string[] {
  const root = items.find((item) => item.id === rootId);
  if (!root) return [];
  return items
    .filter((item) => {
      const extra = item.treeCode.length - root.treeCode.length;
      return extra >= 0 && extra % 3 === 0 && item.treeCode.startsWith(root.treeCode);
    })
    .map((item) => item.id);
}

/** 毫秒 → 可读时长（`1 小时 2 分` / `2 分 3 秒` / `3 秒`）；非正数返回 `--`。 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "--";
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h} 小时 ${m} 分`;
  if (m > 0) return `${m} 分 ${s} 秒`;
  return `${s} 秒`;
}

/**
 * 筛选输入的本地时刻解析：`YYYY-MM-DD` 视为当天 00:00，
 * `YYYY-MM-DDTHH:mm[:ss]` 取该时刻。粒度由业务决定，返回粒度供上下界补尾使用。
 */
function parseLocalInput(
  value: string | undefined,
): { kind: "date" | "minute" | "second"; at: number } | undefined {
  if (!value) return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(value);
  if (!match) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const hasTime = match[4] !== undefined;
  const hour = hasTime ? Number(match[4]) : 0;
  const minute = hasTime ? Number(match[5]) : 0;
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  const at = new Date(year, month - 1, day, hour, minute, second).getTime();
  if (Number.isNaN(at)) return undefined;
  const kind = !hasTime ? "date" : match[6] !== undefined ? "second" : "minute";
  return { kind, at };
}

/** `YYYY-MM-DD` → 当天 00:00:00.000；非法或空返回 undefined。 */
export function startOfDayMs(date: string | undefined): number | undefined {
  const parsed = parseLocalInput(date);
  if (!parsed) return undefined;
  if (parsed.kind === "date") return parsed.at;
  return new Date(new Date(parsed.at).setHours(0, 0, 0, 0)).getTime();
}

/** `YYYY-MM-DD` → 当天 23:59:59.999；非法或空返回 undefined。 */
export function endOfDayMs(date: string | undefined): number | undefined {
  const start = startOfDayMs(date);
  return start === undefined ? undefined : start + 86_400_000 - 1;
}

/** 筛选下界：纯日期取当天 00:00，带时间取该时刻。 */
export function rangeStartMs(value: string | undefined): number | undefined {
  return parseLocalInput(value)?.at;
}

/**
 * 筛选上界：纯日期补到当天 23:59:59.999；只到分钟补到该分钟末毫秒；
 * 到秒补到该秒末毫秒。否则「到 10:30」会把 10:30 这一分钟内的事件漏掉。
 */
export function rangeEndMs(value: string | undefined): number | undefined {
  const parsed = parseLocalInput(value);
  if (!parsed) return undefined;
  if (parsed.kind === "date") return parsed.at + 86_400_000 - 1;
  if (parsed.kind === "minute") return parsed.at + 59_999;
  return parsed.at + 999;
}
