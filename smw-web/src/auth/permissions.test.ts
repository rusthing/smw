import { describe, expect, it } from 'vitest';
import { isPermissionReady, matchPermUrn, PERM } from './permissions';

describe('permission readiness', () => {
  it('只有宿主注入或首轮 /me 完成才允许页面使用权限', () => {
    expect(isPermissionReady(false, false)).toBe(false);
    expect(isPermissionReady(false, true)).toBe(true);
    expect(isPermissionReady(true, false)).toBe(true);
  });
});

describe('permission URN matching', () => {
  const urns = [PERM.definitionPublish, PERM.compensationSkip, 'GET:/smw/instance/{id}'];

  it('requires exact method and resource-template boundary', () => {
    expect(matchPermUrn(urns, PERM.definitionPublish)).toBe(true);
    expect(matchPermUrn(urns, 'POST:/smw/definition/publish')).toBe(true);
    expect(matchPermUrn(urns, 'GET:/smw/definition/publish')).toBe(false);
    // 资源根授权可覆盖其具体子路径；兄弟后缀不能借前缀误命中。
    expect(matchPermUrn(urns, 'POST:/smw/definition')).toBe(true);
    expect(matchPermUrn(urns, 'POST:/smw/definition/publish-extra')).toBe(false);
    expect(matchPermUrn(urns, 'POST:/smw/definition-extra')).toBe(false);
  });

  it('supports only path-segment prefixes, not real ID substitution', () => {
    expect(matchPermUrn(urns, 'POST:/smw/compensation/{job_id}/skip')).toBe(true);
    expect(matchPermUrn(urns, 'POST:/smw/compensation/4250138501381091328/skip')).toBe(false);
    expect(matchPermUrn([], PERM.definitionPublish)).toBe(false);
  });

  it('maps manual compensation creation to the instance compensate endpoint', () => {
    expect(PERM.compensationCreate).toBe('POST:/smw/instance/{id}/compensate');
    expect(matchPermUrn([PERM.compensationCreate], PERM.compensationCreate)).toBe(true);
    expect(matchPermUrn(['POST:/smw/instance/{id}/compensate'], PERM.compensationCreate)).toBe(true);
    expect(matchPermUrn(['POST:/smw/instance/{id}/compensate-extra'], PERM.compensationCreate)).toBe(false);
    expect(matchPermUrn(['GET:/smw/instance/{id}/compensate'], PERM.compensationCreate)).toBe(false);
    expect(matchPermUrn(['POST:/smw/compensation/{job_id}/pause'], PERM.compensationCreate)).toBe(false);
  });
});
