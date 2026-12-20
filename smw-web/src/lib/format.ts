/**
 * # 展示层格式化（全站唯一实现）
 *
 * 各端原来各自维护 `utils/format.ts` / `lib/format.ts`，口径并不一致：
 * 空值占位有 `--` 与 `—` 两种写法，时间有「手写 pad」与「dayjs」两套实现，
 * 耗时一边是「1分30秒」一边是「1.5 s」，错误文案有的看 `message`、有的看 `code`/`detail`。
 * 统一到这里之后固定为：
 *
 * - 空值一律 `--`（两个连字符：不会和真正的减号/正则里的 `-` 混淆）；
 * - 时间戳按**本地时区**渲染到秒，需要毫秒位用 `formatMsExact`，表格省宽度用 `formatMsShort`；
 * - 耗时小于 1 秒直接给毫秒（运维要看 30ms 还是 80ms），之后走「1分30秒」；
 * - `u64` 时间戳线上是**字符串**，必须先 `Number()` 再交给 `Date`：
 *   `new Date("1760000000000")` 会被当成日期字符串解析，得到 1759 年这种荒唐结果；
 *   毫秒时间戳约 `1.7e12`，远小于 `2^53`，转数字不丢精度。
 *
 * 业务专属格式化（配置描述翻译、文件类型判断、业务码提示）留在各端，不进这里。
 */

import { prettyJson as formatJsonText } from './json';

/** 空值占位：统一两个连字符。 */
export const EMPTY_TEXT = '--';

const pad = (value: number, length = 2) => String(value).padStart(length, '0');

/**
 * # `u64` 时间戳 → 可用毫秒数
 *
 * `0` 与空串都按「无值」处理（服务端未填时间是 0，不是 1970 年）。
 */
export function toTimestamp(ms?: string | number | null): number | null {
  if (ms === undefined || ms === null || ms === '') {
    return null;
  }
  const value = Number(ms);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function localText(value: number, withMillis = false): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return EMPTY_TEXT;
  }
  const base = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return withMillis ? `${base}.${pad(date.getMilliseconds(), 3)}` : base;
}

/** # 毫秒时间戳 → `YYYY-MM-DD HH:mm:ss`（本地时区）。 */
export function formatMs(ms?: string | number | null): string {
  const value = toTimestamp(ms);
  return value === null ? EMPTY_TEXT : localText(value);
}

/** # 毫秒时间戳 → 带毫秒位，用于算端到端耗时。 */
export function formatMsExact(ms?: string | number | null): string {
  const value = toTimestamp(ms);
  return value === null ? EMPTY_TEXT : localText(value, true);
}

/** # 毫秒时间戳 → `MM-DD HH:mm:ss`，表格里更省宽度。 */
export function formatMsShort(ms?: string | number | null): string {
  const value = toTimestamp(ms);
  if (value === null) {
    return EMPTY_TEXT;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return EMPTY_TEXT;
  }
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** # 毫秒时间戳 → `YYYY-MM-DD`。 */
export function formatDay(ms?: string | number | null): string {
  const value = toTimestamp(ms);
  if (value === null) {
    return EMPTY_TEXT;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return EMPTY_TEXT;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** # 毫秒数 → 可读时长：`30 ms`、`1分30秒`、`3天2小时`。 */
export function formatDuration(ms?: number | null): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return EMPTY_TEXT;
  }
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) {
    return `${seconds}秒`;
  }
  const minutes = Math.floor(seconds / 60);
  const restSeconds = seconds % 60;
  if (minutes < 60) {
    return restSeconds ? `${minutes}分${restSeconds}秒` : `${minutes}分`;
  }
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 24) {
    return restMinutes ? `${hours}小时${restMinutes}分` : `${hours}小时`;
  }
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `${days}天${restHours}小时` : `${days}天`;
}

/**
 * # 距今多久
 *
 * 上报方时钟快于服务端时会出现「未来时间」，如实写「未来 N」而不是负数；
 * 1 秒内统一说「刚刚」，避免出现「0毫秒前」。
 */
export function fromNow(ms?: string | number | null): string {
  const value = toTimestamp(ms);
  if (value === null) {
    return EMPTY_TEXT;
  }
  const diff = Date.now() - value;
  if (diff < 0) {
    return `未来 ${formatDuration(-diff)}`;
  }
  if (diff < 1000) {
    return '刚刚';
  }
  return `${formatDuration(diff)}前`;
}

/** # 两个时间点之间的耗时（`to - from`），任一端缺失返回 `--`。 */
export function durationMs(from?: string | number | null, to?: string | number | null): string {
  const start = toTimestamp(from);
  const end = toTimestamp(to);
  if (start === null || end === null) {
    return EMPTY_TEXT;
  }
  const delta = end - start;
  return delta >= 0 ? `${delta} ms` : `-${Math.abs(delta)} ms`;
}

/** # 两时间戳的耗时与「是否时钟偏差」，列表里可直接决定标红。 */
export function latencyText(
  startMs?: string | number | null,
  endMs?: string | number | null,
): { text: string; negative: boolean } {
  const start = toTimestamp(startMs);
  const end = toTimestamp(endMs);
  if (start === null || end === null) {
    return { text: EMPTY_TEXT, negative: false };
  }
  const diff = end - start;
  if (diff < 0) {
    return { text: `${formatDuration(-diff)}（时钟偏差）`, negative: true };
  }
  return { text: formatDuration(diff), negative: false };
}

