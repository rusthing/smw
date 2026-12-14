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

  it('maps 401/403 to distinguishable errors and emits unauthorized', async () => {
    const dispatch = vi.fn();
    vi.stubGlobal('dispatchEvent', dispatch);
    vi.stubGlobal('CustomEvent', class { constructor(readonly type: string) {} });
    try {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        result: -1, msg: '没有该操作的权限', detail: '缺少权限点 POST:/smw/definition/publish',
      }), { status: 403, headers: { 'Content-Type': 'application/json' } })));
      await expect(request('/smw/definition/page')).rejects.toMatchObject({ status: 403 });
      expect(dispatch).not.toHaveBeenCalled();

      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        result: -1, msg: '未登录',
      }), { status: 401, headers: { 'Content-Type': 'application/json' } })));
      await expect(request('/smw/instance/page')).rejects.toMatchObject({ status: 401 });
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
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
