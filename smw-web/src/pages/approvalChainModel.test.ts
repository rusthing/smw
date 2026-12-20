import { describe, expect, it } from 'vitest';
import { chainEntries } from './approvalChainModel';
import type { ApprovalChainNode } from '../api/types';

function node(partial: Partial<ApprovalChainNode>): ApprovalChainNode {
  return { kind: 'task', at_ms: 0, title: '', ...partial };
}

describe('chainEntries', () => {
  it('按时间正序排列，并把最后一个节点标成当前', () => {
    const entries = chainEntries([
      node({ kind: 'task', at_ms: 300, title: '主管审批', result: 1, result_text: '通过' }),
      node({ kind: 'start', at_ms: 100, title: '发起申请', actor_id: '2' }),
      node({ kind: 'action', at_ms: 200, title: '催办', action: 'REMIND', actor_id: '2' }),
    ]);
    expect(entries.map((entry) => entry.title)).toEqual(['发起申请', '催办', '主管审批']);
    expect(entries.at(-1)?.current).toBe(true);
    expect(entries.filter((entry) => entry.current)).toHaveLength(1);
  });

  it('结论决定红绿；退回类动作给警告色', () => {
    const entries = chainEntries([
      node({ kind: 'task', at_ms: 1, title: '主管审批', result: 2, result_text: '驳回' }),
      node({ kind: 'action', at_ms: 2, title: '退回', action: 'RETURN' }),
      node({ kind: 'task', at_ms: 3, title: '主管审批', result: 1, result_text: '通过' }),
    ]);
    expect(entries[0].tone).toBe('danger');
    expect(entries[1].tone).toBe('warn');
    expect(entries[2].tone).toBe('success');
  });

  it('未办理的任务用候选主体当"在谁手里"，并带出状态短语', () => {
    const entries = chainEntries([
      node({
        kind: 'task', at_ms: 10, title: '总经理审批', status_text: '待签收',
        subjects: ['role:7'],
      }),
    ]);
    expect(entries[0].actor).toBe('role:7');
    expect(entries[0].stateText).toBe('待签收');
  });

  it('空链条不显示任何条目', () => {
    expect(chainEntries(undefined)).toEqual([]);
    expect(chainEntries([])).toEqual([]);
  });
});