/** # 百分比（无数据时统一 `--`）。 */
export function formatPercent(part: number, total: number): string {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) {
    return EMPTY_TEXT;
  }
  return `${((part / total) * 100).toFixed(1)}%`;
}

/** # 空值兜底：只把「没有内容」归为 `--`，数字 0 原样展示。 */
export function orDash(value?: string | number | null): string {
  if (value === undefined || value === null) {
    return EMPTY_TEXT;
  }
  const text = String(value);
  return text.trim() === '' ? EMPTY_TEXT : text;
}

/**
 * # 长 ID 截断
 *
 * 雪花 ID 有 19 位，整段铺在列表里既占宽又难读；保留头尾、中间省略号，
 * 全量值由调用方放到 `title` / 详情。
 */
export function shortId(id?: string | number | null, head = 6, tail = 4): string {
  if (id === undefined || id === null || id === '') {
    return EMPTY_TEXT;
  }
  const text = String(id);
  return text.length <= head + tail + 1 ? text : `${text.slice(0, head)}…${text.slice(-tail)}`;
}

/** # 字符串截断，用于表格里展示长 JSON。 */
export function truncate(text: string, max = 60): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** # 美化 JSON 文本，解析失败时原样返回（口径见 `lib/json`）。 */
export function prettyJson(text?: string | null): string {
  return text ? formatJsonText(text) : '';
}

/** HTTP 层错误的兜底提示：这些情况下系统通常没有业务文案。 */
const HTTP_HINTS: Record<number, string> = {
  401: '登录状态已失效，请重新登录',
  403: '当前账号没有权限执行该操作',
  404: '访问地址不正确，请检查系统配置或联系管理员',
  409: '数据已被修改，请刷新后重试',
  413: '提交内容过大，请缩短后重试',
  422: '提交内容未通过系统校验',
  500: '系统异常，请稍后重试',
  502: '服务暂时不可用，请稍后重试',
  503: '服务暂时不可用，请稍后重试',
  504: '服务响应超时，请稍后重试',
};

/**
 * # 从异常中提取可展示的文案
 *
 * 只看异常的形状（`message` / `code` / `detail` / `status`），不依赖各端 `ApiError` 类，
 * 这样 kit 才能共用一份。业务码到「怎么办」的映射由调用方通过 `codeHints` 传入：
 * 那是各端自己的业务知识，不该写进公共库。
 */
export function errorMessage(error: unknown, codeHints: Record<string, string> = {}): string {
  if (typeof error === 'string') {
    return error;
  }
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const shaped = error as { message?: unknown; code?: unknown; detail?: unknown; status?: unknown };
    const base = String(shaped.message ?? '') || '操作失败，请稍后重试';
    const code = shaped.code === undefined || shaped.code === null || shaped.code === ''
      ? ''
      : String(shaped.code);
    const codeHint = code ? codeHints[code] : undefined;
    if (codeHint) {
      return `${base}（${codeHint}）`;
    }
    const status = Number(shaped.status);
    const statusHint = Number.isFinite(status) ? HTTP_HINTS[status] : undefined;
    if (statusHint) {
      // 422 多来自框架层请求体反序列化：原文里有字段名与期望类型，比笼统提示有用
      const detail = status === 422 && shaped.detail ? `：${String(shaped.detail).slice(0, 180)}` : '';
      return `${base}（${statusHint}${detail}）`;
    }
    const detail = shaped.detail ? String(shaped.detail) : '';
    // 服务端的 detail 常常比笼统的 msg 更有定位价值
    const suffix = detail && !base.includes(detail) ? `：${detail}` : '';
    const text = `${base}${suffix}`;
    return text.length > 200 ? `${text.slice(0, 200)}…` : text;
  }
  return '操作失败，请稍后重试';
}

/** # `u64` 毫秒 → `datetime-local` 控件值（仅展示，不改变原 ID 字符串）。 */
export function msToDatetimeLocal(ms?: string | null): string {
  if (!ms) {
    return '';
  }
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) {
    return '';
  }
  const date = new Date(value);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** # `datetime-local` 值（本地时间）→ `u64` 毫秒字符串；禁止用 `Number` 处理 ID。 */
export function datetimeLocalToMs(value: string): string | undefined {
  if (!value) {
    return undefined;
  }
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? String(time) : undefined;
}

/** # 毫秒数 → 输入框里的「秒」文本（模板/表单共用）。 */
export function msToSecondsText(ms?: string | null): string {
  if (!ms) {
    return '';
  }
  const value = Number(ms);
  return Number.isNaN(value) ? '' : String(value / 1000);
}

/** # 「秒」文本 → 毫秒字符串（`u64` 字段线上必须是字符串）。 */
export function secondsTextToMs(text?: string | number | null): string | undefined {
  if (text === undefined || text === null || text === '') {
    return undefined;
  }
  const value = Number(text);
  if (Number.isNaN(value) || value < 0) {
    return undefined;
  }
  return String(Math.round(value * 1000));
}

/** # 今天 00:00 的毫秒时间戳（字符串），用于「今日新增」这类过滤。 */
export function todayStartMs(): string {
  const now = new Date();
  return String(new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime());
}

/** # 字节数 → `1.5 MB` 这类可读大小（`u64` 线上是字符串）。 */
export function formatBytes(value?: string | number | null): string {
  if (value === null || value === undefined || value === '') {
    return EMPTY_TEXT;
  }
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) {
    return EMPTY_TEXT;
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let size = bytes / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 10 ? size.toFixed(1) : size.toFixed(2)} ${units[index]}`;
}
