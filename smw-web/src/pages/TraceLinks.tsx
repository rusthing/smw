import { useCallback, useEffect, useRef, useState } from 'react';
import { Filter, RefreshCw } from 'lucide-react';
import { auditApi } from '../api/audit';
import type { AuditRecord } from '../api/audit';
import type { JobAttempt, JobSummary } from '../api/ops';
import { errorText, formatDuration, formatMs, JsonSnapshot } from './consoleShared';
import { attemptStatusTag } from './JobAttempts';
import {
  buildTraceTimeline, mergeAuditRecords, traceAuditQuery,
} from './traceTimeline';
import type { TraceScope } from './traceTimeline';

import { Button, Hint, Panel, type Tone } from "@/components/ui/primitives";

import { Modal } from "@/components/ui/overlay";

import { Timeline } from "@/components/ui/timeline";

import { OptionButtons } from "@/components/ui/OptionButtons";

import { Description, DescriptionList } from "@/components/ui/description-list";

const TRACE_PAGE_SIZE = 100;

const AUDIT_CATEGORY_TEXT: Record<number, string> = {
  1: '流程定义', 2: '实例命令', 3: '人工任务', 4: '计时器', 5: '作业',
  6: '版本迁移', 7: '补偿', 8: '子流程', 9: '保留清理', 10: '安全 / 权限',
};

export function CopyableId({ value, empty = '-' }: {
  value?: string | null;
  empty?: string;
}) {
  if (!value) return <span className="text-muted">{empty}</span>;
  return <span className="smw-id">{value}</span>;
}

function auditColor(audit: AuditRecord): Tone {
  if (/FAIL|ERROR|DEAD|TERMINATE|CANCEL|SKIP|REJECT/.test(audit.action)) return 'danger';
  if (/RETRY|UNSTICK|SUSPEND|TIMEOUT|COMPENSAT/.test(audit.action)) return 'warn';
  if (/SUCCESS|COMPLETE|RESUME|CONFIRM/.test(audit.action)) return 'success';
  return 'info';
}

function attemptColor(attempt: JobAttempt): Tone {
  if (attempt.status === 1) return 'success';
  if (attempt.status === 3) return 'danger';
  return 'warn';
}

function jobPhaseLabel(phase?: 'created' | 'started' | 'finished'): string {
  if (phase === 'created') return '作业创建';
  if (phase === 'started') return '作业开始';
  return '作业结束';
}

