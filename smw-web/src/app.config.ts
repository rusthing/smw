import type { AppConfig } from "@/lib/app-config";

/** smw 应用外壳差异；外壳结构、导航与鉴权全部复用 kit，本文件只声明端差异。 */
export const appConfig: AppConfig = {
  code: "smw",
  scopeClass: "smw-federated",
  customShell: false,
  brandName: "状态机工作流",
  brandSubtitle: "实例 · 任务 · 定义",
  footerName: "smw",
  footerDescription: "流程实例 · 人工任务 · 定义发布 · 域授权",
  commandBrand: "smw-web",
  shellPrefsKey: "smw.shell.collapsed",
  renderRootMenu: false,
  homePath: "/instances",
  authzFallback: null,
  authzNotice: null,
  headerAccessory: null,
  fullBleed: null,
  brandIcon: "network",
  profileLabel: "个人中心",
};
