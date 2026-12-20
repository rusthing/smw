import { configureNavComponents } from "@/components/layout/nav";
import { isRegisteredComponent } from "@/pages/registry";

/**
 * # 侧栏与命令面板的页面注册表装配点
 *
 * kit 的 `nav` 不直接 import 各端受保护的 `pages/registry`——独立站与联邦宿主都要按
 * 本端 registry 判断「哪些页面真的可导航」，所以入口只需 import 本文件一次。
 *
 * 需要额外注册菜单路径解析器（历史路径兼容等）的端，用本端 `frontend-kit.json` 的
 * `localOverrides` 保留自己的实现，不要在这里加端名判断。
 */
configureNavComponents(isRegisteredComponent);
