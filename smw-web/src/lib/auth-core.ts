/*!
 * rusthing-auth-core v1.3.0
 *
 * 六端共用的无 UI 认证内核。各仓库按原样复制本文件与 `sm3.ts`，不要各自改逻辑；
 * 升级时整体替换，并同步修改上面的版本号。
 *
 * 约定：
 * 1. 是否需要登录由**构建期**的 `VITE_AUTH_MODE` 决定，缺省按 `required` 处理；
 *    `disabled` 只在开发环境使用，请求固定带 `X-User-Id: 0`（系统账号），不带令牌。
 * 2. 六端使用同一个 localStorage key，同一浏览器下登录态可以互相复用。
 * 3. 登录/登出/过期广播的行为集中在这里，各端只负责登录页外观与路由承接。
 * 4. v1.2.0 起 Web 端认证走 adm 下发的 HttpOnly Cookie，本地不再存令牌；
 *    Unity / 移动 App 不走本模块，仍用登录 JSON 里的 token 发 Bearer。
 */

import { sm3 } from "./sm3";

/** 认证模式：缺省按 required（生产环境）处理，避免漏配就变成免登录 */
export type AuthMode = "required" | "disabled";

const rawMode = String(import.meta.env.VITE_AUTH_MODE ?? "required").trim().toLowerCase();

/** 当前构建的认证模式 */
export const AUTH_MODE: AuthMode = rawMode === "disabled" ? "disabled" : "required";

/** 是否必须登录 */
export const AUTH_REQUIRED = AUTH_MODE === "required";

/** 统一会话 key */
export const SESSION_KEY = "adm.auth.session";

/** 会话失效广播事件名 */
export const SESSION_EXPIRED_EVENT = "rusthing:session-expired";

/** 开发免登录模式下的固定系统账号 */
export const DEV_USER_ID = "0";

/**
 * 认证接口一律带上 Cookie。
 *
 * 同源时浏览器默认就会带；把 `VITE_AUTH_BASE` 配成绝对地址（跨源连远端）时
 * 必须显式 `include`，否则登录响应里的 Set-Cookie 存不下、后续请求也不带它，
 * 表现为「登录成功但每个接口 401」。跨源场景还需要服务端允许凭据（CORS）。
 */
const CREDENTIALS: RequestCredentials = "include";

/**
 * adm 网关服务前缀。
 *
 * 兼容历史上直接写到 `/adm` 的配置（如 `/adm-rs-svr/adm`）：这里统一去掉末尾
 * `/adm`，下面的登录 / me / 登出再补 `/adm/auth/*`，避免双写。
 */
const rawAuthBase = String(import.meta.env.VITE_AUTH_BASE ?? "")
  .trim()
  .replace(/\/+$/, "");
export const AUTH_BASE = /(^|\/)adm$/.test(rawAuthBase)
  ? rawAuthBase.slice(0, -4).replace(/\/+$/, "")
  : rawAuthBase;

/**
 * 设备标识（v1.3.0）
 *
 * 首次登录由服务端签发并随登录结果返回，这里持久化后每次登录原样回传。
 * 服务端按「同一用户 + 同一设备」顶号：换浏览器、清缓存等于换设备，
 * 旧会话不会被顶掉，靠空闲超时自己结束。
 * 它只用于会话分组，**不是凭证**，不要拿它做任何鉴权判断。
 */
const DEVICE_KEY = "rusthing.auth.device";

/** 读取本机设备标识；没有或存储不可用时返回空串（服务端会重新签发） */
export function readDeviceId(): string {
  try {
    return localStorage.getItem(DEVICE_KEY) ?? "";
  } catch {
    return "";
  }
}

/** 保存服务端下发的设备标识；空值不覆盖已有值 */
function saveDeviceId(deviceId: unknown): void {
  const value = typeof deviceId === "string" ? deviceId.trim() : "";
  if (!value) return;
  try {
    localStorage.setItem(DEVICE_KEY, value);
  } catch {
    /* 存储被禁用时本次仍可用，下次登录退化为新设备 */
  }
}

/** 登录会话（与服务端 `POST /adm/auth/login` 返回字段一致） */
export interface AuthSession {
  token: string;
  tokenType: string;
  expireMs: string;
  userId: string;
  name: string;
  nickName?: string;
  /** 账号头像相对路径（`/oss-rs-svr/oss/file/preview/{refid}.{ext}`）；空表示没设 */
  accountAvatar?: string;
  loginPswdDefault: boolean;
  /** 当前账号是否已设置审核口令 */
  auditPswdSet: boolean;
  loginLogId: string;
}

