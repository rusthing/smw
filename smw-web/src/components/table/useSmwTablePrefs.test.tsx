import { describe, expect, it, vi } from 'vitest';
import type { ColumnsType } from 'antd/es/table';
import { arrangeColumns, columnKey, type SmwColumnMeta } from './useSmwTablePrefs';
import { DEFAULT_TABLE_PREFS } from './tablePrefs';

interface Row { id: string; name: string; status: string; action: string }
const columns: ColumnsType<Row> = [
  { key: 'id', title: '任务', dataIndex: 'id', width: 180 },
  { key: 'name', title: '名称', dataIndex: 'name' },
  { key: 'status', title: '状态', dataIndex: 'status' },
  { key: 'action', title: '操作', dataIndex: 'action', fixed: 'right' },
];
const meta: SmwColumnMeta[] = [
  { key: 'id', label: '任务', fixedStructural: true },
  { key: 'name', label: '名称' },
  { key: 'status', label: '状态' },
  { key: 'action', label: '操作', fixedStructural: true },
];
const metaByKey = new Map(meta.map(item => [item.key, item]));
const noResize = vi.fn();
const noClear = vi.fn();

function arrange(prefs = DEFAULT_TABLE_PREFS) {
  return arrangeColumns(columns, metaByKey, prefs, key => prefs.widths[key], noResize, noClear);
}

describe('arrangeColumns', () => {
  it('无偏好保持原列和 key', () => {
    expect(arrange().map(column => columnKey(column as never, 0))).toEqual(['id', 'name', 'status', 'action']);
  });

  it('业务列排序不移动主标识和操作列，渲染定义随 key 走', () => {
    const result = arrange({ ...DEFAULT_TABLE_PREFS, order: ['status', 'name'] });
    expect(result.map(column => columnKey(column as never, 0))).toEqual(['id', 'status', 'name', 'action']);
    expect(result[1]).toMatchObject({ dataIndex: 'status' });
    expect(result[2]).toMatchObject({ dataIndex: 'name' });
  });

  it('隐藏业务列后不保留空槽，结构列仍在', () => {
    const result = arrange({ ...DEFAULT_TABLE_PREFS, hidden: ['name'] });
    expect(result.map(column => columnKey(column as never, 0))).toEqual(['id', 'status', 'action']);
  });

  it('应用保存的列宽', () => {
    const result = arrange({ ...DEFAULT_TABLE_PREFS, widths: { status: 132 } });
    expect(result[2]).toMatchObject({ width: 132 });
  });
});
