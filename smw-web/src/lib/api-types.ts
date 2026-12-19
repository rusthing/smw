/** robotech HTTP 与 CRUD 通用类型；不得加入某个业务实体的 DTO。 */

export type RoResult = 1 | -1 | -2 | -3;

export interface Ro<T = unknown> {
  result: RoResult;
  msg: string;
  timestamp: string;
  extra?: T;
  detail?: string;
  code?: string;
}

export interface PageRx<T> {
  pageNum: string;
  total: string;
  list: T[];
}

export interface TreeDeletePreviewItem {
  id: string;
  name: string;
}

export interface TreeDeletePreview {
  count: number;
  items: TreeDeletePreviewItem[];
  blocked: boolean;
  blockReason?: string;
}

export type QueryScalar = string | number | boolean | null | undefined;
/**
 * 查询值：标量按 `key=value` 发，数组按同名参数重复展开（`?ids=a&ids=b`），
 * 与后端 Bean Searcher 的多值条件对齐。
 */
export type QueryValue = QueryScalar | QueryValue[];

export interface PageQuery {
  _page?: number;
  _size?: number;
  _keyword?: string;
  _orderBy?: string;
  [key: string]: QueryValue;
}

export type FormValues = Record<string, string | boolean | number | undefined>;
