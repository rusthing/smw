export type ConditionOp =
  | 'all' | 'any' | 'not'
  | 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte'
  | 'in' | 'not_in' | 'contains' | 'starts_with' | 'ends_with'
  | 'exists' | 'is_empty';

export type ConditionNode = Record<string, unknown> & { op: ConditionOp };

export const CONDITION_OP_OPTIONS: { value: ConditionOp; label: string; group: string }[] = [
  { value: 'all', label: '全部满足 (AND)', group: '组合' },
  { value: 'any', label: '任一满足 (OR)', group: '组合' },
  { value: 'not', label: '取反 (NOT)', group: '组合' },
  { value: 'eq', label: '等于', group: '比较' },
  { value: 'ne', label: '不等于', group: '比较' },
  { value: 'gt', label: '大于', group: '比较' },
  { value: 'gte', label: '大于等于', group: '比较' },
  { value: 'lt', label: '小于', group: '比较' },
  { value: 'lte', label: '小于等于', group: '比较' },
  { value: 'in', label: '在集合中', group: '集合/文本' },
  { value: 'not_in', label: '不在集合中', group: '集合/文本' },
  { value: 'contains', label: '包含', group: '集合/文本' },
  { value: 'starts_with', label: '开头是', group: '集合/文本' },
  { value: 'ends_with', label: '结尾是', group: '集合/文本' },
  { value: 'exists', label: '字段存在', group: '存在性' },
  { value: 'is_empty', label: '为空', group: '存在性' },
];

export function createsChild(op: ConditionOp): boolean {
  return op === 'all' || op === 'any' || op === 'not';
}

export function needsValue(op: ConditionOp): boolean {
  return op !== 'all' && op !== 'any' && op !== 'not' && op !== 'exists' && op !== 'is_empty';
}

export function createCondition(op: ConditionOp = 'eq'): ConditionNode {
  if (op === 'all' || op === 'any') return { op, conditions: [] };
  if (op === 'not') return { op, condition: { op: 'eq', path: 'variables.', value: '' } };
  if (op === 'exists' || op === 'is_empty') return { op, path: 'variables.' };
  return { op, path: 'variables.', value: op === 'in' || op === 'not_in' ? [] : '' };
}

/**
 * 只替换当前节点的已知字段，其余键（包括服务端未来新增的扩展配置）原样保留。
 * 不做整棵条件树的规范化，避免可视化编辑静默改写高级 JSON。
 */
export function patchCondition(node: unknown, patch: Record<string, unknown>): ConditionNode {
  const current = isCondition(node) ? node : createCondition();
  const next: ConditionNode = { ...current, ...patch } as ConditionNode;
  if (patch.op && patch.op !== current.op) {
    const replacement = createCondition(patch.op as ConditionOp);
    // 切换操作符时仍保留未知扩展；已知结构按新操作符初始化。
    for (const key of ['path', 'value', 'conditions', 'condition']) delete next[key];
    Object.assign(next, replacement);
  }
  return next;
}

export function updateConditionAtPath(
  root: unknown,
  path: (string | number)[],
  update: (node: unknown) => unknown,
): unknown {
  if (path.length === 0) return update(root);
  const [head, ...rest] = path;
  if (typeof head === 'number') {
    if (!Array.isArray(root)) return root;
    return root.map((item, index) => index === head ? updateConditionAtPath(item, rest, update) : item);
  }
  if (!root || typeof root !== 'object' || Array.isArray(root)) return root;
  const record = root as Record<string, unknown>;
  return { ...record, [head]: updateConditionAtPath(record[head], rest, update) };
}

export function removeConditionAtPath(root: unknown, path: (string | number)[]): unknown {
  if (path.length === 0) return root;
  const [head, ...rest] = path;
  if (typeof head === 'number' && rest.length === 0 && Array.isArray(root)) {
    return root.filter((_, index) => index !== head);
  }
  if (typeof head === 'number' && Array.isArray(root)) {
    return root.map((item, index) => index === head ? removeConditionAtPath(item, rest) : item);
  }
  if (!root || typeof root !== 'object') return root;
  const record = root as Record<string, unknown>;
  return { ...record, [head]: removeConditionAtPath(record[head], rest) };
}

export function isCondition(value: unknown): value is ConditionNode {
  return !!value && typeof value === 'object' && typeof (value as { op?: unknown }).op === 'string';
}

export function parseConditionValue(text: string, op: ConditionOp): unknown {
  if (op === 'in' || op === 'not_in') {
    try {
      const parsed = JSON.parse(text) as unknown;
      return Array.isArray(parsed) ? parsed : text.split(',').map((item) => item.trim()).filter(Boolean);
    } catch {
      return text.split(',').map((item) => item.trim()).filter(Boolean);
    }
  }
  const trimmed = text.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  try {
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) return JSON.parse(trimmed) as unknown;
  } catch {
    // 非合法 JSON 时按字符串保存，服务端校验给出明确错误。
  }
  return text;
}

export function formatConditionValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  return JSON.stringify(value);
}

export type IssueSelection = { type: 'state' | 'transition'; id: string } | undefined;

/** 优先使用服务端 node_id；否则从 states[i]/transitions[i] 或 *.id 路径定位。 */
export function selectionForIssue(
  issue: { node_id?: string; path: string },
  definition: { states: { id: string }[]; transitions: { id: string }[] },
): IssueSelection {
  if (issue.node_id) {
    if (definition.transitions.some((item) => item.id === issue.node_id)) {
      return { type: 'transition', id: issue.node_id };
    }
    if (definition.states.some((item) => item.id === issue.node_id)) {
      return { type: 'state', id: issue.node_id };
    }
  }
  const transitionMatch = issue.path.match(/transitions(?:\[(\d+)\]|\.([^.]+))?/);
  if (transitionMatch) {
    const item = transitionMatch[1] !== undefined
      ? definition.transitions[Number(transitionMatch[1])]
      : definition.transitions.find((transition) => transition.id === transitionMatch[2]);
    if (item) return { type: 'transition', id: item.id };
  }
  const stateMatch = issue.path.match(/states(?:\[(\d+)\]|\.([^.]+))?/);
  if (stateMatch) {
    const item = stateMatch[1] !== undefined
      ? definition.states[Number(stateMatch[1])]
      : definition.states.find((state) => state.id === stateMatch[2]);
    if (item) return { type: 'state', id: item.id };
  }
  const idMatch = issue.path.match(/(?:^|\.)([^.[\]]+)(?:\.|$)/);
  const fallback = idMatch?.[1];
  if (fallback) {
    if (definition.transitions.some((item) => item.id === fallback)) return { type: 'transition', id: fallback };
    if (definition.states.some((item) => item.id === fallback)) return { type: 'state', id: fallback };
  }
  return undefined;
}
