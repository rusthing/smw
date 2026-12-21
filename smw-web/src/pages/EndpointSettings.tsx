import { useEffect, useRef, useState } from 'react';
import { Plus, RefreshCw, Save } from 'lucide-react';
import { workflowApi } from '../api/workflow';
import type { EndpointSummary } from '../api/types';
import PermButton from '../auth/PermButton';
import { PERM } from '../auth/permissions';
import { SpecTable, specColumnFilterParams, type SpecColumn } from '../components/SpecTable';
import type { ColumnFilterValues } from '../components/crud/column-filter';
import type { PageQuery } from '../lib/api-types';

import { Badge, Button, Input, NumberInput, Panel, Select, Textarea } from "@/components/ui/primitives";

import { Form } from "@/components/ui/form";

import { useConfirm, useToast } from "@/components/ui/overlay";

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
  const toast = useToast();
  const confirm = useConfirm();
  const [form] = Form.useForm<EndpointFormValues>();
  const [items, setItems] = useState<EndpointSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<EndpointSummary>();
  // 表头列筛选：列定义在组件后半段，这里只存值，参数由 `onColumnFiltersChange` 现算
  const [columnFilters, setColumnFilters] = useState<ColumnFilterValues>({});
  const columnParamsRef = useRef<PageQuery>({});

  const refresh = async (params: PageQuery = columnParamsRef.current) => {
    if (!appCode) return;
    setLoading(true);
    try {
      setItems((await workflowApi.endpoints(appCode, params)).items);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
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
    let values: EndpointFormValues;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    let policy: Record<string, unknown>;
    try {
      policy = JSON.parse(values.network_policy || '{}') as Record<string, unknown>;
      if (!policy || Array.isArray(policy) || typeof policy !== 'object') throw new Error('必须是对象');
    } catch {
      toast.error('网络策略必须是合法 JSON 对象');
      return;
    }
    setSaving(true);
    try {
      await workflowApi.saveEndpoint({
        app_code: appCode,
        endpoint_code: values.endpoint_code.trim(),
        name: values.name.trim(),
        base_url: values.base_url.trim(),
        auth_type: Number(values.auth_type),
        secret_ref: values.secret_ref?.trim() || undefined,
        header_allowlist: (values.header_allowlist ?? '').split(',').map((item) => item.trim()).filter(Boolean),
        network_policy: policy,
        timeout_ms: values.timeout_ms,
        max_response_bytes: values.max_response_bytes,
        remark: values.remark,
      });
      toast.success('端点已保存');
      setEditing(undefined);
      await refresh();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const toggle = (row: EndpointSummary) => {
    let reason = '';
    void confirm({
      title: `${row.enabled ? '停用' : '启用'} ${row.name}？`,
      description: '操作原因必填并写入审计。',
      content: <Textarea rows={3} placeholder="操作原因（必填）" onChange={(event) => { reason = event.target.value; }} />,
      confirmText: row.enabled ? '停用' : '启用',
      tone: row.enabled ? 'danger' : 'primary',
      onConfirm: async () => {
        if (!reason.trim()) {
          toast.error('必须填写原因');
          return;
        }
        try {
          await workflowApi.setEndpointEnabled(appCode, row.id, !row.enabled, reason.trim());
          toast.success('状态已更新');
          await refresh();
        } catch (cause) {
          toast.error(cause instanceof Error ? cause.message : String(cause));
        }
      },
    });
  };

  const columns: SpecColumn<EndpointSummary>[] = [
    {
      key: 'name', title: '端点', dataIndex: 'name',
      filter: { field: 'name', type: 'text', required: true, placeholder: '端点名称' },
      render: (name: string, row) => <Button variant="ghost" onClick={() => edit(row)} className="text-accent">{name}</Button>,
    },
    {
      key: 'endpoint_code', title: 'code', dataIndex: 'endpoint_code', width: 160,
      filter: { field: 'endpoint_code', type: 'text', required: true, placeholder: 'endpoint_code' },
    },
    {
      key: 'base_url', title: 'Base URL', dataIndex: 'base_url', width: 280, ellipsis: true,
      filter: { field: 'base_url', type: 'text', required: true, placeholder: 'Base URL' },
    },
    {
      key: 'secret_ref', title: '认证引用', dataIndex: 'secret_ref', width: 200, ellipsis: true,
      filter: { field: 'secret_ref', type: 'text', placeholder: '密钥引用' },
      render: (value?: string) => value || '-',
    },
    { key: 'limits', title: '超时/响应上限', width: 180, render: (_, row) => `${row.timeout_ms} ms / ${row.max_response_bytes} B` },
    {
      key: 'enabled', title: '状态', dataIndex: 'enabled', width: 80,
      filter: { field: 'enabled', type: 'boolean' },
      render: (enabled: boolean) => <Badge tone="neutral">{enabled ? '启用' : '停用'}</Badge>,
    },
    { key: 'actions', title: '操作', render: (_, row) => <PermButton size="small" type="link" perm={PERM.endpointEnabled} onClick={() => toggle(row)}>{row.enabled ? '停用' : '启用'}</PermButton> },
  ];

  // 列筛选变化即回第一页重查；参数现算，避免把 columns 放进 effect 依赖
  const onColumnFiltersChange = (next: ColumnFilterValues) => {
    setColumnFilters(next);
    const params = specColumnFilterParams(columns, next);
    columnParamsRef.current = params;
    void refresh(params);
  };

  return <Panel title="HTTP 接入配置" actions={<div className="flex flex-row gap-2">
    <Button variant="secondary" size="sm" icon={<RefreshCw className="size-3.5" aria-hidden />} aria-label="刷新接入配置" title="刷新接入配置" onClick={() => void refresh()}/>
    <PermButton size="small" type="primary" icon={<Plus className="size-3.5" aria-hidden />} perm={PERM.endpointSave} onClick={() => edit()}>新增端点</PermButton>
  </div>}>
    <p className="text-muted">
      仅保存密钥引用（如 Vault secret path），不提供明文密钥输入或回显；Authorization/Cookie 不允许加入头白名单。
    </p>
    <SpecTable<EndpointSummary>
      pageKey="smw-endpoint-settings"
      rowKey="id"
      columns={columns}
      columnFilters={columnFilters}
      onColumnFiltersChange={onColumnFiltersChange}
      dataSource={items}
      loading={loading}
      pagination={false}
      minWidth={1080}
      onReload={() => void refresh()}
      locale={{ emptyText: loading ? '正在加载接入配置…' : '暂无接入配置' }}
    />
    {editing !== undefined && <Panel title={`${editing.endpoint_code ? '编辑' : '新增'}端点`} style={ { marginTop: 12 } }>
      <Form form={form} layout="vertical">
        <div className="flex flex-row flex-wrap items-start gap-2">
          <Form.Item name="endpoint_code" label="endpoint_code" rules={[{ required: true }]} style={{ width: 180 }}><Input disabled={!!editing.endpoint_code}/></Form.Item>
          <Form.Item name="name" label="名称" rules={[{ required: true }]} style={{ width: 180 }}><Input/></Form.Item>
          <Form.Item name="auth_type" label="认证方式" style={{ width: 150 }}>
            <Select>{([{ value: 0, label: '无认证' }, { value: 1, label: '密钥引用' }]).map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}</Select>
          </Form.Item>
          <Form.Item name="secret_ref" label="密钥引用（非明文）" style={{ width: 260 }}><Input autoComplete="off"/></Form.Item>
        </div>
        <Form.Item name="base_url" label="Base URL" rules={[{ required: true, type: 'url' }]}><Input/></Form.Item>
        <div className="flex flex-row flex-wrap items-start gap-2">
          <Form.Item name="timeout_ms" label="超时 ms" rules={[{ required: true }]}><NumberInput min={1} max={120000}/></Form.Item>
          <Form.Item name="max_response_bytes" label="响应上限 bytes" rules={[{ required: true }]}><NumberInput min={1024} max={16777216}/></Form.Item>
          <Form.Item name="header_allowlist" label="允许的请求头（逗号分隔）" style={{ width: 320 }}><Input/></Form.Item>
        </div>
        <Form.Item name="network_policy" label="网络策略 JSON"><Textarea rows={4} spellCheck={false}/></Form.Item>
        <Form.Item name="remark" label="备注"><Input/></Form.Item>
        <div className="flex flex-row gap-2">
          <PermButton type="primary" icon={<Save className="size-3.5" aria-hidden />} perm={PERM.endpointSave} loading={saving} onClick={() => void save()}>保存</PermButton>
          <Button variant="secondary" onClick={() => setEditing(undefined)}>取消</Button>
        </div>
      </Form>
    </Panel>}
  </Panel>;
}
