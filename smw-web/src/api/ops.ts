import { get, post, SmwApiError } from './client';

export interface JobSummary {
  id: string;
  instance_id: string;
  action_id?: string | null;
  kind: number;
  status: number;
  attempt_count: number;
  max_attempts: number;
  next_attempt_ms?: number | null;
  lease_owner?: string | null;
  lease_until_ms?: number | null;
  error_class?: string | null;
  error_detail?: string | null;
  idempotency_key: string;
  result_event?: string | null;
  started_ms?: number | null;
  finished_ms?: number | null;
  create_ms?: number | null;
  request_url?: string | null;
  method?: string | null;
  request?: unknown;
  response?: unknown;
  response_status?: number | null;
  trace_id?: string | null;
  /** 以下关联字段需后端详情接口返回；缺失时前端不猜测。 */
  command_id?: string | null;
  command_record_id?: string | null;
  transition_record_id?: string | null;
  compensation_for_job_id?: string | null;
}

export type JobDetailJob = JobSummary;

export interface JobAttempt {
  id: string;
  attempt_no: number;
  status: number;
  worker_id?: string | null;
  started_ms: number;
  ended_ms?: number | null;
  duration_ms?: number | null;
  http_status?: number | null;
  error_class?: string | null;
  error_detail?: string | null;
  request?: unknown;
  response?: unknown;
}

export interface JobPage {
  items: JobSummary[];
  limit: number;
  offset: number;
}

export interface JobDetail {
  job: JobDetailJob;
  attempts: JobAttempt[];
}

export interface JobPageQuery {
  app_code: string;
  instance_id?: string;
  status?: number;
  limit?: number;
  offset?: number;
}

export type JobOperation = 'retry' | 'skip';

export interface StuckInstance {
  id: string;
  process_key: string;
  business_key?: string | null;
  status: number;
  revision: number;
  last_transition_ms?: number | null;
  stuck_since_ms?: number | null;
}

export interface StaleCommand {
  id: string;
  command_id: string;
  instance_id?: string | null;
  command_type: number;
  lease_owner?: string | null;
  lease_until_ms?: number | null;
  heartbeat_ms?: number | null;
  attempt_count: number;
}

export interface ExpiredJobLease {
  id: string;
  instance_id: string;
  job_kind: number;
  job_status: number;
  lease_owner?: string | null;
  lease_until_ms?: number | null;
  heartbeat_ms?: number | null;
  attempt_count: number;
}

export interface ExpiredTimerLease {
  id: string;
  instance_id: string;
  timer_definition_id: string;
  generation_no: number;
  lease_owner?: string | null;
  lease_until_ms?: number | null;
  attempt_count: number;
}

export interface InspectionPage {
  stuck_instances: StuckInstance[];
  stale_commands: StaleCommand[];
  expired_job_leases: ExpiredJobLease[];
  expired_timer_leases: ExpiredTimerLease[];
  server_time_ms: number;
  limit: number;
}

function withParams(path: string, values: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  Object.entries(values).forEach(([key, value]) => {
    if (value !== undefined && value !== '') params.set(key, String(value));
  });
  return `${path}?${params}`;
}

const INSPECTION_ARRAYS = [
  'stuck_instances',
  'stale_commands',
  'expired_job_leases',
  'expired_timer_leases',
] as const;

export function parseInspectionPage(value: unknown): InspectionPage {
  if (!value || typeof value !== 'object') {
    throw new SmwApiError('巡检响应缺少数据对象', 'SMW_BAD_RESPONSE');
  }
  const record = value as Record<string, unknown>;
  for (const key of INSPECTION_ARRAYS) {
    if (!Array.isArray(record[key])) {
      throw new SmwApiError(`巡检响应缺少数组字段 ${key}`, 'SMW_BAD_RESPONSE');
    }
  }
  return value as InspectionPage;
}

export const opsApi = {
  jobPage: (query: JobPageQuery) => get<JobPage>(withParams('/smw/job/page', { ...query })),

  jobDetail: (appCode: string, jobId: string) => get<JobDetail>(
    `/smw/job/${encodeURIComponent(jobId)}?app_code=${encodeURIComponent(appCode)}`,
  ),

  operateJob: (appCode: string, jobId: string, operation: JobOperation, reason: string) => post<{
    job_id: string;
    operation: JobOperation;
  }>(`/smw/job/${encodeURIComponent(jobId)}/${operation}`, { app_code: appCode, reason }),

  inspection: async (appCode: string, heartbeatTimeoutMs: number, limit = 100) => parseInspectionPage(
    await get<unknown>(withParams('/smw/inspection/page', {
      app_code: appCode,
      heartbeat_timeout_ms: heartbeatTimeoutMs,
      limit,
    })),
  ),
};
