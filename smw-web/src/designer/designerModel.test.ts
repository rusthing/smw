import { describe, expect, it } from 'vitest';
import {
  addState, connect, containerAt, createState, pushHistory, redo, removeSelection,
  stateBoundaryPoint, stateCenter, transitionPath, undo, type History,
} from './designerModel';
import type { ProcessDefinition } from './types';

function empty(): ProcessDefinition {
  return { schema_version: 1, app_code: 'a', process_key: 'p', name: 'p', states: [], transitions: [] };
}

describe('designer model', () => {
  it('adds, connects and removes a state with its edges', () => {
    let definition = empty();
    const a = createState(definition, 'simple', { x: 10, y: 20 });
    const b = createState(definition, 'final', { x: 300, y: 20 });
    definition = addState(addState(definition, a), b);
    definition = connect(definition, a.id, b.id);
    expect(definition.transitions).toHaveLength(1);
    definition = removeSelection(definition, { type: 'state', id: a.id });
    expect(definition.states).toHaveLength(1);
    expect(definition.transitions).toHaveLength(0);
  });

  it('undoes and redoes a change', () => {
    const initial = empty();
    const next = addState(initial, createState(initial, 'simple', { x: 0, y: 0 }));
    let history: History<ProcessDefinition> = { past: [], present: initial, future: [] };
    history = pushHistory(history, next);
    expect(history.present.states).toHaveLength(1);
    history = undo(history);
    expect(history.present.states).toHaveLength(0);
    history = redo(history);
    expect(history.present.states).toHaveLength(1);
  });

  it('拖放选择最小包含容器且禁止挂到自身或后代', () => {
    const definition: ProcessDefinition = {
      ...empty(),
      states: [
        { id: 'outer', name: 'outer', kind: 'compound', x: 0, y: 0, width: 800, height: 600 },
        { id: 'inner', name: 'inner', kind: 'parallel', parent_id: 'outer', x: 80, y: 80, width: 360, height: 260 },
        { id: 'leaf', name: 'leaf', kind: 'simple', parent_id: 'inner', x: 120, y: 150 },
      ],
    };
    expect(containerAt(definition, 'leaf', { x: 200, y: 200 })).toBe('inner');
    expect(containerAt(definition, 'leaf', { x: 600, y: 500 })).toBe('outer');
    expect(containerAt(definition, 'outer', { x: 200, y: 200 })).toBeUndefined();
    expect(containerAt(definition, 'inner', { x: 200, y: 200 })).toBe('outer');
    expect(containerAt(definition, 'leaf', { x: 900, y: 700 })).toBeUndefined();
  });

  it('按真实节点尺寸计算边界连线和容器中心', () => {
    const container = { id: 'c', name: 'C', kind: 'compound' as const, x: 0, y: 0, width: 400, height: 200 };
    const leaf = { id: 's', name: 'S', kind: 'simple' as const, x: 500, y: 68 };
    expect(stateCenter(container)).toEqual({ x: 200, y: 100 });
    expect(stateBoundaryPoint(container, stateCenter(leaf))).toEqual({ x: 400, y: 100 });
    const path = transitionPath(container, leaf);
    expect(path.startsWith('M 400 100 C')).toBe(true);
    expect(transitionPath(leaf, leaf)).toContain('C');
  });
});
