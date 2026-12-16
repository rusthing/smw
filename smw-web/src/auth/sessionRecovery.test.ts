import { describe, expect, it } from 'vitest';
import {
  buildAdmLoginUrl,
  buildReturnPath,
  clearAdmSession,
  storedSessionExpired,
} from './sessionRecovery';

describe('standalone session recovery', () => {
  it('补回 smw public base、当前路由和 query/hash 所需的 search', () => {
    expect(buildReturnPath('/instances', '?app_code=smw_test&page=2', '/smw-web/'))
      .toBe('/smw-web/instances?app_code=smw_test&page=2');
    expect(buildReturnPath('/tasks', '', '/smw-web/')).toBe('/smw-web/tasks');
    expect(buildReturnPath('/', '', '/')).toBe('/');
    expect(buildReturnPath('/instances', '', '/')).toBe('/instances');
    expect(buildReturnPath('instances', 'a=1', '/smw-web')).toBe('/smw-web/instances?a=1');
  });

  it('登录地址安全编码 returnUrl，拒绝畸形 base', () => {
    const url = buildAdmLoginUrl('/smw-web/instances?x=1', '/adm-rs-web/');
    expect(url).toBe('/adm-rs-web/login?returnUrl=%2Fsmw-web%2Finstances%3Fx%3D1');
    expect(buildAdmLoginUrl('/smw-web/tasks', '//evil.example')).toMatch(/^\/adm-rs-web\/login/);
    expect(buildAdmLoginUrl('/smw-web/tasks', '/adm\\web')).toMatch(/^\/adm-rs-web\/login/);
  });

  it('失效时清权限和会话，但不碰业务筛选偏好', () => {
    const storage = new Map([
      ['adm.auth.authz', '{"permUrns":["old"]}'],
      ['adm.auth.session', '{"userId":"2","expireMs":"9999999999999"}'],
      ['smw.tasks.appCode', 'smw_test'],
    ]);
    const fake = {
      removeItem: (key: string) => { storage.delete(key); },
    } as unknown as Storage;
    clearAdmSession(fake);
    expect(storage.has('adm.auth.authz')).toBe(false);
    expect(storage.has('adm.auth.session')).toBe(false);
    expect(storage.get('smw.tasks.appCode')).toBe('smw_test');
  });

  it('localStorage getter 抛错也不阻断恢复流程', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() { throw new DOMException('blocked', 'SecurityError'); },
    });
    try {
      expect(() => clearAdmSession()).not.toThrow();
      expect(() => storedSessionExpired(undefined, 2000)).not.toThrow();
    } finally {
      if (original) Object.defineProperty(globalThis, 'localStorage', original);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });

  it('只把有效且已到期的本地会话判为过期，脏数据交给 /me', () => {
    const storage = (raw: string | null) => ({
      getItem: () => raw,
    } as unknown as Storage);
    expect(storedSessionExpired(storage(JSON.stringify({ expireMs: '1000' })), 2000)).toBe(true);
    expect(storedSessionExpired(storage(JSON.stringify({ expireMs: '9007199254740993' })), 2000)).toBe(false);
    expect(storedSessionExpired(storage(JSON.stringify({ expireMs: 9999999999999 })), 2000)).toBe(false);
    expect(storedSessionExpired(storage('{bad json'), 2000)).toBe(false);
    expect(storedSessionExpired(storage(null), 2000)).toBe(false);
  });
});
