import { useRef, useState } from 'react';
import { Alert, App, Form, Input, Modal, Space, Typography } from 'antd';
import { SafetyCertificateOutlined } from '@ant-design/icons';
import { workflowApi } from '../api/workflow';
import type { InstanceAdminResult } from '../api/types';
import { errorText } from './consoleShared';
import {
  availableInstanceAdminActions, createAdminCommandId, INSTANCE_ADMIN_META,
} from './instanceAdmin';
import type { InstanceAdminAction } from '../api/types';
import PermButton from '../auth/PermButton';
import { PERM } from '../auth/permissions';

const ADMIN_PERM: Record<InstanceAdminAction, string> = {
  suspend: PERM.instanceSuspend, resume: PERM.instanceResume,
  cancel: PERM.instanceCancel, terminate: PERM.instanceTerminate, unstick: PERM.instanceUnstick,
};

interface ReasonValues {
  reason: string;
}

interface AdminTarget {
  action: InstanceAdminAction;
  commandId: string;
  expectedRevision: number;
}

export default function InstanceAdminActions({ instanceId, status, revision, onSuccess }: {
  instanceId: string;
  status: number;
  revision: number;
  onSuccess: (result: InstanceAdminResult) => void | Promise<void>;
}) {
  const { message } = App.useApp();
  const [form] = Form.useForm<ReasonValues>();
  const [target, setTarget] = useState<AdminTarget>();
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);
  const actions = availableInstanceAdminActions(status);

  const open = (action: InstanceAdminAction) => {
    if (inFlight.current) return;
    form.resetFields();
    setTarget({ action, commandId: createAdminCommandId(), expectedRevision: revision });
  };

  const close = () => {
    if (inFlight.current) return;
    setTarget(undefined);
  };

  const submit = async () => {
    if (!target || inFlight.current) return;
    let values: ReasonValues;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    try {
      const result = await workflowApi.adminInstance(instanceId, target.action, {
        command_id: target.commandId,
        reason: values.reason.trim(),
        expected_revision: target.expectedRevision,
      });
      const meta = INSTANCE_ADMIN_META[target.action];
      message.success(result.replayed ? `${meta.label}命令已处理（幂等重放）` : `${meta.label}操作已完成`);
      setTarget(undefined);
      form.resetFields();
      await onSuccess(result);
    } catch (cause) {
      message.error(errorText(cause));
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  const meta = target ? INSTANCE_ADMIN_META[target.action] : undefined;

  return <>
    <Space direction="vertical" size={10} style={{ width: '100%' }}>
      <Space wrap>
        {actions.map((action) => {
          const item = INSTANCE_ADMIN_META[action];
          return <PermButton
            key={action}
            perm={ADMIN_PERM[action]}
            danger={item.danger}
            type={item.primary ? 'primary' : 'default'}
            disabled={submitting}
            onClick={() => open(action)}
          >{item.label}</PermButton>;
        })}
        {!actions.length && <Typography.Text type="secondary">当前状态没有可用的管控动作</Typography.Text>}
      </Space>
      <Typography.Text type="secondary">
        操作按当前实例 revision 做并发校验；原因必填并写入审计。无 URN 权限的入口禁用，网关与服务端仍会独立鉴权。
      </Typography.Text>
    </Space>

    <Modal
      open={!!target}
      title={meta ? `${meta.title}？` : '实例管控'}
      okText={meta?.okText}
      cancelText="取消"
      okButtonProps={{ danger: meta?.danger }}
      confirmLoading={submitting}
      cancelButtonProps={{ disabled: submitting }}
      closable={!submitting}
      maskClosable={!submitting}
      keyboard={!submitting}
      onOk={() => void submit()}
      onCancel={close}
      destroyOnHidden
      width={520}
    >
      {target && meta && <Space direction="vertical" size={12} style={{ width: '100%', paddingTop: 12 }}>
        <Alert
          type={meta.danger ? 'error' : 'warning'}
          showIcon
          icon={<SafetyCertificateOutlined />}
          message={meta.description}
          description={`实例 ID：${instanceId} · 期望 revision：${target.expectedRevision}`}
        />
        <Form form={form} layout="vertical" preserve={false}>
          <Form.Item
            name="reason"
            label="操作原因"
            rules={[
              { required: true, whitespace: true, message: '请填写操作原因' },
              { max: 500, message: '原因不能超过 500 字' },
            ]}
          >
            <Input.TextArea
              rows={4}
              maxLength={500}
              showCount
              autoFocus
              disabled={submitting}
              placeholder="请说明排障结论、业务影响或终止依据；原因将写入审计日志"
            />
          </Form.Item>
        </Form>
        <Typography.Text type="secondary" className="smw-break-all">
          幂等命令 ID：{target.commandId}
        </Typography.Text>
      </Space>}
    </Modal>
  </>;
}
