import type { ReactNode } from 'react';
import { Alert, Button, Space } from 'antd';
import { useLocation } from 'react-router-dom';
import { PAGE_ANY_PERMS, PAGE_PERMS } from '../pages/registry';
import { usePermission } from './PermissionContext';

/**
 * 首轮 /me 完成前不挂载业务页，避免 localStorage 旧 URN 放行首轮查询。
 * 无权限时也不挂载 children；真正的接口鉴权仍由网关与后端执行。
 */
export function PagePerm({ component, children }: { component: string; children: ReactNode }) {
  const { ready, loading, error, permissive, can, refresh } = usePermission();
  const location = useLocation();
  const required = PAGE_PERMS[component];
  const anyOf = PAGE_ANY_PERMS[component];

  if (!ready && loading) {
    return <Alert type="info" showIcon message="正在校验当前账号权限" description="完成前不会加载业务数据。" />;
  }
  if (!ready && error) {
    return <Alert
      type="error"
      showIcon
      message="账号权限加载失败"
      description={`为避免使用过期授权，页面暂未加载：${error}`}
      action={<Button size="small" onClick={() => void refresh()}>重新加载</Button>}
    />;
  }
  if (!ready && !error) {
    return <Alert type="info" showIcon message="等待校验当前账号权限" />;
  }

  const allowed = permissive
    || (required ? can(required) : false)
    || Boolean(anyOf?.some((urn) => can(urn)));
  if (!allowed) {
    return <Space direction="vertical" size={16} style={{ maxWidth: 640, margin: '64px auto', display: 'flex' }}>
      <Alert
        type="warning"
        showIcon
        message="没有访问该页面的权限"
        description={`当前路径 ${location.pathname} 需要 ${required ?? anyOf?.join(' 或 ') ?? '页面访问权限'}。菜单可见不代表已授权。`}
      />
    </Space>;
  }
  return <>{children}</>;
}

/** 区域无权限时不挂载查询组件，避免页签/卡片在主页面放行后抢先请求。 */
export function PermRegion({ perm, children }: { perm: string; children: ReactNode }) {
  const { ready, permissive, can } = usePermission();
  if (!ready || (!permissive && !can(perm))) {
    return <Alert type="warning" showIcon message="当前账号没有该区域的查询权限" description={perm} />;
  }
  return <>{children}</>;
}
