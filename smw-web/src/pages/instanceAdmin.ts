import type { InstanceAdminAction } from '../api/types';

export type { InstanceAdminAction } from '../api/types';

export interface InstanceAdminActionMeta {
  label: string;
  title: string;
  okText: string;
  description: string;
  danger: boolean;
  primary: boolean;
}

export const INSTANCE_ADMIN_META: Record<InstanceAdminAction, InstanceAdminActionMeta> = {
  suspend: {
    label: '挂起',
    title: '挂起实例',
    okText: '确认挂起',
    description: '挂起后实例暂停处理新的事件与调度，直到被恢复；请记录本次排障或业务原因。',
    danger: false,
    primary: false,
  },
  resume: {
    label: '恢复',
    title: '恢复实例',
    okText: '确认恢复',
    description: '恢复后实例重新参与事件与调度；请确认导致挂起的问题已经排除。',
    danger: false,
    primary: true,
  },
  cancel: {
    label: '取消',
    title: '取消实例',
    okText: '确认取消',
    description: '取消会结束实例，并清理未完成任务、计时器及关联子流程。该操作不可撤销。',
    danger: true,
    primary: false,
  },
  terminate: {
    label: '终止',
    title: '终止实例',
    okText: '确认终止',
    description: '终止会将实例置为终止状态，并清理未完成任务、计时器及关联子流程。该操作不可撤销。',
    danger: true,
    primary: false,
  },
  unstick: {
    label: '解除卡住',
    title: '解除实例卡住状态',
    okText: '确认解除卡住',
    description: '仅清除卡住标记并恢复为运行中，不会自动重试失败作业或补做未完成动作；请先确认故障已排除。',
    danger: false,
    primary: true,
  },
};

/** 与 smw-runtime admin.rs 的状态准入矩阵保持一致；未知状态不猜测可用动作。 */
export function availableInstanceAdminActions(status: number): InstanceAdminAction[] {
  switch (status) {
    case 1:
      return ['suspend', 'cancel', 'terminate'];
    case 2:
      return ['resume', 'cancel', 'terminate'];
    case 4:
      return ['terminate'];
    case 7:
      return ['unstick', 'cancel', 'terminate'];
    case 3:
    case 5:
    case 6:
      return [];
    default:
      return [];
  }
}

export function createAdminCommandId(): string {
  return globalThis.crypto?.randomUUID?.()
    ?? `admin-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
