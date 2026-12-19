import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, Button, Card, Descriptions, Modal, Segmented, Space, Spin,
  Timeline, Typography,
} from 'antd';
import { FilterOutlined, ReloadOutlined } from '@ant-design/icons';
import { auditApi } from '../api/audit';
import type { AuditRecord } from '../api/audit';
import type { JobAttempt, JobSummary } from '../api/ops';
import { errorText, formatDuration, formatMs, JsonSnapshot } from './consoleShared';
import { attemptStatusTag } from './JobAttempts';
import {
  buildTraceTimeline, mergeAuditRecords, traceAuditQuery,
} from './traceTimeline';
import type { TraceScope } from './traceTimeline';

const TRACE_PAGE_SIZE = 100;

const AUDIT_CATEGORY_TEXT: Record<number, string> = {
  1: '流程定义', 2: '实例命令', 3: '人工任务', 4: '计时器', 5: '作业',
  6: '版本迁移', 7: '补偿', 8: '子流程', 9: '保留清理', 10: '安全 / 权限',
};

export function CopyableId({ value, empty = '-' }: {
  value?: string | null;
  empty?: string;
}) {
  if (!value) return <Typography.Text type="secondary">{empty}</Typography.Text>;
  return <Typography.Text className="smw-id" copyable={{ text: value }}>{value}</Typography.Text>;
}

function auditColor(audit: AuditRecord): string {
  if (/FAIL|ERROR|DEAD|TERMINATE|CANCEL|SKIP|REJECT/.test(audit.action)) return 'red';
  if (/RETRY|UNSTICK|SUSPEND|TIMEOUT|COMPENSAT/.test(audit.action)) return 'orange';
  if (/SUCCESS|COMPLETE|RESUME|CONFIRM/.test(audit.action)) return 'green';
  return 'blue';
}

