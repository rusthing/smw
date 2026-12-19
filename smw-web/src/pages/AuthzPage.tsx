import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, App, Button, Card, DatePicker, Form, Input, Modal, Pagination,
  Select, Space, Table, Tabs, Tag, Typography,
} from 'antd';
import { DeleteOutlined, EditOutlined, PlusOutlined, UndoOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import dayjs, { type Dayjs } from 'dayjs';
import { authzApi } from '../api/authz';
import type {
  AppGrant, AppGrantKind, AppGrantPageQuery, GrantPage,
  SubprocessGrant, SubprocessGrantPageQuery,
} from '../api/authz';
import { errorText, formatMs, MonoText } from './consoleShared';
import {
  appCodeError, crossAppError, nextOffsetCanLoadMore,
  processKeyError, reasonError, subjectError,
} from './authzModel';
import PermButton from '../auth/PermButton';
import { PermRegion } from '../auth/PagePerm';
import { usePermission } from '../auth/PermissionContext';
import { PERM } from '../auth/permissions';
import { AuditPasswordInput } from '../auth/AuditPasswordInput';
import { verifyAuditPassword } from '../auth/auditPassword';
import { inferColumnMeta, useSmwTablePrefs } from '../components/table/useSmwTablePrefs';
import { SmwTableTools } from '../components/table/SmwTableTools';
import { useLiveQuery } from '../components/query/useLiveQuery';

const PAGE_SIZE = 20;
const PAGE_SIZE_OPTIONS = [10, 20, 50, 100];

interface PageQuery {
  limit?: number;
  offset?: number;
}

function useGrantList<T, Q extends object>(
  loader: (query: Q & PageQuery) => Promise<GrantPage<T>>,
  initialFilters: Q,
) {
  const [filters, setFilters] = useState<Q>(initialFilters);
  const [rows, setRows] = useState<T[]>([]);
  const [pageInfo, setPageInfo] = useState<GrantPage<T>>();
  const [offset, setOffset] = useState(0);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const requestId = useRef(0);

  const load = useCallback(async () => {
    const currentRequest = ++requestId.current;
    setLoading(true);
    setError(undefined);
    try {
      const result = await loader({ ...filters, limit, offset });
      if (currentRequest !== requestId.current) return;
      setRows(result.items);
      setPageInfo(result);
    } catch (cause) {
      if (currentRequest !== requestId.current) return;
      setRows([]);
      setPageInfo(undefined);
      setError(errorText(cause));
    } finally {
      if (currentRequest === requestId.current) setLoading(false);
    }
  }, [filters, limit, loader, offset]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => () => {
    requestId.current += 1;
  }, []);

  const search = (next: Q) => {
    setFilters(next);
    setOffset(0);
  };

  const changePage = (nextOffset: number, nextLimit: number) => {
    setLimit(nextLimit);
    setOffset(nextOffset);
  };

  return {
    filters, rows, pageInfo, offset, limit, loading, error,
    load, search, changePage, setOffset,
  };
}

function GrantStatus({ enabled, expiresMs }: { enabled: boolean; expiresMs?: number | null }) {
  const expired = expiresMs !== undefined && expiresMs !== null && expiresMs <= Date.now();
  if (!enabled) {
    return <Space direction="vertical" size={0}>
      <Tag>已停用</Tag>
      <Typography.Text type="secondary" className="smw-compact-time">编辑并保存可重新启用</Typography.Text>
    </Space>;
  }
  return <Space direction="vertical" size={0}>
    {expired ? <Tag color="warning">已过期</Tag> : <Tag color="green">启用</Tag>}
    {expired && <Typography.Text type="secondary" className="smw-compact-time">记录仍为启用，到期后不生效</Typography.Text>}
  </Space>;
}

function ExpiryTime({ value }: { value?: number | null }) {
  return <Typography.Text type={value ? undefined : 'secondary'} className="smw-compact-time">
    {value === undefined || value === null ? '不过期' : formatMs(value)}
  </Typography.Text>;
}

function ReasonText({ value }: { value: string }) {
  return <Typography.Text className="smw-break-all" style={{ whiteSpace: 'pre-wrap' }}>
    {value || '-'}
  </Typography.Text>;
}

function AuditMeta({ grantedBy, updateMs }: { grantedBy: string; updateMs: number }) {
  return <Space direction="vertical" size={0}>
    <Typography.Text type="secondary" className="smw-compact-time">
      更新 {formatMs(updateMs)}
    </Typography.Text>
    <Space size={4}>
      <Typography.Text type="secondary" className="smw-compact-time">授权人</Typography.Text>
      <MonoText value={grantedBy} />
    </Space>
  </Space>;
}

function ErrorAlert({ error, onRetry }: { error?: string; onRetry: () => void }) {
  if (!error) return null;
  return <Alert
    type="error" showIcon message="授权查询失败" description={error}
    action={<Button size="small" onClick={onRetry}>重试</Button>}
  />;
}

function ServerPagination({ total, offset, limit, itemCount, loading, onChange }: {
  total?: number;
  offset: number;
  limit: number;
  itemCount: number;
  loading: boolean;
  onChange: (offset: number, limit: number) => void;
}) {
  if (total !== undefined) {
    return <div className="smw-pagination-bar">
      <Pagination
        current={Math.floor(offset / limit) + 1}
        pageSize={limit}
        total={total}
        disabled={loading}
        showSizeChanger
        pageSizeOptions={PAGE_SIZE_OPTIONS}
        showTotal={(value) => `共 ${value} 条`}
        onChange={(page, nextLimit) => onChange((page - 1) * nextLimit, nextLimit)}
      />
    </div>;
  }

  const canNext = nextOffsetCanLoadMore(total, offset, limit, itemCount);
  return <div className="smw-pagination-bar">
    <Space wrap>
      <Typography.Text type="secondary">
        偏移 {offset} · 本页 {itemCount} 条 · 后端未返回 total，不显示总数
      </Typography.Text>
      <Select<number>
        value={limit}
        disabled={loading}
        options={PAGE_SIZE_OPTIONS.map((value) => ({ value, label: `${value} 条/页` }))}
        onChange={(value) => onChange(0, value)}
        style={{ width: 120 }}
      />
      <Button disabled={loading || offset === 0} onClick={() => onChange(Math.max(0, offset - limit), limit)}>
        上一页
      </Button>
      <Button disabled={loading || !canNext} onClick={() => onChange(offset + limit, limit)}>
        下一页
      </Button>
    </Space>
  </div>;
}

interface AppFilterValues {
  app_code?: string;
  subject?: string;
}

interface AppEditorValues {
  app_code: string;
  subject: string;
  grant_kind: AppGrantKind;
  reason: string;
  expires_at?: Dayjs | null;
}

function AppGrantPanel() {
  const { message } = App.useApp();
  const [filterForm] = Form.useForm<AppFilterValues>();
  const [editorForm] = Form.useForm<AppEditorValues>();
  const [revokeForm] = Form.useForm<{ reason: string; auditPassword: string }>();
  const list = useGrantList<AppGrant, AppGrantPageQuery>(authzApi.appPage, {});
  // 条件即时生效：值变动 350ms 后自动查询，回车立即查询
  const liveQuery = useLiveQuery(() => {
    filterForm.validateFields()
      .then((values) => list.search({
        app_code: values.app_code?.trim() || undefined,
        subject: values.subject?.trim() || undefined,
      }))
      .catch(() => undefined);
  });
  const [editor, setEditor] = useState<{ row?: AppGrant }>();
  const [saving, setSaving] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<AppGrant>();
  const [revoking, setRevoking] = useState(false);

  const openEditor = (row?: AppGrant) => {
    editorForm.resetFields();
    editorForm.setFieldsValue(row ? {
      app_code: row.app_code,
      subject: row.subject,
      grant_kind: row.grant_kind,
      reason: row.reason,
      expires_at: row.expires_ms !== undefined && row.expires_ms !== null ? dayjs(row.expires_ms) : null,
    } : {
      app_code: list.filters.app_code,
      subject: list.filters.subject,
      grant_kind: 1,
      reason: '',
      expires_at: null,
    });
    setEditor({ row });
  };

  const save = async () => {
    let values: AppEditorValues;
    try {
      values = await editorForm.validateFields();
    } catch {
      return;
    }
    setSaving(true);
    try {
      await authzApi.saveApp({
        app_code: values.app_code.trim(),
        subject: values.subject.trim(),
        grant_kind: values.grant_kind,
        reason: values.reason.trim(),
        expires_ms: values.expires_at ? values.expires_at.valueOf() : null,
      });
      message.success(listEditorSuccess(editor?.row));
      setEditor(undefined);
      if (list.offset === 0) await list.load();
      else list.setOffset(0);
    } catch (cause) {
      message.error(errorText(cause));
    } finally {
      setSaving(false);
    }
  };

  const openRevoke = (row: AppGrant) => {
    revokeForm.resetFields();
    setRevokeTarget(row);
  };

  const revoke = async () => {
    if (!revokeTarget) return;
    let reason: string;
    let auditPassword: string;
    try {
      const values = await revokeForm.validateFields();
      reason = values.reason.trim();
      auditPassword = values.auditPassword;
    } catch {
      return;
    }
    setRevoking(true);
    try {
      await verifyAuditPassword(auditPassword);
      await authzApi.revokeApp(revokeTarget.id, reason);
      message.success('应用域授权已停用');
      setRevokeTarget(undefined);
      await list.load();
    } catch (cause) {
      message.error(errorText(cause));
    } finally {
      setRevoking(false);
    }
  };

  const columns: ColumnsType<AppGrant> = [
    {
      title: '授权 ID', dataIndex: 'id', width: 185, fixed: 'left',
      render: (value: string) => <MonoText value={value} />,
    },
    {
      title: '应用域 app_code', dataIndex: 'app_code', width: 145,
      render: (value: string) => <MonoText value={value} />,
    },
    {
      title: '可信主体 subject', dataIndex: 'subject', width: 225,
      render: (value: string) => <MonoText value={value} />,
    },
    {
      title: '类型', dataIndex: 'grant_kind', width: 145,
      render: (value: AppGrantKind) => value === 2
        ? <Tag color="purple">服务主体</Tag>
        : value === 1 ? <Tag color="blue">业务主体</Tag> : <Tag>类型 {value}</Tag>,
    },
    {
      key: 'statusExpiry', title: '状态 / 到期时间', width: 205,
      render: (_, row) => <Space direction="vertical" size={2}>
        <GrantStatus enabled={row.enabled} expiresMs={row.expires_ms} />
        <ExpiryTime value={row.expires_ms} />
      </Space>,
    },
    {
      title: '原因', dataIndex: 'reason', width: 260,
      render: (value: string) => <ReasonText value={value} />,
    },
    {
      key: 'auditMeta', title: '授权人 / 更新时间', width: 195,
      render: (_, row) => <AuditMeta grantedBy={row.granted_by} updateMs={row.update_ms} />,
    },
    {
      title: '操作', key: 'actions', width: 125, fixed: 'right',
      render: (_, row) => <Space size={0}>
        <PermButton
          type="text" size="small" perm={PERM.appGrantSave}
          icon={<EditOutlined />} aria-label="编辑授权" title="编辑授权"
          onClick={() => openEditor(row)}
        />
        <PermButton
          type="text" size="small" danger perm={PERM.appGrantRevoke} disabled={!row.enabled}
          icon={<DeleteOutlined />} aria-label="停用授权" title="停用授权"
          onClick={() => openRevoke(row)}
        />
      </Space>,
    },
  ];

  const tablePrefs = useSmwTablePrefs<AppGrant>(
    'smw.authz.app', columns, inferColumnMeta(columns),
  );

  return <Space direction="vertical" size={14} className="smw-console-stack">
    <Alert
      type="info" showIcon
      message="应用授权只决定能否进入 app_code 数据域；功能 URN 仍由网关独立授权"
      description="无记录、已停用或已过期均拒绝。主体示例：user:0、role:code、org:id、service:code，另支持 delegation:id；本页只登记标识，不验证主体可信度。不要在此填写任何明文密钥或令牌。"
    />
    <Card className="smw-query-card">
      <Form<AppFilterValues>
        form={filterForm} layout="inline" className="smw-query-form"
        onFinish={() => liveQuery.flush()} onValuesChange={liveQuery.schedule}
      >
        <Form.Item name="app_code" label="app_code">
          <Input placeholder="精确匹配，可选" allowClear className="smw-id-input" autoComplete="off" />
        </Form.Item>
        <Form.Item
          name="subject" label="subject"
          rules={[{ validator: (_, value?: string) => {
            if (!value?.trim()) return Promise.resolve();
            const error = subjectError(value);
            return error ? Promise.reject(new Error(error)) : Promise.resolve();
          } }]}
        >
          <Input placeholder="完整主体，精确匹配" allowClear className="smw-id-input" autoComplete="off" />
        </Form.Item>
        <Form.Item>
          {/* 条件改动即查；重置只看惯用的回转箭头图标 + hint，紧跟条件之后 */}
          <Button
            aria-label="重置关键字与筛选条件"
            title="重置关键字与筛选条件"
            icon={<UndoOutlined />}
            onClick={() => {
              filterForm.resetFields();
              list.search({});
            }}
          />
        </Form.Item>
      </Form>
      <Typography.Text type="secondary" className="smw-console-note">
        查询参数均为可选并精确匹配；分页使用服务端 limit / offset。
      </Typography.Text>
    </Card>

    <ErrorAlert error={list.error} onRetry={() => void list.load()} />

    <Card
      className={tablePrefs.tableClassName}
      title="应用域授权列表"
      extra={<Space wrap>
        <Typography.Text type="secondary">偏移 {list.offset} · 每页 {list.limit} 条</Typography.Text>
        <SmwTableTools
          columns={tablePrefs.toolColumns}
          prefs={tablePrefs.prefs}
          onChange={tablePrefs.changePrefs}
          onDensity={tablePrefs.changeDensity}
          onReset={tablePrefs.resetColumns}
          onRefresh={() => void list.load()}
          refreshing={list.loading}
          fullscreen={tablePrefs.fullscreen}
          onFullscreen={tablePrefs.setFullscreen}
        />
        <PermButton type="primary" icon={<PlusOutlined />} perm={PERM.appGrantSave} onClick={() => openEditor()}>新增授权</PermButton>
      </Space>}
    >
      <Table<AppGrant>
        rowKey="id"
        size={tablePrefs.prefs.density === 'compact' ? 'small' : tablePrefs.prefs.density === 'middle' ? 'middle' : 'large'}
        columns={tablePrefs.visibleColumns}
        dataSource={list.rows}
        loading={list.loading}
        scroll={{ x: 1480 }}
        pagination={false}
        locale={{ emptyText: list.error ? '查询失败，请重试' : '当前条件下暂无应用域授权' }}
      />
      <ServerPagination
        total={list.pageInfo?.total}
        offset={list.offset}
        limit={list.limit}
        itemCount={list.rows.length}
        loading={list.loading}
        onChange={list.changePage}
      />
    </Card>

    <Modal
      open={editor !== undefined}
      width={720}
      title={editor?.row ? `编辑应用授权 #${editor.row.id}` : '新增应用域授权'}
      okText="保存"
      cancelText="取消"
      confirmLoading={saving}
      cancelButtonProps={{ disabled: saving }}
      closable={!saving}
      maskClosable={!saving}
      keyboard={!saving}
      forceRender
      afterClose={() => editorForm.resetFields()}
      onOk={() => void save()}
      onCancel={() => { if (!saving) setEditor(undefined); }}
    >
      <Alert
        type="info" showIcon style={{ marginBottom: 16 }}
        message="同一 app_code + subject 为唯一键；保存相同唯一键会重新启用该授权"
        description="编辑表单不包含 enabled 开关。停用后如需恢复，请在此编辑并保存。到期时间留空表示不过期。"
      />
      <Form<AppEditorValues> form={editorForm} layout="vertical" preserve={false}>
        <Space wrap align="start" size={16}>
          <Form.Item
            name="app_code" label="应用域 app_code" style={{ width: 220 }}
            rules={[{ validator: (_, value?: string) => {
              const error = appCodeError(value);
              return error ? Promise.reject(new Error(error)) : Promise.resolve();
            } }]}
          >
            <Input disabled={!!editor?.row} maxLength={64} autoComplete="off" />
          </Form.Item>
          <Form.Item
            name="subject" label="可信主体 subject" style={{ width: 360 }}
            extra="user:0 / role:code / org:id / service:code；不验证主体声明的真实性。"
            rules={[{ validator: (_, value?: string) => {
              const error = subjectError(value);
              return error ? Promise.reject(new Error(error)) : Promise.resolve();
            } }]}
          >
            <Input disabled={!!editor?.row} maxLength={160} autoComplete="off" spellCheck={false} />
          </Form.Item>
        </Space>
        <Form.Item name="grant_kind" label="授权类型" style={{ maxWidth: 360 }}>
          <Select options={[
            { value: 1, label: '业务主体（用户 / 角色 / 组织）' },
            { value: 2, label: '服务调用主体' },
          ]} />
        </Form.Item>
        <Form.Item name="expires_at" label="到期时间（本地时区，提交时转换为毫秒时间戳）">
          <DatePicker
            showTime={{ format: 'HH:mm:ss' }}
            format="YYYY-MM-DD HH:mm:ss"
            style={{ width: 280 }}
            placeholder="留空表示不过期"
          />
        </Form.Item>
        <Form.Item
          name="reason" label="授权原因"
          rules={[{ validator: (_, value?: string) => {
            const error = reasonError(value);
            return error ? Promise.reject(new Error(error)) : Promise.resolve();
          } }]}
        >
          <Input.TextArea rows={3} maxLength={500} showCount placeholder="说明业务依据、申请人或工单；最长 500 字节" />
        </Form.Item>
      </Form>
    </Modal>

    <Modal
      open={!!revokeTarget}
      title="确认停用应用域授权？"
      okText="确认停用"
      cancelText="取消"
      okButtonProps={{ danger: true }}
      confirmLoading={revoking}
      cancelButtonProps={{ disabled: revoking }}
      closable={!revoking}
      maskClosable={!revoking}
      keyboard={!revoking}
      forceRender
      afterClose={() => revokeForm.resetFields()}
      onOk={() => void revoke()}
      onCancel={() => { if (!revoking) setRevokeTarget(undefined); }}
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        {revokeTarget && <>
          <Alert type="warning" showIcon message="停用后该主体将不能进入此应用数据域；已有业务资源与任务不会被删除。" />
          <Typography.Text>授权 ID：<MonoText value={revokeTarget.id} /></Typography.Text>
          <Typography.Text>app_code：<MonoText value={revokeTarget.app_code} /></Typography.Text>
          <Typography.Text>subject：<MonoText value={revokeTarget.subject} /></Typography.Text>
        </>}
        <Form form={revokeForm} layout="vertical" preserve={false}>
          <Form.Item
            name="reason" label="停用原因"
            rules={[{ validator: (_, value?: string) => {
              const error = reasonError(value);
              return error ? Promise.reject(new Error(error)) : Promise.resolve();
            } }]}
          >
            <Input.TextArea rows={3} maxLength={500} showCount autoFocus placeholder="必填；说明停用依据或安全事件" />
          </Form.Item>
          <Form.Item
            name="auditPassword" label="审核口令"
            rules={[{ required: true, whitespace: true, message: "请输入审核口令" }]}
          >
            <AuditPasswordInput />
          </Form.Item>
        </Form>
      </Space>
    </Modal>
  </Space>;
}

interface SubprocessFilterValues {
  source_app_code?: string;
  target_app_code?: string;
  caller_subject?: string;
}

interface SubprocessEditorValues {
  caller_subject: string;
  source_app_code: string;
  source_process_key: string;
  target_app_code: string;
  target_process_key: string;
  reason: string;
  expires_at?: Dayjs | null;
}

function SubprocessGrantPanel() {
  const { message } = App.useApp();
  const [filterForm] = Form.useForm<SubprocessFilterValues>();
  const [editorForm] = Form.useForm<SubprocessEditorValues>();
  const [revokeForm] = Form.useForm<{ reason: string; auditPassword: string }>();
  const list = useGrantList<SubprocessGrant, SubprocessGrantPageQuery>(authzApi.subprocessPage, {});
  // 条件即时生效：值变动 350ms 后自动查询，回车立即查询
  const liveQuery = useLiveQuery(() => {
    filterForm.validateFields()
      .then((values) => list.search({
        source_app_code: values.source_app_code?.trim() || undefined,
        target_app_code: values.target_app_code?.trim() || undefined,
        caller_subject: values.caller_subject?.trim() || undefined,
      }))
      .catch(() => undefined);
  });
  const [editor, setEditor] = useState<{ row?: SubprocessGrant }>();
  const [saving, setSaving] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<SubprocessGrant>();
  const [revoking, setRevoking] = useState(false);

  const openEditor = (row?: SubprocessGrant) => {
    editorForm.resetFields();
    editorForm.setFieldsValue(row ? {
      caller_subject: row.caller_subject,
      source_app_code: row.source_app_code,
      source_process_key: row.source_process_key,
      target_app_code: row.target_app_code,
      target_process_key: row.target_process_key,
      reason: row.reason,
      expires_at: row.expires_ms !== undefined && row.expires_ms !== null ? dayjs(row.expires_ms) : null,
    } : {
      caller_subject: list.filters.caller_subject,
      source_app_code: list.filters.source_app_code,
      source_process_key: '',
      target_app_code: list.filters.target_app_code,
      target_process_key: '',
      reason: '',
      expires_at: null,
    });
    setEditor({ row });
  };

  const save = async () => {
    let values: SubprocessEditorValues;
    try {
      values = await editorForm.validateFields();
    } catch {
      return;
    }
    const sameAppError = crossAppError(values.source_app_code, values.target_app_code);
    if (sameAppError) {
      editorForm.setFields([{ name: 'target_app_code', errors: [sameAppError] }]);
      return;
    }
    setSaving(true);
    try {
      await authzApi.saveSubprocess({
        caller_subject: values.caller_subject.trim(),
        source_app_code: values.source_app_code.trim(),
        source_process_key: values.source_process_key.trim(),
        target_app_code: values.target_app_code.trim(),
        target_process_key: values.target_process_key.trim(),
        reason: values.reason.trim(),
        expires_ms: values.expires_at ? values.expires_at.valueOf() : null,
      });
      message.success(listEditorSuccess(editor?.row));
      setEditor(undefined);
      if (list.offset === 0) await list.load();
      else list.setOffset(0);
    } catch (cause) {
      message.error(errorText(cause));
    } finally {
      setSaving(false);
    }
  };

  const openRevoke = (row: SubprocessGrant) => {
    revokeForm.resetFields();
    setRevokeTarget(row);
  };

  const revoke = async () => {
    if (!revokeTarget) return;
    let reason: string;
    let auditPassword: string;
    try {
      const values = await revokeForm.validateFields();
      reason = values.reason.trim();
      auditPassword = values.auditPassword;
    } catch {
      return;
    }
    setRevoking(true);
    try {
      await verifyAuditPassword(auditPassword);
      await authzApi.revokeSubprocess(revokeTarget.id, reason);
      message.success('跨应用子流程授权已停用');
      setRevokeTarget(undefined);
      await list.load();
    } catch (cause) {
      message.error(errorText(cause));
    } finally {
      setRevoking(false);
    }
  };

  const columns: ColumnsType<SubprocessGrant> = [
    {
      title: '授权 ID', dataIndex: 'id', width: 185, fixed: 'left',
      render: (value: string) => <MonoText value={value} />,
    },
    {
      title: '调用方主体', dataIndex: 'caller_subject', width: 215,
      render: (value: string) => <MonoText value={value} />,
    },
    {
      key: 'sourceProcess', title: '源应用 / 源流程', width: 245,
      render: (_, row) => <Space direction="vertical" size={0}>
        <MonoText value={row.source_app_code} />
        <ProcessKey value={row.source_process_key} />
      </Space>,
    },
    {
      key: 'targetProcess', title: '目标应用 / 目标流程', width: 245,
      render: (_, row) => <Space direction="vertical" size={0}>
        <MonoText value={row.target_app_code} />
        <ProcessKey value={row.target_process_key} />
      </Space>,
    },
    {
      key: 'statusExpiry', title: '状态 / 到期时间', width: 205,
      render: (_, row) => <Space direction="vertical" size={2}>
        <GrantStatus enabled={row.enabled} expiresMs={row.expires_ms} />
        <ExpiryTime value={row.expires_ms} />
      </Space>,
    },
    {
      title: '原因', dataIndex: 'reason', width: 250,
      render: (value: string) => <ReasonText value={value} />,
    },
    {
      key: 'auditMeta', title: '授权人 / 更新时间', width: 195,
      render: (_, row) => <AuditMeta grantedBy={row.granted_by} updateMs={row.update_ms} />,
    },
    {
      title: '操作', key: 'actions', width: 125, fixed: 'right',
      render: (_, row) => <Space size={0}>
        <PermButton
          type="text" size="small" perm={PERM.subprocessGrantSave}
          icon={<EditOutlined />} aria-label="编辑授权" title="编辑授权"
          onClick={() => openEditor(row)}
        />
        <PermButton
          type="text" size="small" danger perm={PERM.subprocessGrantRevoke} disabled={!row.enabled}
          icon={<DeleteOutlined />} aria-label="停用授权" title="停用授权"
          onClick={() => openRevoke(row)}
        />
      </Space>,
    },
  ];

  const tablePrefs = useSmwTablePrefs<SubprocessGrant>(
    'smw.authz.subprocess', columns, inferColumnMeta(columns),
  );

  return <Space direction="vertical" size={14} className="smw-console-stack">
    <Alert
      type="info" showIcon
      message="跨应用子流程默认拒绝；同应用调用无需此白名单"
      description="授权精确限定 caller_subject、源应用/流程与目标应用/流程。process_key 仅支持精确值或单独的 *（表示该应用下全部流程），不做其他通配符匹配。不要填写明文密钥或令牌。"
    />
    <Card className="smw-query-card">
      <Form<SubprocessFilterValues>
        form={filterForm} layout="inline" className="smw-query-form"
        onFinish={() => liveQuery.flush()} onValuesChange={liveQuery.schedule}
      >
        <Form.Item name="source_app_code" label="源 app_code">
          <Input placeholder="精确匹配，可选" allowClear className="smw-id-input" autoComplete="off" />
        </Form.Item>
        <Form.Item name="target_app_code" label="目标 app_code">
          <Input placeholder="精确匹配，可选" allowClear className="smw-id-input" autoComplete="off" />
        </Form.Item>
        <Form.Item
          name="caller_subject" label="caller_subject"
          rules={[{ validator: (_, value?: string) => {
            if (!value?.trim()) return Promise.resolve();
            const error = subjectError(value);
            return error ? Promise.reject(new Error(error)) : Promise.resolve();
          } }]}
        >
          <Input placeholder="完整调用主体，精确匹配" allowClear className="smw-id-input" autoComplete="off" />
        </Form.Item>
        <Form.Item>
          {/* 条件改动即查；重置只看惯用的回转箭头图标 + hint，紧跟条件之后 */}
          <Button
            aria-label="重置关键字与筛选条件"
            title="重置关键字与筛选条件"
            icon={<UndoOutlined />}
            onClick={() => {
              filterForm.resetFields();
              list.search({});
            }}
          />
        </Form.Item>
      </Form>
      <Typography.Text type="secondary" className="smw-console-note">
        三个筛选条件均可选并精确匹配；分页使用服务端 limit / offset。
      </Typography.Text>
    </Card>

    <ErrorAlert error={list.error} onRetry={() => void list.load()} />

    <Card
      className={tablePrefs.tableClassName}
      title="跨应用子流程授权列表"
      extra={<Space wrap>
        <Typography.Text type="secondary">偏移 {list.offset} · 每页 {list.limit} 条</Typography.Text>
        <SmwTableTools
          columns={tablePrefs.toolColumns}
          prefs={tablePrefs.prefs}
          onChange={tablePrefs.changePrefs}
          onDensity={tablePrefs.changeDensity}
          onReset={tablePrefs.resetColumns}
          onRefresh={() => void list.load()}
          refreshing={list.loading}
          fullscreen={tablePrefs.fullscreen}
          onFullscreen={tablePrefs.setFullscreen}
        />
        <PermButton type="primary" icon={<PlusOutlined />} perm={PERM.subprocessGrantSave} onClick={() => openEditor()}>新增授权</PermButton>
      </Space>}
    >
      <Table<SubprocessGrant>
        rowKey="id"
        size={tablePrefs.prefs.density === 'compact' ? 'small' : tablePrefs.prefs.density === 'middle' ? 'middle' : 'large'}
        columns={tablePrefs.visibleColumns}
        dataSource={list.rows}
        loading={list.loading}
        scroll={{ x: 1660 }}
        pagination={false}
        locale={{ emptyText: list.error ? '查询失败，请重试' : '当前条件下暂无跨应用子流程授权' }}
      />
      <ServerPagination
        total={list.pageInfo?.total}
        offset={list.offset}
        limit={list.limit}
        itemCount={list.rows.length}
        loading={list.loading}
        onChange={list.changePage}
      />
    </Card>

    <Modal
      open={editor !== undefined}
      width={780}
      title={editor?.row ? `编辑子流程授权 #${editor.row.id}` : '新增跨应用子流程授权'}
      okText="保存"
      cancelText="取消"
      confirmLoading={saving}
      cancelButtonProps={{ disabled: saving }}
      closable={!saving}
      maskClosable={!saving}
      keyboard={!saving}
      forceRender
      afterClose={() => editorForm.resetFields()}
      onOk={() => void save()}
      onCancel={() => { if (!saving) setEditor(undefined); }}
    >
      <Alert
        type="info" showIcon style={{ marginBottom: 16 }}
        message="同一调用方与源/目标五元组为唯一键；保存相同唯一键会重新启用"
        description="编辑表单不包含 enabled 开关。停用后如需恢复，请在此编辑并保存。源应用与目标应用必须不同；process_key 可填精确值或 *。"
      />
      <Form<SubprocessEditorValues> form={editorForm} layout="vertical" preserve={false}>
        <Form.Item
          name="caller_subject" label="调用方可信主体 caller_subject"
          extra="例如 user:0、role:code、org:id、service:code；必须来自可信认证上下文。"
          rules={[{ validator: (_, value?: string) => {
            const error = subjectError(value);
            return error ? Promise.reject(new Error(error)) : Promise.resolve();
          } }]}
        >
          <Input disabled={!!editor?.row} maxLength={160} autoComplete="off" spellCheck={false} />
        </Form.Item>
        <Space wrap align="start" size={16}>
          <Form.Item
            name="source_app_code" label="源应用 app_code" style={{ width: 220 }}
            rules={[{ validator: (_, value?: string) => {
              const error = appCodeError(value);
              return error ? Promise.reject(new Error(error)) : Promise.resolve();
            } }]}
          >
            <Input disabled={!!editor?.row} maxLength={64} autoComplete="off" />
          </Form.Item>
          <Form.Item
            name="source_process_key" label="源流程 process_key" style={{ width: 300 }}
            rules={[{ validator: (_, value?: string) => {
              const error = processKeyError(value);
              return error ? Promise.reject(new Error(error)) : Promise.resolve();
            } }]}
          >
            <Input disabled={!!editor?.row} maxLength={128} autoComplete="off" spellCheck={false} placeholder="精确 key 或 *" />
          </Form.Item>
        </Space>
        <Space wrap align="start" size={16}>
          <Form.Item
            name="target_app_code" label="目标应用 app_code" style={{ width: 220 }}
            dependencies={['source_app_code']}
            rules={[
              { validator: (_, value?: string) => {
                const error = appCodeError(value);
                return error ? Promise.reject(new Error(error)) : Promise.resolve();
              } },
              ({ getFieldValue }) => ({
                validator: (_, value?: string) => {
                  const error = crossAppError(getFieldValue('source_app_code'), value);
                  return error ? Promise.reject(new Error(error)) : Promise.resolve();
                },
              }),
            ]}
          >
            <Input disabled={!!editor?.row} maxLength={64} autoComplete="off" />
          </Form.Item>
          <Form.Item
            name="target_process_key" label="目标流程 process_key" style={{ width: 300 }}
            rules={[{ validator: (_, value?: string) => {
              const error = processKeyError(value);
              return error ? Promise.reject(new Error(error)) : Promise.resolve();
            } }]}
          >
            <Input disabled={!!editor?.row} maxLength={128} autoComplete="off" spellCheck={false} placeholder="精确 key 或 *" />
          </Form.Item>
        </Space>
        <Form.Item name="expires_at" label="到期时间（本地时区，提交时转换为毫秒时间戳）">
          <DatePicker
            showTime={{ format: 'HH:mm:ss' }}
            format="YYYY-MM-DD HH:mm:ss"
            style={{ width: 280 }}
            placeholder="留空表示不过期"
          />
        </Form.Item>
        <Form.Item
          name="reason" label="授权原因"
          rules={[{ validator: (_, value?: string) => {
            const error = reasonError(value);
            return error ? Promise.reject(new Error(error)) : Promise.resolve();
          } }]}
        >
          <Input.TextArea rows={3} maxLength={500} showCount placeholder="说明跨应用调用依据、申请人或工单；最长 500 字节" />
        </Form.Item>
      </Form>
    </Modal>

    <Modal
      open={!!revokeTarget}
      title="确认停用跨应用子流程授权？"
      okText="确认停用"
      cancelText="取消"
      okButtonProps={{ danger: true }}
      confirmLoading={revoking}
      cancelButtonProps={{ disabled: revoking }}
      closable={!revoking}
      maskClosable={!revoking}
      keyboard={!revoking}
      forceRender
      afterClose={() => revokeForm.resetFields()}
      onOk={() => void revoke()}
      onCancel={() => { if (!revoking) setRevokeTarget(undefined); }}
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        {revokeTarget && <>
          <Alert type="warning" showIcon message="停用后该跨应用调用将回到默认拒绝；同应用子流程不受影响。" />
          <Typography.Text>授权 ID：<MonoText value={revokeTarget.id} /></Typography.Text>
          <Typography.Text>调用方：<MonoText value={revokeTarget.caller_subject} /></Typography.Text>
          <Typography.Text>
            源：<MonoText value={`${revokeTarget.source_app_code}/${revokeTarget.source_process_key}`} />
          </Typography.Text>
          <Typography.Text>
            目标：<MonoText value={`${revokeTarget.target_app_code}/${revokeTarget.target_process_key}`} />
          </Typography.Text>
        </>}
        <Form form={revokeForm} layout="vertical" preserve={false}>
          <Form.Item
            name="reason" label="停用原因"
            rules={[{ validator: (_, value?: string) => {
              const error = reasonError(value);
              return error ? Promise.reject(new Error(error)) : Promise.resolve();
            } }]}
          >
            <Input.TextArea rows={3} maxLength={500} showCount autoFocus placeholder="必填；说明停用依据或安全事件" />
          </Form.Item>
          <Form.Item
            name="auditPassword" label="审核口令"
            rules={[{ required: true, whitespace: true, message: "请输入审核口令" }]}
          >
            <AuditPasswordInput />
          </Form.Item>
        </Form>
      </Space>
    </Modal>
  </Space>;
}

function ProcessKey({ value }: { value: string }) {
  return <Space size={4}>
    <MonoText value={value} />
    {value === '*' && <Tag color="gold" style={{ marginInlineEnd: 0 }}>全部流程</Tag>}
  </Space>;
}

function listEditorSuccess(row?: unknown): string {
  return row ? '授权已保存并重新启用' : '授权已新增并启用';
}

export default function AuthzPage() {
  const { can } = usePermission();
  return <Tabs
    defaultActiveKey={can(PERM.authzAppPage) ? 'app' : 'subprocess'}
    className="smw-inspection-tabs"
    items={[
      { key: 'app', label: '应用域授权', children: <PermRegion perm={PERM.authzAppPage}><AppGrantPanel /></PermRegion> },
      { key: 'subprocess', label: '跨应用子流程授权', children: <PermRegion perm={PERM.authzSubprocessPage}><SubprocessGrantPanel /></PermRegion> },
    ]}
  />;
}
