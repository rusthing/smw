/**
 * u64 写入序列化。
 *
 * 读接口把 u64 序列化成字符串；写接口 DTO 仍是 JSON number（Rust u64）。
 * JS Number 只能精确表示 ≤ 2^53-1 的整数，超过后 `JSON.stringify` 会静默改写 ID。
 * 这里不把大 ID 转成 number，而是保留原始数字文本，由 http 层在序列化时还原成
 * 裸数字字面量（例如 `4241580703522361344`），服务端按 u64 精确解析。
 */

const TOKEN = "__RAW_U64__";

/** 序列化占位：JSON 中表现为字符串，最终由 `restoreU64` 还原为数字字面量。 */
export class RawU64 {
  constructor(readonly digits: string) {}

  toJSON(): string {
    return `${TOKEN}${this.digits}`;
  }
}

function normalize(value: string | number | null | undefined, label: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new Error(`${label}「${value}」已被 JS 精度破坏，请传字符串形式的原始 ID`);
  }
  const text = String(value).trim();
  if (!text) return null;
  if (!/^\d+$/.test(text)) {
    throw new Error(`${label}「${text}」不是合法的非负整数 ID`);
  }
  return text;
}

/** 可空 u64 → 原始数字占位。 */
export function rawU64(value: string | number | null | undefined, label: string): RawU64 | undefined {
  const text = normalize(value, label);
  return text === null ? undefined : new RawU64(text);
}

/** 必填 u64 → 原始数字占位。 */
export function requireRawU64(value: string | number | null | undefined, label: string): RawU64 {
  const raw = rawU64(value, label);
  if (!raw) throw new Error(`${label}不能为空`);
  return raw;
}

/** u64 数组 → 原始数字占位数组。 */
export function rawU64Array(values: Array<string | number>, label: string): RawU64[] {
  return values.map((value) => requireRawU64(value, label));
}

/** 把序列化结果里的占位字符串还原成裸数字。 */
export function restoreU64(json: string): string {
  return json.replace(new RegExp(`"${TOKEN}(\\d+)"`, "g"), "$1");
}
