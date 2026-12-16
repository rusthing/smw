import { App as AntdApp, ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import 'dayjs/locale/zh-cn';
import App from './App';
import { PermissionProvider } from './auth/PermissionContext';
import { StandaloneSessionRecovery } from './auth/SessionRecoveryGuard';
import './styles/global.css';

const container = document.getElementById('root');
if (!container) throw new Error('找不到挂载节点 #root');
const basename = import.meta.env.BASE_URL.replace(/\/+$/, '') || '/';

ReactDOM.createRoot(container).render(
  <React.StrictMode>
    <ConfigProvider locale={zhCN} theme={{ token: { colorPrimary: '#1677ff', borderRadius: 6 } }}>
      <AntdApp>
        <BrowserRouter basename={basename}>
          <PermissionProvider>
            <StandaloneSessionRecovery />
            <App />
          </PermissionProvider>
        </BrowserRouter>
      </AntdApp>
    </ConfigProvider>
  </React.StrictMode>,
);
