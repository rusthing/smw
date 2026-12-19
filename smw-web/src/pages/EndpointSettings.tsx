import { useEffect, useState } from 'react';
import { App, Button, Card, Form, Input, InputNumber, Select, Space, Table, Tag, Typography } from 'antd';
import { PlusOutlined, ReloadOutlined, SaveOutlined } from '@ant-design/icons';
import { workflowApi } from '../api/workflow';
import type { EndpointSummary } from '../api/types';
import PermButton from '../auth/PermButton';
import { PERM } from '../auth/permissions';

interface EndpointFormValues {
  endpoint_code: string;
  name: string;
  base_url: string;
  auth_type: number;
  secret_ref?: string;
  header_allowlist?: string;
  network_policy?: string;
  timeout_ms: number;
  max_response_bytes: number;
  remark?: string;
}

export default function EndpointSettings({ appCode }: { appCode: string }) {
  const { message, modal } = App.useApp();
  const [form] = Form.useForm<EndpointFormValues>();
  const [items, setItems] = useState<EndpointSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<EndpointSummary>();

  const refresh = async () => {
    if (!appCode) return;
    setLoading(true);
    try {
      setItems((await workflowApi.endpoints(appCode)).items);
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void refresh(); }, [appCode]);

  const edit = (row?: EndpointSummary) => {
    setEditing(row);
    form.setFieldsValue(row ? {
      endpoint_code: row.endpoint_code,
      name: row.name,
      base_url: row.base_url,
      auth_type: row.auth_type,
      // 只回显引用名称；密钥本身从不返回。保持引用不变可直接保存。
      secret_ref: row.secret_ref ?? '',
      header_allowlist: (row.header_allowlist ?? []).join(','),
      network_policy: JSON.stringify(row.network_policy ?? {}, null, 2),
      timeout_ms: row.timeout_ms,
      max_response_bytes: row.max_response_bytes,
      remark: row.remark,
    } : {
      endpoint_code: '', name: '', base_url: 'https://', auth_type: 0,
      secret_ref: '', header_allowlist: '', network_policy: '{}',
      timeout_ms: 10000, max_response_bytes: 1048576,
    });
  };

  const save = async () => {
    const values = await form.validateFields();
    let policy: Record<string, unknown>;
    try {
      policy = JSON.parse(values.network_policy || '{}') as Record<string, unknown>;
      if (!policy || Array.isArray(policy) || typeof policy !== 'object') throw new Error('必须是对象');
    } catch {
      message.error('网络策略必须是合法 JSON 对象');
      return;
    }
    setSaving(true);
    try {
      await workflowApi.saveEndpoint({
        app_code: appCode,
        endpoint_code: values.endpoint_code.trim(),
        name: values.name.trim(),
        base_url: values.base_url.trim(),
        auth_type: values.auth_type,
        secret_ref: values.secret_ref?.trim() || undefined,
        header_allowlist: (values.header_allowlist ?? '').split(',').map((item) => item.trim()).filter(Boolean),
        network_policy: policy,
        timeout_ms: values.timeout_ms,
        max_response_bytes: values.max_response_bytes,
        remark: values.remark,
      });
      message.success('端点已保存');
      setEditing(undefined);
      await refresh();
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const toggle = (row: EndpointSummary) => {
    let reason = '';
    modal.confirm({
      title: `${row.enabled ? '停用' : '启用'} ${row.name}？`,
      content: <Input.TextArea rows={3} placeholder="操作原因（必填）" onChange={(e) => { reason = e.target.value; }} />,
      onOk: async () => {
        if (!reason.trim()) { message.warning('必须填写原因'); throw new Error('reason required'); }
        await workflowApi.setEndpointEnabled(appCode, row.id, !row.enabled, reason.trim());
        message.success('状态已更新');
        await refresh();
      },
    });
  };

  return <Card size="small" title="HTTP 接入配置" extra={<Space>
    <Button
      size="small" icon={<ReloadOutlined />}
      aria-label="刷新接入配置" title="刷新接入配置"
      onClick={() => void refresh()}
    />
    <PermButton size="small" type="primary" icon={<PlusOutlined />} perm={PERM.endpointSave} onClick={() => edit()}>新增端点</PermButton>
  </Space>}>
    <Typography.Paragraph type="secondary">
      仅保存密钥引用（如 Vault secret path），不提供明文密钥输入或回显；Authorization/Cookie 不允许加入头白名单。
    </Typography.Paragraph>
    <Table rowKey="id" size="small" loading={loading} dataSource={items} pagination={false} columns={[
      { title: '端点', dataIndex: 'name', render: (name: string, row) => <Button type="link" size="small" onClick={() => edit(row)}>{name}</Button> },
      { title: 'code', dataIndex: 'endpoint_code' },
      { title: 'Base URL', dataIndex: 'base_url', ellipsis: true },
      { title: '认证引用', dataIndex: 'secret_ref', ellipsis: true, render: (value?: string) => value || '-' },
      { title: '超时/响应上限', render: (_, row) => `${row.timeout_ms} ms / ${row.max_response_bytes} B`, width: 180 },
      { title: '状态', dataIndex: 'enabled', width: 80, render: (enabled: boolean) => <Tag color={enabled ? 'green' : 'default'}>{enabled ? '启用' : '停用'}</Tag> },
      { title: '操作', width: 90, render: (_, row) => <PermButton size="small" type="link" perm={PERM.endpointEnabled} onClick={() => toggle(row)}>{row.enabled ? '停用' : '启用'}</PermButton> },
    ]} />
    {editing !== undefined && <Card size="small" style={{ marginTop: 12 }} title={`${editing.endpoint_code ? '编辑' : '新增'}端点`}>
      <Form form={form} layout="vertical" size="small">
        <Space wrap align="start">
          <Form.Item name="endpoint_code" label="endpoint_code" rules={[{ required: true }]} style={{ width: 180 }}><Input disabled={!!editing.endpoint_code} /></Form.Item>
          <Form.Item name="name" label="名称" rules={[{ required: true }]} style={{ width: 180 }}><Input /></Form.Item>
          <Form.Item name="auth_type" label="认证方式" style={{ width: 150 }}>
            <Select options={[{ value: 0, label: '无认证' }, { value: 1, label: '密钥引用' }]} />
          </Form.Item>
          <Form.Item name="secret_ref" label="密钥引用（非明文）" style={{ width: 260 }}><Input autoComplete="off" /></Form.Item>
        </Space>
        <Form.Item name="base_url" label="Base URL" rules={[{ required: true, type: 'url' }]}><Input /></Form.Item>
        <Space wrap align="start">
          <Form.Item name="timeout_ms" label="超时 ms" rules={[{ required: true }]}><InputNumber min={1} max={120000} /></Form.Item>
          <Form.Item name="max_response_bytes" label="响应上限 bytes" rules={[{ required: true }]}><InputNumber min={1024} max={16777216} /></Form.Item>
          <Form.Item name="header_allowlist" label="允许的请求头（逗号分隔）" style={{ width: 320 }}><Input /></Form.Item>
        </Space>
        <Form.Item name="network_policy" label="网络策略 JSON"><Input.TextArea rows={4} spellCheck={false} /></Form.Item>
        <Form.Item name="remark" label="备注"><Input /></Form.Item>
        <Space>
          <PermButton type="primary" icon={<SaveOutlined />} perm={PERM.endpointSave} loading={saving} onClick={() => void save()}>保存</PermButton>
          <Button onClick={() => setEditing(undefined)}>取消</Button>
        </Space>
      </Form>
    </Card>}
  </Card>;
}
