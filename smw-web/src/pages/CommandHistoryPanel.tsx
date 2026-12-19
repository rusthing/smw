import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, Button, Descriptions, Input, Modal, Select, Space, Table, Tag, Typography,
} from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { useLiveQuery } from '../components/query/useLiveQuery';
import type { ColumnsType } from 'antd/es/table';
import { workflowApi } from '../api/workflow';
import type { CommandRecord } from '../api/types';
import { errorText, formatMs, JsonSnapshot, MonoText } from './consoleShared';

const COMMAND_STATUS: Record<number, { text: string; color: string }> = {
  0: { text: '处理中', color: 'processing' },
  1: { text: '成功', color: 'success' },
  2: { text: '失败', color: 'error' },
  3: { text: '已取消', color: 'default' },
};

const COMMAND_TYPE: Record<number, string> = {
  1: '启动', 2: '事件', 3: '取消', 4: '挂起', 5: '恢复', 6: '终止',
  7: 'Unstick', 8: '迁移', 10: '任务签收', 11: '任务取消签收',
  12: '任务办理', 13: '任务转办', 14: '任务委派', 15: '加签', 16: '减签', 17: '催办',
  26: '子流程结果重投',
};

export interface CommandHistoryPanelProps {
  appCode: string;
  /** 传入时只查询该实例；不传则提供实例 ID 输入，用于运维中心式查询。 */
  instanceId?: string;
  pageSize?: number;
  /** 补偿创建等不改变实例 revision 的审计操作可显式触发刷新。 */
  refreshToken?: number;
}

