// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { PagePerm, PermRegion } from './PagePerm';
import { PermissionProvider } from './PermissionContext';
import { PERM } from './permissions';

vi.hoisted(() => {
  vi.stubEnv('VITE_AUTH_BASE', '/adm-rs-svr');
});

const CACHE_KEY = 'adm.auth.authz';

function jsonResponse(body: unknown, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => body } as Response;
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/tasks']}>
      <PermissionProvider>
        <PagePerm component="tasks"><div>tasks-page-content</div></PagePerm>
      </PermissionProvider>
    </MemoryRouter>,
  );
}

describe('PagePerm first-round authorization gate', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(CACHE_KEY, JSON.stringify({ permUrns: [PERM.taskPage] }));
  });

  it('/me 未完成时，即使 localStorage 有旧 URN 也不挂载业务页', async () => {
    let resolveMe!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { resolveMe = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    renderPage();

    expect(await screen.findByText('正在校验当前账号权限')).toBeTruthy();
    expect(screen.queryByText('tasks-page-content')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveMe(jsonResponse({ result: 1, extra: { permUrns: [] } }));
    expect(await screen.findByText('没有访问该页面的权限')).toBeTruthy();
    expect(screen.queryByText('tasks-page-content')).toBeNull();
  });

  it('/me 成功返回当前 URN 后才挂载页面', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      result: 1,
      extra: { permUrns: [PERM.taskPage] },
    })));
    renderPage();

    expect(await screen.findByText('tasks-page-content')).toBeTruthy();
    expect(screen.queryByText('没有访问该页面的权限')).toBeNull();
  });

  it('/me 失败时旧缓存不能放行，并显示可重试错误', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ result: 0, msg: 'denied' }, false)));
    renderPage();

    expect(await screen.findByText('账号权限加载失败')).toBeTruthy();
    expect(screen.getByRole('button', { name: '重新加载' })).toBeTruthy();
    expect(screen.queryByText('tasks-page-content')).toBeNull();
  });

  it('/me 的 ADM00005 只广播一次统一会话事件，且不挂载页面', async () => {
    const events: string[] = [];
    vi.stubGlobal('dispatchEvent', (event: Event) => { events.push(event.type); return true; });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ result: 0, code: 'ADM00005', msg: '会话失效' })));
    renderPage();

    expect(await screen.findByText('账号权限加载失败')).toBeTruthy();
    expect(screen.queryByText('tasks-page-content')).toBeNull();
    expect(events.filter(type => type === 'rusthing:session-expired')).toHaveLength(1);
    expect(events.filter(type => type === 'smw:unauthorized')).toHaveLength(1);
  });
});

describe('PermRegion', () => {
  it('没有区域 URN 时不挂载子内容', () => {
    render(
      <PermissionProvider initialPermUrns={[PERM.authzAppPage]}>
        <PermRegion perm={PERM.authzSubprocessPage}><div>subprocess-grants</div></PermRegion>
      </PermissionProvider>,
    );
    expect(screen.queryByText('subprocess-grants')).toBeNull();
    expect(screen.getByText('当前账号没有该区域的查询权限')).toBeTruthy();
  });
});
