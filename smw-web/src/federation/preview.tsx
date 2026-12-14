import { App as AntdApp, ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import React from 'react';
import ReactDOM from 'react-dom/client';
import SmwFederatedApp from './SmwFederatedApp';
import '../styles/global.css';

const params = new URLSearchParams(location.search);
const initialPath = params.get('initialPath') ?? '/instances';
const urns = params.getAll('urn');
const navRef = { current: null as { go: (path: string) => void } | null };
(globalThis as unknown as { __smwNavRef: typeof navRef }).__smwNavRef = navRef;
(globalThis as unknown as { __smwRoutes: Array<[string, string]> }).__smwRoutes = [];

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ConfigProvider locale={zhCN} theme={{ token: { colorPrimary: '#1677ff', borderRadius: 6 } }}>
      <AntdApp>
        <SmwFederatedApp
          initialPath={initialPath}
          navRef={navRef}
          permUrns={urns.length ? urns : ['POST:/smw/instance/{id}/event']}
          onRoute={(path, title) => (globalThis as unknown as { __smwRoutes: Array<[string, string]> }).__smwRoutes.push([path, title])}
        />
      </AntdApp>
    </ConfigProvider>
  </React.StrictMode>,
);
