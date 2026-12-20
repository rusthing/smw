/**
 * # 壳身份与跨壳跳转
 *
 * 聚合应用（`adm_app.kind = 2`）的侧栏里会出现「指向别的应用的菜单」——引用行。
 * 点它不能走本壳的 `navigate()`：对方的页面组件根本没登记在本壳的 registry 里，
 * 结果是白屏或者 `NotFound`。得拼出对方壳的地址整页跳过去。
 *
 * 地址拼接靠 `/me` 下发的两个字段：`refAppHomeUrl`（来源应用的入口前缀，
 * 形如 `/jobx-web/`）与行内的 `path`（来源菜单自己的路由路径，形如 `/jobs`）。
 *
 * 跳法在两种运行方式下不同：
 *
 * - 独立站（浏览器直接开 `/adm-web/`）：`location.assign`，当前标签换过去。
 *   同源不同路径，`localStorage` 是同一份，登录态自动带过去；
 * - 联邦窗口（uiam 桌面里嵌的页面）：`window.open` 开新标签。窗口里是
 *   `MemoryRouter`，路由被关在窗口内部，整页跳会把宿主窗口一起带走。
 *
 * 「我在哪」不能靠构建期环境变量判：联邦入口与独立入口共用同一份产物，
 * `import.meta.env` 在构建期固定，同一份 JS 既是独立站又是 remote。所以用一个
 * 模块级标记，联邦入口加载时写一次。
 */

import { appConfig } from "@/app.config";
import { registerAppScopeClass } from "@/lib/kit-scope";

// 元件层（弹层门户）需要端作用域类名，但元件不能 import app.config（不是每个 profile 都有）
registerAppScopeClass(appConfig.scopeClass);

export type ShellKind = "standalone" | "federation";

let kind: ShellKind = "standalone";

/** 联邦入口在模块加载时调用一次；独立入口不调用，默认就是 standalone。 */
export function markFederated(): void {
  kind = "federation";
}

export function shellKind(): ShellKind {
  return kind;
}

/**
 * 本壳的应用编码，构建期常量（`VITE_APP_CODE`），与 `adm_app.code` 对齐。
 *
 * 不用 `window.location.pathname` 反推：联邦窗口的地址栏是宿主的，反推必错。
 * 未配置时按「引用行都算跨壳」处理——宁可整页跳一次，也不要 `navigate()` 到 404。
 */
export const APP_CODE: string = appConfig.code;

/** 判断一行是否需要出壳：只看它是不是引用行、来源应用是不是自己。 */
export interface RefMenuLike {
  path: string;
  linkType?: number;
  refAppCode?: string;
  refAppHomeUrl?: string;
}

export function isCrossShell(menu: RefMenuLike, appCode: string = APP_CODE): boolean {
  const code = (menu.refAppCode ?? "").trim();
  if (!code) return false;
  return appCode ? code !== appCode : true;
}

/**
 * 跨壳行的落点地址；同壳或非引用行返回 `null`（按原类型走本壳路由）。
 *
 * `refAppHomeUrl` 为空意味着承载壳没配（`adm_app.home_url` 缺失）。此时拼不出
 * 地址，调用方必须把这一行当作不可导航：`perm-sync` 巡检会把这种配置报成
 * 「引用行无承载壳」，`nav.ts` 则按目录处理，由 `pruneNav` 剪掉，别让它退化成
 * 一条指回本壳的假入口。
 */
export function crossShellUrlOf(menu: RefMenuLike, appCode: string = APP_CODE): string | null {
  // 外链 / iframe 的 `path` 本身就是一个绝对地址，到哪儿都一样开，不必拼壳地址。
  if (menu.linkType != null && menu.linkType !== 1) return null;
  if (!isCrossShell(menu, appCode)) return null;
  const base = (menu.refAppHomeUrl ?? "").trim();
  if (!base) return null;
  const path = (menu.path ?? "").trim();
  if (/^https?:\/\//i.test(base)) {
    return new URL(path.replace(/^\/+/, ""), base.endsWith("/") ? base : `${base}/`).toString();
  }
  if (base.startsWith("/")) {
    const root = base.replace(/\/+$/, "");
    if (!path) return `${root}/`;
    return `${root}${path.startsWith("/") ? path : `/${path}`}`;
  }
  return null;
}

/**
 * 统一跳转入口：侧栏、命令面板、快捷入口都调它，别再各自 `navigate()`。
 *
 * 手里有 `<a>` 的地方（侧栏）直接给 `href`，让中键 / ⌘ 点击仍能新开；
 * 这里是程序化触发用的那一半。
 */
export function openJump(url: string): void {
  if (shellKind() === "federation") {
    window.open(url, "_blank", "noopener,noreferrer");
  } else {
    // 站内换壳：整页重新引导，登录态沿用同一个 localStorage
    window.location.assign(url);
  }
}