import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { opsApi } from '../api/ops';
import type { JobDetail } from '../api/ops';
import type { CompensationJob } from '../api/types';
import { errorText, formatMs, JsonSnapshot } from './consoleShared';
import JobAttempts from './JobAttempts';
import { CopyableId } from './TraceLinks';

import { Button, Hint } from "@/components/ui/primitives";

import { Modal } from "@/components/ui/overlay";

import { Description, DescriptionList } from "@/components/ui/description-list";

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
    onClose={onClose}
    width="max-w-[920px]"
    footer={<Button variant="secondary" onClick={onClose}>关闭</Button>}
    title={job ? `补偿作业详情 ${job.id}` : '补偿作业详情'}
  >
    {job && <>
      <div className="flex flex-col gap-2" style={ { width: '100%' } }>
        {error && <Hint tone="danger"><p className="font-medium">补偿作业详情加载失败</p><p className="mt-0.5 text-[11.5px] leading-5">{error}</p><Button variant="secondary" size="sm" onClick={() => setRetryToken((value) => value + 1)}>重试</Button></Hint>}
        <DescriptionList columns={2}>
          <Description label="补偿作业 ID" span={2}><CopyableId value={job.id} /></Description>
          <Description label="来源作业 ID" span={2}><CopyableId value={job.source_job_id} /></Description>
          <Description label="动作 ID">{job.action_id || '-'}</Description>
          <Description label="状态">{statusTag ?? `状态 ${job.status}`}</Description>
          <Description label="尝试次数">{current?.attempt_count ?? job.attempt_count} / {current?.max_attempts ?? '-'}</Description>
          <Description label="HTTP 状态">{current?.response_status ?? '-'}</Description>
          <Description label="作业开始">{formatMs(current?.started_ms)}</Description>
          <Description label="作业结束">{formatMs(current?.finished_ms ?? job.finished_ms)}</Description>
          <Description label="首次尝试开始">{formatMs(firstAttemptStarted)}</Description>
          <Description label="最近尝试结束">{formatMs(lastAttemptEnded)}</Description>
          <Description label="幂等键" span={2}><CopyableId value={current?.idempotency_key} /></Description>
          <Description label="命令记录 ID"><CopyableId value={current?.command_record_id} /></Description>
          <Description label="转移记录 ID"><CopyableId value={current?.transition_record_id} /></Description>
        </DescriptionList>

        {(errorClass || errorDetail) && <Hint tone="danger"><p className="font-medium">{errorClass || '补偿执行错误'}</p><p className="smw-error-detail mt-0.5 text-[11.5px] leading-5">{errorDetail || '-'}</p></Hint>}

        <CardSection title="作业请求（后端已脱敏）">
          <JsonSnapshot value={current?.request} emptyText="详情尚未返回作业请求内容" />
        </CardSection>
        <CardSection title="作业响应（后端已脱敏）">
          <JsonSnapshot value={current?.response} emptyText="详情尚未返回作业响应内容" />
        </CardSection>

        <CardSection title={`执行尝试（${detail?.attempts.length ?? 0}）`}>
          <JobAttempts attempts={attempts} loading={loading} />
        </CardSection>
        <span className="text-muted">
          请求与响应直接展示后端脱敏结果；尝试中的错误分类、HTTP 状态和起止时间可用于定位补偿失败原因。
        </span>
      </div>
    </>}
  </Modal>;
}

function CardSection({ title, children }: { title: string; children: ReactNode }) {
  return <div>
    <span className="font-medium text-ink">{title}</span>
    <div style={{ marginTop: 6 }}>{children}</div>
  </div>;
}
