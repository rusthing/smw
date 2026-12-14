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
