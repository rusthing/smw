import { Typography } from 'antd';

export { errorText } from './errorText';

const SENSITIVE_KEY = /authorization|cookie|password|passwd|secret|token|credential|api[-_]?key|private[-_]?key/i;

export const DEFAULT_APP_CODE = (import.meta.env.VITE_DEFAULT_APP_CODE || 'demo').trim() || 'demo';

function verifiedAppCodeKey(storageKey: string): string {
  return `${storageKey}:verified`;
}

export function readAppCode(storageKey: string, defaultAppCode = DEFAULT_APP_CODE): string {
  const fallback = defaultAppCode.trim() || 'demo';
  try {
    const verified = window.localStorage.getItem(verifiedAppCodeKey(storageKey))?.trim();
    if (verified) return verified;
    const stored = window.localStorage.getItem(storageKey)?.trim();
    // 旧版本会在查询前写入 demo。显式配置默认域时，不让这条未验证的旧
    // 记录覆盖发布环境的默认值；新版本查询成功后会写入独立的已验证键。
    if (fallback !== 'demo' && stored === 'demo') return fallback;
    return stored || fallback;
  } catch {
    return fallback;
  }
}

export function rememberAppCode(storageKey: string, appCode: string): void {
  try {
    // 原键保留给旧版本读取；新版本优先读取 verified 键，避免旧页面在
    // 查询前写入的未验证值覆盖最近一次成功查询的域。
    window.localStorage.setItem(verifiedAppCodeKey(storageKey), appCode);
    window.localStorage.setItem(storageKey, appCode);
  } catch {
    // 本地存储不可用时仍可使用当前页面内的应用域。
  }
}

export function formatMs(value?: number | null): string {
  return value === undefined || value === null ? '-' : new Date(value).toLocaleString();
}

export function formatDuration(value?: number | null): string {
  if (value === undefined || value === null) return '-';
  if (value < 1000) return `${value} ms`;
  return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)} s`;
}

/** 仅按字段名遮蔽敏感值；不会把字符串形式的 JSON 或密钥再次解码。 */
export function maskSensitive(value: unknown, fieldName?: string): unknown {
  if (fieldName && SENSITIVE_KEY.test(fieldName)) return '******';
  if (Array.isArray(value)) return value.map((item) => maskSensitive(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, child]) => [key, maskSensitive(child, key)]),
    );
  }
  return value;
}

export function redactUrl(value?: string | null): string {
  if (!value) return '-';
  return value
    .replace(/\/\/([^/@]+)@/, '//******@')
    .replace(/([?&][^=#]*?=)([^&#]*)/g, (match, prefix: string) => (
      SENSITIVE_KEY.test(prefix) ? `${prefix}******` : match
    ));
}

export function MonoText({ value }: { value?: string | null }) {
  return value
    ? <Typography.Text className="smw-id">{value}</Typography.Text>
    : <Typography.Text type="secondary">-</Typography.Text>;
}

export function JsonSnapshot({ value, emptyText = '后端未返回内容' }: {
  value: unknown;
  emptyText?: string;
}) {
  if (value === undefined) {
    return <div className="smw-json-empty"><Typography.Text type="secondary">{emptyText}</Typography.Text></div>;
  }
  let text: string;
  try {
    text = JSON.stringify(maskSensitive(value), null, 2);
  } catch {
    text = String(value);
  }
  return <pre className="smw-json-view">{text}</pre>;
}
