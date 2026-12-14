import { describe, expect, it } from 'vitest';
import type { InstanceDetail, TransitionRecord } from '../api/types';
import {
  buildReplayFrames, clampFrameIndex, compareRecordId, diffActiveStates,
  findStaticEventExits, nextFrameIndex, previousFrameIndex, selectBoundVersionId,
  sortHistoryAscending, summarizeGuards,
} from './historyReplay';

function record(patch: Partial<TransitionRecord> & {
  id: string;
  revision_before: number;
  revision_after: number;
  before: string[];
  after: string[];
}): TransitionRecord {
  const { before, after, ...rest } = patch;
  return {
    ...rest,
    id: patch.id,
    revision_before: patch.revision_before,
    revision_after: patch.revision_after,
    command_id: patch.command_id ?? `cmd-${patch.id}`,
    before_state: { active: before },
    after_state: { active: after },
    operator_id: patch.operator_id ?? '1001',
    source: patch.source ?? 'test',
    occurred_ms: patch.occurred_ms ?? patch.revision_after * 1000,
    status: patch.status ?? 1,
  };
}

const versionDetail = {
  definition_version_id: '9007199254740993',
  definition_version: 7,
} as Pick<InstanceDetail, 'definition_version_id' | 'definition_version'>;

describe('selectBoundVersionId', () => {
  it('始终选择实例绑定的版本 ID，而不是版本号或最新版本', () => {
    expect(selectBoundVersionId(versionDetail)).toBe('9007199254740993');
  });

  it('缺少版本 ID 时明确失败，禁止回退最新定义', () => {
    expect(() => selectBoundVersionId({ definition_version: 3 })).toThrow(/definition_version_id/);
    expect(() => selectBoundVersionId({ definition_version_id: '  ', definition_version: 3 })).toThrow(/停止运行图加载/);
  });
});

describe('history ordering and big IDs', () => {
  it('按 revision 正序排列，并按字符串比较同毫秒大整数 ID', () => {
    const records = [
      record({ id: '9007199254740993', revision_before: 2, revision_after: 3, before: ['b'], after: ['c'], occurred_ms: 1000 }),
      record({ id: '9007199254740992', revision_before: 1, revision_after: 2, before: ['a'], after: ['b'], occurred_ms: 1000 }),
    ];
    expect(sortHistoryAscending(records).map((item) => item.id)).toEqual([
      '9007199254740992', '9007199254740993',
    ]);
    expect(compareRecordId('10', '9')).toBeGreaterThan(0);
  });

  it('按记录 ID 去重，避免重复分页追加产生重复帧', () => {
    const item = record({ id: '1', revision_before: 0, revision_after: 1, before: ['a'], after: ['b'] });
    expect(sortHistoryAscending([item, { ...item }])).toHaveLength(1);
  });
});

describe('replay frames', () => {
  const records = [
    record({ id: '3', transition_id: 't_c', revision_before: 2, revision_after: 3, before: ['b'], after: ['c'] }),
    record({ id: '1', transition_id: '__start__', revision_before: 0, revision_after: 1, before: [], after: ['a'] }),
    record({ id: '2', transition_id: 't_b', revision_before: 1, revision_after: 2, before: ['a'], after: ['b'] }),
  ];

  it('首帧是第一条记录的 before_state，后续逐帧使用真实 after_state', () => {
    const frames = buildReplayFrames(records);
    expect(frames).toHaveLength(4);
    expect(frames[0]).toMatchObject({ index: 0, activeStates: [], revision: 0 });
    expect(frames[1]).toMatchObject({ activeStates: ['a'], recentTransitionIds: ['__start__'], revision: 1 });
    expect(frames[2]).toMatchObject({ activeStates: ['b'], recentTransitionIds: ['t_b'], revision: 2 });
    expect(frames[3]).toMatchObject({ activeStates: ['c'], recentTransitionIds: ['t_c'], revision: 3 });
  });

  it('空历史不伪造初始状态', () => {
    expect(buildReplayFrames([])).toEqual([]);
  });

  it('前进、后退和任意跳帧都不会越界', () => {
    expect(clampFrameIndex(-10, 4)).toBe(0);
    expect(clampFrameIndex(99, 4)).toBe(3);
    expect(clampFrameIndex(Number.NaN, 4)).toBe(0);
    expect(clampFrameIndex(2, 0)).toBe(0);
    expect(nextFrameIndex(0, 4)).toBe(1);
    expect(nextFrameIndex(3, 4)).toBe(3);
    expect(previousFrameIndex(0, 4)).toBe(0);
    expect(previousFrameIndex(1, 4)).toBe(0);
    expect(nextFrameIndex(0, 0)).toBe(0);
  });

  it('计算进入/退出状态集合，供历史列表核对', () => {
    expect(diffActiveStates(['a', 'parent'], ['b', 'parent'])).toEqual({
      entered: ['b'], exited: ['a'],
    });
  });

  it('guard 摘要只读取已有轨迹并限制条数', () => {
    expect(summarizeGuards([
      { path: 'variables.amount', op: 'gte', matched: true },
      { path: 'variables.level', op: 'eq', matched: false, detail: '类型不匹配' },
    ])).toContain('variables.amount gte 通过');
    expect(summarizeGuards([])).toBe('-');
    expect(summarizeGuards([{ path: 'a', op: 'eq', matched: true }], 0)).toContain('另有 1 项');
  });
});

describe('findStaticEventExits', () => {
  const definition = {
    schema_version: 1,
    app_code: 'demo',
    process_key: 'approval',
    name: 'approval',
    states: [],
    transitions: [
      { id: 'approve_active', source: 'pending', target: 'done', trigger: { kind: 'event', event: 'approve' } },
      { id: 'approve_other', source: 'other', target: 'done', trigger: { kind: 'event', event: 'approve' } },
      { id: 'reject', source: 'pending', target: 'cancelled', trigger: { kind: 'event', event: 'reject' }, guard: { op: 'exists', path: 'variables.reason' } },
    ],
  } as unknown as Parameters<typeof findStaticEventExits>[0];

  it('只返回当前活动 source 上匹配事件的直接转移，并标注 guard', () => {
    expect(findStaticEventExits(definition, ['pending'], ' approve ')).toEqual([
      { id: 'approve_active', source: 'pending', target: 'done', name: undefined, hasGuard: false },
    ]);
    expect(findStaticEventExits(definition, ['pending'], 'reject')[0].hasGuard).toBe(true);
  });

  it('定义缺失或事件为空时不伪造候选', () => {
    expect(findStaticEventExits(undefined, ['pending'], 'approve')).toEqual([]);
    expect(findStaticEventExits(definition, ['pending'], '  ')).toEqual([]);
  });
});
