import { describe, expect, it } from 'vitest';
import {
  createCondition, formatConditionValue, parseConditionValue, patchCondition,
  removeConditionAtPath, selectionForIssue, updateConditionAtPath,
} from './conditionModel';

describe('condition model', () => {
  it('patches known fields without dropping unknown extensions', () => {
    const original = { op: 'eq', path: 'variables.amount', value: 1, future_flag: { x: 1 } };
    const next = patchCondition(original, { value: 2 });
    expect(next).toMatchObject({ op: 'eq', path: 'variables.amount', value: 2, future_flag: { x: 1 } });
    expect(original.value).toBe(1);
  });

  it('updates and removes nested children immutably', () => {
    const root = {
      op: 'all', extension: 'keep', conditions: [
        { op: 'eq', path: 'variables.a', value: 1 },
        { op: 'not', condition: { op: 'exists', path: 'variables.b' } },
      ],
    };
    const updated = updateConditionAtPath(root, ['conditions', 1, 'condition', 'path'], () => 'variables.c');
    expect(updated).toMatchObject({
      op: 'all', extension: 'keep',
      conditions: [{}, { op: 'not', condition: { path: 'variables.c' } }],
    });
    const not = root.conditions[1] as { condition: { path: string } };
    expect(not.condition.path).toBe('variables.b');
    const removed = removeConditionAtPath(updated, ['conditions', 0]);
    expect((removed as typeof root).conditions).toHaveLength(1);
  });

  it('parses primitives, lists and preserves ordinary text', () => {
    expect(parseConditionValue('42', 'gte')).toBe(42);
    expect(parseConditionValue('true', 'eq')).toBe(true);
    expect(parseConditionValue('a,b,c', 'in')).toEqual(['a', 'b', 'c']);
    expect(parseConditionValue('{"x":1}', 'eq')).toEqual({ x: 1 });
    expect(formatConditionValue('hello')).toBe('hello');
    expect(createCondition('exists')).toMatchObject({ op: 'exists', path: 'variables.' });
  });
});

describe('validation issue selection', () => {
  const definition = {
    states: [{ id: 'draft' }, { id: 'done' }],
    transitions: [{ id: 'finish' }],
  };

  it('prefers node_id and falls back to indexed transition paths', () => {
    expect(selectionForIssue({ node_id: 'finish', path: 'transitions[0].guard' }, definition))
      .toEqual({ type: 'transition', id: 'finish' });
    expect(selectionForIssue({ path: 'transitions[0].guard.op' }, definition))
      .toEqual({ type: 'transition', id: 'finish' });
    expect(selectionForIssue({ path: 'states[1].name' }, definition))
      .toEqual({ type: 'state', id: 'done' });
    expect(selectionForIssue({ path: 'states.draft.entry_actions' }, definition))
      .toEqual({ type: 'state', id: 'draft' });
  });
});
