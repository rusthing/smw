import { describe, expect, it } from 'vitest';
import type { ProcessDefinition } from './types';
import { graphBounds, minimapLayout, minimapPoint, organizeLayout } from './layoutModel';

function definition(): ProcessDefinition {
  return {
    schema_version: 1, app_code: 'a', process_key: 'p', name: 'p',
    states: [
      { id: 'a', name: 'A', kind: 'simple', x: 0, y: 0, unknown: { keep: true } },
      { id: 'b', name: 'B', kind: 'simple', x: 900, y: 700 },
      { id: 'c', name: 'C', kind: 'final', x: 1200, y: 900 },
    ],
    transitions: [
      { id: 'ab', source: 'a', target: 'b' },
      { id: 'bc', source: 'b', target: 'c' },
    ],
  } as ProcessDefinition;
}

describe('designer layout', () => {
  it('按转移层级整理并保留节点扩展字段', () => {
    const next = organizeLayout(definition());
    expect(next.states.map((state) => state.x)).toEqual([40, 290, 540]);
    expect(next.states[0].unknown).toEqual({ keep: true });
    expect(next.transitions).toEqual(definition().transitions);
  });

  it('计算画布包围盒', () => {
    const bounds = graphBounds(definition());
    expect(bounds?.minX).toBe(0);
    expect(bounds?.minY).toBe(0);
    expect(bounds?.width).toBeGreaterThan(1000);
    expect(graphBounds({ ...definition(), states: [] })).toBeUndefined();
  });

  it('整理时整体移动嵌套组并保持相对坐标', () => {
    const nested: ProcessDefinition = {
      ...definition(),
      states: [
        { id: 'p', name: 'P', kind: 'parallel', x: 500, y: 400, width: 500, height: 360 },
        { id: 'r1', name: 'R1', kind: 'region', parent_id: 'p', x: 520, y: 450, width: 220, height: 280 },
        { id: 'a', name: 'A', kind: 'simple', parent_id: 'r1', x: 550, y: 520 },
        { id: 'r2', name: 'R2', kind: 'region', parent_id: 'p', x: 760, y: 450, width: 220, height: 280 },
        { id: 'b', name: 'B', kind: 'final', parent_id: 'r2', x: 790, y: 520 },
        { id: 'c', name: 'C', kind: 'final', x: 1200, y: 900 },
      ],
      transitions: [{ id: 'ab', source: 'a', target: 'b' }, { id: 'bc', source: 'b', target: 'c' }],
    };
    const next = organizeLayout(nested);
    const byId = new Map(next.states.map((state) => [state.id, state]));
    const original = new Map(nested.states.map((state) => [state.id, state]));
    for (const id of ['r1', 'a', 'r2', 'b']) {
      expect((byId.get(id)!.x ?? 0) - (byId.get('p')!.x ?? 0))
        .toBe((original.get(id)!.x ?? 0) - (original.get('p')!.x ?? 0));
      expect((byId.get(id)!.y ?? 0) - (byId.get('p')!.y ?? 0))
        .toBe((original.get(id)!.y ?? 0) - (original.get('p')!.y ?? 0));
    }
    expect(next.states).toHaveLength(6);
  });

  it('小地图等比映射负坐标并保留完整图范围', () => {
    const layout = minimapLayout({ minX: -200, minY: -100, width: 1000, height: 400 });
    const topLeft = minimapPoint(layout, { x: -200, y: -100 });
    const bottomRight = minimapPoint(layout, { x: 800, y: 300 });
    expect(topLeft.x).toBeGreaterThanOrEqual(7.99);
    expect(topLeft.y).toBeGreaterThanOrEqual(7.99);
    expect(bottomRight.x).toBeLessThanOrEqual(168.01);
    expect(bottomRight.y).toBeLessThanOrEqual(96.01);
    expect(bottomRight.x - topLeft.x).toBeCloseTo(160);
    expect(bottomRight.y - topLeft.y).toBeCloseTo(64);
  });
});