/** 开发免登录会话：不落盘，只用于让界面按「已登录」渲染 */
const DEV_SESSION: AuthSession = {
  token: "",
  tokenType: "",
  expireMs: "9999999999999",
  userId: DEV_USER_ID,
  name: "system",
  nickName: "系统账号",
  accountAvatar: undefined,
  loginPswdDefault: false,
  // 开发免登录没有真实账号，固定视为已设置，避免顶部一直挂着未设置提示。
  auditPswdSet: true,
  loginLogId: "0",
};

/** 登录失败 */
export class AuthError extends Error {
  /** 服务端业务编码 */
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = "AuthError";
    this.code = code;
  }
}

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* localStorage 被禁用时不影响本次会话（刷新后会要求重新登录） */
  }
}

function remove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

/** 本地判定会话是否过期；免登录模式下永远视为有效 */
export function isExpired(session: AuthSession | null): boolean {
  if (!AUTH_REQUIRED) return false;
  if (!session) return true;
  const expire = Number(session.expireMs);
  return !Number.isFinite(expire) || expire <= Date.now();
}

/** 读取会话；免登录模式返回固定的系统账号会话 */
export function readSession(): AuthSession | null {
  if (!AUTH_REQUIRED) return DEV_SESSION;
  const session = readJson<AuthSession>(SESSION_KEY);
  if (!session?.userId) return null;
  if (isExpired(session)) {
    clearSession();
    notifySessionExpired();
    return null;
  }
  return session;
}

/** 保存会话；免登录模式不落盘 */
export function saveSession(session: AuthSession): void {
  if (!AUTH_REQUIRED) return;
  writeJson(SESSION_KEY, session);
}

/** 清除会话；免登录模式无需清除（始终是系统账号） */
export function clearSession(): void {
  if (!AUTH_REQUIRED) return;
  remove(SESSION_KEY);
}

/**
 * 后端返回 401 / `ADM00005` 时统一调用。
 *
 * 与 {@link clearSession} 的区别是**不区分认证模式**：即使构建成 disabled，
 * 后端仍然可能拒绝请求；此时必须真的把本地残留会话清掉并通知界面回登录页，
 * 不能让页面停在「看起来已登录、点什么都报错」的状态。
 */
export function handleUnauthorized(): void {
  remove(SESSION_KEY);
  notifySessionExpired();
}

/**
 * 请求头：Web 端什么都不带（HttpOnly Cookie 自动附带，网关验签后注入
 * `X-User-Id`）；仅 dev 免登录带 `X-User-Id: 0`。
 * 前端不能自带身份头——网关会无条件剥离并重写。
 */
export function authHeaders(): Record<string, string> {
  // Web 端由 adm 登录写入 HttpOnly Cookie，浏览器按同源策略自动带上；
  // 前端不再经手令牌，XSS 读不到它。Unity / 移动 App 不走本模块，直接发 Bearer。
  if (!AUTH_REQUIRED) {
    return { "X-User-Id": DEV_USER_ID };
  }
  return {};
}

/**
 * 非 fetch 通道的 URL 保持不变：HttpOnly Cookie 会被 <img> / <a download> /
 * WebSocket / EventSource 自动带上，不需要再往 query 里塞令牌。
 * 保留这个导出只是为了各端调用点不用改；跨源 URL 也原样返回，不外送任何凭据。
 */
export function authUrl(url: string): string {
  return url;
}

/** 订阅会话失效（HTTP 401 或本地过期）；返回取消订阅函数 */
export function subscribeSessionExpired(handler: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(SESSION_EXPIRED_EVENT, handler);
  return () => window.removeEventListener(SESSION_EXPIRED_EVENT, handler);
}

/** 广播会话失效；disabled 也要广播，交给界面清状态并弹登录页 */
export function notifySessionExpired(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
}

/**
 * 读取当前用户与权限（`GET /adm/auth/me`）。
 *
 * 各端登录后可以用它校验会话，或交给上层缓存菜单/权限；失败时按 401 处理。
 */
