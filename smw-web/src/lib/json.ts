/**
 * # JSON 文本的纯逻辑（全站唯一实现）
 *
 * 供 `JsonEditor` / `JsonView` 共用：格式化、校验。各端原来各写一份 `prettyJson`
 * （`utils/format.ts`），行为还不一致——有的解析失败直接抛、有的悄悄原样返回。
 * 这里的口径：**解析失败就返回原文**，排查问题时原文比「解析失败」有用。
 */

/**
 * 整理缩进，不改内容；解析失败原样返回。
 *
 * 空串返回空串（不是 `"null"`），否则表单里「留空」会变成 `null`。
 */
export function prettyJson(text: string | null | undefined): string {
  const source = text ?? "";
  const trimmed = source.trim();
  if (!trimmed) return source;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return source;
  }
}

/** 校验 JSON 文本：合法返回 `null`，否则返回可读原因（直接给用户看）。 */
export function validateJson(text: string): string | null {
  if (!text.trim()) return null;
  try {
    JSON.parse(text);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : "格式不正确";
  }
}

/** 是否合法 JSON（空串算合法，交给 `required` 判断非空）。 */
export function isValidJson(text?: string | null): boolean {
  return validateJson(text ?? "") === null;
}

/**
 * 宽松解析：失败返回 `undefined`，由调用方决定怎么降级。
 *
 * 需要「失败原因」的场景用 `validateJson`；需要「原样返回」的场景用 `prettyJson`。
 */
export function parseJson(text?: string | null): unknown {
  if (!text || !text.trim()) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
