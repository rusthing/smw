/**
 * 审批链的展示模型：把后端读模型整理成时间线条目。
 *
 * 抽成纯函数的原因：这条链的语义（谁是当前节点、哪种结论该红该绿）值得单独
 * 被测，不该埋在 JSX 里靠渲染结果反推。后端只给事实，颜色和「当前」由这里定。
 */
import type { ApprovalChainNode } from '../api/types';

import type { Tone } from '../components/ui/primitives';

/** 复用设计系统 Tone：'danger' 表示驳回，'warn' 表示退回/改派这类干预动作。 */
export type ChainTone = Extract<Tone, 'success' | 'danger' | 'info' | 'warn' | 'neutral'>;

export interface ChainEntry {
  key: string;
  tone: ChainTone;
  /** 环节标题：发起申请 / 主管审批 / 退回 / 已完成 */
  title: string;
  /** 谁是这一步的主体：发起人、办理人、动作发起人 */
  actor?: string;
  atMs: number;
  /** 状态短语：通过 / 驳回 / 待签收 / 进行中 */
  stateText?: string;
  /** 意见或原因，直接展示给业务用户 */
  note?: string;
  /** 该环节提交的表单；只有任务节点并且真的填过才有 */
  form?: unknown;
  /** 是否是这单当前停留的位置（链条最后一个节点） */
  current: boolean;
}

function toneOf(node: ApprovalChainNode): ChainTone {
  switch (node.kind) {
    case 'task':
      if (node.result === 1) return 'success';
      if (node.result === 2) return 'danger';
      return 'info';
    case 'action':
      // 退回、强制退回、改派都属于「需要人注意」的干预动作。
      return node.action === 'REMIND' || node.action === 'CLAIM' ? 'info' : 'warn';
    default:
      return 'neutral';
  }
}

/** 时间正序：发起在最上，当前环节在最下，符合审批单的阅读顺序。 */
export function chainEntries(nodes: ApprovalChainNode[] | undefined): ChainEntry[] {
  if (!nodes?.length) return [];
  const ordered = [...nodes].sort((left, right) => left.at_ms - right.at_ms);
  return ordered.map((node, index) => {
    const current = index === ordered.length - 1;
    const entry: ChainEntry = {
      key: `${node.kind}-${node.task_id ?? node.at_ms}-${index}`,
      tone: toneOf(node),
      title: node.title,
      atMs: node.at_ms,
      current,
    };
    if (node.kind === 'task') {
      entry.actor = node.actor_id;
      entry.stateText = node.result_text ?? node.status_text;
      entry.note = node.comment ?? undefined;
      if (node.form !== undefined && node.form !== null) entry.form = node.form;
      // 还没办理时展示"在谁手里"，比状态码有用。
      if (!node.actor_id && node.subjects?.length) {
        entry.actor = node.subjects.join('、');
        entry.stateText = node.status_text;
      }
    } else if (node.kind === 'action') {
      entry.actor = node.actor_id;
      entry.note = node.reason ?? undefined;
    } else if (node.kind === 'start') {
      entry.actor = node.actor_id;
    } else {
      entry.stateText = node.title;
    }
    return entry;
  });
}
