import type { ComponentType } from 'react';
import AuditPage from './AuditPage';
import AuthzPage from './AuthzPage';
import DefinitionsPage from './DefinitionsPage';
import InstancesPage from './InstancesPage';
import OpsPage from './OpsPage';
import TasksPage from './TasksPage';

/** 菜单 component 键与真实页面的唯一登记表；data/page-components.json 由此核对。 */
export const PAGE_COMPONENTS: Record<string, ComponentType> = {
  tasks: TasksPage,
  instances: InstancesPage,
  definitions: DefinitionsPage,
  ops: OpsPage,
  audit: AuditPage,
  authz: AuthzPage,
};

/** 路由级主查询；详情、页签与写操作在领域组件内继续按各自 URN 门控。 */
export const PAGE_PERMS: Record<string, string> = {
  tasks: 'GET:/smw/task/page',
  instances: 'GET:/smw/instance/page',
  definitions: 'GET:/smw/definition/page',
  audit: 'GET:/smw/audit/search/page',
};

/** 多资源页：任一主查询 URN 即可进入，各区域再按自己的 URN 门控。 */
export const PAGE_ANY_PERMS: Record<string, string[]> = {
  ops: ['GET:/smw/job/page', 'GET:/smw/inspection/page'],
  authz: ['GET:/smw/authz/app/page', 'GET:/smw/authz/subprocess/page'],
};

export const PAGE_PERM_EXCEPTIONS: Record<string, string> = {
  ops: '作业列表与健康巡检为独立 GET URN；任一可进入，两个区域分别鉴权和加载。',
  authz: '应用域授权与跨应用子流程授权为独立 GET URN；不能用单一权限放行两个页签。',
};

/** 侧栏与路由共用同一登记表：未登记的 component 只提示不渲染。 */
export function isRegisteredComponent(component: string | undefined): boolean {
  return Boolean(component && PAGE_COMPONENTS[component]);
}
