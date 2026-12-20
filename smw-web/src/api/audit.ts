import { get } from './client';
import type { QueryValue } from '../lib/api-types';

export interface AuditRecord {
  id: string;
  instance_id?: string | null;
  task_id?: string | null;
  job_id?: string | null;
  command_record_id?: string | null;
  category: number;
  action: string;
  app_code?: string | null;
  actor_id: string;
  actor_subject?: string | null;
  source: string;
  reason?: string | null;
  before?: unknown;
  after?: unknown;
  detail?: unknown;
  trace_id?: string | null;
  occurred_ms: number;
}

export interface AuditPage {
  items: AuditRecord[];
  has_more: boolean;
  next_before_ms?: number | null;
  next_before_id?: string | null;
}

export interface AuditPageQuery {
  app_code: string;
  before_ms?: number;
  before_id?: string;
  limit?: number;
  /** 表头列筛选参数（`字段-op` 形式），由 `specColumnFilterParams` 现算。 */
  [param: string]: QueryValue | null | undefined;
}

export interface RetentionCleanupReport {
  transitions?: number;
  audits?: number;
  jobs?: number;
  attempts?: number;
  commands?: number;
  skipped_references?: number;
}

export interface RetentionCleanupPolicy {
  app_code?: string;
  batch_size?: number;
  max_batches_per_run?: number;
  history_retention_ms?: number;
  audit_retention_ms?: number;
  job_retention_ms?: number;
  command_retention_ms?: number;
  cutoff_ms?: Record<string, number>;
}

export interface RetentionCleanupDetail {
  report?: RetentionCleanupReport;
  policy?: RetentionCleanupPolicy;
}

export interface RetentionReportItem {
  id: string;
  occurred_ms: number;
  actor_id: string;
  app_code: string;
  detail_json?: RetentionCleanupDetail | null;
}

export interface RetentionReportPage {
  items: RetentionReportItem[];
  limit: number;
  has_more: boolean;
  next_before_ms?: number | null;
  next_before_id?: string | null;
}

export interface RetentionReportQuery {
  app_code: string;
  before_ms?: number;
  before_id?: string;
  limit?: number;
}

export const RETENTION_CLEANUP_ACTION = 'RETENTION_CLEANUP';

export const auditApi = {
  page: (query: AuditPageQuery) => {
    const params = new URLSearchParams();
    Object.entries(query).forEach(([key, value]) => {
      if (value !== undefined && value !== '') params.set(key, String(value));
    });
    return get<AuditPage>(`/smw/audit/search/page?${params}`);
  },
  retentionReport: (query: RetentionReportQuery) => {
    const params = new URLSearchParams();
    Object.entries(query).forEach(([key, value]) => {
      if (value !== undefined && value !== '') params.set(key, String(value));
    });
    return get<RetentionReportPage>(`/smw/audit/retention-report?${params}`);
  },
};
