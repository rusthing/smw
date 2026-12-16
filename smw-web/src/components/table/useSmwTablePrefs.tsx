import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Key, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import type { ColumnsType } from 'antd/es/table';
import {
  applyColumnPrefs,
  readTablePrefs,
  setColumnWidth,
  writeTablePrefs,
  type TableDensity,
  type TablePrefs,
} from './tablePrefs';

export interface SmwColumnMeta {
  key: string;
  label: string;
  /** 主标识和操作等结构列不参与隐藏、排序。 */
  fixedStructural?: boolean;
}

interface Decorated<T extends object> {
  key: string;
  column: ColumnsType<T>[number];
  configurable: boolean;
}

export function columnKey(column: { key?: Key | null; dataIndex?: unknown }, index: number): string {
  if (column.key !== undefined && column.key !== null) return String(column.key);
  if (typeof column.dataIndex === 'string') return column.dataIndex;
  if (Array.isArray(column.dataIndex)) return column.dataIndex.join('.');
  return `column-${index}`;
}

/** 结构列保持原位置；可配置业务列按偏好排序后，依次填回原业务列槽位。 */
export function arrangeColumns<T extends object>(
  columns: ColumnsType<T>,
  metaByKey: Map<string, SmwColumnMeta>,
  prefs: TablePrefs,
  widthOf: (key: string) => number | undefined,
  startResize: (key: string, event: ReactPointerEvent, width: number) => void,
  clearWidth: (key: string) => void,
): ColumnsType<T> {
  const decorated: Decorated<T>[] = columns.map((column, index) => {
    const key = columnKey(column, index);
    return { key, column, configurable: Boolean(metaByKey.get(key) && !metaByKey.get(key)?.fixedStructural) };
  });
  const business = decorated.filter((item) => item.configurable);
  const visibleBusiness = applyColumnPrefs(business, prefs);
  let nextBusiness = 0;
  const result: ColumnsType<T> = [];
  for (const item of decorated) {
    if (!item.configurable) {
      result.push(item.column);
      continue;
    }
    const current = visibleBusiness[nextBusiness++];
    if (!current) continue;
    const original = decorated.find((candidate) => candidate.key === current.key)?.column ?? current.column;
    const width = widthOf(current.key) ?? original.width;
    const originalTitle = current.column.title as ReactNode;
    result.push({
      ...original,
      key: current.key,
      width,
      title: <span className="smw-column-title">
        <span>{originalTitle}</span>
        <span
          role="separator"
          aria-label={`调整 ${metaByKey.get(current.key)?.label ?? current.key} 列宽`}
          aria-orientation="vertical"
          className="smw-column-resizer"
          onPointerDown={(event) => startResize(current.key, event, Number(width) || 140)}
          onDoubleClick={(event) => {
            event.stopPropagation();
            clearWidth(current.key);
          }}
        />
      </span>,
      onHeaderCell: (column) => ({
        ...(current.column.onHeaderCell?.(column) ?? {}),
        'data-smw-column-key': current.key,
      }),
    });
  }
  return result;
}

export function inferColumnMeta<T extends object>(
  columns: ColumnsType<T>,
  structuralKeys: string[] = [],
): SmwColumnMeta[] {
  const structural = new Set(structuralKeys);
  return columns.map((column, index) => {
    const key = columnKey(column, index);
    const title = column.title;
    const dataIndex = 'dataIndex' in column ? column.dataIndex : undefined;
    const label = typeof title === 'string'
      ? title
      : typeof dataIndex === 'string' ? dataIndex : key;
    return {
      key,
      label,
      fixedStructural: index === 0 || column.fixed === 'right' || structural.has(key),
    };
  });
}

export function useSmwTablePrefs<T extends object>(
  tableId: string,
  columns: ColumnsType<T>,
  meta: SmwColumnMeta[],
) {
  const [prefs, setPrefs] = useState<TablePrefs>(() => readTablePrefs(tableId));
  const [fullscreen, setFullscreen] = useState(false);
  const [resizing, setResizing] = useState<{ key: string; width: number }>();
  const resizingStart = useRef<{ key: string; x: number; width: number } | undefined>(undefined);
  const initial = useRef(true);
  const metaByKey = useMemo(() => new Map(meta.map((item) => [item.key, item])), [meta]);

  useEffect(() => {
    if (initial.current) { initial.current = false; return undefined; }
    setPrefs(readTablePrefs(tableId));
    setFullscreen(false);
  }, [tableId]);

  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !document.querySelector('.ant-modal-open, .ant-drawer-open')) setFullscreen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previous;
    };
  }, [fullscreen]);

  useEffect(() => {
    if (!resizing) return;
    const previous = document.body.style.userSelect;
    document.body.style.userSelect = 'none';
    const onPointerMove = (event: PointerEvent) => {
      const start = resizingStart.current;
      if (!start) return;
      setResizing({ key: start.key, width: Math.max(72, Math.min(720, start.width + event.clientX - start.x)) });
    };
    const finish = () => {
      setResizing((current) => {
        if (current) {
          setPrefs((old) => {
            const next = { ...old, widths: setColumnWidth(old.widths, current.key, current.width) };
            writeTablePrefs(tableId, next);
            return next;
          });
        }
        return undefined;
      });
    };
    document.addEventListener('pointermove', onPointerMove);
    document.addEventListener('pointerup', finish, { once: true });
    return () => {
      document.body.style.userSelect = previous;
      document.removeEventListener('pointermove', onPointerMove);
      document.removeEventListener('pointerup', finish);
    };
  }, [resizing, tableId]);

  const startResize = useCallback((key: string, event: ReactPointerEvent, width: number) => {
    event.preventDefault();
    event.stopPropagation();
    resizingStart.current = { key, x: event.clientX, width };
    setResizing({ key, width });
  }, []);

  const changeDensity = useCallback((density: TableDensity) => {
    setPrefs((old) => {
      const next = { ...old, density };
      writeTablePrefs(tableId, next);
      return next;
    });
  }, [tableId]);

  const changePrefs = useCallback((next: TablePrefs) => {
    setPrefs(next);
    writeTablePrefs(tableId, next);
  }, [tableId]);

  const resetColumns = useCallback(() => {
    setPrefs((old) => {
      const next = { ...old, hidden: [], order: [], widths: {} };
      writeTablePrefs(tableId, next);
      return next;
    });
  }, [tableId]);

  const clearWidth = useCallback((key: string) => {
    setPrefs((old) => {
      const next = { ...old, widths: setColumnWidth(old.widths, key, undefined) };
      writeTablePrefs(tableId, next);
      return next;
    });
  }, [tableId]);

  const widthOf = useCallback((key: string) => (
    resizing?.key === key ? resizing.width : prefs.widths[key]
  ), [prefs.widths, resizing]);

  const visibleColumns = useMemo(
    () => arrangeColumns(columns, metaByKey, prefs, widthOf, startResize, clearWidth),
    [columns, metaByKey, prefs, widthOf, startResize, clearWidth],
  );

  return {
    prefs, fullscreen, setFullscreen, changeDensity, changePrefs, resetColumns, clearWidth,
    toolColumns: meta.filter((item) => !item.fixedStructural), visibleColumns,
    tableClassName: `smw-density-${prefs.density}${fullscreen ? ' smw-table-fullscreen' : ''}`,
  };
}
