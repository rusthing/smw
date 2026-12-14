import { afterEach, describe, expect, it, vi } from 'vitest';
import { workflowApi } from '../api/workflow';
import {
  createResultRetryCommandId, retryResultAvailability,
} from './subprocessResultRetry';
import type { InstanceLink } from '../api/types';

function link(status: number, result?: unknown): InstanceLink {
  return {
    id: '9007199254740993', child_instance_id: '9007199254740995',
    round: 1, status, result,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('retryResultAvailability', () => {
  it('仅允许运行中父实例的可恢复 link', () => {
    expect(retryResultAvailability(1, link(1)).allowed).toBe(true);
    expect(retryResultAvailability(1, link(3, { step_limit: true })).allowed).toBe(true);
    expect(retryResultAvailability(1, link(3, {
      error_code: 'SMW_STEP_LIMIT_EXCEEDED',
    })).allowed).toBe(true);
    expect(retryResultAvailability(1, link(3, {
      result_redelivery_required: true,
    })).allowed).toBe(true);
  });

  it('拒绝卡住/挂起/终态父实例及 completed/cancelled/ignored link', () => {
    expect(retryResultAvailability(7, link(3, { step_limit: true })).reason)
      .toContain('Unstick');
    for (const status of [2, 3, 4, 5, 6]) {
      expect(retryResultAvailability(status, link(1)).allowed).toBe(false);
    }
    for (const status of [2, 4, 5, 6, 7]) {
      expect(retryResultAvailability(1, link(status)).allowed).toBe(false);
    }
    expect(retryResultAvailability(1, link(3, { failed: true })).allowed).toBe(false);
  });

  it('命令 ID 非空且不超过后端 128 字符限制', () => {
    const id = createResultRetryCommandId('9007199254740993');
    expect(id).toContain('9007199254740993');
    expect(id.length).toBeLessThanOrEqual(128);
  });
});

describe('workflowApi.retrySubprocessResult', () => {
  it('使用字符串 link ID 和独立运维命令载荷', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(
      JSON.stringify({ result: 1, extra: { link_status: 2 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);
    await workflowApi.retrySubprocessResult('9007199254740993', {
      app_code: 'demo', command_id: 'retry-cmd', reason: '已排障', expected_revision: 8,
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/smw/subprocess/link/9007199254740993/retry-result');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      app_code: 'demo', command_id: 'retry-cmd', reason: '已排障', expected_revision: 8,
    });
  });
});
