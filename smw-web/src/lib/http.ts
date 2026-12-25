import { authHeaders, handleUnauthorized } from "@/lib/auth-core";
import { restoreU64 } from "@/lib/u64";
import type { PageQuery, Ro } from "@/lib/api-types";
import { rememberListResponse } from "@/lib/list-meta";

/**
 * 单一 baseURL + 每服务独立 client。
 *
 * 开发期 vite proxy 按业务首段（`/dtw`、`/alarm`、`/adm` 等）直连，`VITE_*_PREFIX` 留空；
 * 生产同源网关按 `/{svc-name}` 转发，`VITE_*_PREFIX` 配服务名（如 `/dtwrs-svr`），
 * 拼出来是 `/dtwrs-svr/dtw`。前缀不写死在请求路径里，各端共用这一套拼法。
 */
const API_BASE = (import.meta.env.VITE_API_BASE ?? "").replace(/\/+$/, "");

/** 通用 request 的业务前缀；adm 账户请求可通过 baseUrl 覆盖。 */
export { API_BASE };

/**
 * 组装服务根路径：网关服务名前缀 + 业务路由首段。
 *
 * 开发期没有前缀，得到 `/dtw`；生产得到 `/dtwrs-svr/dtw`。业务接口路径只写
 * 服务内相对路径（如 `/alarm-sim/run`），不重复首段。
 */
export function serviceBase(gatewayPrefix: string | undefined, path: string): string {
  const prefix = (gatewayPrefix ?? "").trim().replace(/\/+$/, "");
  return `${prefix}${path}`;
}

export class ApiError extends Error {
  readonly result?: number;
  readonly code?: string;
  readonly detail?: string;
  readonly status: number;

  constructor(message: string, options: { result?: number; code?: string; detail?: string; status?: number } = {}) {
    super(message);
    this.name = "ApiError";
    this.result = options.result;
    this.code = options.code;
    this.detail = options.detail;
    this.status = options.status ?? 0;
  }
}

export interface RequestOptions extends Omit<RequestInit, "body"> {
  body?: unknown;
  /** 跳过空值的 query 序列化；也可直接把查询串拼在 path 上。 */
  query?: PageQuery;
  /** disabled 模式下是否带 X-User-Id；登录 / 登出等 adm 会话接口可关闭。 */
  userHeader?: boolean;
  /** 覆盖业务 API 基址；adm 账户接口使用独立的 AUTH_BASE。 */
  baseUrl?: string;
}

/** 把查询对象拼成 query string，跳过空值；数组按同名参数重复展开（`?ids=a&ids=b`）。 */
export function toQueryString(query?: PageQuery): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item === undefined || item === null || item === "") continue;
        params.append(key, String(item));
      }
    } else {
      params.set(key, String(value));
    }
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

type UnauthorizedHandler = () => void;
let unauthorizedHandler: UnauthorizedHandler | null = null;

/** 优先交给 AuthContext 清 session/query；未注册时退回 auth-core 的全局失效广播。 */
function notifyUnauthorized(): void {
  if (unauthorizedHandler) unauthorizedHandler();
  else handleUnauthorized();
}

/** 注册 401 回调（清会话与查询缓存）；返回注销函数。 */
export function onUnauthorized(handler: UnauthorizedHandler): () => void {
  unauthorizedHandler = handler;
  return () => {
    if (unauthorizedHandler === handler) unauthorizedHandler = null;
  };
}

type SendOptions = Omit<RequestOptions, "query" | "baseUrl">;

/** 发送请求并拆 Ro 信封；HTTP 非 2xx、`result !== 1` 一律抛 ApiError。 */
async function send<T>(url: string, options: SendOptions = {}): Promise<T | undefined> {
  const { body, headers: inputHeaders, userHeader = true, ...rest } = options;
  const headers = new Headers(inputHeaders);

  if (body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  // 统一从 auth-core 取认证头：required 模式带 Bearer，disabled 模式固定 X-User-Id=0。
  for (const [name, value] of Object.entries(authHeaders())) {
    if (name === "X-User-Id" && !userHeader) continue;
    headers.set(name, value);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      ...rest,
      // 认证走 adm 下发的 HttpOnly Cookie，浏览器只在带凭据时才会自动附带
      credentials: "include",
      headers,
      body: body === undefined ? undefined : restoreU64(JSON.stringify(body)),
    });
  } catch (error) {
    // 面向用户的文案说人话；URL 与底层错误留 detail，排查时展开 / 看控制台。
    throw new ApiError("网络异常，无法连接服务，请检查网络后重试", {
      status: 0,
      detail: `${url}：${error instanceof Error ? error.message : "网络错误"}`,
    });
  }

  // 先处理 401 再解析响应体：网关/登录页可能返回空体或 HTML，不能让 JSON 解析
  // 错误抢先阻断会话清理。
  if (response.status === 401) notifyUnauthorized();

  const text = await response.text();
  let payload: Ro<T> | null = null;
  if (text) {
    try {
      payload = JSON.parse(text) as Ro<T>;
    } catch {
      throw new ApiError(`接口返回的不是 JSON（HTTP ${response.status}）`, {
        status: response.status,
        detail: text.slice(0, 200),
      });
    }
  }

  if (!response.ok) {
    const statusHint =
      response.status === 401
        ? "登录状态已失效，请重新登录"
        : response.status === 403
          ? "当前账号没有执行该操作的权限"
          : response.status >= 500
            ? "服务暂时不可用，请稍后重试"
            : `请求失败（HTTP ${response.status}）`;
    throw new ApiError(payload?.msg || statusHint, {
      status: response.status,
      result: payload?.result,
      code: payload?.code,
      detail: payload?.detail,
    });
  }
  if (!payload) {
    throw new ApiError("服务器没有返回内容，请稍后重试", { status: response.status });
  }
  if (payload.result !== 1) {
    // 少数认证接口在 HTTP 200 中用 ADM00005 表示会话失效，语义与 401 一致。
    if (payload.code === "ADM00005") notifyUnauthorized();
    throw new ApiError(payload.msg || "操作没有成功，请稍后重试", {
      status: response.status,
      result: payload.result,
      code: payload.code,
      detail: payload.detail,
    });
  }
  // 记下列表响应的请求 URL：SpecTable 导出当前筛选结果时沿用同一查询口径。
  if (String(rest.method ?? "GET").toUpperCase() === "GET") {
    rememberListResponse(payload.extra, url);
  }
  return payload.extra;
}

