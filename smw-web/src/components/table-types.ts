import type { CSSProperties, HTMLAttributes, Key, ReactNode } from "react";

/**
 * 通用表格的列与表格属性描述（母版：adm）。
 *
 * 由 `SpecTable` 渲染，前端各处共用一份；不要在各应用里再分叉。
 * 列上声明的 `filter` 与 `sortable` 由 SpecTable 自己消费。
 */
export interface ColumnType<T> {
  title?: ReactNode;
  dataIndex?: keyof T | string | Array<string | number>;
  key?: string | number;
  width?: number | string;
  fixed?: "left" | "right" | boolean;
  align?: "left" | "right" | "center";
  ellipsis?: boolean | { showTitle?: boolean };
  /** 列自身的附加类名（挂在 td 上）。 */
  className?: string;
  /** 是否参与表头三态排序，缺省按表格的 `sortable` 与是否有 dataIndex 推断。 */
  sortable?: boolean;
  /** 结构列（开关列、操作列）不可隐藏：列设置里仍列出，但勾选框禁用。 */
  hideable?: boolean;
  render?: (value: any, record: T, index: number) => ReactNode;
  onHeaderCell?: () => Record<string, unknown>;
  [key: string]: unknown;
}

export type ColumnsType<T> = Array<ColumnType<T>>;

export type TablePaginationConfig = false | {
  current?: number;
  pageSize?: number;
  total?: number;
  showSizeChanger?: boolean;
  showQuickJumper?: boolean;
  showTotal?: (total: number, range: [number, number]) => ReactNode;
  onChange?: (page: number, pageSize: number) => void;
  [key: string]: unknown;
};

export interface TableRowSelection<T> {
  type?: "radio" | "checkbox";
  selectedRowKeys?: Key[];
  onChange?: (keys: Key[], rows: T[]) => void;
  columnWidth?: number;
  fixed?: boolean | "left" | "right";
  /** 翻页后仍保留勾选（选择权仍在调用方，这里只是提示）。 */
  preserveSelectedRowKeys?: boolean;
  getCheckboxProps?: (record: T) => { disabled?: boolean };
}

export interface TableExpandable<T> {
  expandedRowKeys?: Key[];
  onExpandedRowsChange?: (keys: readonly Key[]) => void;
  rowExpandable?: (record: T) => boolean;
  /** 展开行内容；不传时按 `record.children` 走树形展开。 */
  expandedRowRender?: (record: T, index?: number) => ReactNode;
  /** 展开箭头是否单独占一列；默认 true。树表把箭头放进排序列时传 false。 */
  showColumn?: boolean;
  /** 首列是否按层级自动缩进；默认 true。排序列已负责缩进时传 false。 */
  indentFirstColumn?: boolean;
}

export interface TableProps<T = any> {
  rowKey?: string | ((record: T) => Key);
  columns?: ColumnsType<T>;
  dataSource?: T[];
  loading?: boolean;
  pagination?: TablePaginationConfig;
  locale?: { emptyText?: ReactNode };
  rowSelection?: TableRowSelection<T>;
  /** 行属性（点击、行内样式等）；返回值里的 onClick/style 挂到 `<tr>` 上。 */
  onRow?: (record: T, index?: number) => HTMLAttributes<HTMLElement>;
  expandable?: TableExpandable<T>;
  /** 行级类名（选中行、差异行这类整行样式）。 */
  rowClassName?: (record: T, index: number) => string;
  className?: string;
  style?: CSSProperties;
  onChange?: (...args: any[]) => void;
}
