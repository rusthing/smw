import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import PermButton from './PermButton';
import { PermissionProvider } from './PermissionContext';
import { PERM } from './permissions';

function renderWithPerms(children: ReactNode, permUrns: string[]): string {
  return renderToStaticMarkup(
    <PermissionProvider initialPermUrns={permUrns}>{children}</PermissionProvider>,
  );
}

describe('PermButton compensation create', () => {
  it('无生成权限时输出 disabled、aria-disabled 和权限 title', () => {
    const html = renderWithPerms(
      <PermButton perm={PERM.compensationCreate}>生成补偿</PermButton>,
      [PERM.compensationPause],
    );

    expect(html).toContain('disabled=""');
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('当前账号缺少该操作权限（后端仍会再次校验）');
    expect(html).toContain(`data-perm="${PERM.compensationCreate}"`);
    expect(html).toContain('生成补偿');
  });

  it('有精确模板权限时不因权限不足禁用按钮', () => {
    const html = renderWithPerms(
      <PermButton perm={PERM.compensationCreate}>生成补偿</PermButton>,
      [PERM.compensationCreate],
    );

    expect(html).not.toContain('disabled=""');
    expect(html).toContain('aria-disabled="false"');
    expect(html).not.toContain('当前账号缺少该操作权限');
  });

  it('调用方 busy/disabled 与权限禁用合并，且保留调用方 title', () => {
    const allowedHtml = renderWithPerms(
      <PermButton
        perm={PERM.compensationCreate}
        disabled
        title="正在提交"
      >生成补偿</PermButton>,
      [PERM.compensationCreate],
    );
    expect(allowedHtml).toContain('disabled=""');
    expect(allowedHtml).toContain('aria-disabled="true"');
    expect(allowedHtml).toContain('title="正在提交"');

    const deniedHtml = renderWithPerms(
      <PermButton perm={PERM.compensationCreate} title="业务提示">生成补偿</PermButton>,
      [],
    );
    expect(deniedHtml).toContain('当前账号缺少该操作权限');
    expect(deniedHtml).not.toContain('title="业务提示"');
  });
});
