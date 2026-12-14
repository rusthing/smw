const SUBJECT_KINDS = new Set(['user', 'role', 'org', 'delegation', 'service']);

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

function requiredTextError(value: string | undefined, label: string, maxBytes: number): string | undefined {
  const text = value?.trim() ?? '';
  if (!text) return `请填写${label}`;
  if (utf8Length(text) > maxBytes) return `${label}不能超过 ${maxBytes} 字节（后端按 UTF-8 长度校验）`;
  return undefined;
}

export function appCodeError(value?: string): string | undefined {
  return requiredTextError(value, 'app_code', 64);
}

export function processKeyError(value?: string): string | undefined {
  const requiredError = requiredTextError(value, 'process_key', 128);
  if (requiredError) return requiredError;
  const key = value?.trim() ?? '';
  if (key.includes('*') && key !== '*') {
    return 'process_key 仅支持精确值或单独的 *，不支持部分通配符';
  }
  return undefined;
}

export function reasonError(value?: string): string | undefined {
  if (!value?.trim()) return '请填写原因';
  if (utf8Length(value) > 500) return '原因不能超过 500 字节（后端按 UTF-8 长度校验）';
  return undefined;
}

/** 只检查 subject 的语法，不证明调用方真的拥有该身份或角色。 */
export function subjectError(value?: string): string | undefined {
  const subject = value?.trim() ?? '';
  if (!subject) return '请填写可信主体';
  if (utf8Length(subject) > 160) return '主体不能超过 160 字节';
  const separator = subject.indexOf(':');
  const kind = separator >= 0 ? subject.slice(0, separator) : '';
  const id = separator >= 0 ? subject.slice(separator + 1) : '';
  if (!SUBJECT_KINDS.has(kind) || !id) {
    return '主体格式必须为 user:<id>、role:<code>、org:<id>、delegation:<id> 或 service:<code>';
  }
  return undefined;
}

export function crossAppError(sourceAppCode?: string, targetAppCode?: string): string | undefined {
  const source = sourceAppCode?.trim() ?? '';
  const target = targetAppCode?.trim() ?? '';
  if (source && target && source === target) {
    return '同应用子流程无需跨应用授权，请填写不同的源应用与目标应用';
  }
  return undefined;
}

export function nextOffsetCanLoadMore(
  total: number | undefined,
  offset: number,
  limit: number,
  itemCount: number,
): boolean {
  if (total !== undefined) return offset + itemCount < total;
  // 旧版后端不返回 total：不推测总数；只有本页取满时才允许尝试下一页。
  return itemCount >= limit;
}
