export interface InstanceFilters {
  app_code: string;
  process_key?: string;
  business_key?: string;
  status?: number;
  instance_id?: string;
  definition_version_id?: string;
  version_no?: number;
  operator_id?: string;
  create_ms_from?: number;
  create_ms_to?: number;
  started_ms_from?: number;
  started_ms_to?: number;
  parent_instance_id?: string;
  root_instance_id?: string;
  root_only?: boolean;
}

/** 只把非空筛选写入 URL；所有 ID 保持字符串，避免 JS Number 精度丢失。 */
export function instanceQueryParams(
  query: InstanceFilters,
  limit: number,
  offset: number,
): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, raw] of Object.entries(query)) {
    if (raw === undefined || raw === null || raw === '') continue;
    const value = typeof raw === 'string' ? raw.trim() : String(raw);
    if (value) params.set(key, value);
  }
  params.set('limit', String(limit));
  params.set('offset', String(offset));
  return params;
}

export interface JsonObjectInput {
  text: string;
  label: string;
}

export function parseJsonObjectInput({ text, label }: JsonObjectInput): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) return {};
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch (cause) {
    throw new Error(`${label}不是合法 JSON：${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label}必须是 JSON 对象`);
  }
  return value as Record<string, unknown>;
}
