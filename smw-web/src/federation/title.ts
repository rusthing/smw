import type { AdmMenuContract } from "@/lib/adm-contract";

/**
 * 联邦窗口的页面标题：宿主（uiam）用它给窗口标签命名。
 *
 * 取法与各端一致：先看静态路径，再在后端菜单里找最长的路径前缀，
 * 都匹配不上用应用名兜底。不要按 `pathname.startsWith` 随便取第一条——
 * 菜单顺序由后端返回，短前缀会把子页面标题盖掉。
 */
const STATIC_TITLES: Record<string, string> = {
  "/": "状态机工作流",
  "/profile": "个人中心",
  "/login": "登录",
};

const FALLBACK_TITLE = "状态机工作流";

function normalize(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

export function titleOfPath(pathname: string, menus: AdmMenuContract[] = []): string {
  const path = normalize(pathname || "/");
  if (STATIC_TITLES[path]) return STATIC_TITLES[path];
  let best: AdmMenuContract | undefined;
  let bestLength = -1;
  for (const menu of menus) {
    if (menu.linkType !== 1 || menu.enabled === false) continue;
    const candidate = normalize(menu.path || "");
    if (!candidate || candidate === "/") continue;
    if ((path === candidate || path.startsWith(`${candidate}/`)) && candidate.length > bestLength) {
      best = menu;
      bestLength = candidate.length;
    }
  }
  return best?.name ?? FALLBACK_TITLE;
}
