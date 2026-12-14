import { describe, expect, it } from 'vitest';
import type { AuditRecord } from '../api/audit';
import type { JobAttempt, JobSummary } from '../api/ops';
import {
  buildTraceTimeline, mergeAuditRecords, traceAuditQuery,
} from './traceTimeline';

const job: Pick<JobSummary, 'id' | 'instance_id' | 'status' | 'create_ms' | 'started_ms' | 'finished_ms'> = {
  id: '9007199254740993',
  instance_id: '9007199254740992',
  status: 5,
  create_ms: 1000,
  started_ms: 1100,
  finished_ms: 3000,
};

function audit(id: string, occurredMs: number, action = 'JOB_FAILED'): AuditRecord {
  return {
    id,
    instance_id: job.instance_id,
    job_id: job.id,
    command_record_id: `cmd-record-${id}`,
    category: 5,
    action,
    actor_id: '0',
    source: 'worker',
    reason: `reason-${id}`,
    occurred_ms: occurredMs,
  };
}

function attempt(id: string, attemptNo: number, startedMs: number): JobAttempt {
  return {
    id,
    attempt_no: attemptNo,
    status: 3,
    started_ms: startedMs,
    ended_ms: startedMs + 100,
    http_status: 500,
    error_class: 'HTTP_500',
  };
}

describe('traceAuditQuery', () => {
  it('实例模式只传 instance_id，作业模式只传 job_id，避免两个条件意外叠加', () => {
    expect(traceAuditQuery('demo', job, 'instance', 5000, 100)).toEqual({
      app_code: 'demo', instance_id: job.instance_id, job_id: undefined,
      before_ms: 5000, limit: 100,
    });
    expect(traceAuditQuery('demo', job, 'job')).toEqual({
      app_code: 'demo', instance_id: undefined, job_id: job.id,
      before_ms: undefined, limit: 100,
    });
    expect(traceAuditQuery('demo', { ...job, instance_id: '' }, 'instance')).toMatchObject({
      instance_id: undefined, job_id: job.id,
    });
  });
});

describe('mergeAuditRecords', () => {
  it('按字符串审计 ID 去重，保留首次出现的大整数 ID 和已有记录', () => {
    const first = audit('9007199254740993', 2000);
    const duplicate = { ...first, reason: 'duplicate must not replace first' };
    const older = audit('9007199254740992', 1000);
    const merged = mergeAuditRecords([first], [duplicate, older]);
    expect(merged).toHaveLength(2);
    expect(merged[0].reason).toBe('reason-9007199254740993');
    expect(merged.map((record) => record.id)).toEqual([
      '9007199254740993', '9007199254740992',
    ]);
  });
});

describe('buildTraceTimeline', () => {
  it('合并作业时间、attempt 与审计并按发生时间正序排列', () => {
    const timeline = buildTraceTimeline(
      job,
      [attempt('attempt-2', 2, 2100), attempt('attempt-1', 1, 1500)],
      [audit('audit-2', 2500), audit('audit-1', 1050, 'JOB_STARTED')],
    );
    expect(timeline.map((entry) => [entry.kind, entry.phase, entry.attempt?.attempt_no, entry.audit?.action])).toEqual([
      ['job', 'created', undefined, undefined],
      ['audit', undefined, undefined, 'JOB_STARTED'],
      ['job', 'started', undefined, undefined],
      ['attempt', undefined, 1, undefined],
      ['attempt', undefined, 2, undefined],
      ['audit', undefined, undefined, 'JOB_FAILED'],
      ['job', 'finished', undefined, undefined],
    ]);
  });

  it('重复 attempt / audit 只出现一次，缺少时间的记录不会伪造节点', () => {
    const item = attempt('attempt-1', 1, 1500);
    const record = audit('audit-1', 1600);
    const noTime = { ...record, id: 'audit-no-time', occurred_ms: Number.NaN };
    const timeline = buildTraceTimeline(
      { ...job, create_ms: null, started_ms: null, finished_ms: null },
      [item, { ...item }],
      [record, { ...record }, noTime],
    );
    expect(timeline.filter((entry) => entry.kind === 'attempt')).toHaveLength(1);
    expect(timeline.filter((entry) => entry.kind === 'audit')).toHaveLength(1);
    expect(timeline.some((entry) => entry.kind === 'job')).toBe(false);
  });
});
