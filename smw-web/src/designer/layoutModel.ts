import { stateSize, type Point } from './designerModel';
import type { ProcessDefinition, StateNode } from './types';

export interface GraphBounds {
  minX: number;
  minY: number;
  width: number;
  height: number;
}

const NODE_WIDTH = 160;
const NODE_HEIGHT = 72;
const HORIZONTAL_GAP = 90;
const VERTICAL_GAP = 42;

/** 画布包围盒；没有节点时返回 undefined。 */
export function graphBounds(definition: ProcessDefinition): GraphBounds | undefined {
  if (!definition.states.length) return undefined;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const state of definition.states) {
    const { width, height } = stateSize(state);
    const x = state.x ?? 0;
    const y = state.y ?? 0;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + width);
    maxY = Math.max(maxY, y + height);
  }
  return { minX, minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
}

/**
 * 无依赖的分层整理：按转移方向计算最长路径层级，同层纵向排列。
 * 父级/并行区域只改变包含关系，不在这里伪造容器自动缩放；未知字段由
 * updateState 原样保留。回边和环通过度数裁剪处理，不会死循环。
 */
export function organizeLayout(definition: ProcessDefinition): ProcessDefinition {
  const states = definition.states;
  if (states.length < 2) return definition;
  const ids = new Set(states.map((state) => state.id));
  const byId = new Map(states.map((state) => [state.id, state]));
  const rootOf = new Map<string, string>();
  const rootIdOf = (id: string): string => {
    const cached = rootOf.get(id);
    if (cached) return cached;
    let root = id;
    const seen = new Set<string>();
    while (byId.get(root)?.parent_id && byId.has(byId.get(root)!.parent_id!) && !seen.has(root)) {
      seen.add(root);
      root = byId.get(root)!.parent_id!;
    }
    for (const visited of seen) rootOf.set(visited, root);
    rootOf.set(id, root);
    return root;
  };
  const outgoing = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  states.forEach((state) => { outgoing.set(state.id, []); indegree.set(state.id, 0); });
  const rootEdges = new Set<string>();
  for (const transition of definition.transitions) {
    if (!ids.has(transition.source) || !ids.has(transition.target)) continue;
    const source = rootIdOf(transition.source);
    const target = rootIdOf(transition.target);
    // 容器内部转移不参与顶层分列；重复边只计一次入度。
    if (source === target) continue;
    const key = `${source}\u0000${target}`;
    if (rootEdges.has(key)) continue;
    rootEdges.add(key);
    outgoing.get(source)?.push(target);
    indegree.set(target, (indegree.get(target) ?? 0) + 1);
  }

  const level = new Map<string, number>();
  const roots = states.filter((state) => !state.parent_id || !byId.has(state.parent_id));
  const queue = roots.filter((state) => (indegree.get(state.id) ?? 0) === 0).map((state) => state.id);
  queue.forEach((id) => level.set(id, 0));
  const visited = new Set<string>();
  while (queue.length) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const nextLevel = (level.get(id) ?? 0) + 1;
    for (const target of outgoing.get(id) ?? []) {
      if (visited.has(target)) continue;
      level.set(target, Math.max(level.get(target) ?? 0, nextLevel));
      indegree.set(target, Math.max(0, (indegree.get(target) ?? 1) - 1));
      if ((indegree.get(target) ?? 0) === 0) queue.push(target);
    }
  }
  // 环上的顶层组按现有顺序放到后续层，保证一键整理始终有结果。
  roots.forEach((state, index) => {
    if (!level.has(state.id)) level.set(state.id, Math.max(0, ...level.values()) + 1 + index);
  });

  const children = new Map<string, string[]>();
  for (const state of states) {
    if (state.parent_id && byId.has(state.parent_id)) {
      const list = children.get(state.parent_id) ?? [];
      list.push(state.id);
      children.set(state.parent_id, list);
    }
  }
  const groupIds = (rootId: string): string[] => {
    const result: string[] = [];
    const queue = [rootId];
    const visited = new Set<string>();
    while (queue.length) {
      const id = queue.shift()!;
      if (visited.has(id)) continue;
      visited.add(id);
      result.push(id);
      queue.push(...(children.get(id) ?? []));
    }
    return result;
  };
  interface Group { root: StateNode; ids: string[]; width: number; height: number }
  const groups = new Map<string, Group>();
  for (const root of roots) {
    const ids = groupIds(root.id);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const id of ids) {
      const state = byId.get(id)!;
      const { width, height } = stateSize(state);
      minX = Math.min(minX, state.x ?? 0);
      minY = Math.min(minY, state.y ?? 0);
      maxX = Math.max(maxX, (state.x ?? 0) + width);
      maxY = Math.max(maxY, (state.y ?? 0) + height);
    }
    groups.set(root.id, {
      root, ids,
      width: Math.max(NODE_WIDTH, maxX - minX),
      height: Math.max(NODE_HEIGHT, maxY - minY),
    });
  }

  const columns = new Map<number, Group[]>();
  for (const group of groups.values()) {
    const column = level.get(group.root.id) ?? 0;
    const list = columns.get(column) ?? [];
    list.push(group);
    columns.set(column, list);
  }
  const columnX = new Map<number, number>();
  let cursorX = 40;
  for (const column of [...columns.keys()].sort((a, b) => a - b)) {
    columnX.set(column, cursorX);
    const widest = Math.max(...(columns.get(column) ?? []).map((group) => group.width));
    cursorX += widest + HORIZONTAL_GAP;
  }
  const deltas = new Map<string, Point>();
  for (const [column, list] of columns) {
    let cursorY = 40;
    for (const group of list) {
      let minX = Infinity;
      let minY = Infinity;
      for (const id of group.ids) {
        const state = byId.get(id)!;
        minX = Math.min(minX, state.x ?? 0);
        minY = Math.min(minY, state.y ?? 0);
      }
      const dx = (columnX.get(column) ?? 40) - minX;
      const dy = cursorY - minY;
      for (const id of group.ids) deltas.set(id, { x: dx, y: dy });
      cursorY += group.height + VERTICAL_GAP;
    }
  }
  return {
    ...definition,
    states: states.map((state) => {
      const delta = deltas.get(state.id);
      return delta ? { ...state, x: Math.round((state.x ?? 0) + delta.x), y: Math.round((state.y ?? 0) + delta.y) } : state;
    }),
  };
}

export interface MinimapLayout {
  scale: number;
  offsetX: number;
  offsetY: number;
}

/** 将整幅图等比放入小地图；offset 同时处理留白和 minX/minY。 */
export function minimapLayout(
  bounds: GraphBounds,
  width = 176,
  height = 104,
  padding = 8,
): MinimapLayout {
  const availableWidth = Math.max(1, width - padding * 2);
  const availableHeight = Math.max(1, height - padding * 2);
  const scale = Math.min(availableWidth / bounds.width, availableHeight / bounds.height);
  const contentWidth = bounds.width * scale;
  const contentHeight = bounds.height * scale;
  return {
    scale,
    offsetX: padding + (availableWidth - contentWidth) / 2 - bounds.minX * scale,
    offsetY: padding + (availableHeight - contentHeight) / 2 - bounds.minY * scale,
  };
}

export function minimapPoint(layout: MinimapLayout, point: Point): Point {
  return { x: layout.offsetX + point.x * layout.scale, y: layout.offsetY + point.y * layout.scale };
}
