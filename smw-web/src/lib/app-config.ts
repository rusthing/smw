import type { ComponentType } from "react";
import type { Authz } from "@/lib/adm-contract";

export type { Authz } from "@/lib/adm-contract";

/** 演示模式等端专属兜底；返回 null 表示不兜底，继续显示权限加载失败。 */
export type AuthzFallback = (userId: string, reason: string) => Authz | null;
export type AuthzNotice = (authz: Authz) => string | null;
export type FullBleedMatcher = (pathname: string) => boolean;

/**
 * 每个完整 kit 端的受保护 `app.config.ts` 都实现该接口。
 * 缺少字段应在 typecheck 阶段暴露，而不是运行时出现 undefined。
 */
export interface AppConfig {
  code: string;
  /** Tailwind 作用域与独立站 #root 的类名；不含前导点，如 `oss-federated`。 */
  scopeClass: string;
  brandName: string;
  brandSubtitle: string;
  footerName: string;
  footerDescription: string;
  commandBrand: string;
  shellPrefsKey: string;
  /** 根菜单 path=/ 时是否直接渲染它；false 跳首个已登记页面。 */
  renderRootMenu: boolean;
  /** 业务端可覆盖为自己的首页；null 表示按后端菜单与默认规则选择。 */
  homePath: string | null;
  authzFallback: AuthzFallback | null;
  /** 从 authz 提取端专属警告（如演示兜底原因）；返回 null 不显示。 */
  authzNotice: AuthzNotice | null;
  /** 顶栏右侧的端专属控件（如演示/实时切换）；组件内部自行订阅状态。 */
  headerAccessory: ComponentType | null;
  /** 返回 true 时 main 不滚动、不留阅读列底部留白，供拓扑/画布页使用。 */
  fullBleed: FullBleedMatcher | null;
  /** 侧栏品牌图标，取 ICON_NAMES 中的名字；缺省用 shield-check。 */
  brandIcon?: string;
  /** 账号菜单里个人中心那一项的名称；缺省「个人中心 / 修改口令」。 */
  profileLabel?: string;
  /** 命令面板是否使用全量菜单（只有 adm 这类多应用宿主需要跨应用跳转）。 */
  crossShellPalette?: boolean;
  /** 个人中心安全卡片下方的端专属提示（一行一条）；缺省不显示。 */
  profileHints?: string[];
  /**
   * 独立站是否提供「浅色 / 深色」切换（账号菜单里）。
   * 只有 styles.css 里写了 `.adm-federated[data-theme="dark"]` 暗色令牌的端才能开；
   * 联邦窗口里主题由 uiam 宿主决定，无论开不开都不显示这个入口。
   */
  themeSwitch?: boolean;
  /** 专用外壳端设为 true，kit 不强制同步标准 AppShell。 */
  customShell?: boolean;
}
