/**
 * 表格列偏好的本机存储适配层。
 *
 * 结构与母版 `SpecTable` 的 `SpecPrefs` 完全一致（密度 / 隐藏列 / 列顺序 / 列宽），
 * 这里只负责按表格 id 读写 localStorage。渲染、列设置面板、拖拽列宽、固定列全部在母版里，
 * adm 不再自己维护表格工具条、列宽测量与密度状态。
 */

import type { SpecPrefs } from "@/components/SpecTable";
import { MAX_WIDTH, MIN_WIDTH } from "@/components/SpecTable";

/** 偏好四项都是必填的：页面拿到的永远是可直接喂给母版 `prefs` 的完整结构。 */
export type TablePrefs = Required<Pick<SpecPrefs, "density" | "hidden" | "order" | "widths">>;

const DENSITIES: TablePrefs["density"][] = ["small", "middle", "default"];

/** 存储键前缀；v1 便于以后改结构时不误读旧数据。 */
const STORAGE_PREFIX = "adm.table.prefs.v1:";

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
    widths[key] = Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width)));
  }
  return widths;
}

/** 每次返回新对象，避免调用方直接改到模块级常量。 */
export function defaultTablePrefs(): TablePrefs {
  // 规范 §4：默认密度 8px（宽松档），紧凑 4px、中等 6px 由用户自己选。
  return { density: "default", hidden: [], order: [], widths: {} };
}

/** 把任意来源（本地存储、旧版本结构）的数据收敛成合法偏好。 */
export function normalizeTablePrefs(raw: unknown): TablePrefs {
  if (!raw || typeof raw !== "object") return defaultTablePrefs();
  const record = raw as Record<string, unknown>;
  // 旧版本用 compact 表示最紧一档，词汇统一到母版后等价于 small。
  const rawDensity = record.density === "compact" ? "small" : record.density;
  const density = DENSITIES.includes(rawDensity as TablePrefs["density"])
    ? (rawDensity as TablePrefs["density"])
    : "small";
  return {
    density,
    hidden: uniqueKeys(record.hidden),
    order: uniqueKeys(record.order),
    widths: normalizeWidths(record.widths),
  };
}

export function readTablePrefs(tableId: string): TablePrefs {
  const store = storage();
  if (!store) return defaultTablePrefs();
  try {
    const raw = store.getItem(`${STORAGE_PREFIX}${tableId}`);
    return raw ? normalizeTablePrefs(JSON.parse(raw)) : defaultTablePrefs();
  } catch {
    // 存储被禁用或内容损坏：按默认渲染，不影响表格可用性
    return defaultTablePrefs();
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
