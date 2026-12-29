/**
 * 通用列表导入：浏览器 → adm 代理 → IEH 数据面导入（校验回调）→ 业务新增接口。
 *
 * 流程：上传文件（挂 IEH 文件台账）→ 解析预览（列映射与类型校验，不落库）→ 发起导入
 * （IEH 分批回调 adm `/adm/import/callback/{token}`，adm 逐行转发到目标服务的新增接口）
 * → 轮询执行状态 → 失败行下载错误报告。浏览器不直连 IEH 能力面，也不需要 IEH 权限。
 */
import { AUTH_BASE, authHeaders, handleUnauthorized } from "@/lib/auth-core";
import { saveBlob } from "@/lib/list-export";

export type ImportFileFormat = "csv" | "xlsx";
/** 列值类型：0 文本 / 1 整数 / 2 小数 / 3 布尔 / 4 时间（与 IEH MappingKind 同码）。 */
export type ImportColumnKind = 0 | 1 | 2 | 3 | 4;

/** 导入列：label 是文件表头（模板上写的列名），field 是业务字段名（新增接口 DTO 字段）。 */
export interface ListImportColumn {
  label: string;
  field: string;
  /** 值类型（缺省 0 文本） */
  kind?: ImportColumnKind;
  /** 必填：空值时 IEH 记行级错误 */
  required?: boolean;
}

/** 列表接入导入的配置：导到哪个服务的新增接口、有哪些列。 */
export interface ListImportConfig {
  /** 目标服务：服务代号（如 `adm` / `alarm` / `dtw`），也接受注册表服务码（如 `alarm-svr`） */
  service: string;
  /** 目标服务的新增接口路径（如 `/adm/user`），必须是该服务已登记的新增接口 */
  addPath: string;
  /** 列映射（也是导入模板的列，顺序即模板列顺序） */
  columns: ListImportColumn[];
  /** 导入对象名（如「用户」），用于标题与提示 */
  title: string;
}

/**
 * 以列表的新增接口（`POST {prefix}`）为导入目标的便捷配置：
 * 服务代号取前缀首段（如 `/adm/org-type` → `adm`），新增接口就是前缀本身。
 */
export function listImportConfig(options: {
  prefix: string;
  title: string;
  columns: readonly ListImportColumn[];
}): ListImportConfig {
  const service = options.prefix.split("/").filter(Boolean)[0] ?? "";
  return { service, addPath: options.prefix, columns: [...options.columns], title: options.title };
}

/** 列映射 JSON（与 IEH ColumnMapping 同构）。 */
export function buildImportColumnJson(columns: readonly ListImportColumn[]): string {
  return JSON.stringify(columns.map((column) => ({
    source: column.label,
    target: column.field,
    kind: column.kind ?? 0,
    required: Boolean(column.required),
    // 可空列空单元格写 NULL：否则文本列会送空串 `""`，目标 DTO 的 Option<u64> 反序列化失败、
    // 带 @len/@check 的字段（手机号、邮箱等）也会被判不合法；必填列保持默认，空值由 IEH 报必填。
    ...(column.required ? {} : { emptyAction: 1 }),
  })));
}

/** 按扩展名判定导入文件格式（只支持 csv / xlsx）。 */
export function importFormatOf(fileName: string): ImportFileFormat | null {
  const lower = fileName.trim().toLowerCase();
  if (lower.endsWith(".csv")) return "csv";
  if (lower.endsWith(".xlsx")) return "xlsx";
  return null;
}

/** 与 list-export 同一口径：兼容 AUTH_BASE 是否带 `/adm` 后缀的两种历史写法。 */
function importUrl(path: string): string {
  const base = AUTH_BASE.replace(/\/+$/, "");
  return /(^|\/)adm$/.test(base) ? `${base}/import/${path}` : `${base}/adm/import/${path}`;
}

interface RoPayload<T> {
  result?: number;
  msg?: string;
  extra?: T;
}

async function readRo<T>(response: Response, fallback: string): Promise<T> {
  if (response.status === 401) handleUnauthorized();
  const text = await response.text();
  let payload: RoPayload<T> | null = null;
  try {
    payload = text ? JSON.parse(text) as RoPayload<T> : null;
  } catch {
    payload = null;
  }
  if (!response.ok || !payload || payload.result !== 1) {
    if (payload?.msg) throw new Error(payload.msg);
    throw new Error(response.status === 403 ? "当前账号没有导入权限" : `${fallback}（HTTP ${response.status}）`);
  }
  return payload.extra as T;
}

