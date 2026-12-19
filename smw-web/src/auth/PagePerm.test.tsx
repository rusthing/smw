// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { PagePerm, PermRegion } from './PagePerm';
import { PermissionProvider } from './PermissionContext';
import { PERM } from './permissions';

function renderPage(permUrns: string[]) {
  return render(
    <MemoryRouter initialEntries={['/tasks']}>
      <PermissionProvider initialPermUrns={permUrns}>
        <PagePerm component="tasks"><div>tasks-page-content</div></PagePerm>
      </PermissionProvider>
    </MemoryRouter>,
  );
}

describe('PagePerm 页面权限门', () => {
  it('持有页面主查询 URN 时挂载业务页', () => {
    renderPage([PERM.taskPage]);
    expect(screen.getByText('tasks-page-content')).toBeTruthy();
    expect(screen.queryByText('没有访问该页面的权限')).toBeNull();
  });

  it('缺少 URN 时只提示不挂载业务页', () => {
    renderPage([]);
    expect(screen.queryByText('tasks-page-content')).toBeNull();
    expect(screen.getByText('没有访问该页面的权限')).toBeTruthy();
  });

  it('多资源页任一 URN 即可进入', () => {
    render(
      <MemoryRouter>
        <PermissionProvider initialPermUrns={[PERM.authzAppPage]}>
          <PagePerm component="authz"><div>authz-page-content</div></PagePerm>
        </PermissionProvider>
      </MemoryRouter>,
    );
    expect(screen.getByText('authz-page-content')).toBeTruthy();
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
    expect(screen.getByText(/当前账号没有该区域的查询权限/)).toBeTruthy();
  });
});
