import type { AuditRecord, AuditPageQuery } from '../api/audit';
import type { JobAttempt, JobSummary } from '../api/ops';
import { compareRecordId } from './historyReplay';

export type TraceScope = 'instance' | 'job';
export type TraceTimelineKind = 'job' | 'attempt' | 'audit';
export type JobTimelinePhase = 'created' | 'started' | 'finished';

export interface TraceTimelineEntry {
  key: string;
  occurred_ms: number;
  kind: TraceTimelineKind;
  phase?: JobTimelinePhase;
  job?: Pick<JobSummary, 'id' | 'status'>;
  attempt?: JobAttempt;
  audit?: AuditRecord;
}

export function traceAuditQuery(
  appCode: string,
  job: Pick<JobSummary, 'id' | 'instance_id'>,
  scope: TraceScope,
  beforeMs?: number,
  limit = 100,
  beforeId?: string,
): AuditPageQuery {
  const instanceId = job.instance_id?.trim();
  const useInstanceScope = scope === 'instance' && !!instanceId;
  return {
    app_code: appCode,
    // 缺少实例 ID 时必须收窄到 job_id，绝不能退化成全应用审计。
    instance_id: useInstanceScope ? instanceId : undefined,
    job_id: useInstanceScope ? undefined : job.id,
    before_ms: beforeMs,
    before_id: beforeId,
    limit,
  };
}

/** 游标翻页可能重复返回边界审计；按字符串 ID 去重，不把大整数转为 Number。 */
export function mergeAuditRecords(
  current: readonly AuditRecord[],
  incoming: readonly AuditRecord[],
): AuditRecord[] {
  const unique = new Map<string, AuditRecord>();
  for (const record of [...current, ...incoming]) {
    if (!unique.has(record.id)) unique.set(record.id, record);
  }
  return [...unique.values()];
}

function validTime(value?: number | null): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function compareEntries(left: TraceTimelineEntry, right: TraceTimelineEntry): number {
  if (left.occurred_ms !== right.occurred_ms) return left.occurred_ms - right.occurred_ms;
  const kindOrder: Record<TraceTimelineKind, number> = { job: 0, attempt: 1, audit: 2 };
  const kindDifference = kindOrder[left.kind] - kindOrder[right.kind];
  if (kindDifference) return kindDifference;
  const leftId = left.audit?.id ?? left.attempt?.id ?? left.key;
  const rightId = right.audit?.id ?? right.attempt?.id ?? right.key;
  return compareRecordId(leftId, rightId) || left.key.localeCompare(right.key);
}

/** 合并作业关键时间、attempt 与审计；审计和 attempt 均按 ID 去重后按发生时间正序排列。 */
export function buildTraceTimeline(
  job: Pick<JobSummary, 'id' | 'status' | 'create_ms' | 'started_ms' | 'finished_ms'>,
  attempts: readonly JobAttempt[],
  audits: readonly AuditRecord[],
): TraceTimelineEntry[] {
  const entries: TraceTimelineEntry[] = [];
  const jobPhases: Array<{ phase: JobTimelinePhase; at?: number | null }> = [
    { phase: 'created', at: job.create_ms },
    { phase: 'started', at: job.started_ms },
    { phase: 'finished', at: job.finished_ms },
  ];
  for (const item of jobPhases) {
    if (!validTime(item.at)) continue;
    entries.push({
      key: `job:${job.id}:${item.phase}`,
      occurred_ms: item.at,
      kind: 'job',
      phase: item.phase,
      job: { id: job.id, status: job.status },
    });
  }

  const uniqueAttempts = new Map<string, JobAttempt>();
  for (const attempt of attempts) {
    if (!uniqueAttempts.has(attempt.id)) uniqueAttempts.set(attempt.id, attempt);
  }
  for (const attempt of uniqueAttempts.values()) {
    if (!validTime(attempt.started_ms)) continue;
    entries.push({
      key: `attempt:${attempt.id}`,
      occurred_ms: attempt.started_ms,
      kind: 'attempt',
      attempt,
    });
  }

  const uniqueAudits = mergeAuditRecords([], audits);
  for (const audit of uniqueAudits) {
    if (!validTime(audit.occurred_ms)) continue;
    entries.push({
      key: `audit:${audit.id}`,
      occurred_ms: audit.occurred_ms,
      kind: 'audit',
      audit,
    });
  }

  return entries.sort(compareEntries);
}
