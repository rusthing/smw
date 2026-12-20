import { useState } from 'react';
import { workflowApi } from '../api/workflow';
import type { TrialResult } from '../api/types';
import { errorText, JsonSnapshot } from './consoleShared';
import { SpecTable, type SpecColumn } from '../components/SpecTable';
import { parseJsonObjectInput } from './instanceQueryModel';
import PermButton from '../auth/PermButton';
import { PERM } from '../auth/permissions';

import { Badge, Hint, Input, Textarea } from "@/components/ui/primitives";

import { useToast } from "@/components/ui/overlay";

import { Form } from "@/components/ui/form";

interface TrialFormValues {
  event: string;
  active_states?: string;
  variables: string;
  event_payload: string;
}

export interface DefinitionTrialPanelProps {
  /** 返回当前编辑器定义；JSON 模式下也会先解析，避免试跑旧画布内容。 */
  buildDefinition: () => unknown;
  readOnly?: boolean;
}

export default function DefinitionTrialPanel({ buildDefinition, readOnly }: DefinitionTrialPanelProps) {
  const toast = useToast();
  const [form] = Form.useForm<TrialFormValues>();
  const [result, setResult] = useState<TrialResult>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  const runTrial = async () => {
    const values = form.getFieldsValue();
    if (!values.event?.trim()) {
      toast.info('请输入要试跑的事件名');
      return;
    }
    setLoading(true);
    setError(undefined);
    try {
      const variables = parseJsonObjectInput({ text: values.variables ?? '{}', label: '变量 JSON' });
      const eventPayload = parseJsonObjectInput({ text: values.event_payload ?? '{}', label: '事件载荷 JSON' });
      const activeStates = values.active_states
        ?.split(',')
        .map((value) => value.trim())
        .filter(Boolean);
      const trial = await workflowApi.trial({
        definition: buildDefinition(),
        active_states: activeStates?.length ? activeStates : undefined,
        variables,
        event: values.event.trim(),
        event_payload: eventPayload,
      });
      setResult(trial);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  };

  const columns: SpecColumn<NonNullable<TrialResult['steps']>[number]>[] = [
    { key: 'transition_id', title: '选中转移', dataIndex: 'transition_id', width: 180 },
    { key: 'source', title: '源', dataIndex: 'source', width: 130 },
    { key: 'target', title: '目标', dataIndex: 'target', width: 130 },
    {
      key: 'states',
      title: '进入 / 退出',
      width: 230,
      render: (_, step) => <div className="flex flex-col gap-2">
        <span className="text-success">+ {(step.entered ?? []).join(', ') || '-'}</span>
        <span className="text-muted">− {(step.exited ?? []).join(', ') || '-'}</span>
      </div>,
    },
    {
      key: 'guards',
      title: '守卫轨迹',
      render: (_, step) => <span className="smw-break-all">
        {(step.guard_results ?? []).map((trace, index) => (
          <Badge tone="neutral" key={`${trace.path ?? trace.op ?? index}`}>
            {trace.path || trace.op || `guard-${index}`}: {String(trace.matched)}
          </Badge>
        ))}
        {(step.guard_results ?? []).length === 0 ? '-' : null}
      </span>,
    },
  ];

  return <div className="flex flex-col gap-2" style={ { width: '100%' } }>
    <Hint tone="info"><p className="font-medium">只读试跑：不写数据库、不生成实例/命令/任务/作业，也不执行外部动作</p><p className="mt-0.5 text-[11.5px] leading-5">{readOnly
        ? '当前查看的是历史只读版本；试跑同样只在内存中进行。'
        : '使用当前编辑器内容，无需先保存或发布；主体只取可信登录上下文，忽略请求中的 roles/actor_subjects。'}</p></Hint>
    <Form
      form={form}
      layout="inline"
      className="smw-query-form"
      initialValues={{ variables: '{}', event_payload: '{}' }}
    >
      <Form.Item name="event" label="事件" rules={[{ required: true }]}>
        <Input placeholder="例如 finish" style={ { width: 150 } }/>
      </Form.Item>
      <Form.Item name="active_states" label="活动状态" tooltip="逗号分隔；留空则从初始状态启动后试跑">
        <Input placeholder="waiting, approval" style={ { width: 210 } }/>
      </Form.Item>
      <Form.Item name="variables" label="变量 JSON">
        <Textarea rows={2} style={ { width: 230 } }/>
      </Form.Item>
      <Form.Item name="event_payload" label="载荷 JSON">
        <Textarea rows={2} style={ { width: 230 } }/>
      </Form.Item>
      <Form.Item>
        <PermButton type="primary" perm={PERM.definitionTrial} loading={loading} onClick={() => void runTrial()}>
          只读试跑
        </PermButton>
      </Form.Item>
    </Form>
    {error && <Hint tone="danger"><p className="font-medium">试跑失败</p><p className="mt-0.5 text-[11.5px] leading-5">{error}</p></Hint>}
    {result && <>
      <div className="flex flex-row flex-wrap gap-2">
        <Badge tone="neutral">
          {result.matched ? '已匹配转移' : result.ignored ? '事件被忽略' : '未匹配'}
        </Badge>
        <Badge tone="neutral">{result.finished ? '到达完成' : '未结束'}</Badge>
        <span>活动状态：{result.active_states.join(', ') || '-'}</span>
      </div>
      <SpecTable<NonNullable<TrialResult['steps']>[number]>
        pageKey="smw-definition-trial"
        rowKey={(step) => `${step.transition_id}-${step.source}-${step.target}`}
        columns={columns}
        dataSource={result.steps}
        pagination={false}
        minWidth={900}
        locale={{ emptyText: '本次没有选中转移' }}
      />
      <div className="flex flex-row flex-wrap gap-2 items-start" style={ { width: '100%' } }>
        <div style={{ flex: '1 1 360px', minWidth: 300 }}>
          <span className="font-medium text-ink">变量预览（已脱敏）</span>
          <JsonSnapshot value={result.variable_preview} emptyText="没有变量变化" />
        </div>
        <div style={{ flex: '1 1 360px', minWidth: 300 }}>
          <span className="font-medium text-ink">计划效果（不会执行）</span>
          <JsonSnapshot value={result.planned_effects} emptyText="没有计划效果" />
        </div>
      </div>
    </>}
  </div>;
}
