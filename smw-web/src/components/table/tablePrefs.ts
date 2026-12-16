/**
 * 表格工具的用户偏好：紧凑程度、隐藏列、列顺序、列宽。
 *
 * 规范（与 `table-tools.tsx` 的工具栏一起构成统一表格风格）：
 * - 只管理「业务列」。排序/序号列、状态开关列、操作列属于表格结构，始终显示，不参与隐藏与排序。
 * - 偏好按表格 id 存本机 localStorage；换浏览器 / 清缓存后回到默认，服务端不感知。
 * - 保存的是 key 而不是索引：页面增删列后，未知 key 自动忽略，新列按声明顺序补在末尾。
 * - 列宽是像素建议值（`min/max` 见 {@link COLUMN_WIDTH_MIN} / {@link COLUMN_WIDTH_MAX}），
 *   只作用于业务列；表格仍是 auto 布局，超长不可断内容仍可能把列撑开。
 */

export type TableDensity = "default" | "middle" | "compact";

export interface TablePrefs {
  density: TableDensity;
  /** 隐藏的业务列 key */
  hidden: string[];
  /** 业务列展示顺序；未出现在这里的列按声明顺序排在后面 */
  order: string[];
  /** 用户拖拽后的业务列宽（px），未设置的列保持自适应 */
  widths: Record<string, number>;
}

/** 列宽下限：再窄表头和内容都放不下，拖拽到此为止。 */
export const COLUMN_WIDTH_MIN = 72;
/** 列宽上限：避免一次拖拽把表格撑到需要横向滚动好几屏。 */
export const COLUMN_WIDTH_MAX = 720;

/** 左右固定组之外至少保留 120px 可浏览内容，否则窄容器收敛全部横向固定列。 */
export function shouldCompactPins(leftWidth: number, rightWidth: number, availableWidth: number): boolean {
  return leftWidth + rightWidth + 120 > availableWidth;
}

/** 每次返回新对象，避免调用方直接改到模块级常量。 */
function defaultPrefs(): TablePrefs {
  return { density: "default", hidden: [], order: [], widths: {} };
}

export const DEFAULT_TABLE_PREFS: TablePrefs = defaultPrefs();

/** 存储键前缀；v1 便于以后改结构时不误读旧数据。 */
const STORAGE_PREFIX = "adm.table.prefs.v1:";

const DENSITIES: TableDensity[] = ["default", "middle", "compact"];

/** localStorage 在无痕模式 / 禁用 Cookie 时可能直接抛错，读写都要吞掉。 */
function storage(): Storage | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function uniqueKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const key = item.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

function normalizeWidths(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const widths: Record<string, number> = {};
  for (const [rawKey, rawWidth] of Object.entries(value as Record<string, unknown>)) {
    const key = rawKey.trim();
    const width = typeof rawWidth === "number" ? rawWidth : Number(rawWidth);
    if (!key || !Number.isFinite(width)) continue;
    widths[key] = Math.round(Math.min(COLUMN_WIDTH_MAX, Math.max(COLUMN_WIDTH_MIN, width)));
  }
  return widths;
}

/** 把任意来源（本地存储、旧版本结构）的数据收敛成合法偏好。 */
export function normalizeTablePrefs(raw: unknown): TablePrefs {
  if (!raw || typeof raw !== "object") return defaultPrefs();
  const record = raw as Record<string, unknown>;
  const density = DENSITIES.includes(record.density as TableDensity)
    ? (record.density as TableDensity)
    : "default";
  return {
    density,
    hidden: uniqueKeys(record.hidden),
    order: uniqueKeys(record.order),
    widths: normalizeWidths(record.widths),
  };
}

export function readTablePrefs(tableId: string): TablePrefs {
  const store = storage();
  if (!store) return defaultPrefs();
  try {
    const raw = store.getItem(`${STORAGE_PREFIX}${tableId}`);
    return raw ? normalizeTablePrefs(JSON.parse(raw)) : defaultPrefs();
  } catch {
    // 存储被禁用或内容损坏：按默认渲染，不影响表格可用性
    return defaultPrefs();
  }
}

export function writeTablePrefs(tableId: string, prefs: TablePrefs): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(`${STORAGE_PREFIX}${tableId}`, JSON.stringify(normalizeTablePrefs(prefs)));
  } catch {
    /* 配额满 / 无痕模式：偏好只在本次会话生效 */
  }
}

export function clearTablePrefs(tableId: string): void {
  const store = storage();
  if (!store) return;
  try {
    store.removeItem(`${STORAGE_PREFIX}${tableId}`);
  } catch {
    /* 同上，清不掉也不阻断重置 */
  }
}

/**
 * 按保存的顺序排列表；保存顺序里没有的列保持声明顺序追加在末尾。
 * 用 `Array.prototype.sort` 的稳定性保证同序并列时不打乱页面声明。
 */
export function orderColumns<T extends { key: string }>(columns: T[], order: string[]): T[] {
  if (order.length === 0) return columns;
  const rank = new Map(order.map((key, index) => [key, index]));
  const fallback = order.length;
  return [...columns].sort((a, b) => (rank.get(a.key) ?? fallback) - (rank.get(b.key) ?? fallback));
}

/** 列设置面板要展示的全量业务列（含隐藏项），按当前顺序。 */
export function columnRows<T extends { key: string }>(columns: T[], prefs: TablePrefs): T[] {
  return orderColumns(columns, prefs.order);
}

/** 实际渲染的业务列：先按顺序排，再剔除隐藏项。 */
export function applyColumnPrefs<T extends { key: string }>(columns: T[], prefs: TablePrefs): T[] {
  const hidden = new Set(prefs.hidden);
  return columnRows(columns, prefs).filter((column) => !hidden.has(column.key));
}

/** 勾选 / 取消勾选一列。 */
export function toggleHidden(hidden: string[], key: string, visible: boolean): string[] {
  if (visible) return hidden.filter((item) => item !== key);
  return hidden.includes(key) ? hidden : [...hidden, key];
}

/**
 * 把 `fromKey` 拖到 `toKey` 的位置，返回完整的业务列 key 顺序。
 * 两个 key 任一不在当前列里时原样返回当前顺序，避免脏数据把列弄丢。
 */
export function moveColumn<T extends { key: string }>(
  order: string[],
  columns: T[],
  fromKey: string,
  toKey: string,
): string[] {
  const keys = columnRows(columns, { ...DEFAULT_TABLE_PREFS, order }).map((column) => column.key);
  const from = keys.indexOf(fromKey);
  const to = keys.indexOf(toKey);
  if (from < 0 || to < 0 || from === to) return keys;
  const [moved] = keys.splice(from, 1);
  keys.splice(to, 0, moved);
  return keys;
}

/**
 * 设置 / 清除单列宽度。
 *
 * `width` 为 `undefined` 或超出范围时删除该列偏好，回到内容自适应；返回新对象，方便直接进 state。
 */
export function setColumnWidth(
  widths: Record<string, number>,
  key: string,
  width: number | undefined,
): Record<string, number> {
  const next = { ...widths };
  if (width === undefined || !Number.isFinite(width)) {
    delete next[key];
    return next;
  }
  next[key] = Math.round(Math.min(COLUMN_WIDTH_MAX, Math.max(COLUMN_WIDTH_MIN, width)));
  return next;
}

/** 是否有任何非默认设置：用于在工具栏上给「列设置」加个提示点。 */
export function hasCustomPrefs(prefs: TablePrefs): boolean {
  return (
    prefs.density !== "default" ||
    prefs.hidden.length > 0 ||
    prefs.order.length > 0 ||
    Object.keys(prefs.widths).length > 0
  );
}