/**
 * adm/kit 兼容的通用请求：path 拼到 API_BASE（或显式 baseUrl），query 自动序列化。
 * 请求体与 createClient 一样经过 restoreU64，RawU64 不会被转成 Number。
 */
export async function request<T>(path: string, options: RequestOptions = {}): Promise<T | undefined> {
  const { query, baseUrl = API_BASE, ...rest } = options;
  const requestBase = baseUrl.replace(/\/+$/, "");
  const url = `${requestBase}${path}${toQueryString(query)}`;
  return send<T>(url, rest);
}

export interface ServiceClient {
  readonly base: string;
  get<T>(path: string, query?: PageQuery): Promise<T | undefined>;
  post<T>(path: string, body?: unknown): Promise<T | undefined>;
  put<T>(path: string, body?: unknown): Promise<T | undefined>;
  delete<T>(path: string): Promise<T | undefined>;
}

/** 以服务根路径（`/dtw`、`/dtwrs-svr/dtw` 等）创建 client；path 只写服务内路径。 */
export function createClient(base: string): ServiceClient {
  const root = `${API_BASE}${base}`.replace(/\/+$/, "");
  return {
    base: root,
    get: <T>(path: string, query?: PageQuery) => send<T>(`${root}${path}${toQueryString(query)}`),
    post: <T>(path: string, body?: unknown) => send<T>(`${root}${path}`, { method: "POST", body }),
    put: <T>(path: string, body?: unknown) => send<T>(`${root}${path}`, { method: "PUT", body }),
    delete: <T>(path: string) => send<T>(`${root}${path}`, { method: "DELETE" }),
  };
}

export interface DownloadedFile {
  blob: Blob;
  filename: string;
  contentType: string;
}

function filenameFromContentDisposition(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
    } catch {
      /* 编码异常时回落到普通 filename */
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain?.[1]?.trim() || null;
}

/** 允许作为导出文件保存的响应类型（网关或 SPA 回退到 200 HTML 时不能当附件落盘）。 */
const DOWNLOAD_CONTENT_TYPES = [
  "application/octet-stream",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
  "text/csv",
  "application/csv",
];

export function isAllowedDownloadContentType(contentType: string): boolean {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return DOWNLOAD_CONTENT_TYPES.includes(mime);
}

/**
 * 发起文件下载请求（POST JSON，响应为二进制附件流）。
 *
 * 与 `request` 共用认证头、401 失效广播和统一错误拆包；不同之处是成功响应不是
 * `Ro` JSON，而是 `Content-Disposition` + 文件字节，由调用方保存为本地文件。
 */
export async function downloadFile(
  path: string,
  options: { method?: string; body?: unknown; fallbackName?: string; baseUrl?: string } = {},
): Promise<DownloadedFile> {
  const base = (options.baseUrl ?? API_BASE).replace(/\/+$/, "");
  const url = `${base}${path}`;
  const headers = new Headers({ Accept: "application/octet-stream, application/json" });
  if (options.body !== undefined) headers.set("Content-Type", "application/json");
  for (const [name, value] of Object.entries(authHeaders())) headers.set(name, value);

  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method ?? "POST",
      credentials: "include",
      headers,
      body: options.body === undefined ? undefined : restoreU64(JSON.stringify(options.body)),
    });
  } catch (error) {
    throw new ApiError("网络异常，无法连接服务，请检查网络后重试", {
      status: 0,
      detail: `${url}：${error instanceof Error ? error.message : "网络错误"}`,
    });
  }
  if (response.status === 401) notifyUnauthorized();

  const contentType = response.headers.get("content-type") ?? "";
  if (!response.ok || contentType.toLowerCase().includes("application/json")) {
    const text = await response.text();
    let payload: Ro<unknown> | null = null;
    try {
      payload = text ? (JSON.parse(text) as Ro<unknown>) : null;
    } catch {
      payload = null;
    }
    if (payload?.code === "ADM00005") notifyUnauthorized();
    const statusHint =
      response.status === 401
        ? "登录状态已失效，请重新登录"
        : response.status === 403
          ? "当前账号没有执行该操作的权限"
          : response.status >= 500
            ? "服务暂时不可用，请稍后重试"
            : `导出失败（HTTP ${response.status}）`;
    throw new ApiError(payload?.msg || statusHint, {
      status: response.status,
      result: payload?.result,
      code: payload?.code,
      detail: payload?.detail,
    });
  }

  if (!isAllowedDownloadContentType(contentType)) {
    throw new ApiError("服务返回了非文件内容，导出已取消", {
      status: response.status,
      detail: `Content-Type: ${contentType || "(空)"}`,
    });
  }

  const blob = await response.blob();
  const filename =
    filenameFromContentDisposition(response.headers.get("content-disposition")) ??
    options.fallbackName ??
    "导出文件";
  return { blob, filename, contentType };
}
