import { useCallback, useEffect, useState } from 'react';
import {
  Alert, App, Button, Card, DatePicker, Drawer, Form, Input, Modal,
  Select, Space, Table, Tag, Typography,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import { SmwApiError } from '../api/client';
import { delegateApi, type DelegateRule } from '../api/delegate';
import { fetchCurrentUser, fetchDirectoryUsers, type AdmDirectoryUser } from '../lib/adm-directory';
import {
  counterpartId, directionLabel, reasonError, scopeText, spanDays, statusOf,
} from '../lib/delegate-view';
import { RANGE_PRESETS } from '../lib/rangePresets';
import PermButton from '../auth/PermButton';
import { PERM } from '../auth/permissions';

const PAGE_SIZE = 50;

interface CreateValues {
  delegatee_id: string;
  scope_app: string;
  scope_process: string;
  range: [dayjs.Dayjs, dayjs.Dayjs];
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
  const { message } = App.useApp();
  const [rows, setRows] = useState<DelegateRule[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [total, setTotal] = useState(0);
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

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const page = await delegateApi.page({ limit: PAGE_SIZE });
      setRows(page.items ?? []);
      setTotal(page.total ?? 0);
      if (typeof page.now_ms === 'number') setNowMs(page.now_ms);
    } catch (cause) {
      setError(cause instanceof SmwApiError ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void load();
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

  const submitCreate = async () => {
    const values = await createForm.validateFields();
    if (!selfId) {
      message.error('还没拿到当前账号信息，暂时不能发起委托');
      return;
    }
    const [start, end] = values.range;
    setSaving(true);
    try {
      await delegateApi.save({
        delegator_id: selfId,
        delegatee_id: values.delegatee_id.trim(),
        app_code: values.scope_app?.trim() || null,
        process_key: values.scope_process?.trim() || null,
        start_ms: start.valueOf(),
        end_ms: end.valueOf(),
        reason: values.reason.trim(),
      });
      message.success('委托规则已保存');
      setCreateOpen(false);
      createForm.resetFields();
      await load();
    } catch (cause) {
      message.error(cause instanceof SmwApiError ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const submitRevoke = async () => {
    if (!revokeTarget) return;
    const invalid = reasonError(revokeReason);
    if (invalid) {
      message.warning(invalid);
      return;
    }
    setRevoking(true);
    try {
      await delegateApi.revoke(revokeTarget.id, revokeReason.trim());
      message.success('委托规则已停用');
      setRevokeTarget(undefined);
      setRevokeReason('');
      await load();
    } catch (cause) {
      message.error(cause instanceof SmwApiError ? cause.message : String(cause));
    } finally {
      setRevoking(false);
    }
  };

  const columns: ColumnsType<DelegateRule> = [
    {
      title: '方向',
      dataIndex: 'mine',
      width: 120,
      render: (_value, row) => <Tag color={row.mine === 'delegator' ? 'blue' : 'purple'}>{directionLabel(row)}</Tag>,
    },
    {
      title: '对方',
      key: 'counterpart',
      width: 200,
      render: (_value, row) => {
        const id = counterpartId(row);
        const name = nameOf(id);
        return name
          ? <Space size={4}><span>{name}</span><Typography.Text type="secondary">({id})</Typography.Text></Space>
          : <span>{id}</span>;
      },
    },
    { title: '生效范围', key: 'scope', width: 220, render: (_value, row) => scopeText(row) },
    {
      title: '生效区间',
      key: 'period',
      width: 260,
      render: (_value, row) => (
        <Space direction="vertical" size={0}>
          <span>{dayjs(row.start_ms).format('YYYY-MM-DD HH:mm')} → {dayjs(row.end_ms).format('YYYY-MM-DD HH:mm')}</span>
          <Typography.Text type="secondary">共 {spanDays(row)} 天</Typography.Text>
        </Space>
      ),
    },
    {
      title: '状态',
      key: 'status',
      width: 100,
      render: (_value, row) => {
        const status = statusOf(row, nowMs);
        return <Tag color={status.color}>{status.text}</Tag>;
      },
    },
    {
      title: '原因',
      dataIndex: 'reason',
      ellipsis: true,
      render: (value: string | null | undefined) => value || <Typography.Text type="secondary">未填写</Typography.Text>,
    },
    {
      title: '操作',
      key: 'actions',
      width: 110,
      fixed: 'right',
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

  return (
    <Drawer
      width={1080}
      open={open}
      onClose={onClose}
      title="我的委托"
      extra={(
        <Space>
          <Button onClick={() => void load()} loading={loading}>刷新</Button>
          <PermButton type="primary" perm={PERM.delegateSave} onClick={() => setCreateOpen(true)}>
            新建委托
          </PermButton>
        </Space>
      )}
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Alert
          type="info"
          showIcon
          message="委托只把待办交给对方看和办，不搬动任务主体"
          description="生效期内对方能在自己的待办里看到并办理这些任务；到期自动失效，双方都可以随时停用。"
        />
        {directoryError && (
          <Alert
            type="warning"
            showIcon
            message="账户目录暂不可用"
            description={`${directoryError}。代理人只能手填用户 ID，列表里的对方也只显示 ID。`}
          />
        )}
        {error && <Alert type="error" showIcon message="委托规则加载失败" description={error} />}
        <Card size="small" title={`与我相关的委托（${total}）`}>
          <Table<DelegateRule>
            rowKey="id"
            size="small"
            columns={columns}
            dataSource={rows}
            loading={loading}
            pagination={false}
            scroll={{ x: 1180 }}
            locale={{ emptyText: '还没有委托规则；新建一条后，生效期内对方就能代办你的待办' }}
          />
        </Card>
      </Space>

      <Modal
        open={createOpen}
        title="新建委托"
        okText="保存"
        confirmLoading={saving}
        onOk={() => void submitCreate()}
        onCancel={() => { setCreateOpen(false); createForm.resetFields(); }}
        afterOpenChange={(visible) => {
          if (!visible) return;
          createForm.setFieldsValue({
            scope_app: appCode,
            scope_process: '',
            range: [dayjs().startOf('hour'), dayjs().add(7, 'day').endOf('hour')],
            reason: '',
            delegatee_id: '',
          });
        }}
      >
        <Form form={createForm} layout="vertical">
          <Form.Item
            name="delegatee_id"
            label="代理人"
            rules={[{ required: true, message: '请选择或填写代理人' }]}
            extra="只能委托给另一个能登录的账号"
          >
            {users.length > 0 ? (
              <Select
                showSearch
                placeholder="按登录名搜索"
                optionFilterProp="label"
                options={users
                  .filter((user) => user.id !== selfId)
                  .map((user) => ({ value: user.id, label: `${user.name}（${user.id}）` }))}
              />
            ) : (
              <Input placeholder="填写对方的用户 ID（数字）" />
            )}
          </Form.Item>
          <Space size={12} style={{ width: '100%' }}>
            <Form.Item name="scope_app" label="应用域" style={{ width: 220 }} extra="留空表示全部应用">
              <Input allowClear placeholder={appCode || '全部应用'} />
            </Form.Item>
            <Form.Item name="scope_process" label="流程标识" style={{ width: 260 }} extra="留空表示全部流程">
              <Input allowClear placeholder="leave_request" />
            </Form.Item>
          </Space>
          <Form.Item
            name="range"
            label="生效区间"
            rules={[{ required: true, message: '请选择生效区间' }]}
          >
            <DatePicker.RangePicker showTime presets={RANGE_PRESETS} style={{ width: '100%' }} />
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
            <Input.TextArea rows={3} maxLength={200} showCount placeholder="例如：12 月 20 日起外出培训 1 周，期间审批由张三代办" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        open={!!revokeTarget}
        title={revokeTarget?.mine === 'delegator' ? '收回委托' : '退回委托'}
        okText="确定停用"
        okButtonProps={{ danger: true }}
        confirmLoading={revoking}
        onOk={() => void submitRevoke()}
        onCancel={() => { setRevokeTarget(undefined); setRevokeReason(''); }}
      >
        <Typography.Paragraph type="secondary">
          停用后立即失效，对方将不再看到这些待办；记录会保留并可追溯。
        </Typography.Paragraph>
        <Input.TextArea
          rows={3}
          value={revokeReason}
          onChange={(event) => setRevokeReason(event.target.value)}
          maxLength={200}
          showCount
          placeholder="填写停用原因，例如：培训提前结束"
        />
      </Modal>
    </Drawer>
  );
}
