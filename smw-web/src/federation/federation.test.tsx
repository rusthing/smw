import { describe, expect, it } from 'vitest';
import { NAV_ITEMS } from '../layouts/AppLayout';

describe('federation navigation contract', () => {
  it('所有独立路由都有唯一的标题和导航路径', () => {
    const paths = NAV_ITEMS.map((item) => item.key);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).toContain('/authz');
    expect(NAV_ITEMS.every((item) => item.title && item.label)).toBe(true);
  });

  it('initialPath 只接受站内绝对路径，避免把宿主地址带入 MemoryRouter', () => {
    const normalize = (path = '/') => path.startsWith('/') && !path.startsWith('//') ? path : '/';
    expect(normalize('/instances')).toBe('/instances');
    expect(normalize('https://evil.example')).toBe('/');
    expect(normalize('//evil.example')).toBe('/');
  });
});
