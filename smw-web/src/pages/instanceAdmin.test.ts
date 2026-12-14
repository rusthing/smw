import { afterEach, describe, expect, it, vi } from 'vitest';
import { workflowApi } from '../api/workflow';
import {
  availableInstanceAdminActions, createAdminCommandId, INSTANCE_ADMIN_META,
} from './instanceAdmin';
import type { InstanceAdminAction } from '../api/types';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('availableInstanceAdminActions', () => {
  it('按后端状态矩阵提供动作', () => {
    expect(availableInstanceAdminActions(1)).toEqual(['suspend', 'cancel', 'terminate']);
    expect(availableInstanceAdminActions(2)).toEqual(['resume', 'cancel', 'terminate']);
    expect(availableInstanceAdminActions(4)).toEqual(['terminate']);
    expect(availableInstanceAdminActions(7)).toEqual(['unstick', 'cancel', 'terminate']);
  });

  it('完成、取消、终止及未知状态不猜测可用动作', () => {
    expect(availableInstanceAdminActions(3)).toEqual([]);
    expect(availableInstanceAdminActions(5)).toEqual([]);
    expect(availableInstanceAdminActions(6)).toEqual([]);
    expect(availableInstanceAdminActions(999)).toEqual([]);
  });

  it('取消和终止均标记为高危操作，所有动作都有确认文案', () => {
    const dangerous: InstanceAdminAction[] = ['cancel', 'terminate'];
    for (const action of dangerous) expect(INSTANCE_ADMIN_META[action].danger).toBe(true);
    for (const meta of Object.values(INSTANCE_ADMIN_META)) {
      expect(meta.title).toBeTruthy();
      expect(meta.okText).toBeTruthy();
      expect(meta.description).toBeTruthy();
    }
  });

  it('每次生成非空幂等命令 ID', () => {
    expect(createAdminCommandId()).toMatch(/^[a-z0-9-]+$/i);
  });
});

describe('workflowApi.adminInstance', () => {
  it('按后端 AdminCommandDto 发送 command_id、reason 和 expected_revision', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({
      result: 1,
      extra: {
        command_id: 'cmd-1', instance_id: '9007199254740993', status: 2,
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    await workflowApi.adminInstance('9007199254740993', 'suspend', {
      command_id: 'cmd-1', reason: '排障', expected_revision: 7,
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/smw/instance/9007199254740993/suspend');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      command_id: 'cmd-1', reason: '排障', expected_revision: 7,
    });
    expect(JSON.parse(String(init?.body))).not.toHaveProperty('app_code');
  });
});