function attemptColor(attempt: JobAttempt): string {
  if (attempt.status === 1) return 'green';
  if (attempt.status === 3) return 'red';
  return 'orange';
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

  return <Card
    size="small"
    title="关联追踪"
    extra={<Space wrap>
      <Segmented
        size="small"
        value={scope}
        onChange={(value) => setScope(value as TraceScope)}
        options={[
          { value: 'instance', label: '实例审计', disabled: !job.instance_id },
          { value: 'job', label: '当前作业审计' },
        ]}
      />
      <Button
        size="small" icon={<ReloadOutlined />} loading={loading}
        aria-label="刷新链路数据" title="刷新链路数据"
        onClick={() => void loadFirstPage()}
      />
    </Space>}
  >
    <Space direction="vertical" size={10} style={{ width: '100%' }}>
      <Space wrap>
        <Typography.Text type="secondary">实例 ID</Typography.Text>
        <CopyableId value={job.instance_id} />
        {onFilterInstance && <Button
          size="small" type="link" icon={<FilterOutlined />}
          onClick={() => onFilterInstance(job.instance_id)}
        >在作业列表筛选此实例</Button>}
        <Typography.Text type="secondary">作业 ID</Typography.Text>
        <CopyableId value={job.id} />
      </Space>
      <Descriptions column={2} size="small">
        <Descriptions.Item label="幂等键" span={2}><CopyableId value={job.idempotency_key} empty="详情未返回" /></Descriptions.Item>
        <Descriptions.Item label="命令 ID"><CopyableId value={job.command_id} empty="详情未返回" /></Descriptions.Item>
        <Descriptions.Item label="命令记录 ID"><CopyableId value={job.command_record_id} empty="以审计记录为准" /></Descriptions.Item>
        <Descriptions.Item label="转移记录 ID" span={2}><CopyableId value={job.transition_record_id} empty="详情未返回" /></Descriptions.Item>
      </Descriptions>
      <Typography.Text type="secondary">
        实例审计包含该实例的命令、转移、作业、补偿等关联记录；切换为当前作业可精确查看 job_id 匹配项。
      </Typography.Text>

      {error && <Alert
        type="error" showIcon message="关联审计加载失败" description={error}
        action={<Button size="small" onClick={() => void loadFirstPage()}>重试</Button>}
      />}

      <Spin spinning={loading}>
        {timeline.length ? <Timeline
          items={timeline.map((entry) => {
            if (entry.kind === 'job') {
              return {
                key: entry.key,
                color: entry.phase === 'finished' ? 'gray' : 'blue',
                children: <div className="smw-audit-item">
                  <Space wrap>
                    <Typography.Text strong>{jobPhaseLabel(entry.phase)}</Typography.Text>
                    <Typography.Text type="secondary">{formatMs(entry.occurred_ms)}</Typography.Text>
                  </Space>
                </div>,
              };
            }
            if (entry.kind === 'attempt' && entry.attempt) {
              const attempt = entry.attempt;
              return {
                key: entry.key,
                color: attemptColor(attempt),
                children: <div className="smw-audit-item">
                  <Space wrap>
                    <Typography.Text strong>第 {attempt.attempt_no} 次尝试</Typography.Text>
                    {attemptStatusTag(attempt.status)}
                    <Typography.Text type="secondary">{formatMs(attempt.started_ms)}</Typography.Text>
                    <Typography.Text type="secondary">{formatDuration(attempt.duration_ms)}</Typography.Text>
                    {attempt.http_status != null && <Typography.Text type="secondary">HTTP {attempt.http_status}</Typography.Text>}
                  </Space>
                  {(attempt.error_class || attempt.error_detail) && <div>
                    <Typography.Text type="danger">{attempt.error_class || '执行失败'}</Typography.Text>
                    {attempt.error_detail && <Typography.Text type="secondary" className="smw-break-all">
                      {' '}{attempt.error_detail}
                    </Typography.Text>}
                  </div>}
                  <Typography.Text type="secondary" className="smw-break-all">
                    尝试记录 <CopyableId value={attempt.id} />
                  </Typography.Text>
                </div>,
              };
            }
            const audit = entry.audit!;
            return {
              key: entry.key,
              color: auditColor(audit),
              children: <div className="smw-audit-item">
                <Space wrap>
                  <Typography.Text strong className="smw-audit-action">{audit.action}</Typography.Text>
                  <Typography.Text type="secondary">
                    {AUDIT_CATEGORY_TEXT[audit.category] ?? `分类 ${audit.category}`}
                  </Typography.Text>
                  <Typography.Text type="secondary">{formatMs(audit.occurred_ms)}</Typography.Text>
                  <Button type="link" size="small" onClick={() => setSelectedAudit(audit)}>快照</Button>
                </Space>
                {audit.reason && <div><Typography.Text type="secondary">原因：{audit.reason}</Typography.Text></div>}
                <Space wrap size={[12, 0]}>
                  <Typography.Text type="secondary">操作人 {audit.actor_id}{audit.actor_subject ? ` / ${audit.actor_subject}` : ''}</Typography.Text>
                  <Typography.Text type="secondary">来源 {audit.source || '-'}</Typography.Text>
                  {audit.trace_id && <Typography.Text type="secondary">Trace {audit.trace_id}</Typography.Text>}
                  {audit.job_id && audit.job_id !== job.id && <Typography.Text type="secondary">关联作业 {audit.job_id}</Typography.Text>}
                  {audit.task_id && <Typography.Text type="secondary">任务 {audit.task_id}</Typography.Text>}
                </Space>
                <div>
                  <Typography.Text type="secondary">命令记录 ID </Typography.Text>
                  <CopyableId value={audit.command_record_id} />
                </div>
              </div>,
            };
          })}
        /> : !loading && <Typography.Text type="secondary">暂无可串联的作业时间或审计记录</Typography.Text>}
      </Spin>

      <Space wrap>
        <Button size="small" disabled={!canLoadMore || loadingMore || loading} loading={loadingMore} onClick={() => void loadMore()}>
          加载更早审计
        </Button>
        <Typography.Text type="secondary">
          已合并 {audits.length} 条审计 · 每页 {TRACE_PAGE_SIZE} 条
          {hasMore ? ' · 还有更早记录' : ' · 已到当前查询末页'}
        </Typography.Text>
      </Space>
    </Space>

    <Modal
      open={!!selectedAudit}
      onCancel={() => setSelectedAudit(undefined)}
      footer={<Button onClick={() => setSelectedAudit(undefined)}>关闭</Button>}
      title={selectedAudit ? `审计快照 ${selectedAudit.action}` : '审计快照'}
      width={760}
      destroyOnHidden
    >
      {selectedAudit && <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Descriptions column={2} size="small" bordered>
          <Descriptions.Item label="审计 ID"><CopyableId value={selectedAudit.id} /></Descriptions.Item>
          <Descriptions.Item label="发生时间">{formatMs(selectedAudit.occurred_ms)}</Descriptions.Item>
          <Descriptions.Item label="实例 ID"><CopyableId value={selectedAudit.instance_id} /></Descriptions.Item>
          <Descriptions.Item label="作业 ID"><CopyableId value={selectedAudit.job_id} /></Descriptions.Item>
          <Descriptions.Item label="命令记录 ID" span={2}><CopyableId value={selectedAudit.command_record_id} /></Descriptions.Item>
          <Descriptions.Item label="原因" span={2}>{selectedAudit.reason || '-'}</Descriptions.Item>
        </Descriptions>
        <Card size="small" title="变更前 before"><JsonSnapshot value={selectedAudit.before} emptyText="无变更前快照" /></Card>
        <Card size="small" title="变更后 after"><JsonSnapshot value={selectedAudit.after} emptyText="无变更后快照" /></Card>
        <Card size="small" title="附加详情 detail"><JsonSnapshot value={selectedAudit.detail} emptyText="无附加详情" /></Card>
      </Space>}
    </Modal>
  </Card>;
}
