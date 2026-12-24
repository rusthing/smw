/**
 * 独立站双主题（浅色 / 深色）。
 *
 * 暗色令牌写在 styles.css 的 `.adm-federated[data-theme="dark"]`。联邦窗口里 data-theme
 * 由 uiam 宿主按自己的外观设置传入，这里只负责独立站：
 *   读本地偏好 → 写到 #root（带 .adm-federated 作用域类）→ 记住用户的选择。
 * 只有 app.config 里声明了 `themeSwitch: true` 的端才启用——它的样式表里得有暗色令牌。
 */
export type ColorScheme = "light" | "dark";

const SCHEME_KEY = "rusthing.theme";

export function readColorScheme(): ColorScheme {
  try {
    return localStorage.getItem(SCHEME_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

export function writeColorScheme(scheme: ColorScheme): void {
  try {
    localStorage.setItem(SCHEME_KEY, scheme);
  } catch {
    /* 隐私模式 / 存储禁用：只在本次会话生效 */
  }
}

/** 把主题写到独立站根节点（#root 带 .adm-federated 作用域类）。 */
export function applyColorScheme(scheme: ColorScheme): void {
  if (typeof document === "undefined") return;
  const root = document.getElementById("root");
  if (!root) return;
  if (scheme === "dark") root.setAttribute("data-theme", "dark");
  else root.removeAttribute("data-theme");
}