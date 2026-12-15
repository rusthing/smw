export const SESSION_EXPIRED_EVENT = 'rusthing:session-expired';

/**
 * 与其他控制台及 uiam 宿主使用同一事件名；保留 smw 私有事件仅用于兼容已有监听。
 * 一次请求只调用一次，避免 HTTP 401 与业务码 ADM00005 双重广播。
 */
export function notifySessionExpired(detail?: Record<string, unknown>): void {
  if (typeof globalThis.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return;
  globalThis.dispatchEvent(new CustomEvent('smw:unauthorized', { detail }));
  globalThis.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT, { detail }));
}