export default function CommandHistoryPanel({
  appCode, instanceId, pageSize = 10, refreshToken = 0,
}: CommandHistoryPanelProps) {
  const [commandId, setCommandId] = useState('');
  const [status, setStatus] = useState<number>();
  const [rows, setRows] = useState<CommandRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [detail, setDetail] = useState<CommandRecord>();
  const requestId = useRef(0);

  // 条件即时生效：关键字/状态变动 350ms 后自动查询，回车立即查询
  const liveQuery = useLiveQuery(() => void load(1));

  const load = useCallback(async (nextPage = page) => {
    const seq = ++requestId.current;
    setLoading(true);
    setError(undefined);
    try {
      const result = await workflowApi.commands({
        app_code: appCode,
        instance_id: instanceId,
        command_id: commandId.trim() || undefined,
        status,
        limit: pageSize,
        offset: (nextPage - 1) * pageSize,
      });
      if (seq !== requestId.current) return;
      setRows(result.items);
      setTotal(result.total);
      setPage(nextPage);
    } catch (cause) {
      if (seq !== requestId.current) return;
      setRows([]);
      setTotal(0);
      setError(errorText(cause));
    } finally {
      if (seq === requestId.current) setLoading(false);
    }
  }, [appCode, commandId, instanceId, page, pageSize, status]);

  useEffect(() => {
    setPage(1);
    void load(1);
    return () => { requestId.current += 1; };
    // 实例/应用变化或显式审计刷新时重置；commandId/status 通过“查询”按钮提交。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appCode, instanceId, refreshToken]);

  const columns: ColumnsType<CommandRecord> = [
    {
      title: '命令 / 记录 ID', width: 245, fixed: 'left',
      render: (_, row) => <Space direction="vertical" size={0}>
        <MonoText value={row.command_id} />
        <Typography.Text type="secondary" className="smw-compact-time">record=<MonoText value={row.record_id} /></Typography.Text>
      </Space>,
    },
    {
      title: '类型 / 来源', width: 125,
      render: (_, row) => <Space direction="vertical" size={0}>
        <Typography.Text>{COMMAND_TYPE[row.command_type] ?? `类型 ${row.command_type}`}</Typography.Text>
        <Typography.Text type="secondary" className="smw-compact-time">{row.source}</Typography.Text>
      </Space>,
    },
    {
      title: '状态', dataIndex: 'command_status', width: 95,
      render: (value: number) => <Tag color={COMMAND_STATUS[value]?.color}>{COMMAND_STATUS[value]?.text ?? value}</Tag>,
    },
    { title: '操作人', dataIndex: 'operator_id', width: 165, render: (value: string) => <MonoText value={value} /> },
    { title: '创建时间', dataIndex: 'create_ms', width: 170, render: (value: number) => formatMs(value) },
    {
      title: '错误', width: 210, ellipsis: true,
      render: (_, row) => row.error_code || row.error_message
        ? <Typography.Text type="danger" className="smw-break-all">{row.error_code || ''} {row.error_message || ''}</Typography.Text>
        : <Typography.Text type="secondary">-</Typography.Text>,
    },
    {
      title: '关联', width: 180,
      render: (_, row) => <Typography.Text type="secondary" className="smw-compact-time smw-break-all">
        转移 {row.transition_ids?.length ?? 0} · 作业 {row.job_ids?.length ?? 0}
      </Typography.Text>,
    },
    {
      title: '详情', key: 'detail', width: 75, fixed: 'right',
      render: (_, row) => <Button type="link" size="small" onClick={() => setDetail(row)}>查看</Button>,
    },
  ];

  return <Space direction="vertical" size={8} style={{ width: '100%' }}>
    <Space wrap size={8}>
      <Input
        allowClear
        size="small"
        style={{ width: 250 }}
        placeholder="精确 command_id"
        value={commandId}
        onChange={(event) => {
          setCommandId(event.target.value);
          liveQuery.schedule();
        }}
        onPressEnter={() => liveQuery.flush()}
      />
      <Select
        allowClear
        size="small"
        style={{ width: 120 }}
        placeholder="命令状态"
        value={status}
        onChange={(value) => {
          setStatus(value);
          liveQuery.schedule();
        }}
        options={Object.entries(COMMAND_STATUS).map(([value, meta]) => ({ value: Number(value), label: meta.text }))}
      />
      <Button
        size="small" icon={<ReloadOutlined />} loading={loading}
        aria-label="刷新命令记录" title="刷新命令记录"
        onClick={() => void load(page)}
      />
      <Typography.Text type="secondary" className="smw-compact-time">
        actor、请求、结果与错误均经后端脱敏；ID 全部按字符串展示。
      </Typography.Text>
    </Space>
    {error && <Alert type="error" showIcon message="命令记录加载失败" description={error} />}
    <Table<CommandRecord>
      rowKey="record_id"
      size="small"
      columns={columns}
      dataSource={rows}
      loading={loading}
      pagination={{
        position: ['bottomLeft'],
        showTotal: (count: number) => `共 ${count} 条`,
        current: page, pageSize, total, size: 'small', showSizeChanger: false,
        onChange: (next) => void load(next),
      }}
      scroll={{ x: 1265 }}
      locale={{ emptyText: loading ? '正在加载命令…' : '暂无命令记录' }}
    />
    <Modal
      open={!!detail}
      width={900}
      title={detail ? `命令详情 ${detail.command_id}` : '命令详情'}
      footer={<Button onClick={() => setDetail(undefined)}>关闭</Button>}
      onCancel={() => setDetail(undefined)}
      destroyOnHidden
    >
      {detail && <Space direction="vertical" size={10} style={{ width: '100%' }}>
        <Descriptions size="small" column={2} bordered>
          <Descriptions.Item label="记录 ID"><MonoText value={detail.record_id} /></Descriptions.Item>
          <Descriptions.Item label="实例 ID"><MonoText value={detail.instance_id} /></Descriptions.Item>
          <Descriptions.Item label="状态"><Tag>{COMMAND_STATUS[detail.command_status]?.text ?? detail.command_status}</Tag></Descriptions.Item>
          <Descriptions.Item label="类型 / 来源">{COMMAND_TYPE[detail.command_type] ?? detail.command_type} / {detail.source}</Descriptions.Item>
          <Descriptions.Item label="操作人"><MonoText value={detail.operator_id} /></Descriptions.Item>
          <Descriptions.Item label="尝试次数">{detail.attempt_count}</Descriptions.Item>
          <Descriptions.Item label="开始 / 完成">{formatMs(detail.started_ms)} / {formatMs(detail.finished_ms)}</Descriptions.Item>
          <Descriptions.Item label="关联转移 / 作业">
            {(detail.transition_ids ?? []).join(', ') || '-'} / {(detail.job_ids ?? []).join(', ') || '-'}
          </Descriptions.Item>
          {detail.error_code && <Descriptions.Item label="错误码" span={2}><Typography.Text type="danger">{detail.error_code}</Typography.Text></Descriptions.Item>}
          {detail.error_message && <Descriptions.Item label="错误信息" span={2}>{detail.error_message}</Descriptions.Item>}
        </Descriptions>
        <CardJson title="可信 actor" value={detail.actor} />
        <CardJson title="请求（脱敏）" value={detail.request} />
        <CardJson title="结果（脱敏）" value={detail.result} />
      </Space>}
    </Modal>
  </Space>;
}

function CardJson({ title, value }: { title: string; value: unknown }) {
  return <div>
    <Typography.Text strong>{title}</Typography.Text>
    <JsonSnapshot value={value} emptyText="暂无内容" />
  </div>;
}