export default function JobTracePanel({ appCode, job, attempts, refreshToken = 0, onFilterInstance }: {
  appCode: string;
  job: Pick<JobSummary, 'id' | 'instance_id' | 'status' | 'create_ms' | 'started_ms' | 'finished_ms'> & Partial<Pick<
    JobSummary, 'idempotency_key' | 'command_id' | 'command_record_id' | 'transition_record_id'
  >>;
  attempts: JobAttempt[];
  refreshToken?: number;
  onFilterInstance?: (instanceId: string) => void;
}) {
  const [scope, setScope] = useState<TraceScope>(job.instance_id ? 'instance' : 'job');
  const [audits, setAudits] = useState<AuditRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string>();
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<{ ms?: number | null; id?: string | null }>();
  const [selectedAudit, setSelectedAudit] = useState<AuditRecord>();
  const requestId = useRef(0);

  const loadFirstPage = useCallback(async () => {
    const currentRequest = ++requestId.current;
    setLoading(true);
    setLoadingMore(false);
    setAudits([]);
    setHasMore(false);
    setNextCursor(undefined);
    setError(undefined);
    try {
      const result = await auditApi.page(traceAuditQuery(
        appCode, job, scope, undefined, TRACE_PAGE_SIZE,
      ));
      if (currentRequest !== requestId.current) return;
      setAudits(result.items);
      setHasMore(result.has_more);
      setNextCursor({ ms: result.next_before_ms, id: result.next_before_id });
    } catch (cause) {
      if (currentRequest !== requestId.current) return;
      setAudits([]);
      setHasMore(false);
      setNextCursor(undefined);
      setError(errorText(cause));
    } finally {
      if (currentRequest === requestId.current) setLoading(false);
    }
  }, [appCode, job.id, job.instance_id, scope]);

  useEffect(() => {
    setSelectedAudit(undefined);
    void loadFirstPage();
    return () => { requestId.current += 1; };
  }, [loadFirstPage, refreshToken]);

  const loadMore = async () => {
    if (nextCursor?.ms === undefined || nextCursor?.ms === null || loadingMore) return;
    const currentRequest = ++requestId.current;
    setLoadingMore(true);
    setError(undefined);
    try {
      const result = await auditApi.page(traceAuditQuery(
        appCode, job, scope, nextCursor.ms, TRACE_PAGE_SIZE, nextCursor.id ?? undefined,
      ));
      if (currentRequest !== requestId.current) return;
      setAudits((current) => mergeAuditRecords(current, result.items));
      setHasMore(result.has_more);
      setNextCursor({ ms: result.next_before_ms, id: result.next_before_id });
    } catch (cause) {
      if (currentRequest === requestId.current) setError(errorText(cause));
    } finally {
      if (currentRequest === requestId.current) setLoadingMore(false);
    }
  };

  const timeline = buildTraceTimeline(job, attempts, audits);
  const canLoadMore = hasMore && nextCursor?.ms !== undefined && nextCursor?.ms !== null;

  return <Panel title="关联追踪" actions={<div className="flex flex-row flex-wrap gap-2">
      <OptionButtons<TraceScope>
        ariaLabel="审计范围"
        value={scope}
        onChange={(next) => setScope(next)}
        options={[
          { value: 'instance', label: '实例审计', disabled: !job.instance_id },
          { value: 'job', label: '当前作业审计' },
        ]}
      />
      <Button variant="secondary" size="sm" icon={<RefreshCw className="size-3.5" aria-hidden />} loading={loading} aria-label="刷新链路数据" title="刷新链路数据" onClick={() => void loadFirstPage()}/>
    </div>}>
    <div className="flex flex-col gap-2" style={ { width: '100%' } }>
      <div className="flex flex-row flex-wrap gap-2">
        <span className="text-muted">实例 ID</span>
        <CopyableId value={job.instance_id} />
        {onFilterInstance && <Button variant="ghost" icon={<Filter className="size-3.5" aria-hidden />} onClick={() => onFilterInstance(job.instance_id)} className="text-accent">在作业列表筛选此实例</Button>}
        <span className="text-muted">作业 ID</span>
        <CopyableId value={job.id} />
      </div>
      <DescriptionList columns={2}>
        <Description label="幂等键" span={2}><CopyableId value={job.idempotency_key} empty="详情未返回" /></Description>
        <Description label="命令 ID"><CopyableId value={job.command_id} empty="详情未返回" /></Description>
        <Description label="命令记录 ID"><CopyableId value={job.command_record_id} empty="以审计记录为准" /></Description>
        <Description label="转移记录 ID" span={2}><CopyableId value={job.transition_record_id} empty="详情未返回" /></Description>
      </DescriptionList>
      <span className="text-muted">
        实例审计包含该实例的命令、转移、作业、补偿等关联记录；切换为当前作业可精确查看 job_id 匹配项。
      </span>

      {error && <Hint tone="danger"><p className="font-medium">关联审计加载失败</p><p className="mt-0.5 text-[11.5px] leading-5">{error}</p><Button variant="secondary" size="sm" onClick={() => void loadFirstPage()}>重试</Button></Hint>}

      {timeline.length ? <Timeline
          items={timeline.map((entry) => {
            if (entry.kind === 'job') {
              return {
                key: entry.key,
                tone: entry.phase === 'finished' ? 'neutral' : 'info',
                children: <div className="smw-audit-item">
                  <div className="flex flex-row flex-wrap gap-2">
                    <span className="font-medium text-ink">{jobPhaseLabel(entry.phase)}</span>
                    <span className="text-muted">{formatMs(entry.occurred_ms)}</span>
                  </div>
                </div>,
              };
            }
            if (entry.kind === 'attempt' && entry.attempt) {
              const attempt = entry.attempt;
              return {
                key: entry.key,
                tone: attemptColor(attempt),
                children: <div className="smw-audit-item">
                  <div className="flex flex-row flex-wrap gap-2">
                    <span className="font-medium text-ink">第 {attempt.attempt_no} 次尝试</span>
                    {attemptStatusTag(attempt.status)}
                    <span className="text-muted">{formatMs(attempt.started_ms)}</span>
                    <span className="text-muted">{formatDuration(attempt.duration_ms)}</span>
                    {attempt.http_status != null && <span className="text-muted">HTTP {attempt.http_status}</span>}
                  </div>
                  {(attempt.error_class || attempt.error_detail) && <div>
                    <span className="text-danger">{attempt.error_class || '执行失败'}</span>
                    {attempt.error_detail && <span className="text-muted smw-break-all">
                      {' '}{attempt.error_detail}
                    </span>}
                  </div>}
                  <span className="text-muted smw-break-all">
                    尝试记录 <CopyableId value={attempt.id} />
                  </span>
                </div>,
              };
            }
            const audit = entry.audit!;
            return {
              key: entry.key,
              tone: auditColor(audit),
              children: <div className="smw-audit-item">
                <div className="flex flex-row flex-wrap gap-2">
                  <span className="font-medium text-ink smw-audit-action">{audit.action}</span>
                  <span className="text-muted">
                    {AUDIT_CATEGORY_TEXT[audit.category] ?? `分类 ${audit.category}`}
                  </span>
                  <span className="text-muted">{formatMs(audit.occurred_ms)}</span>
                  <Button variant="ghost" onClick={() => setSelectedAudit(audit)} className="text-accent">快照</Button>
                </div>
                {audit.reason && <div><span className="text-muted">原因：{audit.reason}</span></div>}
                <div className="flex flex-row flex-wrap gap-2">
                  <span className="text-muted">操作人 {audit.actor_id}{audit.actor_subject ? ` / ${audit.actor_subject}` : ''}</span>
                  <span className="text-muted">来源 {audit.source || '-'}</span>
                  {audit.trace_id && <span className="text-muted">Trace {audit.trace_id}</span>}
                  {audit.job_id && audit.job_id !== job.id && <span className="text-muted">关联作业 {audit.job_id}</span>}
                  {audit.task_id && <span className="text-muted">任务 {audit.task_id}</span>}
                </div>
                <div>
                  <span className="text-muted">命令记录 ID </span>
                  <CopyableId value={audit.command_record_id} />
                </div>
              </div>,
            };
          })}
        /> : !loading ? <span className="text-muted">暂无可串联的作业时间或审计记录</span> : null}

      <div className="flex flex-row flex-wrap gap-2">
        <Button variant="secondary" disabled={!canLoadMore || loadingMore || loading} loading={loadingMore} onClick={() => void loadMore()}>
          加载更早审计
        </Button>
        <span className="text-muted">
          已合并 {audits.length} 条审计 · 每页 {TRACE_PAGE_SIZE} 条
          {hasMore ? ' · 还有更早记录' : ' · 已到当前查询末页'}
        </span>
      </div>
    </div>

    <Modal
      open={!!selectedAudit}
      onClose={() => setSelectedAudit(undefined)}
      footer={<Button variant="secondary" onClick={() => setSelectedAudit(undefined)}>关闭</Button>}
      title={selectedAudit ? `审计快照 ${selectedAudit.action}` : '审计快照'}
      width="max-w-[760px]"
    >
      {selectedAudit && <div className="flex flex-col gap-2" style={ { width: '100%' } }>
        <DescriptionList columns={2}>
          <Description label="审计 ID"><CopyableId value={selectedAudit.id} /></Description>
          <Description label="发生时间">{formatMs(selectedAudit.occurred_ms)}</Description>
          <Description label="实例 ID"><CopyableId value={selectedAudit.instance_id} /></Description>
          <Description label="作业 ID"><CopyableId value={selectedAudit.job_id} /></Description>
          <Description label="命令记录 ID" span={2}><CopyableId value={selectedAudit.command_record_id} /></Description>
          <Description label="原因" span={2}>{selectedAudit.reason || '-'}</Description>
        </DescriptionList>
        <Panel title="变更前 before"><JsonSnapshot value={selectedAudit.before} emptyText="无变更前快照" /></Panel>
        <Panel title="变更后 after"><JsonSnapshot value={selectedAudit.after} emptyText="无变更后快照" /></Panel>
        <Panel title="附加详情 detail"><JsonSnapshot value={selectedAudit.detail} emptyText="无附加详情" /></Panel>
      </div>}
    </Modal>
  </Panel>;
}
