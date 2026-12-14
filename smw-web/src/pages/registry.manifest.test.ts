import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PAGE_COMPONENTS } from './registry';

describe('SMW 页面组件清单', () => {
  it('与权限菜单使用的 data/page-components.json 完全一致', () => {
    const manifestPath = fileURLToPath(new URL('../../../data/page-components.json', import.meta.url));
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      app: string;
      components: string[];
    };
    expect(manifest.app).toBe('smw');
    expect(new Set(manifest.components).size).toBe(manifest.components.length);
    expect([...manifest.components].sort()).toEqual(Object.keys(PAGE_COMPONENTS).sort());
  });
});
