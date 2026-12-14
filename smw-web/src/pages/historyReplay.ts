import type {
  GuardTrace, InstanceDetail, MachineStateSnapshot, TransitionRecord,
} from '../api/types';
import type { ProcessDefinition } from '../designer/types';

/** 只选取实例当前绑定的不可变版本；缺少 ID 时绝不回退到“最新版本”。 */
export function selectBoundVersionId(
  detail: Pick<InstanceDetail, 'definition_version_id' | 'definition_version'>,
): string {
  const versionId = detail.definition_version_id?.trim();
  if (!versionId) {
    throw new Error(`实例详情未返回 definition_version_id（当前 v${detail.definition_version}），已停止运行图加载以避免误用最新定义`);
  }
  return versionId;
}

/** 大整数 ID 按十进制字符串比较，避免 Number 精度丢失。 */
export function compareRecordId(a: string, b: string): number {
  const left = a.replace(/^0+(?=\d)/, '');
  const right = b.replace(/^0+(?=\d)/, '');
  if (left.length !== right.length) return left.length - right.length;
  return left < right ? -1 : left > right ? 1 : 0;
}

export function compareHistoryAscending(a: TransitionRecord, b: TransitionRecord): number {
  // 同一次命令的多步转移具有连续 revision；不能用大整数 ID 代替版本顺序。
  return (a.revision_before - b.revision_before)
    || (a.revision_after - b.revision_after)
    || (a.occurred_ms - b.occurred_ms)
    || compareRecordId(a.id, b.id);
}

export function sortHistoryAscending(records: readonly TransitionRecord[]): TransitionRecord[] {
  const unique = new Map<string, TransitionRecord>();
  for (const record of records) unique.set(record.id, record);
  return [...unique.values()].sort(compareHistoryAscending);
}

export interface ReplayFrame {
  /** 0 表示已加载最早一条记录执行前；之后每帧对应一条历史记录执行后。 */
  index: number;
  record?: TransitionRecord;
  snapshot: MachineStateSnapshot;
  activeStates: string[];
  recentTransitionIds: string[];
  revision?: number;
}

function activeOf(snapshot: MachineStateSnapshot | undefined): string[] {
  return Array.isArray(snapshot?.active) ? [...snapshot.active] : [];
}

/**
 * 历史记录按倒序接口返回。帧使用记录中持久化的完整 after_state，
 * 不根据事件名猜测状态，也不在浏览器重新执行流程定义。
 */
export function buildReplayFrames(records: readonly TransitionRecord[]): ReplayFrame[] {
  const ordered = sortHistoryAscending(records);
  if (!ordered.length) return [];
  const initial = ordered[0].before_state ?? {};
  const frames: ReplayFrame[] = [{
    index: 0,
    snapshot: initial,
    activeStates: activeOf(initial),
    recentTransitionIds: [],
    revision: ordered[0].revision_before,
  }];
  ordered.forEach((record, offset) => {
    const index = offset + 1;
    const snapshot = record.after_state ?? {};
    frames.push({
      index,
      record,
      snapshot,
      activeStates: activeOf(snapshot),
      recentTransitionIds: record.transition_id ? [record.transition_id] : [],
      revision: record.revision_after,
    });
  });
  return frames;
}

export function clampFrameIndex(index: number, frameCount: number): number {
  if (!Number.isFinite(index) || frameCount <= 0) return 0;
  const max = frameCount - 1;
  return Math.min(max, Math.max(0, Math.trunc(index)));
}

export function nextFrameIndex(index: number, frameCount: number): number {
  if (frameCount <= 0) return 0;
  return clampFrameIndex(Math.min(index, frameCount - 2) + 1, frameCount);
}

export function previousFrameIndex(index: number, frameCount: number): number {
  if (frameCount <= 0) return 0;
  return clampFrameIndex(index - 1, frameCount);
}

export function diffActiveStates(before: readonly string[], after: readonly string[]): {
  entered: string[];
  exited: string[];
} {
  const previous = new Set(before);
  const next = new Set(after);
  return {
    entered: [...next].filter((id) => !previous.has(id)).sort(),
    exited: [...previous].filter((id) => !next.has(id)).sort(),
  };
}

export interface StaticEventExit {
  id: string;
  source: string;
  target: string;
  name?: string;
  hasGuard: boolean;
}

/**
 * 仅做静态候选匹配：不执行 guard、不展开嵌套/并行状态、不预测动作结果。
 * 真正是否可接受由后端依据完整快照、变量与守卫决定。
 */
export function findStaticEventExits(
  definition: ProcessDefinition | undefined,
  activeStates: readonly string[],
  eventName: string,
): StaticEventExit[] {
  const event = eventName.trim();
  if (!definition || !event) return [];
  const active = new Set(activeStates);
  return definition.transitions
    .filter((transition) => transition.source && active.has(transition.source))
    .filter((transition) => transition.trigger?.kind === 'event' && transition.trigger.event === event)
    .map((transition) => ({
      id: transition.id,
      source: transition.source,
      target: transition.target,
      name: transition.name,
      hasGuard: transition.guard !== undefined && transition.guard !== null,
    }));
}

export function summarizeGuards(value: unknown, maxItems = 4): string {
  if (!Array.isArray(value) || value.length === 0) return '-';
  const traces = value as GuardTrace[];
  const items = traces.slice(0, maxItems).map((trace) => {
    if (!trace || typeof trace !== 'object') return String(trace);
    const path = trace.path ?? '?';
    const op = trace.op ?? '?';
    const matched = trace.matched === undefined ? '' : trace.matched ? '通过' : '未通过';
    const detail = trace.detail ? `（${trace.detail}）` : '';
    return `${path} ${op} ${matched}${detail}`.trim();
  });
  if (traces.length > maxItems) items.push(`…另有 ${traces.length - maxItems} 项`);
  return items.join('；');
}
