import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { SESSION_EXPIRED_EVENT, notifySessionExpired } from './sessionEvents';
import {
  buildAdmLoginUrl,
  buildReturnPath,
  clearPermissionCache,
  startStandaloneSessionWatch,
} from './sessionRecovery';

/** 只挂在独立站入口；联邦内由 uiam 统一复核和锁屏，不能跳转宿主页面。 */
export function StandaloneSessionRecovery() {
  const location = useLocation();

  useEffect(() => {
    let recovering = false;
    const recover = () => {
      if (recovering) return;
      recovering = true;
      clearPermissionCache();
      // BASE_URL 在未设 VITE_PUBLIC_BASE 的 dev 下为 "/"；独立站公开路径仍按
      // 部署约定使用 /smw-web/，否则回跳会丢失应用 base 或产生 //path。
      const publicBase = String(import.meta.env.VITE_PUBLIC_BASE || '/smw-web/');
      // 事件可能由其他请求在 Router effect 尚未刷新时发出，直接读当前地址最可靠。
      // 浏览器地址含部署 base；先去掉它，buildReturnPath 再统一补回。
      const basePrefix = publicBase.replace(/\/$/, '');
      const currentPath = globalThis.location.pathname;
      const routerPath = currentPath.startsWith(`${basePrefix}/`)
        ? currentPath.slice(basePrefix.length)
        : currentPath;
      const returnPath = buildReturnPath(routerPath, globalThis.location.search, publicBase);
      const loginBase = String(import.meta.env.VITE_ADM_LOGIN_BASE ?? '/adm-rs-web/');
      globalThis.location.assign(buildAdmLoginUrl(returnPath, loginBase));
    };
    const onExpired = () => recover();
    const stopWatch = startStandaloneSessionWatch(() => notifySessionExpired({ source: 'local-expiry' }));
    globalThis.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => {
      globalThis.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
      stopWatch();
    };
  }, [location.pathname, location.search]);

  return null;
}