export async function fetchMe<T>(): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${AUTH_BASE}/adm/auth/me`, {
      credentials: CREDENTIALS,
      method: "GET",
      headers: { Accept: "application/json", ...authHeaders() },
    });
  } catch (error) {
    throw new AuthError(`读取用户信息失败：${error instanceof Error ? error.message : String(error)}`);
  }

  const text = await response.text();
  let payload: Ro<T> | undefined;
  try {
    payload = text ? (JSON.parse(text) as Ro<T>) : undefined;
  } catch {
    payload = undefined;
  }
  if (response.status === 401 || payload?.code === "ADM00005") {
    handleUnauthorized();
    throw new AuthError("登录状态已失效，请重新登录", payload?.code);
  }
  if (!response.ok || !payload || payload.result !== 1) {
    throw new AuthError(payload?.msg || `HTTP ${response.status}`, payload?.code);
  }
  return payload.extra as T;
}

/**
 * 过期定时检查：长时间停留在页面时，令牌到期也能及时回登录页。
 *
 * disabled 模式没有真实令牌，直接返回空停止函数。
 */
export function startSessionWatch(intervalMs = 60_000): () => void {
  if (!AUTH_REQUIRED || typeof window === "undefined") return () => {};
  const timer = window.setInterval(() => {
    const session = readJson<AuthSession>(SESSION_KEY);
    if (session && isExpired(session)) {
      remove(SESSION_KEY);
      notifySessionExpired();
    }
  }, intervalMs);
  return () => window.clearInterval(timer);
}

interface Ro<T> {
  result?: number;
  msg?: string;
  code?: string;
  detail?: string;
  extra?: T;
}

interface LoginExtra {
  token: string;
  tokenType: string;
  expireMs: number | string;
  userId: number | string;
  name: string;
  nickName: string;
  accountAvatar?: string;
  loginPswdDefault: boolean;
  auditPswdSet: boolean;
  loginLogId: string;
  /** 服务端下发的设备标识（雪花 ID 的字符串形式） */
  deviceId?: string;
}

/** 登录失败时按业务码给出可读文案；未知码回落到服务端 msg */
export function loginErrorText(error: Ro<unknown>): string {
  switch (error.code) {
    case "ADM00001":
      return "账号或密码错误";
    case "ADM00002":
      return "账号已被锁定，请稍后再试";
    case "ADM00003":
      return "账号已被禁用";
    case "ADM00004":
      return "账号已过期";
    case "ADM00012":
      return "当前同时在线人数已达上限，请稍后再试";
    default:
      return error.msg || "登录失败";
  }
}

/**
 * 账号密码登录（SM3 两段式：前端只做一次 SM3，服务端再套盐）。
 * 成功后落盘会话并返回；失败抛 {@link AuthError}。
 */
export async function loginWithPassword(account: string, password: string): Promise<AuthSession> {
  if (!AUTH_REQUIRED) {
    return DEV_SESSION;
  }
  let response: Response;
  try {
    response = await fetch(`${AUTH_BASE}/adm/auth/login`, {
      credentials: CREDENTIALS,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        account: account.trim(),
        loginPswd: sm3(password),
        // 首次为空，服务端签发后由下面的 saveDeviceId 落盘
        deviceId: readDeviceId() || undefined,
        clientType: "web",
      }),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new AuthError(`登录请求失败：${reason}`);
  }

  const text = await response.text();
  let payload: Ro<LoginExtra> | undefined;
  try {
    payload = text ? (JSON.parse(text) as Ro<LoginExtra>) : undefined;
  } catch {
    payload = undefined;
  }
  if (!response.ok) {
    throw new AuthError(payload?.msg || `HTTP ${response.status}`, payload?.code);
  }
  if (!payload || payload.result !== 1 || !payload.extra) {
    throw new AuthError(loginErrorText(payload ?? {}), payload?.code);
  }

  // 首次登录服务端才发设备标识，之后回传的就是它。
  saveDeviceId(payload.extra.deviceId);

  const session: AuthSession = {
    // 令牌只留在 HttpOnly Cookie 里；Web 端不落 localStorage。
    // JSON 里的 token 仍由 Unity / 移动 App 自己取用。
    token: "",
    tokenType: payload.extra.tokenType,
    expireMs: String(payload.extra.expireMs),
    userId: String(payload.extra.userId),
    name: payload.extra.name,
    nickName: payload.extra.nickName,
    accountAvatar: payload.extra.accountAvatar,
    loginPswdDefault: payload.extra.loginPswdDefault,
    auditPswdSet: payload.extra.auditPswdSet,
    loginLogId: payload.extra.loginLogId,
  };
  saveSession(session);
  return session;
}

/** 登出：先通知服务端作废令牌，再清本地；服务端失败也保证本地已登出 */
export async function logoutRemote(): Promise<void> {
  if (!AUTH_REQUIRED) {
    clearSession();
    return;
  }
  try {
    // Cookie 通道下前端没有令牌可判，始终请求服务端清会话 / 清 Cookie。
    await fetch(`${AUTH_BASE}/adm/auth/logout`, {
      method: "POST",
      credentials: CREDENTIALS,
      headers: { ...authHeaders(), "Content-Type": "application/json" },
    });
  } catch {
    /* 网络或服务端异常不阻塞本地登出 */
  } finally {
    clearSession();
  }
}
