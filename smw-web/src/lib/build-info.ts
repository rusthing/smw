/**
 * 构建信息：adm-web 的 vite.config.ts 用 `define` 注入 `__BUILD_STAMP__`（构建时刻，形如
 * `20261224-1330`）。其他端没有注入时为空串，状态栏据此决定是否展示这一段。
 */
declare const __BUILD_STAMP__: string | undefined;

export const BUILD_STAMP: string = typeof __BUILD_STAMP__ === "string" ? __BUILD_STAMP__ : "";