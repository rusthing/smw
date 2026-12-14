import type { ProcessDefinition, StateKind, StateNode, Transition } from './types';

export interface Point { x: number; y: number }
export type Selection = { type: 'state' | 'transition'; id: string } | undefined;

export function createState(definition: ProcessDefinition, kind: StateKind, at: Point): StateNode {
  const seq = definition.states.length + 1;
  return {
    id: `${kind}_${Date.now().toString(36)}_${seq}`,
    name: kind === 'simple' ? '新状态' : kind,
    kind,
    x: Math.round(at.x),
    y: Math.round(at.y),
    ...(kind === 'compound' || kind === 'parallel' ? { width: 320, height: 220 } : {}),
  };
}

export function addState(definition: ProcessDefinition, state: StateNode): ProcessDefinition {
  return { ...definition, states: [...definition.states, state] };
}

export function updateState(definition: ProcessDefinition, id: string, patch: Partial<StateNode>): ProcessDefinition {
  return { ...definition, states: definition.states.map((state) => state.id === id ? { ...state, ...patch } : state) };
}

/** candidate 是否为 ancestor 的后代；异常 parent 环会在 visited 处终止。 */
export function isDescendantState(definition: ProcessDefinition, ancestorId: string, candidateId: string): boolean {
  const byId = new Map(definition.states.map((state) => [state.id, state]));
  let current = byId.get(candidateId)?.parent_id;
  const visited = new Set<string>();
  while (current && !visited.has(current)) {
    if (current === ancestorId) return true;
    visited.add(current);
    current = byId.get(current)?.parent_id;
  }
  return false;
}

/**
 * 拖放中心落入最小的 compound/parallel/region 时建立 parent_id。
 * 不能挂到自身或自己的后代，否则会形成无法展开的容器环。
 */
export function containerAt(definition: ProcessDefinition, draggedId: string, center: Point): string | undefined {
  const candidates = definition.states.filter((state) => {
    if (state.id === draggedId || !['compound', 'parallel', 'region'].includes(state.kind)) return false;
    if (isDescendantState(definition, draggedId, state.id)) return false;
    const x = state.x ?? 0;
    const y = state.y ?? 0;
    const width = state.width ?? 280;
    const height = state.height ?? 180;
    return center.x >= x + 12 && center.x <= x + width - 12
      && center.y >= y + 28 && center.y <= y + height - 12;
  }).sort((left, right) => (left.width ?? 280) * (left.height ?? 180) - (right.width ?? 280) * (right.height ?? 180));
  return candidates[0]?.id;
}

export function removeSelection(definition: ProcessDefinition, selection: Selection): ProcessDefinition {
  if (!selection) return definition;
  if (selection.type === 'transition') {
    return { ...definition, transitions: definition.transitions.filter((item) => item.id !== selection.id) };
  }
  const removed = new Set([selection.id]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const state of definition.states) {
      if (state.parent_id && removed.has(state.parent_id) && !removed.has(state.id)) {
        removed.add(state.id);
        changed = true;
      }
    }
  }
  return {
    ...definition,
    states: definition.states.filter((state) => !removed.has(state.id)),
    transitions: definition.transitions.filter((transition) => !removed.has(transition.source) && !removed.has(transition.target)),
  };
}

export function connect(definition: ProcessDefinition, source: string, target: string): ProcessDefinition {
  if (source === target) return definition;
  const id = `t_${Date.now().toString(36)}_${definition.transitions.length + 1}`;
  const transition: Transition = {
    id, source, target, priority: 100, internal: false,
    trigger: { kind: 'event', event: `event_${definition.transitions.length + 1}` },
  };
  return { ...definition, transitions: [...definition.transitions, transition] };
}

export function updateTransition(definition: ProcessDefinition, id: string, patch: Partial<Transition>): ProcessDefinition {
  return { ...definition, transitions: definition.transitions.map((item) => item.id === id ? { ...item, ...patch } : item) };
}

/** 更新某一资源数组中的单个元素；保留同数组其它资源及未知扩展字段。 */
export function updateDefinitionResource<T extends { id: string }>(
  definition: ProcessDefinition,
  collection: 'tasks' | 'timers' | 'actions' | 'compensations',
  id: string,
  patch: Partial<T>,
): ProcessDefinition {
  const current = (definition[collection] as T[] | undefined) ?? [];
  return {
    ...definition,
    [collection]: current.map((item) => item.id === id ? { ...item, ...patch } : item),
  };
}

export function isContainerState(state: StateNode): boolean {
  return state.kind === 'compound' || state.kind === 'parallel' || state.kind === 'region';
}

export function stateSize(state: StateNode): { width: number; height: number } {
  return {
    width: state.width ?? (isContainerState(state) ? 280 : 150),
    height: state.height ?? (isContainerState(state) ? 180 : 64),
  };
}

export function stateCenter(state: StateNode): Point {
  const { width, height } = stateSize(state);
  return { x: (state.x ?? 0) + width / 2, y: (state.y ?? 0) + height / 2 };
}

/** 返回从 center 指向 toward 的矩形边界交点，避免连线穿过节点中心。 */
export function stateBoundaryPoint(state: StateNode, toward: Point): Point {
  const center = stateCenter(state);
  const dx = toward.x - center.x;
  const dy = toward.y - center.y;
  if (dx === 0 && dy === 0) return center;
  const { width, height } = stateSize(state);
  const ratio = Math.min(
    dx === 0 ? Number.POSITIVE_INFINITY : width / 2 / Math.abs(dx),
    dy === 0 ? Number.POSITIVE_INFINITY : height / 2 / Math.abs(dy),
  );
  return { x: center.x + dx * ratio, y: center.y + dy * ratio };
}

export function transitionPath(source: StateNode, target: StateNode): string {
  const a = stateCenter(source);
  const b = stateCenter(target);
  if (source.id === target.id) {
    const { width, height } = stateSize(source);
    const start = { x: a.x + width * 0.22, y: a.y - height / 2 };
    const end = { x: a.x + width * 0.22, y: a.y + height / 2 };
    const x = a.x + width / 2 + 42;
    return `M ${start.x} ${start.y} C ${x + 48} ${a.y - 95}, ${x + 48} ${a.y + 70}, ${end.x} ${end.y}`;
  }
  const start = stateBoundaryPoint(source, b);
  const end = stateBoundaryPoint(target, a);
  const direction = end.x >= start.x ? 1 : -1;
  const dx = Math.max(40, Math.abs(end.x - start.x) / 2) * direction;
  return `M ${start.x} ${start.y} C ${start.x + dx} ${start.y}, ${end.x - dx} ${end.y}, ${end.x} ${end.y}`;
}

export interface History<T> { past: T[]; present: T; future: T[] }

export function pushHistory<T>(history: History<T>, next: T): History<T> {
  if (JSON.stringify(history.present) === JSON.stringify(next)) return history;
  return { past: [...history.past.slice(-49), history.present], present: next, future: [] };
}

export function undo<T>(history: History<T>): History<T> {
  if (!history.past.length) return history;
  const previous = history.past[history.past.length - 1];
  return { past: history.past.slice(0, -1), present: previous, future: [history.present, ...history.future] };
}

export function redo<T>(history: History<T>): History<T> {
  if (!history.future.length) return history;
  const next = history.future[0];
  return { past: [...history.past, history.present], present: next, future: history.future.slice(1) };
}
