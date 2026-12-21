import { useCallback, useEffect, useRef, useState } from 'react';
import { auditApi, RETENTION_CLEANUP_ACTION } from '../api/audit';
import type {
  AuditPage as AuditPageResult, AuditRecord, RetentionCleanupDetail,
  RetentionCleanupReport,
} from '../api/audit';
import {
  errorText, formatMs, JsonSnapshot, MonoText, readAppCode, rememberAppCode,
} from './consoleShared';
import { SpecTable, specColumnFilterParams, type SpecColumn } from '../components/SpecTable';
import type { ColumnFilterValues } from '../components/crud/column-filter';
import type { PageQuery } from '../lib/api-types';
import { useLiveQuery } from '../components/query/useLiveQuery';

import { Badge, Button, Hint, Input, Panel } from "@/components/ui/primitives";

import { Description, DescriptionList } from "@/components/ui/description-list";

import { Form } from "@/components/ui/form";

import { Drawer, useToast } from "@/components/ui/overlay";

import { OptionButtons } from "@/components/ui/OptionButtons";

import { DateTimeInput } from "@/components/ui/date-time-input";

const APP_CODE_KEY = 'smw.tasks.appCode';
const PAGE_SIZE = 20;

const CATEGORIES: Record<number, { text: string; color: string }> = {
  1: { text: '流程定义', color: 'blue' },
  2: { text: '实例命令', color: 'cyan' },
  3: { text: '人工任务', color: 'gold' },
  4: { text: '计时器', color: 'purple' },
  5: { text: '作业', color: 'orange' },
  6: { text: '版本迁移', color: 'geekblue' },
  7: { text: '补偿', color: 'magenta' },
  8: { text: '子流程', color: 'blue' },
  9: { text: '保留清理', color: 'default' },
  10: { text: '安全 / 权限', color: 'red' },
};

interface QueryValues {
  app_code: string;
  /** 毫秒时间戳（`DateTimeInput` 的值）；作为 `before_ms` 游标直接下发。 */
  before_ms?: number | null;
}

interface AuditFilters {
  app_code: string;
}

type AuditView = 'all' | 'retention';

function cleanupReport(record: AuditRecord): RetentionCleanupReport | undefined {
  const detail = record.detail as RetentionCleanupDetail | null | undefined;
  return detail?.report;
}

function deletionSummary(report?: RetentionCleanupReport): string {
  if (!report) return '未提供计数';
  return [
    `历史 ${report.transitions ?? 0}`,
    `审计 ${report.audits ?? 0}`,
    `作业 ${report.jobs ?? 0}`,
    `尝试 ${report.attempts ?? 0}`,
    `命令 ${report.commands ?? 0}`,
  ].join(' · ');
}

function categoryTag(category: number) {
  const meta = CATEGORIES[category];
  return <Badge tone="neutral">{meta?.text ?? `分类 ${category}`}</Badge>;
}

