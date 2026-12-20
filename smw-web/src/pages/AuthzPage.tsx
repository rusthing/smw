import { useCallback, useEffect, useRef, useState } from 'react';
import { Pencil, Plus, Trash2, Undo2 } from 'lucide-react';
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
import { useLiveQuery } from '../components/query/useLiveQuery';

import { SpecTable, type SpecColumn } from '../components/SpecTable';
import { Badge, Button, Hint, Input, Panel, Select, Textarea } from "@/components/ui/primitives";
import { Form, useForm } from "@/components/ui/form";
import { Modal, useToast } from "@/components/ui/overlay";
import { SegmentTabs } from "@/components/ui/tabs";
import { DateTimeInput } from "@/components/ui/date-time-input";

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
    return <div className="flex flex-col gap-2">
      <Badge tone="neutral">已停用</Badge>
      <span className="text-muted smw-compact-time">编辑并保存可重新启用</span>
    </div>;
  }
  return <div className="flex flex-col gap-2">
    {expired ? <Badge tone="warn">已过期</Badge> : <Badge tone="success">启用</Badge>}
    {expired && <span className="text-muted smw-compact-time">记录仍为启用，到期后不生效</span>}
  </div>;
}

function ExpiryTime({ value }: { value?: number | null }) {
  return <span className="smw-compact-time">
    {value === undefined || value === null ? '不过期' : formatMs(value)}
  </span>;
}

function ReasonText({ value }: { value: string }) {
  return <span className="smw-break-all" style={ { whiteSpace: 'pre-wrap' } }>
    {value || '-'}
  </span>;
}

function AuditMeta({ grantedBy, updateMs }: { grantedBy: string; updateMs: number }) {
  return <div className="flex flex-col gap-2">
    <span className="text-muted smw-compact-time">
      更新 {formatMs(updateMs)}
    </span>
    <div className="flex flex-row gap-2">
      <span className="text-muted smw-compact-time">授权人</span>
      <MonoText value={grantedBy} />
    </div>
  </div>;
}

function ErrorAlert({ error, onRetry }: { error?: string; onRetry: () => void }) {
  if (!error) return null;
  return <Hint tone="danger"><p className="font-medium">授权查询失败</p><p className="mt-0.5 text-[11.5px] leading-5">{error}</p><Button size="sm" onClick={onRetry}>重试</Button></Hint>;
}

/**
 * 服务端分页：有 total 时交给 SpecTable 的分页条；后端不返回 total 时只能用
 * 偏移量翻页（`nextOffsetCanLoadMore` 判断还有没有下一页）。
 */
function OffsetPager({ offset, limit, itemCount, canMore, loading, onChange }: {
  offset: number;
  limit: number;
  itemCount: number;
  canMore: boolean;
  loading: boolean;
  onChange: (offset: number, limit: number) => void;
}) {
  return <div className="smw-pagination-bar">
    <div className="flex flex-row flex-wrap items-center gap-2">
      <span className="text-muted">
        偏移 {offset} · 本页 {itemCount} 条 · 后端未返回 total，不显示总数
      </span>
      <Select
        aria-label="每页条数"
        value={String(limit)}
        disabled={loading}
        className="w-[120px]"
        onChange={(event) => onChange(0, Number(event.target.value))}
      >
        {PAGE_SIZE_OPTIONS.map((value) => <option key={value} value={String(value)}>{value} 条/页</option>)}
      </Select>
      <Button variant="secondary" disabled={loading || offset === 0} onClick={() => onChange(Math.max(0, offset - limit), limit)}>
        上一页
      </Button>
      <Button variant="secondary" disabled={loading || !canMore} onClick={() => onChange(offset + limit, limit)}>
        下一页
      </Button>
    </div>
  </div>;
}

interface AppFilterValues {
  app_code?: string;
  subject?: string;
}

interface AppEditorValues {
  app_code: string;
  subject: string;
  grant_kind: string;
  reason: string;
  expires_at?: number | null;
}

