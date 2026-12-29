import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { authzApi } from '../api/authz';
import type {
  AppGrant, AppGrantKind, GrantPage, PageQuery, SubprocessGrant,
} from '../api/authz';
import { errorText, formatMs, MonoText } from './consoleShared';
import {
  appCodeError, crossAppError, processKeyError, reasonError, subjectError,
} from './authzModel';
import PermButton from '../auth/PermButton';
import { PermRegion } from '../auth/PagePerm';
import { usePermission } from '../auth/PermissionContext';
import { PERM } from '../auth/permissions';
import { AuditPasswordInput } from '../auth/AuditPasswordInput';
import { verifyAuditPassword } from '../auth/auditPassword';

import { SpecTable, specColumnFilterParams, type SpecColumn } from '../components/SpecTable';
import type { ColumnFilterValues } from '../components/crud/column-filter';
import { Badge, Button, Hint, Input, Panel, Select, Textarea } from "@/components/ui/primitives";
import { Form, useForm } from "@/components/ui/form";
import { Modal, useToast } from "@/components/ui/overlay";
import { SegmentTabs } from "@/components/ui/tabs";
import { DateTimeInput } from "@/components/ui/date-time-input";

import { listImportConfig } from "@/lib/list-import";

/** 列表导入：经 adm 代理走 IEH，逐行调用 `POST /smw/authz/app/save`。 */
const appImportConfig = listImportConfig({
  prefix: "/smw/authz/app/save",
  title: "应用授权",
  columns: [
    { label: "应用编码", field: "app_code", required: true },
    { label: "主体", field: "subject", required: true },
    { label: "授权类型", field: "grant_kind", kind: 1, required: true },
    { label: "原因", field: "reason", required: true },
    { label: "到期时间戳（毫秒）", field: "expires_ms", kind: 1 },
  ],
});

/** 列表导入：经 adm 代理走 IEH，逐行调用 `POST /smw/authz/subprocess/save`。 */
const subprocessImportConfig = listImportConfig({
  prefix: "/smw/authz/subprocess/save",
  title: "子流程授权",
  columns: [
    { label: "调用者主体", field: "caller_subject", required: true },
    { label: "来源应用", field: "source_app_code", required: true },
    { label: "来源流程", field: "source_process_key", required: true },
    { label: "目标应用", field: "target_app_code", required: true },
    { label: "目标流程", field: "target_process_key", required: true },
    { label: "原因", field: "reason", required: true },
    { label: "到期时间戳（毫秒）", field: "expires_ms", kind: 1 },
  ],
});

const PAGE_SIZE = 20;
const PAGE_SIZE_OPTIONS = [10, 20, 50, 100];

interface GrantListState<T> {
  rows: T[];
  pageInfo?: GrantPage<T>;
  loading: boolean;
  error?: string;
  load: () => Promise<void>;
  changePage: (page: number, size: number) => void;
}

/**
 * 授权列表：分页与列筛选都按 `search/page` 口径发（`_page` / `_size` / `字段-op`）。
 *
 * `filters` 由页面用 `specColumnFilterParams` 拼好传进来（放进 state，不要把新对象
 * 每渲染传一次：那会让 effect 认成「条件变了」而反复重查）。条件一变回到第 1 页 ——
 * 停在旧页码上筛出来的「空页」不是筛子的问题。
 */
function useGrantList<T>(
  loader: (query: PageQuery) => Promise<GrantPage<T>>,
  filters: PageQuery,
): GrantListState<T> {
  const [pageNum, setPageNum] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE);
  const [rows, setRows] = useState<T[]>([]);
  const [pageInfo, setPageInfo] = useState<GrantPage<T>>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const requestId = useRef(0);

  useEffect(() => {
    setPageNum(1);
  }, [filters]);

  const params = useMemo(
    () => ({ ...filters, _page: pageNum, _size: pageSize }),
    [filters, pageNum, pageSize],
  );

  const load = useCallback(async () => {
    const currentRequest = ++requestId.current;
    setLoading(true);
    setError(undefined);
    try {
      const result = await loader(params);
      if (currentRequest !== requestId.current) return;
      setRows(result.items ?? []);
      setPageInfo(result);
    } catch (cause) {
      if (currentRequest !== requestId.current) return;
      setRows([]);
      setPageInfo(undefined);
      setError(errorText(cause));
    } finally {
      if (currentRequest === requestId.current) setLoading(false);
    }
  }, [loader, params]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => () => {
    requestId.current += 1;
  }, []);

  const changePage = (page: number, size: number) => {
    setPageSize(size);
    setPageNum(page);
  };

  return { rows, pageInfo, loading, error, load, changePage };
}

