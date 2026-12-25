/**
 * 通用列表导出：页面已有的筛选结果 → 分页拉全量 → IEH 渲染 CSV / Excel。
 *
 * 数据权限始终由各业务服务原有的列表接口校验：这里只是按列表同一 URL 和
 * 查询串翻页，不新开跨服务数据通道。渲染统一走 adm 的 `/adm/export/render`
 * 代理（内部调用 IEH 数据面），浏览器不直连 IEH 能力面。
 */
import { AUTH_BASE, authHeaders, handleUnauthorized } from "@/lib/auth-core";
import type { ListFetchMeta } from "@/lib/list-meta";

export type AutoExportFormat = "csv" | "xlsx";

/** 导出一列：label 进表头，read 把一条记录转成单元格文本。 */
export interface AutoExportColumn<T extends object = Record<string, unknown>> {
  key: string;
  label: string;
  read: (record: T, index: number) => string;
}

export const MAX_LIST_EXPORT_ROWS = 50_000;
const EXPORT_PAGE_SIZE = 200;
const EXPORT_CONCURRENCY = 4;

/** 前端单元格渲染结果转纯文本：字符串/数字直出，React 节点递归取文本。 */
export function exportCellText(value: unknown): string {
  const text = collectText(value, 0).replace(/\s+/g, " ").trim();
  return text;
}

function collectText(value: unknown, depth: number): string {
  if (depth > 24 || value === null || value === undefined || typeof value === "boolean") return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (Array.isArray(value)) return value.map((item) => collectText(item, depth + 1)).filter(Boolean).join(" ");
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    // React 元素：优先 props.children，其次常见文本属性；未知组件递归尝试调用 render，
    // 带 hooks 的函数组件会抛错，直接忽略并由调用方回退到原始字段值。
    if ("$$typeof" in record) {
      const props = (record.props ?? {}) as Record<string, unknown>;
      const children = collectText(props.children, depth + 1);
      if (children) return children;
      for (const key of ["label", "text", "value", "title"]) {
        const inner = collectText(props[key], depth + 1);
        if (inner) return inner;
      }
      const type = record.type;
      if (typeof type === "function") {
        try {
          return collectText(type(props), depth + 1);
        } catch {
          return "";
        }
      }
      return "";
    }
    for (const key of ["label", "text", "value", "title"]) {
      const inner = collectText(record[key], depth + 1);
      if (inner) return inner;
    }
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  return "";
}

/** 原始字段兜底文本（日期毫秒保留原值，交由上层 render 转可读文本）。 */
export function exportRawText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "是" : "否";
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(exportRawText).filter(Boolean).join("、");
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** 从页面标题提取导出文件名。 */
export function exportFileTitle(pageKey: string, fallback = "列表"): string {
  const heading = typeof document !== "undefined"
    ? document.querySelector("main h1, [role='main'] h1, h1")?.textContent?.trim()
    : "";
  const raw = heading || document.title.trim() || pageKey || fallback;
  const stem = raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return stem || pageKey || fallback;
}

function stamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

type PagingStyle = "underscore" | "page" | "pageNum";

function pagingStyleOf(search: URLSearchParams): PagingStyle {
  if (search.has("_page") || search.has("_size")) return "underscore";
  if (search.has("pageNum") || search.has("pageSize")) return "pageNum";
  if (search.has("page") || search.has("size")) return "page";
  return "underscore";
}

function withPaging(url: string, style: PagingStyle, page: number, size: number): string {
  const parsed = new URL(url, typeof window !== "undefined" ? window.location.origin : "http://localhost");
  const search = parsed.searchParams;
  if (style === "underscore") {
    search.set("_page", String(page));
    search.set("_size", String(size));
  } else if (style === "pageNum") {
    search.set("pageNum", String(page));
    search.set("pageSize", String(size));
  } else {
    search.set("page", String(page));
    search.set("size", String(size));
  }
  return `${parsed.pathname}${parsed.search}`;
}

function asRecordPage(value: unknown): { rows: unknown[]; total: number } {
  if (!value || typeof value !== "object") return { rows: [], total: 0 };
  const record = value as Record<string, unknown>;
  for (const key of ["list", "items", "records", "rows"] as const) {
    if (Array.isArray(record[key])) {
      const rows = record[key] as unknown[];
      const total = Number(record.total ?? record.totalCount ?? record.count ?? rows.length);
      return { rows, total: Number.isFinite(total) && total >= 0 ? total : rows.length };
    }
  }
  return { rows: [], total: 0 };
}

/** 导出链路不依赖各端私有 HTTP 封装，直接用统一认证头请求同源接口。 */
async function fetchPage(url: string): Promise<{ rows: unknown[]; total: number }> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      credentials: "include",
      headers: { Accept: "application/json", ...authHeaders() },
    });
  } catch (error) {
    throw new Error(`网络异常，无法读取导出数据：${error instanceof Error ? error.message : "请求失败"}`);
  }
  if (response.status === 401) handleUnauthorized();
  const text = await response.text();
  let payload: { result?: number; msg?: string; extra?: unknown } | null = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!response.ok || !payload || payload.result !== 1) {
    if (payload?.result !== undefined && payload.result !== 1 && payload.msg) {
      throw new Error(payload.msg);
    }
    throw new Error(response.status === 403 ? "当前账号没有查看该列表的权限" : `读取导出数据失败（HTTP ${response.status}）`);
  }
  return asRecordPage(payload.extra);
}

