import { App as AntdApp, ConfigProvider, theme as antdTheme } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { useEffect } from 'react';
import { AppRoutes } from '../App';
import { PermissionProvider } from '../auth/PermissionContext';
import { NAV_ITEMS } from '../layouts/AppLayout';
import '../styles/global.css';
import './federation.css';

export interface SmwFederatedProps {
  theme?: 'light' | 'dark';
  initialPath?: string;
  onRoute?: (path: string, title: string) => void;
  navRef?: { current: { go: (path: string) => void } | null };
  /** 宿主可直接注入当前用户 URN；未注入时复用 adm 缓存或 /adm/auth/me。 */
  permUrns?: readonly string[];
}

function RouteReporter({ onRoute }: Pick<SmwFederatedProps, 'onRoute'>) {
  const { pathname } = useLocation();
  const title = NAV_ITEMS.find((item) => pathname.startsWith(item.key))?.label ?? '状态机工作流';
  useEffect(() => { onRoute?.(pathname, title); }, [pathname, title, onRoute]);
  return null;
}

function NavBridge({ navRef }: Pick<SmwFederatedProps, 'navRef'>) {
  const navigate = useNavigate();
  useEffect(() => {
    if (!navRef) return;
    navRef.current = { go: (path: string) => navigate(path, { replace: true }) };
    return () => { navRef.current = null; };
  }, [navRef, navigate]);
  return null;
}

export default function SmwFederatedApp({ theme = 'light', initialPath = '/', onRoute, navRef, permUrns }: SmwFederatedProps) {
  return (
    <div className="smw-federated" data-theme={theme}>
      <ConfigProvider
        locale={zhCN}
        theme={{
          algorithm: theme === 'dark' ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
          token: { colorPrimary: '#1677ff', borderRadius: 6 },
        }}
      >
        <AntdApp>
          <MemoryRouter initialEntries={[initialPath.startsWith('/') && !initialPath.startsWith('//') ? initialPath : '/']}>
            <PermissionProvider initialPermUrns={permUrns}>
              <RouteReporter onRoute={onRoute} />
              <NavBridge navRef={navRef} />
              <AppRoutes />
            </PermissionProvider>
          </MemoryRouter>
        </AntdApp>
      </ConfigProvider>
    </div>
  );
}
