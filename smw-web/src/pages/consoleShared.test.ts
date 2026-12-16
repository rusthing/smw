// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readAppCode, rememberAppCode } from './consoleShared';

const KEY = 'smw.tasks.appCode';

describe('readAppCode', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('uses the build default when no successful domain was remembered', () => {
    expect(readAppCode(KEY, 'smw_test')).toBe('smw_test');
  });

  it('does not let an old unverified demo value override an explicit default', () => {
    window.localStorage.setItem(KEY, 'demo');
    expect(readAppCode(KEY, 'smw_test')).toBe('smw_test');
  });

  it('keeps a non-demo remembered successful domain ahead of the build default', () => {
    window.localStorage.setItem(KEY, 'smw_other');
    expect(readAppCode(KEY, 'smw_test')).toBe('smw_other');
  });

  it('keeps a later successful demo domain ahead of the old unverified value', () => {
    rememberAppCode(KEY, 'demo');
    expect(readAppCode(KEY, 'smw_test')).toBe('demo');
    // 旧页面仍可能在查询前覆盖原键，但不能覆盖已验证键。
    window.localStorage.setItem(KEY, 'smw_other');
    expect(readAppCode(KEY, 'smw_test')).toBe('demo');
  });

  it('falls back to demo when storage is unavailable', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(readAppCode(KEY, '')).toBe('demo');
    expect(readAppCode(KEY, 'smw_test')).toBe('smw_test');
  });
});
