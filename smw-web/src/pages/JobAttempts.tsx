import type { JobAttempt } from '../api/ops';
import { formatMs, formatDuration, JsonSnapshot, MonoText } from './consoleShared';

import { Accordion } from '@/components/ui/accordion';

import { Badge } from '@/components/ui/primitives';

import { Description, DescriptionList } from '@/components/ui/description-list';

export const ATTEMPT_STATUS: Record<number, { text: string; color: string }> = {
  1: { text: '成功', color: 'success' },
  2: { text: '可重试失败', color: 'warning' },
  3: { text: '永久失败', color: 'error' },
};

export function attemptStatusTag(status: number) {
  const meta = ATTEMPT_STATUS[status];
  return <Badge tone="neutral">{meta?.text ?? `状态 ${status}`}</Badge>;
}

export function AttemptDetail({ attempt }: { attempt: JobAttempt }) {
  return <div className="flex flex-col gap-2" style={ { width: '100%' } }>
    <DescriptionList columns={2}>
      <Description label="尝试 ID"><MonoText value={attempt.id} /></Description>
      <Description label="worker">{attempt.worker_id || '-'}</Description>
      <Description label="开始">{formatMs(attempt.started_ms)}</Description>
      <Description label="结束">{formatMs(attempt.ended_ms)}</Description>
      <Description label="耗时">{formatDuration(attempt.duration_ms)}</Description>
      <Description label="HTTP 状态">{attempt.http_status ?? '-'}</Description>
      <Description label="错误分类">{attempt.error_class || '-'}</Description>
      <Description label="错误详情" span={2}>
        <p className="smw-error-detail">{attempt.error_detail || '-'}</p>
      </Description>
    </DescriptionList>
    <div>
      <span className="font-medium text-ink">请求（后端已脱敏）</span>
      <JsonSnapshot value={attempt.request} emptyText="本次尝试未保存请求内容" />
    </div>
    <div>
      <span className="font-medium text-ink">响应（后端已脱敏）</span>
      <JsonSnapshot value={attempt.response} emptyText="本次尝试未保存响应内容" />
    </div>
  </div>;
}

export default function JobAttempts({ attempts, loading = false }: {
  attempts: JobAttempt[];
  loading?: boolean;
}) {
  if (!attempts.length) {
    return <span className="text-muted">
      {loading ? '正在加载执行尝试…' : '暂无执行尝试记录'}
    </span>;
  }
  return <Accordion
    mode="multiple"
    items={attempts.map((attempt) => ({
      key: attempt.id,
      title: <div className="flex flex-row flex-wrap items-center gap-2">
        <span className="font-medium text-ink">第 {attempt.attempt_no} 次</span>
        {attemptStatusTag(attempt.status)}
        <span className="text-muted">{formatDuration(attempt.duration_ms)}</span>
        {attempt.http_status != null && <span className="text-muted">HTTP {attempt.http_status}</span>}
        {attempt.error_class && <span className="text-danger">{attempt.error_class}</span>}
      </div>,
      children: <AttemptDetail attempt={attempt} />,
    }))}
  />;
}
