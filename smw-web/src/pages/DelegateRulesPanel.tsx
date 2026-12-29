import { useCallback, useEffect, useRef, useState } from 'react';
import { SmwApiError } from '../api/client';
import { delegateApi, type DelegateRule } from '../api/delegate';
import { fetchCurrentUser, fetchDirectoryUsers, type AdmDirectoryUser } from '../lib/adm-directory';
import {
  counterpartId, directionLabel, reasonError, scopeText, spanDays, statusOf,
} from '../lib/delegate-view';
import PermButton from '../auth/PermButton';
import { PERM } from '../auth/permissions';
import { SpecTable, specColumnFilterParams, type SpecColumn } from '../components/SpecTable';
import type { ColumnFilterValues } from '../components/crud/column-filter';
import type { PageQuery } from '../lib/api-types';

import { Badge, Button, Hint, Input, Panel, Select, Textarea } from "@/components/ui/primitives";

import { Form } from "@/components/ui/form";

import { Drawer, Modal, useToast } from "@/components/ui/overlay";

import { DateRangePicker } from "@/components/ui/date-range-picker";

import { msToRangeValue, rangeValueToMs } from "@/lib/date-range";
import { formatMs, MonoText } from "./consoleShared";

import { listImportConfig } from "@/lib/list-import";

/** 列表导入：经 adm 代理走 IEH，逐行调用 `POST /smw/delegate/save`。 */
const importConfig = listImportConfig({
  prefix: "/smw/delegate/save",
  title: "委托规则",
  columns: [
    { label: "委托人ID", field: "delegator_id", required: true },
    { label: "受委托人ID", field: "delegatee_id", required: true },
    { label: "应用编码", field: "app_code" },
    { label: "流程编码", field: "process_key" },
    { label: "生效开始时间戳（毫秒）", field: "start_ms", kind: 1, required: true },
    { label: "生效结束时间戳（毫秒）", field: "end_ms", kind: 1, required: true },
    { label: "原因", field: "reason", required: true },
  ],
});

const PAGE_SIZE = 50;

interface CreateValues {
  delegatee_id: string;
  scope_app: string;
  scope_process: string;
  range: { start?: string; end?: string };
  reason: string;
}

/**
 * 我的委托：长期把待办交给另一个人看和办。
 *
 * 规则只改变可见与可办，不搬任务；双方都能停用（我收回、代理人退回），
 * 停用要写原因，历史记录保留可追溯。列表用服务端 `now_ms` 判状态，
 * 不依赖本机时钟。
 */
