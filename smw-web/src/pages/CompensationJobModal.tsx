import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Alert, Button, Descriptions, Modal, Space, Spin, Typography } from 'antd';
import { opsApi } from '../api/ops';
import type { JobDetail } from '../api/ops';
import type { CompensationJob } from '../api/types';
import { errorText, formatMs, JsonSnapshot } from './consoleShared';
import JobAttempts from './JobAttempts';
import { CopyableId } from './TraceLinks';

export default function CompensationJobModal({ appCode, job, statusTag, onClose }: {
  appCode: string;
  job?: CompensationJob;
  statusTag?: ReactNode;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<JobDetail>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [retryToken, setRetryToken] = useState(0);
  const requestId = useRef(0);

  useEffect(() => {
    if (!job) {
      requestId.current += 1;
      setDetail(undefined);
      setError(undefined);
      setLoading(false);
      return;
    }
    const currentRequest = ++requestId.current;
    setDetail(undefined);
    setError(undefined);
    setLoading(true);
    void opsApi.jobDetail(appCode, job.id)
      .then((result) => {
        if (currentRequest === requestId.current) setDetail(result);
      })
      .catch((cause: unknown) => {
        if (currentRequest === requestId.current) setError(errorText(cause));
      })
      .finally(() => {
        if (currentRequest === requestId.current) setLoading(false);
      });
    return () => { requestId.current += 1; };
  }, [appCode, job, retryToken]);

  const current = job && detail?.job.id === job.id ? detail.job : undefined;
  const attempts = current ? detail?.attempts ?? [] : [];
  const firstAttemptStarted = attempts[0]?.started_ms;
  const lastAttemptEnded = [...attempts].reverse().find((attempt) => attempt.ended_ms != null)?.ended_ms;
  const errorClass = current?.error_class ?? job?.error_class;
  const errorDetail = current?.error_detail ?? job?.error_detail;

  return <Modal
    open={!!job}
    onCancel={onClose}
    width={920}
    footer={<Button onClick={onClose}>关闭</Button>}
    title={job ? `补偿作业详情 ${job.id}` : '补偿作业详情'}
    destroyOnHidden
  >
    {job && <Spin spinning={loading}>
      <Space direction="vertical" size={14} style={{ width: '100%' }}>
        {error && <Alert
          type="error" showIcon message="补偿作业详情加载失败" description={error}
          action={<Button size="small" onClick={() => setRetryToken((value) => value + 1)}>重试</Button>}
        />}
        <Descriptions column={2} size="small" bordered>
          <Descriptions.Item label="补偿作业 ID" span={2}><CopyableId value={job.id} /></Descriptions.Item>
          <Descriptions.Item label="来源作业 ID" span={2}><CopyableId value={job.source_job_id} /></Descriptions.Item>
          <Descriptions.Item label="动作 ID">{job.action_id || '-'}</Descriptions.Item>
          <Descriptions.Item label="状态">{statusTag ?? `状态 ${job.status}`}</Descriptions.Item>
          <Descriptions.Item label="尝试次数">{current?.attempt_count ?? job.attempt_count} / {current?.max_attempts ?? '-'}</Descriptions.Item>
          <Descriptions.Item label="HTTP 状态">{current?.response_status ?? '-'}</Descriptions.Item>
          <Descriptions.Item label="作业开始">{formatMs(current?.started_ms)}</Descriptions.Item>
          <Descriptions.Item label="作业结束">{formatMs(current?.finished_ms ?? job.finished_ms)}</Descriptions.Item>
          <Descriptions.Item label="首次尝试开始">{formatMs(firstAttemptStarted)}</Descriptions.Item>
          <Descriptions.Item label="最近尝试结束">{formatMs(lastAttemptEnded)}</Descriptions.Item>
          <Descriptions.Item label="幂等键" span={2}><CopyableId value={current?.idempotency_key} /></Descriptions.Item>
          <Descriptions.Item label="命令记录 ID"><CopyableId value={current?.command_record_id} /></Descriptions.Item>
          <Descriptions.Item label="转移记录 ID"><CopyableId value={current?.transition_record_id} /></Descriptions.Item>
        </Descriptions>

        {(errorClass || errorDetail) && <Alert
          type="error" showIcon message={errorClass || '补偿执行错误'}
          description={<Typography.Paragraph className="smw-error-detail">{errorDetail || '-'}</Typography.Paragraph>}
        />}

        <CardSection title="作业请求（后端已脱敏）">
          <JsonSnapshot value={current?.request} emptyText="详情尚未返回作业请求内容" />
        </CardSection>
        <CardSection title="作业响应（后端已脱敏）">
          <JsonSnapshot value={current?.response} emptyText="详情尚未返回作业响应内容" />
        </CardSection>

        <CardSection title={`执行尝试（${detail?.attempts.length ?? 0}）`}>
          <JobAttempts attempts={attempts} loading={loading} />
        </CardSection>
        <Typography.Text type="secondary">
          请求与响应直接展示后端脱敏结果；尝试中的错误分类、HTTP 状态和起止时间可用于定位补偿失败原因。
        </Typography.Text>
      </Space>
    </Spin>}
  </Modal>;
}

function CardSection({ title, children }: { title: string; children: ReactNode }) {
  return <div>
    <Typography.Text strong>{title}</Typography.Text>
    <div style={{ marginTop: 6 }}>{children}</div>
  </div>;
}
