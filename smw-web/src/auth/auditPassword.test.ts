import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyAuditPassword } from './auditPassword';
import { sm3 } from './sm3';

vi.hoisted(() => {
  vi.stubEnv('VITE_AUTH_BASE', '/adm-rs-svr');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('verifyAuditPassword', () => {
  it('空口令在请求前拒绝', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(verifyAuditPassword('   ')).rejects.toThrow('请输入审核口令');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('通过同源 Cookie 提交 SM3 摘要，不发送明文', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({ result: 1 }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    await verifyAuditPassword('  secret  ');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(init).toBeDefined();
    expect(typeof init?.body).toBe('string');
    expect(url).toBe('/adm-rs-svr/adm/auth/verify-audit-password');
    expect(init?.credentials).toBe('include');
    expect(init?.method).toBe('POST');
    const body = String(init?.body);
    expect(JSON.parse(body)).toEqual({ auditPswd: sm3('secret') });
    expect(body).not.toContain('secret');
  });

  it('业务失败保留后端错误，调用方不得继续删除', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 403,
      json: async () => ({ result: 0, code: 'BAD_AUDIT_PASSWORD', msg: '审核口令错误' }),
    })));
    await expect(verifyAuditPassword('wrong')).rejects.toThrow('审核口令错误');
  });
});