/** 兼容各端 AUTH_BASE 是否带 `/adm` 后缀的两种历史写法。 */
function exportRenderUrl(): string {
  const base = AUTH_BASE.replace(/\/+$/, "");
  return /(^|\/)adm$/.test(base) ? `${base}/export/render` : `${base}/adm/export/render`;
}

/** 允许保存为导出文件的响应类型；HTML/JSON 一律视为失败响应。 */
const EXPORT_CONTENT_TYPES = [
  "application/octet-stream",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
  "text/csv",
  "application/csv",
];

export function isAllowedExportContentType(contentType: string): boolean {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return EXPORT_CONTENT_TYPES.includes(mime);
}

function filenameFromHeader(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
    } catch {
      /* 编码异常时退回普通 filename */
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain?.[1]?.trim() || fallback;
}

async function postExportBlob(body: unknown, fallbackName: string): Promise<{ blob: Blob; filename: string }> {
  let response: Response;
  try {
    response = await fetch(exportRenderUrl(), {
      method: "POST",
      credentials: "include",
      headers: { Accept: "application/octet-stream, application/json", "Content-Type": "application/json", ...authHeaders() },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new Error(`网络异常，无法生成导出文件：${error instanceof Error ? error.message : "请求失败"}`);
  }
  if (response.status === 401) handleUnauthorized();
  const contentType = response.headers.get("content-type") ?? "";
  if (!response.ok) {
    let message = response.status === 403 ? "当前账号没有导出权限" : `导出失败（HTTP ${response.status}）`;
    try {
      const text = await response.text();
      const payload = text ? JSON.parse(text) as { msg?: string } : null;
      if (payload?.msg) message = payload.msg;
    } catch {
      /* 保持通用文案 */
    }
    throw new Error(message);
  }
  if (!isAllowedExportContentType(contentType)) {
    // 网关或前端路由把 200 回退成 HTML 时不能当附件保存成损坏的 .xlsx。
    let message = "服务返回了非文件内容，导出已取消";
    if (contentType.toLowerCase().includes("application/json")) {
      try {
        const text = await response.text();
        const payload = text ? JSON.parse(text) as { msg?: string } : null;
        if (payload?.msg) message = payload.msg;
      } catch {
        /* 保持通用文案 */
      }
    }
    throw new Error(message);
  }
  return {
    blob: await response.blob(),
    filename: filenameFromHeader(response.headers.get("content-disposition"), fallbackName),
  };
}

/**
 * 按列表当前筛选条件翻页拉取完整结果（上限 5 万行，超出截断并返回 truncated）。
 * 始终使用原请求的 URL 与查询条件，只替换分页参数，保证与列表同源同权限。
 */
export async function fetchAllListRows(
  meta: ListFetchMeta,
  maxRows = MAX_LIST_EXPORT_ROWS,
): Promise<{ rows: unknown[]; total: number; truncated: boolean }> {
  const parsed = new URL(meta.url, typeof window !== "undefined" ? window.location.origin : "http://localhost");
  const style = pagingStyleOf(parsed.searchParams);
  const first = await fetchPage(withPaging(meta.url, style, 1, EXPORT_PAGE_SIZE));
  const total = Math.max(first.total, first.rows.length);
  const limit = Math.min(total, maxRows);
  if (limit <= first.rows.length || first.rows.length === 0) {
    return { rows: first.rows.slice(0, limit), total, truncated: total > limit };
  }
  // 服务端可能把 `_size` 夹到更小值：以第一页实际条数为准，避免漏页。
  const pageSize = first.rows.length < EXPORT_PAGE_SIZE ? first.rows.length : EXPORT_PAGE_SIZE;
  const pages = Math.ceil(limit / pageSize);
  const rest = new Array<unknown[]>(Math.max(0, pages - 1));
  let nextPage = 2;
  const worker = async () => {
    for (;;) {
      const page = nextPage;
      nextPage += 1;
      if (page > pages) return;
      const data = await fetchPage(withPaging(meta.url, style, page, pageSize));
      rest[page - 2] = data.rows;
      if (data.rows.length === 0) return;
    }
  };
  await Promise.all(Array.from({ length: Math.min(EXPORT_CONCURRENCY, Math.max(0, pages - 1)) }, worker));
  const rows = [...first.rows];
  for (const part of rest) {
    if (!part) continue;
    rows.push(...part);
    if (rows.length >= limit) break;
  }
  return { rows: rows.slice(0, limit), total, truncated: total > limit };
}

/** 把可见列与记录映射为 IEH 导出矩阵。 */
export function buildExportMatrix<T extends object>(
  columns: AutoExportColumn<T>[],
  rows: readonly T[],
): string[][] {
  return rows.map((record, index) => columns.map((column) => {
    try {
      return column.read(record, index);
    } catch {
      return "";
    }
  }));
}

/**
 * 调用 adm 的统一渲染代理导出（内部走 IEH 渲染/台账/下载）。
 * 只发送格式化后的表格文本，不携带业务库查询能力。
 */
export async function exportMatrixViaAdm(
  title: string,
  columns: AutoExportColumn<any>[],
  rows: readonly any[],
  format: AutoExportFormat,
): Promise<{ filename: string; rowCount: number }> {
  if (columns.length === 0) throw new Error("当前没有可导出的列");
  const matrix = buildExportMatrix(columns, rows);
  const fileName = `${title}-${stamp()}.${format}`;
  const { blob, filename } = await postExportBlob({
    format,
    columns: columns.map((column) => column.label),
    rows: matrix,
    fileName,
  }, fileName);
  saveBlob(blob, filename);
  return { filename, rowCount: rows.length };
}
