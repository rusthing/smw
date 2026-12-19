import { afterEach, describe, expect, it, vi } from 'vitest';
import { request, SmwApiError } from './client';

afterEach(() => {
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('smw 请求适配层（复用 kit http）', () => {
  it('接受 result=1 并保留超长字符串 ID（u64 还原）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      result: 1,
      msg: '查询成功',
      extra: { id: '4250138501381091328', items: [{ id: '9007199254740993' }] },
    })));

    const data = await request<{ id: string; items: Array<{ id: string }> }>('/smw/instance/example');
    expect(data.id).toBe('4250138501381091328');
    expect(data.items[0].id).toBe('9007199254740993');
  });

  it('403 无业务 code 时翻译成 SMW_FORBIDDEN，401 保持登录失效语义', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ result: -1, msg: '没有该操作的权限' }, 403)));
    await expect(request('/smw/definition/page')).rejects.toMatchObject({
      name: 'SmwApiError', code: 'SMW_FORBIDDEN', status: 403, message: '没有该操作的权限',
    } satisfies Partial<SmwApiError>);

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ result: -1, msg: '未登录' }, 401)));
    await expect(request('/smw/instance/page')).rejects.toMatchObject({ status: 401 } satisfies Partial<SmwApiError>);
  });

  it('HTTP 200 且 result!==1 时带出后端业务 code', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ result: -1, code: 'SMW_VALIDATION_FAILED', msg: '参数错误' })));
    await expect(request('/smw/instance/page')).rejects.toMatchObject({
      name: 'SmwApiError', code: 'SMW_VALIDATION_FAILED', message: '参数错误',
    } satisfies Partial<SmwApiError>);
  });

  it('业务失败取后端 msg 与 HTTP 状态', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      result: -2,
      msg: '实例版本冲突，请刷新后重试',
      detail: 'SMW_REVISION_CONFLICT',
    }, 500)));

    await expect(request('/smw/instance/example')).rejects.toMatchObject({
      name: 'SmwApiError', code: 'SMW_BUSINESS_ERROR', status: 500, message: '实例版本冲突，请刷新后重试',
    } satisfies Partial<SmwApiError>);
  });
});
