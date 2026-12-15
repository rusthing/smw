import type { ReactNode } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import AppLayout from './layouts/AppLayout';
import { PAGE_COMPONENTS } from './pages/registry';
import { PagePerm } from './auth/PagePerm';

const {
  tasks: TasksPage,
  instances: InstancesPage,
  definitions: DefinitionsPage,
  ops: OpsPage,
  audit: AuditPage,
  authz: AuthzPage,
} = PAGE_COMPONENTS;

function guarded(component: string, page: ReactNode) {
  return <PagePerm component={component}>{page}</PagePerm>;
}

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<AppLayout />}>
        <Route index element={<Navigate to="/instances" replace />} />
        <Route path="tasks" element={guarded('tasks', <TasksPage />)} />
        <Route path="instances" element={guarded('instances', <InstancesPage />)} />
        <Route path="definitions" element={guarded('definitions', <DefinitionsPage />)} />
        <Route path="ops" element={guarded('ops', <OpsPage />)} />
        <Route path="audit" element={guarded('audit', <AuditPage />)} />
        <Route path="authz" element={guarded('authz', <AuthzPage />)} />
        <Route path="*" element={<Navigate to="/instances" replace />} />
      </Route>
    </Routes>
  );
}

export default function App() {
  return <AppRoutes />;
}
