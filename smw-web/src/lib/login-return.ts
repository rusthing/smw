import { safeInternalPath } from "@/lib/utils";

/**
 * 独立业务端 401 后会把同源应用地址放进 returnUrl。只允许明确登记的应用
 * base，避免登录页变成任意站内路径跳转器；新增应用时在此显式登记。
 */
const CROSS_APP_RETURN_BASES = ["/smw-web/"] as const;
const KNOWN_APP_BASES = [
  "/adm-rs-web/", "/pong-web/", "/smw-web/", "/jobx-web/", "/dtw-web/",
  "/syn-web/", "/oss-web/", "/msg-web/", "/alarm-web/", "/dbz-web/",
  "/dcc-web/", "/ieh-web/", "/uiam-web/",
] as const;

function matchesBase(pathname: string, base: string): boolean {
  return pathname === base.slice(0, -1) || pathname.startsWith(base);
}

interface NormalizedReturnPath { pathname: string; suffix: string; path: string }

/**
 * 先分离 query/hash 再规范化 pathname。不能只看原始前缀：
 * `/smw-web/../pong-web/x` 经浏览器规范化后会离开登记的应用边界。
 */
function normalizeReturnPath(raw: string): NormalizedReturnPath | null {
  const safe = safeInternalPath(raw);
  if (!safe) return null;
  const suffixAt = safe.search(/[?#]/);
  const rawPathname = suffixAt >= 0 ? safe.slice(0, suffixAt) : safe;
  const suffix = suffixAt >= 0 ? safe.slice(suffixAt) : '';
  if (rawPathname.includes('//') || rawPathname.includes(';')) return null;

  for (const segment of rawPathname.split('/')) {
    let decoded = segment;
    // 网关/服务端可能再次解码（如 %252e），递归到稳定形式再判断。
    // 每轮成功解码都会缩短 %XX 序列；超过输入长度仍未稳定说明异常，直接拒绝。
    let stable = false;
    for (let round = 0; round <= segment.length + 1; round += 1) {
      let next: string;
      try {
        next = decodeURIComponent(decoded);
      } catch {
        return null;
      }
      if (next === decoded) { stable = true; break; }
      decoded = next;
    }
    if (!stable) return null;
    // 编码斜杠/反斜杠、matrix 参数与点段均保守拒绝，不做“善意规范化”。
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes(';')) return null;
    if (/[\u0000-\u001f\u007f]/.test(decoded)) return null;
  }

  let pathname: string;
  try {
    const url = new URL(safe, 'https://return.invalid');
    pathname = url.pathname;
  } catch {
    return null;
  }
  if (pathname.includes('//') || pathname.includes('\\')) return null;
  return { pathname, suffix, path: `${pathname}${suffix}` };
}

export interface LoginReturnTarget { path: string; crossApp: boolean }

export function commitLoginReturn(
  target: LoginReturnTarget,
  navigate: (path: string, options: { replace: true }) => void,
  assign: (path: string) => void,
): void {
  if (target.crossApp) assign(target.path);
  else navigate(target.path, { replace: true });
}

export function resolveLoginReturn(raw: string | null | undefined): LoginReturnTarget {
  const fallback = { path: "/", crossApp: false };
  const normalized = typeof raw === "string" ? normalizeReturnPath(raw) : null;
  if (!normalized || normalized.pathname === "/login") return fallback;
  const { pathname, suffix, path } = normalized;

  const crossApp = CROSS_APP_RETURN_BASES.some((base) => matchesBase(pathname, base));
  if (crossApp) return { path, crossApp: true };

  const admBase = "/adm-rs-web/";
  if (matchesBase(pathname, admBase)) {
    const routePathname = pathname === admBase.slice(0, -1)
      ? "/"
      : pathname.slice(admBase.length - 1);
    if (routePathname === "/login") return fallback;
    return { path: `${routePathname}${suffix}` || "/", crossApp: false };
  }
  // 未登记的其他应用不能交给 adm BrowserRouter；未知 *-web 前缀也保守拒绝。
  if (KNOWN_APP_BASES.some((base) => matchesBase(pathname, base)) || /^\/[^/]*-web(?:[^/]*)?(?:\/|$)/.test(pathname)) {
    return fallback;
  }
  return { path, crossApp: false };
}

/**
 * # 独立站的登录返回地址
 *
 * 各端 LoginPage 原来各写一份 `safeReturnUrl`（7 份几乎逐字相同，只在排版上漂移）。
 * 只接受站内绝对路径：拒绝 `//host`、反斜杠变形、控制字符，避免登录页被当成开放重定向；
 * 指回登录页自身的地址视为无效，统一回落到站点根。
 */
export function resolveSelfLoginReturn(raw?: string | null, fallback = "/"): string {
  const safe = safeInternalPath(raw);
  if (!safe) return fallback;
  const pathname = safe.split(/[?#]/)[0];
  if (!pathname || pathname === "/login" || pathname === "/login/") return fallback;
  return safe;
}
