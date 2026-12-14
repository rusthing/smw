import { Typography } from 'antd';
import { SmwApiError } from '../api/client';

const SENSITIVE_KEY = /authorization|cookie|password|passwd|secret|token|credential|api[-_]?key|private[-_]?key/i;

export function readAppCode(storageKey: string): string {
  try {
    return window.localStorage.getItem(storageKey)?.trim() || 'demo';
  } catch {
    return 'demo';
  }
}

export function rememberAppCode(storageKey: string, appCode: string): void {
  try {
    window.localStorage.setItem(storageKey, appCode);
  } catch {
    // 本地存储不可用时仍可使用当前页面内的应用域。
  }
}

export function errorText(cause: unknown): string {
  return cause instanceof SmwApiError
    ? `${cause.code}: ${cause.message}`
    : cause instanceof Error ? cause.message : String(cause);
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
