import { Navigate, Route, Routes } from 'react-router-dom';
import AppLayout from './layouts/AppLayout';
import { PAGE_COMPONENTS } from './pages/registry';

const {
  tasks: TasksPage,
  instances: InstancesPage,
  definitions: DefinitionsPage,
  ops: OpsPage,
  audit: AuditPage,
  authz: AuthzPage,
} = PAGE_COMPONENTS;

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<AppLayout />}>
        <Route index element={<Navigate to="/instances" replace />} />
        <Route path="tasks" element={<TasksPage />} />
        <Route path="instances" element={<InstancesPage />} />
        <Route path="definitions" element={<DefinitionsPage />} />
        <Route path="ops" element={<OpsPage />} />
        <Route path="audit" element={<AuditPage />} />
        <Route path="authz" element={<AuthzPage />} />
        <Route path="*" element={<Navigate to="/instances" replace />} />
      </Route>
    </Routes>
  );
}

export default function App() {
  return <AppRoutes />;
}