export default function AuditPage() {
  const toast = useToast();
  const [form] = Form.useForm<QueryValues>();
  const [initialAppCode] = useState(() => readAppCode(APP_CODE_KEY));
  const [filters, setFilters] = useState<AuditFilters>({ app_code: initialAppCode });
  const [view, setView] = useState<AuditView>('all');
  // 表头列筛选：列定义在组件后半段，这里只存值，参数由 `onColumnFiltersChange` 现算
  const [columnFilters, setColumnFilters] = useState<ColumnFilterValues>({});
  const columnParamsRef = useRef<PageQuery>({});
  const [rows, setRows] = useState<AuditRecord[]>([]);
  const [pageInfo, setPageInfo] = useState<AuditPageResult>();
  const [cursor, setCursor] = useState<{ beforeMs?: number; beforeId?: string }>();
  const [cursorStack, setCursorStack] = useState<({ beforeMs?: number; beforeId?: string } | undefined)[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [selected, setSelected] = useState<AuditRecord>();
  const requestId = useRef(0);

  const loadPage = useCallback(async (
    target: AuditFilters,
    beforeMs?: number,
    targetView: AuditView = view,
    beforeId?: string,
    params: PageQuery = columnParamsRef.current,
  ): Promise<AuditPageResult | undefined> => {
    const currentRequest = ++requestId.current;
    setLoading(true);
    setError(undefined);
    try {
      // 保留清理视图固定分类 9 与 RETENTION_CLEANUP；其余条件全部来自表头列筛选
      const scoped = targetView === 'retention'
        ? { ...params, audit_category: 9, audit_action: RETENTION_CLEANUP_ACTION }
        : params;
      const result = await auditApi.page({
        app_code: target.app_code,
        ...scoped,
        before_ms: beforeMs,
        before_id: beforeId,
        limit: PAGE_SIZE,
      });
      if (currentRequest !== requestId.current) return undefined;
      rememberAppCode(APP_CODE_KEY, target.app_code);
      setRows(result.items);
      setPageInfo(result);
      return result;
    } catch (cause) {
      if (currentRequest === requestId.current) {
        setRows([]);
        setPageInfo(undefined);
        setError(errorText(cause));
      }
      return undefined;
    } finally {
      if (currentRequest === requestId.current) setLoading(false);
    }
  }, [view]);

  useEffect(() => {
    void loadPage({ app_code: initialAppCode });
    // 首次进入查询；后续由筛选和游标操作触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 条件即时生效：值变动 350ms 后自动查询，回车立即查询
  const liveQuery = useLiveQuery(() => void submitQuery());

  const submitQuery = async () => {
    let values: QueryValues;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    const next: AuditFilters = { app_code: values.app_code.trim() };
    const firstCursor = values.before_ms ?? undefined;
    setFilters(next);
    const first = firstCursor === undefined ? undefined : { beforeMs: firstCursor };
    setCursor(first);
    setCursorStack([]);
    await loadPage(next, firstCursor, view);
  };

  const changeView = async (nextView: AuditView) => {
    if (nextView === view) return;
    setView(nextView);
    setSelected(undefined);
    setCursor(undefined);
    setCursorStack([]);
    await loadPage(filters, undefined, nextView);
  };

  const refresh = async () => {
    await loadPage(filters, cursor?.beforeMs, view, cursor?.beforeId);
  };

  const nextPage = async () => {
    if (!pageInfo?.has_more || pageInfo.next_before_ms === undefined || pageInfo.next_before_ms === null) {
      toast.info('后端未提供下一页游标');
      return;
    }
    const nextCursor = { beforeMs: pageInfo.next_before_ms, beforeId: pageInfo.next_before_id ?? undefined };
    const result = await loadPage(filters, nextCursor.beforeMs, view, nextCursor.beforeId);
    if (result) {
      setCursorStack((stack) => [...stack, cursor]);
      setCursor(nextCursor);
    }
  };

  const previousPage = async () => {
    if (!cursorStack.length) return;
    const previousCursor = cursorStack[cursorStack.length - 1];
    const result = await loadPage(filters, previousCursor?.beforeMs, view, previousCursor?.beforeId);
    if (result) {
      setCursorStack((stack) => stack.slice(0, -1));
      setCursor(previousCursor);
    }
  };

  const resetCursor = async () => {
    const firstCursor = (form.getFieldValue('before_ms') as number | null | undefined) ?? undefined;
    const result = await loadPage(filters, firstCursor, view);
    if (result) {
      setCursor(firstCursor === undefined ? undefined : { beforeMs: firstCursor });
      setCursorStack([]);
    }
  };

  const canNext = !!pageInfo?.has_more && pageInfo.next_before_ms !== undefined && pageInfo.next_before_ms !== null;

  const retentionColumns: SpecColumn<AuditRecord>[] = [
    {
      key: 'occurred_ms', title: '发生时间', dataIndex: 'occurred_ms', width: 190, fixed: 'left',
      filter: { field: 'occurred_ms', type: 'datetime', precision: 'datetime' },
      render: (value: number, record) => <div className="flex flex-col gap-2">
        <span>{formatMs(value)}</span>
        <a onClick={() => setSelected(record)} className="smw-id text-accent hover:underline">#{record.id}</a>
      </div>,
    },
    {
      key: 'app_code', title: '应用域', dataIndex: 'app_code', width: 160,
      filter: { field: 'app_code', type: 'text', exact: true, placeholder: '应用域' },
      render: (value?: string | null) => <MonoText value={value || filters.app_code} />,
    },
    {
      title: '删除数量', key: 'deleted', width: 390,
      render: (_, record) => {
        const report = cleanupReport(record);
        return <div className="flex flex-col gap-2">
          <span>{deletionSummary(report)}</span>
          <span className="text-muted">
            跳过引用 {report?.skipped_references ?? 0}
          </span>
        </div>;
      },
    },
    {
      key: 'source', title: '来源', dataIndex: 'source', width: 150,
      filter: { field: 'source', type: 'text', exact: true, placeholder: '来源' },
      render: (value: string) => <Badge tone="neutral">{value || '-'}</Badge>,
    },
    {
      key: 'actor_id', title: '操作人', dataIndex: 'actor_id', width: 120,
      filter: { field: 'actor_id', type: 'id', required: true, placeholder: '操作人 ID' },
      render: (value: string) => <MonoText value={value} />,
    },
    {
      title: '详情', key: 'detail', width: 80, fixed: 'right',
      render: (_, record) => <Button variant="ghost" size="sm" onClick={() => setSelected(record)} className="text-accent">查看</Button>,
    },
  ];

  const columns: SpecColumn<AuditRecord>[] = [
    {
      key: 'occurred_ms', title: '发生时间', dataIndex: 'occurred_ms', width: 178, fixed: 'left',
      filter: { field: 'occurred_ms', type: 'datetime', precision: 'datetime' },
      render: (value: number, record) => <div className="flex flex-col gap-2">
        <span>{formatMs(value)}</span>
        <a onClick={() => setSelected(record)} className="smw-id text-accent hover:underline">#{record.id}</a>
      </div>,
    },
    {
      key: 'category', title: '分类', dataIndex: 'category', width: 110,
      // 列名是 `audit_category`
      filter: {
        field: 'audit_category', type: 'number', required: true,
        options: Object.entries(CATEGORIES).map(([value, meta]) => ({ value, label: meta.text })),
      },
      render: (category: number) => categoryTag(category),
    },
    {
      key: 'action', title: '动作', dataIndex: 'action', width: 190,
      // 列名是 `audit_action`
      filter: { field: 'audit_action', type: 'text', required: true, placeholder: '动作，如 RETRY_JOB' },
      render: (action: string) => <span className="smw-audit-action">{action}</span>,
    },
    {
      key: 'actor_id', title: '操作人 ID', dataIndex: 'actor_id', width: 130,
      filter: { field: 'actor_id', type: 'id', required: true, placeholder: '操作人 ID' },
      render: (value: string) => <MonoText value={value} />,
    },
    {
      key: 'actor_subject', title: '操作人主体', dataIndex: 'actor_subject', width: 150,
      filter: { field: 'actor_subject', type: 'text', placeholder: '主体名' },
      render: (value?: string | null) => (value ? value : <span className="text-muted">未提供主体名</span>),
    },
    {
      key: 'instance_id', title: '实例', dataIndex: 'instance_id', width: 110,
      filter: { field: 'instance_id', type: 'id', placeholder: '实例 ID' },
      render: (value?: string | null) => (value ? <span className="smw-id">实例 {value}</span> : <span className="text-muted">-</span>),
    },
    {
      key: 'task_id', title: '任务', dataIndex: 'task_id', width: 110,
      filter: { field: 'task_id', type: 'id', placeholder: '任务 ID' },
      render: (value?: string | null) => (value ? <span className="smw-id">任务 {value}</span> : <span className="text-muted">-</span>),
    },
    {
      key: 'job_id', title: '作业', dataIndex: 'job_id', width: 110,
      filter: { field: 'job_id', type: 'id', placeholder: '作业 ID' },
      render: (value?: string | null) => (value ? <span className="smw-id">作业 {value}</span> : <span className="text-muted">-</span>),
    },
    {
      title: '来源', dataIndex: 'source', width: 120,
      filter: { field: 'source', type: 'text', required: true, exact: true, placeholder: '来源' },
      render: (value: string) => <Badge tone="neutral">{value || '-'}</Badge>,
    },
    {
      key: 'reason', title: '原因', dataIndex: 'reason', ellipsis: true,
      filter: { field: 'reason', type: 'text', placeholder: '原因' },
      render: (value?: string | null) => value || <span className="text-muted">-</span>,
    },
    {
      key: 'trace_id', title: 'Trace ID', dataIndex: 'trace_id', width: 180, ellipsis: true,
      filter: { field: 'trace_id', type: 'text', exact: true, placeholder: 'Trace ID' },
      render: (value?: string | null) => <MonoText value={value} />,
    },
    {
      title: '详情', key: 'detail', width: 80, fixed: 'right',
      render: (_, record) => <Button variant="ghost" size="sm" onClick={() => setSelected(record)} className="text-accent">查看</Button>,
    },
  ];

  const sourceColumns = view === 'retention' ? retentionColumns : columns;

  // 列筛选变化即回到本次首页重查；参数现算，避免把 columns 放进 effect 依赖
  const onColumnFiltersChange = (next: ColumnFilterValues) => {
    setColumnFilters(next);
    const params = specColumnFilterParams(sourceColumns, next);
    columnParamsRef.current = params;
    setCursor(undefined);
    setCursorStack([]);
    void loadPage(filters, undefined, view, undefined, params);
  };

  return (
    <div className="flex smw-console-stack flex-col gap-2">
      <Panel className="smw-query-card">
        <div className="flex flex-col gap-2" style={ { width: '100%' } }>
          <OptionButtons<AuditView>
            ariaLabel="审计视图"
            value={view}
            onChange={(value) => void changeView(value)}
            options={[
              { value: 'all', label: '全部审计' },
              { value: 'retention', label: '保留清理' },
            ]}
          />
        <Form
          form={form} layout="inline" className="smw-query-form"
          initialValues={{ app_code: initialAppCode }}
          onFinish={liveQuery.flush} onValuesChange={liveQuery.schedule}
        >
          <Form.Item
            name="app_code" label="应用域"
            rules={[{ required: true, whitespace: true, message: '请输入应用域' }]}
          >
            <Input placeholder="demo" maxLength={64}/>
          </Form.Item>
          <Form.Item name="before_ms" label="发生时间早于">
            {/* 单个时刻统一用 DateTimeInput；本地时区 → 毫秒的换算只在 lib/date-range 里。 */}
            <DateTimeInput precision="datetime" placeholder="不设游标" />
          </Form.Item>
        </Form>
        <span className="text-muted smw-console-note">
          {view === 'retention'
            ? '保留清理视图固定分类 9 与 RETENTION_CLEANUP，其余条件用表头列筛选。'
            : '审计仅可追加和读取。分类、动作、操作人、关联资源等条件都在表头列筛选里；「发生时间早于」是翻页游标。'}
        </span>
        </div>
      </Panel>

      {error && <Hint tone="danger"><p className="font-medium">审计查询失败</p><p className="mt-0.5 text-[11.5px] leading-5">{error}</p><Button variant="secondary" size="sm" onClick={() => void refresh()}>重试</Button></Hint>}

      <Panel title={view === 'retention' ? '保留清理结果' : '审计日志'} actions={
          <span className="text-muted">第 {cursorStack.length + 1} 页 · 每页 {PAGE_SIZE} 条</span>
        }>
        <SpecTable<AuditRecord>
          pageKey={view === 'retention' ? 'smw-audit-retention' : 'smw-audit'}
          rowKey="id"
          columns={sourceColumns}
          dataSource={rows}
          columnFilters={columnFilters}
          onColumnFiltersChange={onColumnFiltersChange}
          loading={loading}
          minWidth={view === 'retention' ? 1090 : 1380}
          pagination={false}
          onReload={() => void refresh()}
          locale={{
            emptyText: error
              ? '查询失败，请重试'
              : '当前条件下暂无审计记录',
          }}
        />
        <div className="smw-pagination-bar">
          <div className="flex flex-row flex-wrap gap-2">
            <Button variant="secondary" disabled={!cursorStack.length || loading} onClick={() => void previousPage()}>上一页</Button>
            <Button variant="secondary" disabled={!cursorStack.length || loading} onClick={() => void resetCursor()}>回到本次首页</Button>
            <Button variant="secondary" disabled={!canNext || loading} onClick={() => void nextPage()}>下一页</Button>
            <span className="text-muted">
              {cursor?.beforeMs === undefined ? '首页不设时间游标' : `before_ms = ${cursor.beforeMs}${cursor.beforeId ? ` / before_id = ${cursor.beforeId}` : ''}`}
              {pageInfo?.has_more ? ' · 还有更多' : ' · 已到末页'}
            </span>
          </div>
        </div>
      </Panel>

      <Drawer
        width="w-full max-w-[820px]" open={!!selected} onClose={() => setSelected(undefined)}
        title={selected ? `审计 #${selected.id}` : '审计详情'}
      >
        {selected && <div className="flex flex-col gap-2" style={ { width: '100%' } }>
          <DescriptionList columns={2}>
            <Description label="审计 ID" span={2}><MonoText value={selected.id} /></Description>
            <Description label="分类">{categoryTag(selected.category)}</Description>
            <Description label="动作"><span className="font-medium text-ink">{selected.action}</span></Description>
            <Description label="操作人 ID"><MonoText value={selected.actor_id} /></Description>
            <Description label="操作人主体">{selected.actor_subject || '-'}</Description>
            <Description label="来源">{selected.source || '-'}</Description>
            <Description label="应用域"><MonoText value={selected.app_code || filters.app_code} /></Description>
            <Description label="发生时间">{formatMs(selected.occurred_ms)}</Description>
            <Description label="实例 ID" span={2}><MonoText value={selected.instance_id} /></Description>
            <Description label="任务 ID"><MonoText value={selected.task_id} /></Description>
            <Description label="作业 ID"><MonoText value={selected.job_id} /></Description>
            <Description label="命令记录 ID" span={2}><MonoText value={selected.command_record_id} /></Description>
            <Description label="Trace ID" span={2}><MonoText value={selected.trace_id} /></Description>
            <Description label="原因" span={2}>
              <p className="smw-error-detail">{selected.reason || '-'}</p>
            </Description>
          </DescriptionList>

          <Panel title="变更前快照 before">
            <JsonSnapshot value={selected.before} emptyText="无变更前快照" />
          </Panel>
          <Panel title="变更后快照 after">
            <JsonSnapshot value={selected.after} emptyText="无变更后快照" />
          </Panel>
          <Panel title="附加详情 detail">
            <JsonSnapshot value={selected.detail} emptyText="无附加详情" />
          </Panel>
          <span className="text-muted">
            快照按后端返回的 JSON 结构展示；界面仅按键名遮蔽敏感字段，不解析或解码可能包含密钥的字符串。
          </span>
        </div>}
      </Drawer>
    </div>
  );
}
