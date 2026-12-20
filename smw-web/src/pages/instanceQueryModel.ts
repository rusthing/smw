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

/** 列筛选与分页的扁平参数口径（与平台 `/search/page` 一致）。 */
export type InstanceSearchQuery = InstanceFilters & Record<
  string,
  string | number | boolean | null | undefined
>;

/**
 * `/smw/instance/search/page` 的查询串。
 *
 * 三件事必须守住：ID 全程按字符串（JS Number 会丢精度）、空的筛选不发、
 * 树结构过滤里 `root_only` 翻成后端的 `relation`（`root` / `child`）。
 */
export function instanceSearchParams(query: InstanceSearchQuery): URLSearchParams {
  const params = new URLSearchParams();
  const { root_only, ...rest } = query;
  for (const [key, raw] of Object.entries(rest)) {
    if (raw === undefined || raw === null || raw === '') continue;
    const value = typeof raw === 'string' ? raw.trim() : String(raw);
    if (value) params.set(key, value);
  }
  if (root_only === true) params.set('relation', 'root');
  if (root_only === false) params.set('relation', 'child');
  params.set('_page', String(query._page ?? 1));
  params.set('_size', String(query._size ?? 50));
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