async function postJson<T>(path: string, body: unknown, fallback: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(importUrl(path), {
      method: "POST",
      credentials: "include",
      headers: { Accept: "application/json", "Content-Type": "application/json", ...authHeaders() },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new Error(`网络异常：${error instanceof Error ? error.message : "请求失败"}`);
  }
  return readRo<T>(response, fallback);
}

export interface ImportUploadVo {
  fileId: string;
  name: string;
  size: string;
}

export interface ImportTemplateVo {
  name: string;
  contentType: string;
  size: string;
  base64: string;
}

export interface ImportPreviewVo {
  /** 目标列（业务字段名，与列映射 target 一致） */
  columns: string[];
  /** 样本行（全部文本；空值为空串） */
  rows: string[][];
  /** 解析 / 转换问题（预览仍成功返回，问题逐条列在这里） */
  messages: string[];
  /** 源数据行数（U64 序列化成字符串） */
  totalRows: string | number;
}

export interface ImportRunVo {
  runId: string;
}

export interface ImportRunStatusVo {
  id: string;
  /** 0 运行中 / 1 成功 / 2 部分成功 / 3 失败 */
  status: number;
  totalRows: number;
  successRows: number;
  failedRows: number;
  errorMsg?: string | null;
}

/** 上传导入源文件（经 adm 转存到 IEH 文件台账，归属应用 adm）。 */
export async function uploadImportFile(file: File): Promise<ImportUploadVo> {
  const form = new FormData();
  form.append("file", file, file.name);
  let response: Response;
  try {
    response = await fetch(importUrl("upload"), {
      method: "POST",
      credentials: "include",
      headers: { Accept: "application/json", ...authHeaders() },
      body: form,
    });
  } catch (error) {
    throw new Error(`网络异常，无法上传文件：${error instanceof Error ? error.message : "请求失败"}`);
  }
  return readRo<ImportUploadVo>(response, "上传导入文件失败");
}

function base64Bytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** 生成并保存导入模板（表头一行，按列映射顺序）。 */
export async function downloadImportTemplate(
  columns: readonly ListImportColumn[],
  format: ImportFileFormat = "xlsx",
): Promise<string> {
  const vo = await postJson<ImportTemplateVo>(
    "template",
    { format, columnJson: buildImportColumnJson(columns) },
    "生成导入模板失败",
  );
  if (!vo?.base64) throw new Error("导入模板内容为空");
  const bytes = base64Bytes(vo.base64);
  const name = vo.name || `导入模板.${format}`;
  saveBlob(new Blob([bytes], { type: vo.contentType || "application/octet-stream" }), name);
  return name;
}

export interface ImportPreviewInput {
  fileId: string;
  format: ImportFileFormat;
  columnJson: string;
}

/** 预览：按列映射解析文件并做类型校验（不写库）。 */
export async function previewImport(input: ImportPreviewInput): Promise<ImportPreviewVo> {
  return postJson<ImportPreviewVo>("preview", input, "解析导入文件失败");
}

export interface ImportRunInput extends ImportPreviewInput {
  service: string;
  addPath: string;
}

/** 发起导入：IEH 校验通过的行由 adm 回调逐行写入目标新增接口。 */
export async function runImport(input: ImportRunInput): Promise<ImportRunVo> {
  const { service, addPath, ...rest } = input;
  return postJson<ImportRunVo>("run", { ...rest, target: { service, addPath } }, "发起导入失败");
}

/** 查询导入执行状态。 */
export async function fetchImportRunStatus(runId: string): Promise<ImportRunStatusVo> {
  let response: Response;
  try {
    response = await fetch(importUrl(`run/${encodeURIComponent(runId)}`), {
      method: "GET",
      credentials: "include",
      headers: { Accept: "application/json", ...authHeaders() },
    });
  } catch (error) {
    throw new Error(`网络异常：${error instanceof Error ? error.message : "请求失败"}`);
  }
  return readRo<ImportRunStatusVo>(response, "查询导入进度失败");
}

function filenameFromHeader(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
    } catch {
      /* 编码异常时退回普通 filename */
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain?.[1]?.trim() || null;
}

/** 下载失败行明细（CSV）。业务失败以 Ro JSON 返回，不能当附件保存。 */
export async function downloadImportErrors(runId: string, fallbackName: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch(importUrl(`run/${encodeURIComponent(runId)}/errors/download`), {
      method: "GET",
      credentials: "include",
      headers: { Accept: "text/csv, application/json", ...authHeaders() },
    });
  } catch (error) {
    throw new Error(`网络异常：${error instanceof Error ? error.message : "请求失败"}`);
  }
  if (response.status === 401) handleUnauthorized();
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!response.ok || contentType.includes("application/json")) {
    let message = response.status === 403 ? "当前账号没有下载导入错误报告的权限" : `下载导入错误报告失败（HTTP ${response.status}）`;
    try {
      const text = await response.text();
      const payload = text ? JSON.parse(text) as { msg?: string } : null;
      if (payload?.msg) message = payload.msg;
    } catch {
      /* 保持通用文案 */
    }
    throw new Error(message);
  }
  const filename = filenameFromHeader(response.headers.get("content-disposition")) ?? fallbackName;
  saveBlob(await response.blob(), filename);
}