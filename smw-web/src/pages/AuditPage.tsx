import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, App, Button, Card, DatePicker, Descriptions, Drawer, Form,
  Input, Segmented, Select, Space, Table, Tag, Typography,
} from 'antd';
import { ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import type { Dayjs } from 'dayjs';
import { auditApi, RETENTION_CLEANUP_ACTION } from '../api/audit';
import type {
  AuditPage as AuditPageResult, AuditRecord, RetentionCleanupDetail,
  RetentionCleanupReport,
} from '../api/audit';
import {
  errorText, formatMs, JsonSnapshot, MonoText, readAppCode, rememberAppCode,
} from './consoleShared';
import { inferColumnMeta, useSmwTablePrefs } from '../components/table/useSmwTablePrefs';
import { SmwTableTools } from '../components/table/SmwTableTools';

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
  instance_id?: string;
  task_id?: string;
  job_id?: string;
  category?: number;
  action?: string;
  actor?: string;
  before_ms?: Dayjs;
}

interface AuditFilters {
  app_code: string;
  instance_id?: string;
  task_id?: string;
  job_id?: string;
  category?: number;
  action?: string;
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

function optionalId(value?: string): string | undefined {
  return value?.trim() || undefined;
}

function categoryTag(category: number) {
  const meta = CATEGORIES[category];
  return <Tag color={meta?.color}>{meta?.text ?? `分类 ${category}`}</Tag>;
}

export default function AuditPage() {
  const { message } = App.useApp();
  const [form] = Form.useForm<QueryValues>();
  const [initialAppCode] = useState(() => readAppCode(APP_CODE_KEY));
  const [filters, setFilters] = useState<AuditFilters>({ app_code: initialAppCode });
  const [view, setView] = useState<AuditView>('all');
  const [actorKeyword, setActorKeyword] = useState<string>();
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
  ): Promise<AuditPageResult | undefined> => {
    const currentRequest = ++requestId.current;
    setLoading(true);
    setError(undefined);
    try {
      const retentionView = targetView === 'retention';
      const result = await auditApi.page({
        ...target,
        instance_id: retentionView ? undefined : target.instance_id,
        task_id: retentionView ? undefined : target.task_id,
        job_id: retentionView ? undefined : target.job_id,
        category: retentionView ? 9 : target.category,
        action: retentionView ? RETENTION_CLEANUP_ACTION : target.action,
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

  const submitQuery = async () => {
    let values: QueryValues;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    const next: AuditFilters = {
      app_code: values.app_code.trim(),
      instance_id: optionalId(values.instance_id),
      task_id: optionalId(values.task_id),
      job_id: optionalId(values.job_id),
      category: values.category,
      action: values.action?.trim() || undefined,
    };
    const firstCursor = values.before_ms?.valueOf();
    setFilters(next);
    setActorKeyword(values.actor?.trim() || undefined);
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
      message.warning('后端未提供下一页游标');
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
    const firstCursor = form.getFieldValue('before_ms')?.valueOf() as number | undefined;
    const result = await loadPage(filters, firstCursor, view);
    if (result) {
      setCursor(firstCursor === undefined ? undefined : { beforeMs: firstCursor });
      setCursorStack([]);
    }
  };

  const keyword = actorKeyword?.toLocaleLowerCase();
  const visibleRows = keyword
    ? rows.filter((row) => [row.actor_id, row.actor_subject]
      .some((value) => value?.toLocaleLowerCase().includes(keyword)))
    : rows;
  const canNext = !!pageInfo?.has_more && pageInfo.next_before_ms !== undefined && pageInfo.next_before_ms !== null;

  const retentionColumns: ColumnsType<AuditRecord> = [
    {
      title: '发生时间', dataIndex: 'occurred_ms', width: 190, fixed: 'left',
      render: (value: number, record) => <Space direction="vertical" size={0}>
        <Typography.Text>{formatMs(value)}</Typography.Text>
        <Typography.Link className="smw-id" onClick={() => setSelected(record)}>#{record.id}</Typography.Link>
      </Space>,
    },
    {
      title: '应用域', dataIndex: 'app_code', width: 160,
      render: (value?: string | null) => <MonoText value={value || filters.app_code} />,
    },
    {
      title: '删除数量', key: 'deleted', width: 390,
      render: (_, record) => {
        const report = cleanupReport(record);
        return <Space direction="vertical" size={2}>
          <Typography.Text>{deletionSummary(report)}</Typography.Text>
          <Typography.Text type="secondary">
            跳过引用 {report?.skipped_references ?? 0}
          </Typography.Text>
        </Space>;
      },
    },
    {
      title: '来源', dataIndex: 'source', width: 150,
      render: (value: string) => <Tag>{value || '-'}</Tag>,
    },
    {
      title: '操作人', dataIndex: 'actor_id', width: 120,
      render: (value: string) => <MonoText value={value} />,
    },
    {
      title: '详情', key: 'detail', width: 80, fixed: 'right',
      render: (_, record) => <Button type="link" size="small" onClick={() => setSelected(record)}>查看</Button>,
    },
  ];

  const columns: ColumnsType<AuditRecord> = [
    {
      title: '发生时间', dataIndex: 'occurred_ms', width: 178, fixed: 'left',
      render: (value: number, record) => <Space direction="vertical" size={0}>
        <Typography.Text>{formatMs(value)}</Typography.Text>
        <Typography.Link className="smw-id" onClick={() => setSelected(record)}>#{record.id}</Typography.Link>
      </Space>,
    },
    {
      key: 'categoryAction', title: '分类 / 动作', width: 190,
      render: (_, record) => <Space direction="vertical" size={2}>
        {categoryTag(record.category)}
        <Typography.Text className="smw-audit-action">{record.action}</Typography.Text>
      </Space>,
    },
    {
      key: 'actor', title: '操作人', width: 175,
      render: (_, record) => <Space direction="vertical" size={0}>
        <MonoText value={record.actor_id} />
        <Typography.Text type="secondary">{record.actor_subject || '未提供主体名'}</Typography.Text>
      </Space>,
    },
    {
      key: 'resource', title: '关联资源', width: 210,
      render: (_, record) => <Space direction="vertical" size={0}>
        {record.instance_id && <Typography.Text className="smw-id">实例 {record.instance_id}</Typography.Text>}
        {record.task_id && <Typography.Text type="secondary" className="smw-id">任务 {record.task_id}</Typography.Text>}
        {record.job_id && <Typography.Text type="secondary" className="smw-id">作业 {record.job_id}</Typography.Text>}
        {!record.instance_id && !record.task_id && !record.job_id && <Typography.Text type="secondary">-</Typography.Text>}
      </Space>,
    },
    { title: '来源', dataIndex: 'source', width: 120, render: (value: string) => <Tag>{value || '-'}</Tag> },
    {
      title: '原因', dataIndex: 'reason', ellipsis: true,
      render: (value?: string | null) => value || <Typography.Text type="secondary">-</Typography.Text>,
    },
    {
      title: 'Trace ID', dataIndex: 'trace_id', width: 180, ellipsis: true,
      render: (value?: string | null) => <MonoText value={value} />,
    },
    {
      title: '详情', key: 'detail', width: 80, fixed: 'right',
      render: (_, record) => <Button type="link" size="small" onClick={() => setSelected(record)}>查看</Button>,
    },
  ];

  const sourceColumns = view === 'retention' ? retentionColumns : columns;
  const tablePrefs = useSmwTablePrefs<AuditRecord>(
    view === 'retention' ? 'smw.audit.retention' : 'smw.audit',
    sourceColumns, inferColumnMeta(sourceColumns),
  );

  return (
    <Space direction="vertical" size={14} className="smw-console-stack">
      <Card className="smw-query-card">
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Segmented<AuditView>
            value={view}
            onChange={(value) => void changeView(value)}
            options={[
              { value: 'all', label: '全部审计' },
              { value: 'retention', label: '保留清理' },
            ]}
          />
        <Form<QueryValues>
          form={form} layout="inline" className="smw-query-form"
          initialValues={{ app_code: initialAppCode }}
          onFinish={() => void submitQuery()}
        >
          <Form.Item
            name="app_code" label="应用域"
            rules={[{ required: true, whitespace: true, message: '请输入应用域' }]}
          >
            <Input placeholder="demo" maxLength={64} allowClear />
          </Form.Item>
          <Form.Item
            name="instance_id" label="实例 ID"
            rules={[{ pattern: /^\d+$/, message: '必须为纯数字字符串' }]}
          >
            <Input placeholder="精确匹配" allowClear className="smw-id-input" />
          </Form.Item>
          <Form.Item
            name="task_id" label="任务 ID"
            rules={[{ pattern: /^\d+$/, message: '必须为纯数字字符串' }]}
          >
            <Input placeholder="可选" allowClear className="smw-id-input" />
          </Form.Item>
          <Form.Item
            name="job_id" label="作业 ID"
            rules={[{ pattern: /^\d+$/, message: '必须为纯数字字符串' }]}
          >
            <Input placeholder="可选" allowClear className="smw-id-input" />
          </Form.Item>
          <Form.Item name="category" label="分类">
            <Select
              allowClear placeholder="全部分类" className="smw-category-select"
              options={Object.entries(CATEGORIES).map(([value, meta]) => ({
                value: Number(value), label: meta.text,
              }))}
            />
          </Form.Item>
          <Form.Item name="action" label="动作">
            <Input placeholder="精确匹配，如 RETRY_JOB" allowClear className="smw-action-input" />
          </Form.Item>
          <Form.Item
            name="actor" label="操作人"
            tooltip="当前后端不支持 actor 服务端查询；这里仅过滤当前已加载页，不会作为无效参数发送。"
          >
            <Input placeholder="仅过滤当前页 ID / 主体" allowClear className="smw-actor-input" />
          </Form.Item>
          <Form.Item name="before_ms" label="发生时间早于">
            <DatePicker showTime placeholder="作为首页时间游标" className="smw-time-input" />
          </Form.Item>
          <Form.Item>
            <Space wrap>
              <Button type="primary" htmlType="submit" icon={<SearchOutlined />} loading={loading}>查询</Button>
              <Button icon={<ReloadOutlined />} disabled={loading} onClick={() => void refresh()}>刷新</Button>
            </Space>
          </Form.Item>
        </Form>
        <Typography.Text type="secondary" className="smw-console-note">
          {view === 'retention'
            ? '保留清理视图固定筛选分类 9 与 RETENTION_CLEANUP；实例 / 任务 / 作业条件不适用，但表单中的原值会保留。'
            : '审计仅可追加和读取。服务端支持实例 / 任务 / 作业、分类、动作与 before_ms 游标；操作人筛选仅限当前页。'}
        </Typography.Text>
        </Space>
      </Card>

      {error && <Alert
        type="error" showIcon message="审计查询失败" description={error}
        action={<Button size="small" onClick={() => void refresh()}>重试</Button>}
      />}
      {actorKeyword && <Alert
        type="info" showIcon
        message={`正在当前页按操作人“${actorKeyword}”过滤`}
        description={`当前后端没有 actor 查询参数；翻页后需重新核对，分页仍以服务端审计游标为准。本页匹配 ${visibleRows.length} / ${rows.length} 条。`}
      />}

      <Card
        className={tablePrefs.tableClassName}
        title={view === 'retention' ? '保留清理结果' : '审计日志'}
        extra={<Space wrap>
          <Typography.Text type="secondary">第 {cursorStack.length + 1} 页 · 每页 {PAGE_SIZE} 条</Typography.Text>
          <SmwTableTools
            columns={tablePrefs.toolColumns}
            prefs={tablePrefs.prefs}
            onChange={tablePrefs.changePrefs}
            onDensity={tablePrefs.changeDensity}
            onReset={tablePrefs.resetColumns}
            onRefresh={() => void refresh()}
            refreshing={loading}
            fullscreen={tablePrefs.fullscreen}
            onFullscreen={tablePrefs.setFullscreen}
          />
        </Space>}
      >
        <Table<AuditRecord>
          rowKey="id" columns={tablePrefs.visibleColumns}
          size={tablePrefs.prefs.density === 'compact' ? 'small' : tablePrefs.prefs.density === 'middle' ? 'middle' : 'large'}
          dataSource={visibleRows} loading={loading}
          scroll={{ x: view === 'retention' ? 1090 : 1380 }} pagination={false}
          locale={{
            emptyText: error
              ? '查询失败，请重试'
              : actorKeyword ? '当前页没有匹配该操作人的记录' : '当前条件下暂无审计记录',
          }}
        />
        <div className="smw-pagination-bar">
          <Space wrap>
            <Button disabled={!cursorStack.length || loading} onClick={() => void previousPage()}>上一页</Button>
            <Button disabled={!cursorStack.length || loading} onClick={() => void resetCursor()}>回到本次首页</Button>
            <Button disabled={!canNext || loading} onClick={() => void nextPage()}>下一页</Button>
            <Typography.Text type="secondary">
              {cursor?.beforeMs === undefined ? '首页不设时间游标' : `before_ms = ${cursor.beforeMs}${cursor.beforeId ? ` / before_id = ${cursor.beforeId}` : ''}`}
              {pageInfo?.has_more ? ' · 还有更多' : ' · 已到末页'}
            </Typography.Text>
          </Space>
        </div>
      </Card>

      <Drawer
        width={820} open={!!selected} onClose={() => setSelected(undefined)}
        title={selected ? `审计 #${selected.id}` : '审计详情'}
      >
        {selected && <Space direction="vertical" size={14} style={{ width: '100%' }}>
          <Descriptions column={2} size="small" bordered>
            <Descriptions.Item label="审计 ID" span={2}><MonoText value={selected.id} /></Descriptions.Item>
            <Descriptions.Item label="分类">{categoryTag(selected.category)}</Descriptions.Item>
            <Descriptions.Item label="动作"><Typography.Text strong>{selected.action}</Typography.Text></Descriptions.Item>
            <Descriptions.Item label="操作人 ID"><MonoText value={selected.actor_id} /></Descriptions.Item>
            <Descriptions.Item label="操作人主体">{selected.actor_subject || '-'}</Descriptions.Item>
            <Descriptions.Item label="来源">{selected.source || '-'}</Descriptions.Item>
            <Descriptions.Item label="应用域"><MonoText value={selected.app_code || filters.app_code} /></Descriptions.Item>
            <Descriptions.Item label="发生时间">{formatMs(selected.occurred_ms)}</Descriptions.Item>
            <Descriptions.Item label="实例 ID" span={2}><MonoText value={selected.instance_id} /></Descriptions.Item>
            <Descriptions.Item label="任务 ID"><MonoText value={selected.task_id} /></Descriptions.Item>
            <Descriptions.Item label="作业 ID"><MonoText value={selected.job_id} /></Descriptions.Item>
            <Descriptions.Item label="命令记录 ID" span={2}><MonoText value={selected.command_record_id} /></Descriptions.Item>
            <Descriptions.Item label="Trace ID" span={2}><MonoText value={selected.trace_id} /></Descriptions.Item>
            <Descriptions.Item label="原因" span={2}>
              <Typography.Paragraph className="smw-error-detail">{selected.reason || '-'}</Typography.Paragraph>
            </Descriptions.Item>
          </Descriptions>

          <Card size="small" title="变更前快照 before">
            <JsonSnapshot value={selected.before} emptyText="无变更前快照" />
          </Card>
          <Card size="small" title="变更后快照 after">
            <JsonSnapshot value={selected.after} emptyText="无变更后快照" />
          </Card>
          <Card size="small" title="附加详情 detail">
            <JsonSnapshot value={selected.detail} emptyText="无附加详情" />
          </Card>
          <Typography.Text type="secondary">
            快照按后端返回的 JSON 结构展示；界面仅按键名遮蔽敏感字段，不解析或解码可能包含密钥的字符串。
          </Typography.Text>
        </Space>}
      </Drawer>
    </Space>
  );
}
