import { afterEach, describe, expect, it, vi } from 'vitest';
import { request, SmwApiError } from './client';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SMW response envelope', () => {
  it('accepts the framework success code 1 and preserves string IDs', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      result: 1,
      msg: '查询成功',
      extra: { id: '4250138501381091328', items: [{ id: '9007199254740993' }] },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));

    const data = await request<{ id: string; items: Array<{ id: string }> }>('/smw/instance/example');
    expect(data.id).toBe('4250138501381091328');
    expect(data.items[0].id).toBe('9007199254740993');
  });

  it('maps 401/403 to distinguishable errors and emits one session notification', async () => {
    const events: string[] = [];
    vi.stubGlobal('dispatchEvent', (event: { type: string }) => { events.push(event.type); return true; });
    vi.stubGlobal('CustomEvent', class { constructor(readonly type: string) {} });
    try {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        result: -1, msg: '没有该操作的权限', detail: '缺少权限点 POST:/smw/definition/publish',
      }), { status: 403, headers: { 'Content-Type': 'application/json' } })));
      await expect(request('/smw/definition/page')).rejects.toMatchObject({ status: 403 });
      expect(events).toEqual([]);

      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        result: -1, msg: '未登录',
      }), { status: 401, headers: { 'Content-Type': 'application/json' } })));
      await expect(request('/smw/instance/page')).rejects.toMatchObject({ status: 401 });
      expect(events.filter(type => type === 'smw:unauthorized')).toHaveLength(1);
      expect(events.filter(type => type === 'rusthing:session-expired')).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('HTML 401 在 JSON 解析失败前仍广播一次会话失效', async () => {
    const events: string[] = [];
    vi.stubGlobal('dispatchEvent', (event: { type: string }) => { events.push(event.type); return true; });
    vi.stubGlobal('CustomEvent', class { constructor(readonly type: string) {} });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>login required</html>', {
      status: 401, headers: { 'Content-Type': 'text/html' },
    })));

    await expect(request('/smw/instance/page')).rejects.toMatchObject({ code: 'SMW_BAD_RESPONSE', status: 401 });
    expect(events.filter(type => type === 'rusthing:session-expired')).toHaveLength(1);
  });

  it('HTTP 200 ADM00005 只广播一次会话失效，普通业务错误不广播', async () => {
    const events: string[] = [];
    vi.stubGlobal('dispatchEvent', (event: { type: string }) => { events.push(event.type); return true; });
    vi.stubGlobal('CustomEvent', class { constructor(readonly type: string) {} });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      result: -1, code: 'ADM00005', msg: '会话已失效',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));

    await expect(request('/smw/instance/page')).rejects.toMatchObject({ code: 'ADM00005', status: 200 });
    expect(events.filter(type => type === 'rusthing:session-expired')).toHaveLength(1);
    expect(events.filter(type => type === 'smw:unauthorized')).toHaveLength(1);

    events.length = 0;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      result: -1, code: 'SMW_VALIDATION_FAILED', msg: '参数错误',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
    await expect(request('/smw/instance/page')).rejects.toMatchObject({ code: 'SMW_VALIDATION_FAILED' });
    expect(events).toEqual([]);
  });

  it('rejects business and HTTP errors with the server detail', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      result: -2,
      msg: '运行时错误',
      detail: 'SMW_REVISION_CONFLICT: 实例版本冲突，请刷新后重试',
    }), { status: 500, headers: { 'Content-Type': 'application/json' } })));

    await expect(request('/smw/instance/example')).rejects.toMatchObject({
      name: 'SmwApiError',
      code: 'SMW_BUSINESS_ERROR',
      status: 500,
      message: 'SMW_REVISION_CONFLICT: 实例版本冲突，请刷新后重试',
    } satisfies Partial<SmwApiError>);
  });
});