function AppGrantPanel() {
  const toast = useToast();
  const [filterForm] = useForm<AppFilterValues>();
  const [editorForm] = useForm<AppEditorValues>();
  const [revokeForm] = useForm<{ reason: string; auditPassword: string }>();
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
      grant_kind: String(row.grant_kind),
      reason: row.reason,
      expires_at: row.expires_ms ?? null,
    } : {
      app_code: list.filters.app_code,
      subject: list.filters.subject,
      grant_kind: '1',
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
        grant_kind: Number(values.grant_kind) as AppGrantKind,
        reason: values.reason.trim(),
        expires_ms: values.expires_at ?? null,
      });
      toast.success(listEditorSuccess(editor?.row));
      setEditor(undefined);
      if (list.offset === 0) await list.load();
      else list.setOffset(0);
    } catch (cause) {
      toast.error(errorText(cause));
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
      toast.success('应用域授权已停用');
      setRevokeTarget(undefined);
      await list.load();
    } catch (cause) {
      toast.error(errorText(cause));
    } finally {
      setRevoking(false);
    }
  };

  const columns: SpecColumn<AppGrant>[] = [
    {
      key: 'id', title: '授权 ID', dataIndex: 'id', width: 185, fixed: 'left',
      render: (value: string) => <MonoText value={value} />,
    },
    {
      key: 'appCode', title: '应用域 app_code', dataIndex: 'app_code', width: 145,
      filter: { type: 'text', exact: true },
      render: (value: string) => <MonoText value={value} />,
    },
    {
      key: 'subject', title: '可信主体 subject', dataIndex: 'subject', width: 225,
      filter: { type: 'text', exact: true },
      render: (value: string) => <MonoText value={value} />,
    },
    {
      key: 'grantKind', title: '类型', dataIndex: 'grant_kind', width: 145,
      filter: { options: [{ value: '1', label: '业务主体' }, { value: '2', label: '服务主体' }] },
      render: (value: AppGrantKind) => value === 2
        ? <Badge tone="violet">服务主体</Badge>
        : value === 1 ? <Badge tone="info">业务主体</Badge> : <Badge tone="neutral">类型 {value}</Badge>,
    },
    {
      key: 'statusExpiry', title: '状态 / 到期时间', width: 205,
      render: (_, row) => <div className="flex flex-col gap-2">
        <GrantStatus enabled={row.enabled} expiresMs={row.expires_ms} />
        <ExpiryTime value={row.expires_ms} />
      </div>,
    },
    {
      key: 'reason', title: '原因', dataIndex: 'reason', width: 260,
      filter: { type: 'text' },
      render: (value: string) => <ReasonText value={value} />,
    },
    {
      key: 'auditMeta', title: '授权人 / 更新时间', width: 195,
      render: (_, row) => <AuditMeta grantedBy={row.granted_by} updateMs={row.update_ms} />,
    },
    {
      key: 'actions', title: '操作', width: 125, fixed: 'right',
      render: (_, row) => <div className="flex flex-row gap-2">
        <PermButton
          type="text" size="sm" perm={PERM.appGrantSave}
          icon={<Pencil className="size-3.5" aria-hidden />} aria-label="编辑授权" title="编辑授权"
          onClick={() => openEditor(row)}
        />
        <PermButton
          type="text" size="sm" danger perm={PERM.appGrantRevoke} disabled={!row.enabled}
          icon={<Trash2 className="size-3.5" aria-hidden />} aria-label="停用授权" title="停用授权"
          onClick={() => openRevoke(row)}
        />
      </div>,
    },
  ];

  return <div className="flex smw-console-stack flex-col gap-2">
    <Hint tone="info"><p className="font-medium">应用授权只决定能否进入 app_code 数据域；功能 URN 仍由网关独立授权</p><p className="mt-0.5 text-[11.5px] leading-5">无记录、已停用或已过期均拒绝。主体示例：user:0、role:code、org:id、service:code，另支持 delegation:id；本页只登记标识，不验证主体可信度。不要在此填写任何明文密钥或令牌。</p></Hint>
    <Panel className="smw-query-card">
      <Form
        form={filterForm} layout="inline" className="smw-query-form"
        onFinish={() => liveQuery.flush()} onValuesChange={liveQuery.schedule}
      >
        <Form.Item name="app_code" label="app_code">
          <Input placeholder="精确匹配，可选" autoComplete="off" className="smw-id-input"/>
        </Form.Item>
        <Form.Item
          name="subject" label="subject"
          rules={[{ validator: (_, value?: string) => {
            if (!value?.trim()) return Promise.resolve();
            const error = subjectError(value);
            return error ? Promise.reject(new Error(error)) : Promise.resolve();
          } }]}
        >
          <Input placeholder="完整主体，精确匹配" autoComplete="off" className="smw-id-input"/>
        </Form.Item>
        <Form.Item>
          {/* 条件改动即查；重置只看惯用的回转箭头图标 + hint，紧跟条件之后 */}
          <Button variant="secondary" aria-label="重置关键字与筛选条件" title="重置关键字与筛选条件" icon={<Undo2 className="size-3.5" aria-hidden />} onClick={() => {
              filterForm.resetFields();
              list.search({});
            }}/>
        </Form.Item>
      </Form>
      <span className="text-muted smw-console-note">
        查询参数均为可选并精确匹配；分页使用服务端 limit / offset。
      </span>
    </Panel>

    <ErrorAlert error={list.error} onRetry={() => void list.load()} />

    <Panel
      title="应用域授权列表"
      actions={<div className="flex flex-row flex-wrap items-center gap-2">
        <span className="text-muted">偏移 {list.offset} · 每页 {list.limit} 条</span>
        <PermButton type="primary" icon={<Plus className="size-3.5" aria-hidden />} perm={PERM.appGrantSave} onClick={() => openEditor()}>新增授权</PermButton>
      </div>}
    >
      <SpecTable<AppGrant>
        pageKey="smw-authz-app"
        rowKey="id"
        columns={columns}
        dataSource={list.rows}
        loading={list.loading}
        minWidth={1480}
        onReload={() => void list.load()}
        locale={{ emptyText: list.error ? '查询失败，请重试' : '当前条件下暂无应用域授权' }}
        pagination={list.pageInfo?.total === undefined ? false : {
          current: Math.floor(list.offset / list.limit) + 1,
          pageSize: list.limit,
          total: list.pageInfo.total,
          showSizeChanger: true,
          showTotal: (total) => `共 ${total} 条`,
          onChange: (page, size) => list.changePage((page - 1) * size, size),
        }}
      />
      {list.pageInfo?.total === undefined && (
        <OffsetPager
          offset={list.offset}
          limit={list.limit}
          itemCount={list.rows.length}
          canMore={nextOffsetCanLoadMore(undefined, list.offset, list.limit, list.rows.length)}
          loading={list.loading}
          onChange={list.changePage}
        />
      )}
    </Panel>

    <Modal
      open={editor !== undefined}
      onClose={() => { if (!saving) setEditor(undefined); }}
      dismissable={!saving}
      width="max-w-[760px]"
      title={editor?.row ? `编辑应用授权 #${editor.row.id}` : '新增应用域授权'}
      footer={<>
        <Button variant="secondary" onClick={() => setEditor(undefined)} disabled={saving}>取消</Button>
        <Button variant="primary" loading={saving} onClick={() => void save()}>保存</Button>
      </>}
    >
      <Hint tone="info" className="mb-4"><p className="font-medium">同一 app_code + subject 为唯一键；保存相同唯一键会重新启用该授权</p><p className="mt-0.5 text-[11.5px] leading-5">编辑表单不包含 enabled 开关。停用后如需恢复，请在此编辑并保存。到期时间留空表示不过期。</p></Hint>
      <Form form={editorForm} layout="vertical">
        <div className="flex flex-row flex-wrap gap-2 items-start">
          <Form.Item
            name="app_code" label="应用域 app_code" style={{ width: 220 }}
            rules={[{ validator: (_, value?: string) => {
              const error = appCodeError(value);
              return error ? Promise.reject(new Error(error)) : Promise.resolve();
            } }]}
          >
            <Input disabled={!!editor?.row} maxLength={64} autoComplete="off"/>
          </Form.Item>
          <Form.Item
            name="subject" label="可信主体 subject" style={{ width: 360 }}
            extra="user:0 / role:code / org:id / service:code；不验证主体声明的真实性。"
            rules={[{ validator: (_, value?: string) => {
              const error = subjectError(value);
              return error ? Promise.reject(new Error(error)) : Promise.resolve();
            } }]}
          >
            <Input disabled={!!editor?.row} maxLength={160} autoComplete="off" spellCheck={false}/>
          </Form.Item>
        </div>
        <Form.Item name="grant_kind" label="授权类型" style={{ maxWidth: 360 }}>
          <Select aria-label="授权类型">
            <option value="1">业务主体（用户 / 角色 / 组织）</option>
            <option value="2">服务调用主体</option>
          </Select>
        </Form.Item>
        <Form.Item name="expires_at" label="到期时间（本地时区，提交时转换为毫秒时间戳）">
          <DateTimeInput placeholder="留空表示不过期"/>
        </Form.Item>
        <Form.Item
          name="reason" label="授权原因"
          rules={[{ validator: (_, value?: string) => {
            const error = reasonError(value);
            return error ? Promise.reject(new Error(error)) : Promise.resolve();
          } }]}
        >
          <Textarea rows={3} maxLength={500} placeholder="说明业务依据、申请人或工单；最长 500 字节"/>
        </Form.Item>
      </Form>
    </Modal>

    <Modal
      open={!!revokeTarget}
      onClose={() => { if (!revoking) setRevokeTarget(undefined); }}
      dismissable={!revoking}
      title="确认停用应用域授权？"
      width="max-w-[560px]"
      footer={<>
        <Button variant="secondary" onClick={() => setRevokeTarget(undefined)} disabled={revoking}>取消</Button>
        <Button variant="danger" loading={revoking} onClick={() => void revoke()}>确认停用</Button>
      </>}
    >
      <div className="flex flex-col gap-2" style={ { width: '100%' } }>
        {revokeTarget && <>
          <Hint tone="warn"><p className="font-medium">停用后该主体将不能进入此应用数据域；已有业务资源与任务不会被删除。</p></Hint>
          <span>授权 ID：<MonoText value={revokeTarget.id} /></span>
          <span>app_code：<MonoText value={revokeTarget.app_code} /></span>
          <span>subject：<MonoText value={revokeTarget.subject} /></span>
        </>}
        <Form form={revokeForm} layout="vertical">
          <Form.Item
            name="reason" label="停用原因"
            rules={[{ validator: (_, value?: string) => {
              const error = reasonError(value);
              return error ? Promise.reject(new Error(error)) : Promise.resolve();
            } }]}
          >
            <Textarea rows={3} maxLength={500} autoFocus placeholder="必填；说明停用依据或安全事件"/>
          </Form.Item>
          <Form.Item
            name="auditPassword" label="审核口令"
            rules={[{ required: true, whitespace: true, message: "请输入审核口令" }]}
          >
            <AuditPasswordInput />
          </Form.Item>
        </Form>
      </div>
    </Modal>
  </div>;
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
  expires_at?: number | null;
}

