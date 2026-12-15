import { sm3 } from './sm3';
import { notifySessionExpired } from './sessionEvents';

const AUTH_BASE = String(import.meta.env.VITE_AUTH_BASE ?? '').trim().replace(/\/+$/, '');

interface AuditPasswordResponse {
  result?: number;
  code?: string;
  msg?: string;
  detail?: string;
}

/** 与其余前端一致：明文只在本机做 SM3，Cookie 由同源请求自动携带。 */
export async function verifyAuditPassword(plain: string): Promise<void> {
  const password = plain.trim();
  if (!password) throw new Error('请输入审核口令');
  if (!AUTH_BASE) throw new Error('未配置账号权限服务，无法验证审核口令');

  const response = await fetch(`${AUTH_BASE}/adm/auth/verify-audit-password`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ auditPswd: sm3(password) }),
  });
  if (response.status === 401) notifySessionExpired({ status: 401, source: 'audit-password' });
  let body: AuditPasswordResponse | null = null;
  try {
    body = await response.json() as AuditPasswordResponse;
  } catch {
    // 保留统一的 HTTP 错误。
  }
  if (!response.ok || body?.result !== 1) {
    if (response.status !== 401 && body?.code === 'ADM00005') {
      notifySessionExpired({ status: response.status, code: body.code, source: 'audit-password' });
    }
    if (body?.code === 'ADM00008') throw new Error('口令尝试过于频繁，请稍后再试');
    if (body?.code === 'ADM00009') throw new Error('当前账号不可用，无法完成审核');
    throw new Error(body?.detail || body?.msg || `审核口令校验失败（HTTP ${response.status}）`);
  }
}