export default function DelegateRulesPanel({ open, onClose, appCode }: {
  open: boolean;
  onClose: () => void;
  /** 新建时默认带出当前应用域，避免误把全平台待办都委托出去。 */
  appCode: string;
}) {
  const toast = useToast();
  const [rows, setRows] = useState<DelegateRule[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  // 表头列筛选：列定义在组件后半段，这里只存值，参数由 `onColumnFiltersChange` 现算
  const [columnFilters, setColumnFilters] = useState<ColumnFilterValues>({});
  const columnParamsRef = useRef<PageQuery>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [users, setUsers] = useState<AdmDirectoryUser[]>([]);
  const [selfId, setSelfId] = useState<string>();
  const [directoryError, setDirectoryError] = useState<string>();
  const [createOpen, setCreateOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [createForm] = Form.useForm<CreateValues>();
  const [revokeTarget, setRevokeTarget] = useState<DelegateRule>();
  const [revokeReason, setRevokeReason] = useState('');
  const [revoking, setRevoking] = useState(false);

  const load = useCallback(async (targetPage = 1, params: PageQuery = columnParamsRef.current) => {
    setLoading(true);
    setError(undefined);
    try {
      const result = await delegateApi.page({ ...params, _page: targetPage, _size: PAGE_SIZE });
      setRows(result.items ?? []);
      setTotal(result.total ?? 0);
      if (typeof result.now_ms === 'number') setNowMs(result.now_ms);
    } catch (cause) {
      setError(cause instanceof SmwApiError ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void load(page);
    let cancelled = false;
    void (async () => {
      try {
        const [me, list] = await Promise.all([fetchCurrentUser(), fetchDirectoryUsers()]);
        if (cancelled) return;
        setSelfId(me.id);
        setUsers(list);
        setDirectoryError(undefined);
      } catch (cause) {
        if (cancelled) return;
        // 目录拉不到不阻断：手填用户 ID 照样能建规则，只是少了名字提示。
        setDirectoryError(cause instanceof Error ? cause.message : String(cause));
      }
    })();
    return () => { cancelled = true; };
  }, [open, load]);

  const nameOf = (id: string) => users.find((item) => item.id === id)?.name;

  const openCreate = () => {
    createForm.setFieldsValue({
      scope_app: appCode,
      scope_process: '',
      range: {
        start: msToRangeValue(Math.floor(Date.now() / 3_600_000) * 3_600_000, 'datetime'),
        end: msToRangeValue(Date.now() + 7 * 86_400_000, 'datetime'),
      },
      reason: '',
      delegatee_id: '',
    });
    setCreateOpen(true);
  };

  const submitCreate = async () => {
    let values: CreateValues;
    try {
      values = await createForm.validateFields();
    } catch {
      return;
    }
    if (!selfId) {
      toast.error('还没拿到当前账号信息，暂时不能发起委托');
      return;
    }
    const startMs = rangeValueToMs(values.range?.start, 'datetime', 'start');
    const endMs = rangeValueToMs(values.range?.end, 'datetime', 'end');
    if (startMs === undefined || endMs === undefined) {
      toast.error('请选择完整的生效区间');
      return;
    }
    setSaving(true);
    try {
      await delegateApi.save({
        delegator_id: selfId,
        delegatee_id: values.delegatee_id.trim(),
        app_code: values.scope_app?.trim() || null,
        process_key: values.scope_process?.trim() || null,
        start_ms: startMs,
        end_ms: endMs,
        reason: values.reason.trim(),
      });
      toast.success('委托规则已保存');
      setCreateOpen(false);
      createForm.resetFields();
      await load();
    } catch (cause) {
      toast.error(cause instanceof SmwApiError ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const submitRevoke = async () => {
    if (!revokeTarget) return;
    const invalid = reasonError(revokeReason);
    if (invalid) {
      toast.info(invalid);
      return;
    }
    setRevoking(true);
    try {
      await delegateApi.revoke(revokeTarget.id, revokeReason.trim());
      toast.success('委托规则已停用');
      setRevokeTarget(undefined);
      setRevokeReason('');
      await load();
    } catch (cause) {
      toast.error(cause instanceof SmwApiError ? cause.message : String(cause));
    } finally {
      setRevoking(false);
    }
  };

  const columns: SpecColumn<DelegateRule>[] = [
    {
      key: 'mine',
      title: '方向',
      dataIndex: 'mine',
      width: 120,
      render: (_value, row) => <Badge tone="neutral">{directionLabel(row)}</Badge>,
    },
    {
      key: 'counterpart',
      title: '对方',
      width: 200,
      render: (_value, row) => {
        const id = counterpartId(row);
        const name = nameOf(id);
        return name
          ? <div className="flex flex-row gap-2"><span>{name}</span><span className="text-muted">({id})</span></div>
          : <span>{id}</span>;
      },
    },
    {
      key: 'app_code', title: '应用域', dataIndex: 'app_code', width: 140,
      filter: { field: 'app_code', type: 'text', placeholder: '应用域' },
      render: (value: string | null | undefined, row) => (value
        ? <MonoText value={value} />
        : <span className="text-muted">{scopeText(row)}</span>),
    },
    {
      key: 'process_key', title: '流程', dataIndex: 'process_key', width: 150,
      filter: { field: 'process_key', type: 'text', placeholder: '流程标识' },
      render: (value: string | null | undefined) => (value ? value : <span className="text-muted">全部流程</span>),
    },
    {
      key: 'start_ms', title: '生效开始', dataIndex: 'start_ms', width: 175,
      filter: { field: 'start_ms', type: 'datetime', precision: 'datetime' },
      render: (value: number) => formatMs(value),
    },
    {
      key: 'end_ms', title: '生效结束', dataIndex: 'end_ms', width: 200,
      filter: { field: 'end_ms', type: 'datetime', precision: 'datetime' },
      render: (value: number, row) => <div className="flex flex-col gap-1">
        <span>{formatMs(value)}</span>
        <span className="text-muted">共 {spanDays(row)} 天</span>
      </div>,
    },
    {
      key: 'enabled', title: '状态', dataIndex: 'enabled', width: 100,
      // 列名是 `enabled`；「生效中」还含时间判断，这里只筛启用位
      filter: { field: 'enabled', type: 'boolean' },
      render: (_value: boolean, row) => {
        const status = statusOf(row, nowMs);
        return <Badge tone="neutral">{status.text}</Badge>;
      },
    },
    {
      key: 'reason',
      title: '原因',
      dataIndex: 'reason',
      ellipsis: true,
      filter: { field: 'reason', type: 'text', placeholder: '原因' },
      render: (value: string | null | undefined) => value || <span className="text-muted">未填写</span>,
    },
    {
      key: 'actions',
      title: '操作',
      width: 110,
      render: (_value, row) => (
        <PermButton
          size="small"
          danger
          perm={PERM.delegateRevoke}
          disabled={!row.enabled}
          onClick={() => { setRevokeTarget(row); setRevokeReason(''); }}
        >{row.mine === 'delegator' ? '收回' : '退回'}</PermButton>
      ),
    },
  ];

  // 列筛选变化即回第一页重查；参数现算，避免把 columns 放进 effect 依赖
  const onColumnFiltersChange = (next: ColumnFilterValues) => {
    setColumnFilters(next);
    const params = specColumnFilterParams(columns, next);
    columnParamsRef.current = params;
    setPage(1);
    void load(1, params);
  };

  return (
    <Drawer
      width="w-full max-w-[1080px]"
      open={open}
      onClose={onClose}
      title="我的委托"
      description="委托只把待办交给对方看和办，不搬动任务主体；生效期内对方能在自己的待办里看到并办理这些任务，到期自动失效，双方都可以随时停用。"
    >
      <div className="flex flex-col gap-2" style={ { width: '100%' } }>
        <div className="flex flex-row gap-2">
          <Button variant="secondary" onClick={() => void load()} loading={loading}>刷新</Button>
          <PermButton type="primary" perm={PERM.delegateSave} onClick={openCreate}>新建委托</PermButton>
        </div>
        {directoryError && (
          <Hint tone="warn"><p className="font-medium">账户目录暂不可用</p><p className="mt-0.5 text-[11.5px] leading-5">{`${directoryError}。代理人只能手填用户 ID，列表里的对方也只显示 ID。`}</p></Hint>
        )}
        {error && <Hint tone="danger"><p className="font-medium">委托规则加载失败</p><p className="mt-0.5 text-[11.5px] leading-5">{error}</p></Hint>}
        <Panel title={`与我相关的委托（${total}）`}>
          <SpecTable<DelegateRule>
            importConfig={importConfig}
            pageKey="smw-delegate-rules"
            rowKey="id"
            columns={columns}
            columnFilters={columnFilters}
            onColumnFiltersChange={onColumnFiltersChange}
            dataSource={rows}
            loading={loading}
            minWidth={1180}
            pagination={{
              current: page, pageSize: PAGE_SIZE, total,
              onChange: (nextPage: number) => { setPage(nextPage); void load(nextPage); },
            }}
            onReload={() => void load(page)}
            locale={{ emptyText: '还没有委托规则；新建一条后，生效期内对方就能代办你的待办' }}
          />
        </Panel>
      </div>

      <Modal
        open={createOpen}
        title="新建委托"
        onClose={() => { setCreateOpen(false); createForm.resetFields(); }}
        width="max-w-[640px]"
        footer={<>
          <Button variant="secondary" onClick={() => { setCreateOpen(false); createForm.resetFields(); }} disabled={saving}>取消</Button>
          <Button variant="primary" loading={saving} onClick={() => void submitCreate()}>保存</Button>
        </>}
      >
        <Form form={createForm} layout="vertical">
          <Form.Item
            name="delegatee_id"
            label="代理人"
            rules={[{ required: true, message: '请选择或填写代理人' }]}
            extra="只能委托给另一个能登录的账号"
          >
            {users.length > 0 ? (
              <Select placeholder="按登录名搜索">{(users
                  .filter((user) => user.id !== selfId)
                  .map((user) => ({ value: user.id, label: `${user.name}（${user.id}）` }))).map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}</Select>
            ) : (
              <Input placeholder="填写对方的用户 ID（数字）"/>
            )}
          </Form.Item>
          <div className="flex flex-row gap-2" style={ { width: '100%' } }>
            <Form.Item name="scope_app" label="应用域" style={{ width: 220 }} extra="留空表示全部应用">
              <Input placeholder={appCode || '全部应用'}/>
            </Form.Item>
            <Form.Item name="scope_process" label="流程标识" style={{ width: 260 }} extra="留空表示全部流程">
              <Input placeholder="leave_request"/>
            </Form.Item>
          </div>
          <Form.Item
            name="range"
            label="生效区间"
            rules={[{ required: true, message: '请选择生效区间' }]}
          >
            <DateRangePicker precision="datetime" label="生效区间"  />
          </Form.Item>
          <Form.Item
            name="reason"
            label="委托原因"
            rules={[{
              validator: (_rule, value: string) => {
                const invalid = reasonError(value);
                return invalid ? Promise.reject(new Error(invalid)) : Promise.resolve();
              },
            }]}
          >
            <Textarea rows={3} maxLength={200} placeholder="例如：12 月 20 日起外出培训 1 周，期间审批由张三代办"/>
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        open={!!revokeTarget}
        title={revokeTarget?.mine === 'delegator' ? '收回委托' : '退回委托'}
        onClose={() => { setRevokeTarget(undefined); setRevokeReason(''); }}
        width="max-w-[520px]"
        description="停用后立即失效，对方将不再看到这些待办；记录会保留并可追溯。"
        footer={<>
          <Button variant="secondary" onClick={() => { setRevokeTarget(undefined); setRevokeReason(''); }} disabled={revoking}>取消</Button>
          <Button variant="danger" loading={revoking} onClick={() => void submitRevoke()}>确定停用</Button>
        </>}
      >
        <Textarea rows={3} value={revokeReason} onChange={(event) => setRevokeReason(event.target.value)} maxLength={200} placeholder="填写停用原因，例如：培训提前结束"/>
      </Modal>
    </Drawer>
  );
}
