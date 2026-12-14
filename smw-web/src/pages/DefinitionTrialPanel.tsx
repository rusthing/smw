import { useState } from 'react';
import { Alert, App, Form, Input, Space, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { workflowApi } from '../api/workflow';
import type { TrialResult } from '../api/types';
import { errorText, JsonSnapshot } from './consoleShared';
import { parseJsonObjectInput } from './instanceQueryModel';
import PermButton from '../auth/PermButton';
import { PERM } from '../auth/permissions';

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
  const { message } = App.useApp();
  const [form] = Form.useForm<TrialFormValues>();
  const [result, setResult] = useState<TrialResult>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  const runTrial = async () => {
    const values = form.getFieldsValue();
    if (!values.event?.trim()) {
      message.warning('请输入要试跑的事件名');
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

  const columns: ColumnsType<NonNullable<TrialResult['steps']>[number]> = [
    { title: '选中转移', dataIndex: 'transition_id', width: 180 },
    { title: '源', dataIndex: 'source', width: 130 },
    { title: '目标', dataIndex: 'target', width: 130 },
    {
      title: '进入 / 退出',
      width: 230,
      render: (_, step) => <Space direction="vertical" size={0}>
        <Typography.Text type="success">+ {(step.entered ?? []).join(', ') || '-'}</Typography.Text>
        <Typography.Text type="secondary">− {(step.exited ?? []).join(', ') || '-'}</Typography.Text>
      </Space>,
    },
    {
      title: '守卫轨迹',
      render: (_, step) => <Typography.Text className="smw-break-all">
        {(step.guard_results ?? []).map((trace, index) => (
          <Tag key={`${trace.path ?? trace.op ?? index}`} color={trace.matched ? 'success' : 'default'}>
            {trace.path || trace.op || `guard-${index}`}: {String(trace.matched)}
          </Tag>
        ))}
        {(step.guard_results ?? []).length === 0 ? '-' : null}
      </Typography.Text>,
    },
  ];

  return <Space direction="vertical" size={10} style={{ width: '100%' }}>
    <Alert
      type="info"
      showIcon
      message="只读试跑：不写数据库、不生成实例/命令/任务/作业，也不执行外部动作"
      description={readOnly
        ? '当前查看的是历史只读版本；试跑同样只在内存中进行。'
        : '使用当前编辑器内容，无需先保存或发布；主体只取可信登录上下文，忽略请求中的 roles/actor_subjects。'}
    />
    <Form
      form={form}
      layout="inline"
      className="smw-query-form"
      initialValues={{ variables: '{}', event_payload: '{}' }}
    >
      <Form.Item name="event" label="事件" rules={[{ required: true }]}>
        <Input allowClear placeholder="例如 finish" style={{ width: 150 }} />
      </Form.Item>
      <Form.Item name="active_states" label="活动状态" tooltip="逗号分隔；留空则从初始状态启动后试跑">
        <Input allowClear placeholder="waiting, approval" style={{ width: 210 }} />
      </Form.Item>
      <Form.Item name="variables" label="变量 JSON">
        <Input.TextArea rows={2} style={{ width: 230 }} />
      </Form.Item>
      <Form.Item name="event_payload" label="载荷 JSON">
        <Input.TextArea rows={2} style={{ width: 230 }} />
      </Form.Item>
      <Form.Item>
        <PermButton type="primary" perm={PERM.definitionTrial} loading={loading} onClick={() => void runTrial()}>
          只读试跑
        </PermButton>
      </Form.Item>
    </Form>
    {error && <Alert type="error" showIcon message="试跑失败" description={error} />}
    {result && <>
      <Space wrap size={8}>
        <Tag color={result.matched ? 'success' : result.ignored ? 'default' : 'warning'}>
          {result.matched ? '已匹配转移' : result.ignored ? '事件被忽略' : '未匹配'}
        </Tag>
        <Tag color={result.finished ? 'success' : 'processing'}>{result.finished ? '到达完成' : '未结束'}</Tag>
        <Typography.Text>活动状态：{result.active_states.join(', ') || '-'}</Typography.Text>
      </Space>
      <Table
        rowKey={(step) => `${step.transition_id}-${step.source}-${step.target}`}
        size="small"
        columns={columns}
        dataSource={result.steps}
        pagination={false}
        locale={{ emptyText: '本次没有选中转移' }}
        scroll={{ x: 900 }}
      />
      <Space align="start" size={16} wrap style={{ width: '100%' }}>
        <div style={{ flex: '1 1 360px', minWidth: 300 }}>
          <Typography.Text strong>变量预览（已脱敏）</Typography.Text>
          <JsonSnapshot value={result.variable_preview} emptyText="没有变量变化" />
        </div>
        <div style={{ flex: '1 1 360px', minWidth: 300 }}>
          <Typography.Text strong>计划效果（不会执行）</Typography.Text>
          <JsonSnapshot value={result.planned_effects} emptyText="没有计划效果" />
        </div>
      </Space>
    </>}
  </Space>;
}