/** 列筛选里某个文本框的当前值：新增记录时拿它当默认值，省一次手抄。 */
function filterText(filters: ColumnFilterValues, key: string): string {
  const value = filters[key];
  return value?.kind === 'text' ? value.text.trim() : '';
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
  // 展示顺序与列标题「授权人 / 更新时间」一致：先授权人，再更新时间。
  return <div className="flex flex-col gap-2">
    <div className="flex flex-row gap-2">
      <span className="text-muted smw-compact-time">授权人</span>
      <MonoText value={grantedBy} />
    </div>
    <span className="text-muted smw-compact-time">
      更新 {formatMs(updateMs)}
    </span>
  </div>;
}

function ErrorAlert({ error, onRetry }: { error?: string; onRetry: () => void }) {
  if (!error) return null;
  return <Hint tone="danger"><p className="font-medium">授权查询失败</p><p className="mt-0.5 text-[11.5px] leading-5">{error}</p><Button size="sm" onClick={onRetry}>重试</Button></Hint>;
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
  const [editorForm] = useForm<AppEditorValues>();
  const [revokeForm] = useForm<{ reason: string; auditPassword: string }>();
  // 条件全部走表头列筛选：筛选行里再放一次 app_code / subject 就是同一条件的两种写法
  const [columnFilters, setColumnFilters] = useState<ColumnFilterValues>({});
  const [columnParams, setColumnParams] = useState<PageQuery>({});
  const list = useGrantList<AppGrant>(authzApi.appPage, columnParams);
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
      app_code: filterText(columnFilters, 'appCode'),
      subject: filterText(columnFilters, 'subject'),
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
      await list.load();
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
      filter: {
        fields: [
          { label: '状态', field: 'enabled', type: 'boolean', required: true },
          { label: '到期时间', field: 'expires_ms', type: 'datetime', precision: 'datetime', required: false },
        ],
      },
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
      filter: {
        fields: [
          { label: '授权人', field: 'granted_by', type: 'id', required: true, placeholder: '授权人 ID' },
          { label: '更新时间', field: 'update_ms', type: 'datetime', precision: 'datetime', required: true },
        ],
      },
      render: (_, row) => <AuditMeta grantedBy={row.granted_by} updateMs={row.update_ms} />,
    },
    {
      key: 'actions', title: '操作', fixed: 'right',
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
    <ErrorAlert error={list.error} onRetry={() => void list.load()} />

    <Panel
      title="应用域授权列表"
      actions={<div className="flex flex-row flex-wrap items-center gap-2">
        <PermButton type="primary" icon={<Plus className="size-3.5" aria-hidden />} perm={PERM.appGrantSave} onClick={() => openEditor()}>新增授权</PermButton>
      </div>}
    >
      <SpecTable<AppGrant>
        importConfig={appImportConfig}
        pageKey="smw-authz-app"
        rowKey="id"
        columns={columns}
        dataSource={list.rows}
        loading={list.loading}
        minWidth={1480}
        onReload={() => void list.load()}
        locale={{ emptyText: list.error ? '查询失败，请重试' : '当前条件下暂无应用域授权' }}
        columnFilters={columnFilters}
        onColumnFiltersChange={(next) => {
          setColumnFilters(next);
          setColumnParams(specColumnFilterParams(columns, next));
        }}
        pagination={{
          current: list.pageInfo?.page ?? 1,
          pageSize: list.pageInfo?.size ?? PAGE_SIZE,
          total: list.pageInfo?.total ?? 0,
          showSizeChanger: true,
          pageSizeOptions: PAGE_SIZE_OPTIONS.map(String),
          showTotal: (total) => `共 ${total} 条`,
          onChange: (page, size) => list.changePage(page, size),
        }}
      />
    </Panel>

    <Modal
      open={editor !== undefined}
      onClose={() => { if (!saving) setEditor(undefined); }}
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
  const [editorForm] = useForm<SubprocessEditorValues>();
  const [revokeForm] = useForm<{ reason: string; auditPassword: string }>();
  // 条件全部走表头列筛选（源/目标应用列筛的是各自的 app_code）
  const [columnFilters, setColumnFilters] = useState<ColumnFilterValues>({});
  const [columnParams, setColumnParams] = useState<PageQuery>({});
  const list = useGrantList<SubprocessGrant>(authzApi.subprocessPage, columnParams);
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
      caller_subject: filterText(columnFilters, 'callerSubject'),
      source_app_code: filterText(columnFilters, 'sourceProcess'),
      source_process_key: '',
      target_app_code: filterText(columnFilters, 'targetProcess'),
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
      await list.load();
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
      filter: {
        fields: [
          { label: '源应用', field: 'source_app_code', type: 'text', exact: true, required: true, placeholder: '源 app_code' },
          { label: '源流程', field: 'source_process_key', type: 'text', exact: true, required: true, placeholder: '源 process_key' },
        ],
      },
      render: (_, row) => <div className="flex flex-col gap-2">
        <MonoText value={row.source_app_code} />
        <ProcessKey value={row.source_process_key} />
      </div>,
    },
    {
      key: 'targetProcess', title: '目标应用 / 目标流程', width: 245,
      filter: {
        fields: [
          { label: '目标应用', field: 'target_app_code', type: 'text', exact: true, required: true, placeholder: '目标 app_code' },
          { label: '目标流程', field: 'target_process_key', type: 'text', exact: true, required: true, placeholder: '目标 process_key' },
        ],
      },
      render: (_, row) => <div className="flex flex-col gap-2">
        <MonoText value={row.target_app_code} />
        <ProcessKey value={row.target_process_key} />
      </div>,
    },
    {
      key: 'statusExpiry', title: '状态 / 到期时间', width: 205,
      filter: {
        fields: [
          { label: '状态', field: 'enabled', type: 'boolean', required: true },
          { label: '到期时间', field: 'expires_ms', type: 'datetime', precision: 'datetime', required: false },
        ],
      },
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
      filter: {
        fields: [
          { label: '授权人', field: 'granted_by', type: 'id', required: true, placeholder: '授权人 ID' },
          { label: '更新时间', field: 'update_ms', type: 'datetime', precision: 'datetime', required: true },
        ],
      },
      render: (_, row) => <AuditMeta grantedBy={row.granted_by} updateMs={row.update_ms} />,
    },
    {
      key: 'actions', title: '操作', fixed: 'right',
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
    <ErrorAlert error={list.error} onRetry={() => void list.load()} />

    <Panel
      title="跨应用子流程授权列表"
      actions={<div className="flex flex-row flex-wrap items-center gap-2">
        <PermButton type="primary" icon={<Plus className="size-3.5" aria-hidden />} perm={PERM.subprocessGrantSave} onClick={() => openEditor()}>新增授权</PermButton>
      </div>}
    >
      <SpecTable<SubprocessGrant>
        importConfig={subprocessImportConfig}
        pageKey="smw-authz-subprocess"
        rowKey="id"
        columns={columns}
        dataSource={list.rows}
        loading={list.loading}
        minWidth={1480}
        onReload={() => void list.load()}
        locale={{ emptyText: list.error ? '查询失败，请重试' : '当前条件下暂无子流程授权' }}
        columnFilters={columnFilters}
        onColumnFiltersChange={(next) => {
          setColumnFilters(next);
          setColumnParams(specColumnFilterParams(columns, next));
        }}
        pagination={{
          current: list.pageInfo?.page ?? 1,
          pageSize: list.pageInfo?.size ?? PAGE_SIZE,
          total: list.pageInfo?.total ?? 0,
          showSizeChanger: true,
          pageSizeOptions: PAGE_SIZE_OPTIONS.map(String),
          showTotal: (total) => `共 ${total} 条`,
          onChange: (page, size) => list.changePage(page, size),
        }}
      />
    </Panel>

    <Modal
      open={editor !== undefined}
      onClose={() => { if (!saving) setEditor(undefined); }}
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
