import { describe, expect, it } from 'vitest';
import { parseInspectionPage } from './ops';

const complete = {
  stuck_instances: [],
  stale_commands: [],
  expired_job_leases: [],
  expired_timer_leases: [],
  server_time_ms: 1760000000000,
  limit: 100,
};

describe('parseInspectionPage', () => {
  it('保留完整巡检响应与字符串 ID', () => {
    const row = { id: '9007199254740993', instance_id: '9007199254740993' };
    const value = { ...complete, stuck_instances: [row] };
    expect(parseInspectionPage(value).stuck_instances[0]).toBe(row);
  });

  it.each([
    'stuck_instances',
    'stale_commands',
    'expired_job_leases',
    'expired_timer_leases',
  ] as const)('缺少 %s 时拒绝，而不是当成零异常', (key) => {
    const value = { ...complete } as Record<string, unknown>;
    delete value[key];
    expect(() => parseInspectionPage(value)).toThrow(key);
  });

  it.each([null, [], 'ok', { ...complete, stale_commands: null }])(
    '畸形响应进入 BAD_RESPONSE：%j',
    (value) => {
      expect(() => parseInspectionPage(value)).toThrowError(/巡检|stale_commands/);
    },
  );
});
