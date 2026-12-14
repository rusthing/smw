import { Collapse, Descriptions, Space, Tag, Typography } from 'antd';
import type { JobAttempt } from '../api/ops';
import { formatMs, formatDuration, JsonSnapshot, MonoText } from './consoleShared';

export const ATTEMPT_STATUS: Record<number, { text: string; color: string }> = {
  1: { text: '成功', color: 'success' },
  2: { text: '可重试失败', color: 'warning' },
  3: { text: '永久失败', color: 'error' },
};

export function attemptStatusTag(status: number) {
  const meta = ATTEMPT_STATUS[status];
  return <Tag color={meta?.color}>{meta?.text ?? `状态 ${status}`}</Tag>;
}

export function AttemptDetail({ attempt }: { attempt: JobAttempt }) {
  return <Space direction="vertical" size={10} style={{ width: '100%' }}>
    <Descriptions column={2} size="small">
      <Descriptions.Item label="尝试 ID"><MonoText value={attempt.id} /></Descriptions.Item>
      <Descriptions.Item label="worker">{attempt.worker_id || '-'}</Descriptions.Item>
      <Descriptions.Item label="开始">{formatMs(attempt.started_ms)}</Descriptions.Item>
      <Descriptions.Item label="结束">{formatMs(attempt.ended_ms)}</Descriptions.Item>
      <Descriptions.Item label="耗时">{formatDuration(attempt.duration_ms)}</Descriptions.Item>
      <Descriptions.Item label="HTTP 状态">{attempt.http_status ?? '-'}</Descriptions.Item>
      <Descriptions.Item label="错误分类">{attempt.error_class || '-'}</Descriptions.Item>
      <Descriptions.Item label="错误详情" span={2}>
        <Typography.Paragraph className="smw-error-detail">{attempt.error_detail || '-'}</Typography.Paragraph>
      </Descriptions.Item>
    </Descriptions>
    <div>
      <Typography.Text strong>请求（后端已脱敏）</Typography.Text>
      <JsonSnapshot value={attempt.request} emptyText="本次尝试未保存请求内容" />
    </div>
    <div>
      <Typography.Text strong>响应（后端已脱敏）</Typography.Text>
      <JsonSnapshot value={attempt.response} emptyText="本次尝试未保存响应内容" />
    </div>
  </Space>;
}

export default function JobAttempts({ attempts, loading = false }: {
  attempts: JobAttempt[];
  loading?: boolean;
}) {
  if (!attempts.length) {
    return <Typography.Text type="secondary">
      {loading ? '正在加载执行尝试…' : '暂无执行尝试记录'}
    </Typography.Text>;
  }
  return <Collapse
    items={attempts.map((attempt) => ({
      key: attempt.id,
      label: <Space wrap>
        <Typography.Text strong>第 {attempt.attempt_no} 次</Typography.Text>
        {attemptStatusTag(attempt.status)}
        <Typography.Text type="secondary">{formatDuration(attempt.duration_ms)}</Typography.Text>
        {attempt.http_status != null && <Typography.Text type="secondary">HTTP {attempt.http_status}</Typography.Text>}
        {attempt.error_class && <Typography.Text type="danger">{attempt.error_class}</Typography.Text>}
      </Space>,
      children: <AttemptDetail attempt={attempt} />,
    }))}
  />;
}