function SubprocessGrantPanel() {
  const toast = useToast();
  const [filterForm] = useForm<SubprocessFilterValues>();
  const [editorForm] = useForm<SubprocessEditorValues>();
  const [revokeForm] = useForm<{ reason: string; auditPassword: string }>();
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
      expires_at: row.expires_ms ?? null,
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
        expires_ms: values.expires_at ?? null,
      });
      toast.success(listEditorSuccess(editor?.row));
      setEditor(undefined);
      if (list.offset === 0) await list.load();
      else list.setOffset(0);
    } catch (cause) {
      toast.error(errorText(cause));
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
      toast.success('跨应用子流程授权已停用');
      setRevokeTarget(undefined);
      await list.load();
    } catch (cause) {
      toast.error(errorText(cause));
    } finally {
      setRevoking(false);
    }
  };

  const columns: SpecColumn<SubprocessGrant>[] = [
    {
      key: 'id', title: '授权 ID', dataIndex: 'id', width: 185, fixed: 'left',
      render: (value: string) => <MonoText value={value} />,
    },
    {
      key: 'callerSubject', title: '调用方主体', dataIndex: 'caller_subject', width: 215,
      filter: { type: 'text', exact: true },
      render: (value: string) => <MonoText value={value} />,
    },
    {
      key: 'sourceProcess', title: '源应用 / 源流程', width: 245,
      render: (_, row) => <div className="flex flex-col gap-2">
        <MonoText value={row.source_app_code} />
        <ProcessKey value={row.source_process_key} />
      </div>,
    },
    {
      key: 'targetProcess', title: '目标应用 / 目标流程', width: 245,
      render: (_, row) => <div className="flex flex-col gap-2">
        <MonoText value={row.target_app_code} />
        <ProcessKey value={row.target_process_key} />
      </div>,
    },
    {
      key: 'statusExpiry', title: '状态 / 到期时间', width: 205,
      render: (_, row) => <div className="flex flex-col gap-2">
        <GrantStatus enabled={row.enabled} expiresMs={row.expires_ms} />
        <ExpiryTime value={row.expires_ms} />
      </div>,
    },
    {
      key: 'reason', title: '原因', dataIndex: 'reason', width: 250,
      filter: { type: 'text' },
      render: (value: string) => <ReasonText value={value} />,
    },
    {
      key: 'auditMeta', title: '授权人 / 更新时间', width: 195,
      render: (_, row) => <AuditMeta grantedBy={row.granted_by} updateMs={row.update_ms} />,
    },
    {
      key: 'actions', title: '操作', width: 125, fixed: 'right',
      render: (_, row) => <div className="flex flex-row gap-2">
        <PermButton
          type="text" size="sm" perm={PERM.subprocessGrantSave}
          icon={<Pencil className="size-3.5" aria-hidden />} aria-label="编辑授权" title="编辑授权"
          onClick={() => openEditor(row)}
        />
        <PermButton
          type="text" size="sm" danger perm={PERM.subprocessGrantRevoke} disabled={!row.enabled}
          icon={<Trash2 className="size-3.5" aria-hidden />} aria-label="停用授权" title="停用授权"
          onClick={() => openRevoke(row)}
        />
      </div>,
    },
  ];

  return <div className="flex smw-console-stack flex-col gap-2">
    <Hint tone="info"><p className="font-medium">跨应用子流程默认拒绝；同应用调用无需此白名单</p><p className="mt-0.5 text-[11.5px] leading-5">授权精确限定 caller_subject、源应用/流程与目标应用/流程。process_key 仅支持精确值或单独的 *（表示该应用下全部流程），不做其他通配符匹配。不要填写明文密钥或令牌。</p></Hint>
    <Panel className="smw-query-card">
      <Form
        form={filterForm} layout="inline" className="smw-query-form"
        onFinish={() => liveQuery.flush()} onValuesChange={liveQuery.schedule}
      >
        <Form.Item name="source_app_code" label="源 app_code">
          <Input placeholder="精确匹配，可选" autoComplete="off" className="smw-id-input"/>
        </Form.Item>
        <Form.Item name="target_app_code" label="目标 app_code">
          <Input placeholder="精确匹配，可选" autoComplete="off" className="smw-id-input"/>
        </Form.Item>
        <Form.Item
          name="caller_subject" label="caller_subject"
          rules={[{ validator: (_, value?: string) => {
            if (!value?.trim()) return Promise.resolve();
            const error = subjectError(value);
            return error ? Promise.reject(new Error(error)) : Promise.resolve();
          } }]}
        >
          <Input placeholder="完整调用主体，精确匹配" autoComplete="off" className="smw-id-input"/>
        </Form.Item>
        <Form.Item>
          {/* 条件改动即查；重置只看惯用的回转箭头图标 + hint，紧跟条件之后 */}
          <Button variant="secondary" aria-label="重置关键字与筛选条件" title="重置关键字与筛选条件" icon={<Undo2 className="size-3.5" aria-hidden />} onClick={() => {
              filterForm.resetFields();
              list.search({});
            }}/>
        </Form.Item>
      </Form>
      <span className="text-muted smw-console-note">
        三个筛选条件均可选并精确匹配；分页使用服务端 limit / offset。
      </span>
    </Panel>

    <ErrorAlert error={list.error} onRetry={() => void list.load()} />

    <Panel
      title="跨应用子流程授权列表"
      actions={<div className="flex flex-row flex-wrap items-center gap-2">
        <span className="text-muted">偏移 {list.offset} · 每页 {list.limit} 条</span>
        <PermButton type="primary" icon={<Plus className="size-3.5" aria-hidden />} perm={PERM.subprocessGrantSave} onClick={() => openEditor()}>新增授权</PermButton>
      </div>}
    >
      <SpecTable<SubprocessGrant>
        pageKey="smw-authz-subprocess"
        rowKey="id"
        columns={columns}
        dataSource={list.rows}
        loading={list.loading}
        minWidth={1660}
        onReload={() => void list.load()}
        locale={{ emptyText: list.error ? '查询失败，请重试' : '当前条件下暂无跨应用子流程授权' }}
        pagination={list.pageInfo?.total === undefined ? false : {
          current: Math.floor(list.offset / list.limit) + 1,
          pageSize: list.limit,
          total: list.pageInfo.total,
          showSizeChanger: true,
          showTotal: (total) => `共 ${total} 条`,
          onChange: (page, size) => list.changePage((page - 1) * size, size),
        }}
      />
      {list.pageInfo?.total === undefined && (
        <OffsetPager
          offset={list.offset}
          limit={list.limit}
          itemCount={list.rows.length}
          canMore={nextOffsetCanLoadMore(undefined, list.offset, list.limit, list.rows.length)}
          loading={list.loading}
          onChange={list.changePage}
        />
      )}
    </Panel>

    <Modal
      open={editor !== undefined}
      onClose={() => { if (!saving) setEditor(undefined); }}
      dismissable={!saving}
      width="max-w-[820px]"
      title={editor?.row ? `编辑子流程授权 #${editor.row.id}` : '新增跨应用子流程授权'}
      footer={<>
        <Button variant="secondary" onClick={() => setEditor(undefined)} disabled={saving}>取消</Button>
        <Button variant="primary" loading={saving} onClick={() => void save()}>保存</Button>
      </>}
    >
      <Hint tone="info" className="mb-4"><p className="font-medium">同一调用方与源/目标五元组为唯一键；保存相同唯一键会重新启用</p><p className="mt-0.5 text-[11.5px] leading-5">编辑表单不包含 enabled 开关。停用后如需恢复，请在此编辑并保存。源应用与目标应用必须不同；process_key 可填精确值或 *。</p></Hint>
      <Form form={editorForm} layout="vertical">
        <Form.Item
          name="caller_subject" label="调用方可信主体 caller_subject"
          extra="例如 user:0、role:code、org:id、service:code；必须来自可信认证上下文。"
          rules={[{ validator: (_, value?: string) => {
            const error = subjectError(value);
            return error ? Promise.reject(new Error(error)) : Promise.resolve();
          } }]}
        >
          <Input disabled={!!editor?.row} maxLength={160} autoComplete="off" spellCheck={false}/>
        </Form.Item>
        <div className="flex flex-row flex-wrap gap-2 items-start">
          <Form.Item
            name="source_app_code" label="源应用 app_code" style={{ width: 220 }}
            rules={[{ validator: (_, value?: string) => {
              const error = appCodeError(value);
              return error ? Promise.reject(new Error(error)) : Promise.resolve();
            } }]}
          >
            <Input disabled={!!editor?.row} maxLength={64} autoComplete="off"/>
          </Form.Item>
          <Form.Item
            name="source_process_key" label="源流程 process_key" style={{ width: 300 }}
            rules={[{ validator: (_, value?: string) => {
              const error = processKeyError(value);
              return error ? Promise.reject(new Error(error)) : Promise.resolve();
            } }]}
          >
            <Input disabled={!!editor?.row} maxLength={128} autoComplete="off" spellCheck={false} placeholder="精确 key 或 *"/>
          </Form.Item>
        </div>
        <div className="flex flex-row flex-wrap gap-2 items-start">
          <Form.Item
            name="target_app_code" label="目标应用 app_code" style={{ width: 220 }}
            rules={[
              { validator: (_, value?: string) => {
                const error = appCodeError(value);
                return error ? Promise.reject(new Error(error)) : Promise.resolve();
              } },
              (form) => ({
                validator: (_, value?: string) => {
                  const error = crossAppError(form.getFieldValue('source_app_code') as string, value);
                  return error ? Promise.reject(new Error(error)) : Promise.resolve();
                },
              }),
            ]}
          >
            <Input disabled={!!editor?.row} maxLength={64} autoComplete="off"/>
          </Form.Item>
          <Form.Item
            name="target_process_key" label="目标流程 process_key" style={{ width: 300 }}
            rules={[{ validator: (_, value?: string) => {
              const error = processKeyError(value);
              return error ? Promise.reject(new Error(error)) : Promise.resolve();
            } }]}
          >
            <Input disabled={!!editor?.row} maxLength={128} autoComplete="off" spellCheck={false} placeholder="精确 key 或 *"/>
          </Form.Item>
        </div>
        <Form.Item name="expires_at" label="到期时间（本地时区，提交时转换为毫秒时间戳）">
          <DateTimeInput placeholder="留空表示不过期"/>
        </Form.Item>
        <Form.Item
          name="reason" label="授权原因"
          rules={[{ validator: (_, value?: string) => {
            const error = reasonError(value);
            return error ? Promise.reject(new Error(error)) : Promise.resolve();
          } }]}
        >
          <Textarea rows={3} maxLength={500} placeholder="说明跨应用调用依据、申请人或工单；最长 500 字节"/>
        </Form.Item>
      </Form>
    </Modal>

    <Modal
      open={!!revokeTarget}
      onClose={() => { if (!revoking) setRevokeTarget(undefined); }}
      dismissable={!revoking}
      title="确认停用跨应用子流程授权？"
      width="max-w-[560px]"
      footer={<>
        <Button variant="secondary" onClick={() => setRevokeTarget(undefined)} disabled={revoking}>取消</Button>
        <Button variant="danger" loading={revoking} onClick={() => void revoke()}>确认停用</Button>
      </>}
    >
      <div className="flex flex-col gap-2" style={ { width: '100%' } }>
        {revokeTarget && <>
          <Hint tone="warn"><p className="font-medium">停用后该跨应用调用将回到默认拒绝；同应用子流程不受影响。</p></Hint>
          <span>授权 ID：<MonoText value={revokeTarget.id} /></span>
          <span>调用方：<MonoText value={revokeTarget.caller_subject} /></span>
          <span>
            源：<MonoText value={`${revokeTarget.source_app_code}/${revokeTarget.source_process_key}`} />
          </span>
          <span>
            目标：<MonoText value={`${revokeTarget.target_app_code}/${revokeTarget.target_process_key}`} />
          </span>
        </>}
        <Form form={revokeForm} layout="vertical">
          <Form.Item
            name="reason" label="停用原因"
            rules={[{ validator: (_, value?: string) => {
              const error = reasonError(value);
              return error ? Promise.reject(new Error(error)) : Promise.resolve();
            } }]}
          >
            <Textarea rows={3} maxLength={500} autoFocus placeholder="必填；说明停用依据或安全事件"/>
          </Form.Item>
          <Form.Item
            name="auditPassword" label="审核口令"
            rules={[{ required: true, whitespace: true, message: "请输入审核口令" }]}
          >
            <AuditPasswordInput />
          </Form.Item>
        </Form>
      </div>
    </Modal>
  </div>;
}

function ProcessKey({ value }: { value: string }) {
  return <div className="flex flex-row gap-2">
    <MonoText value={value} />
    {value === '*' && <Badge tone="warn" style={ { marginInlineEnd: 0 } }>全部流程</Badge>}
  </div>;
}

function listEditorSuccess(row?: unknown): string {
  return row ? '授权已保存并重新启用' : '授权已新增并启用';
}

export default function AuthzPage() {
  const { can } = usePermission();
  const [tab, setTab] = useState<string>(can(PERM.authzAppPage) ? 'app' : 'subprocess');
  return <div className="flex flex-col gap-3">
    <SegmentTabs
      ariaLabel="授权视图"
      value={tab}
      onChange={setTab}
      tabs={[
        { key: 'app', label: '应用域授权' },
        { key: 'subprocess', label: '跨应用子流程授权' },
      ]}
    />
    <div className={tab === 'app' ? 'block' : 'hidden'}>
      <PermRegion perm={PERM.authzAppPage}><AppGrantPanel /></PermRegion>
    </div>
    <div className={tab === 'subprocess' ? 'block' : 'hidden'}>
      <PermRegion perm={PERM.authzSubprocessPage}><SubprocessGrantPanel /></PermRegion>
    </div>
  </div>;
}
