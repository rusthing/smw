import type { ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { PAGE_ANY_PERMS, PAGE_PERMS } from '../pages/registry';
import { usePermission } from './PermissionContext';
import { EmptyState, Spinner } from '@/components/ui/primitives';

/**
 * 首轮 /me 完成前不挂载业务页，避免旧缓存放行首轮查询。
 * 无权限时也不挂载 children；真正的接口鉴权仍由网关与后端执行。
 */
export function PagePerm({ component, children }: { component: string; children: ReactNode }) {
  const { ready, loading, error, permissive, can, refresh } = usePermission();
  const location = useLocation();
  const required = PAGE_PERMS[component];
  const anyOf = PAGE_ANY_PERMS[component];

  if (!ready && loading) {
    return (
      <div className="flex flex-col items-center gap-3 py-16 text-center" role="status" aria-live="polite">
        <Spinner />
        <p className="text-[12.5px] text-muted">正在校验当前账号权限，完成前不会加载业务数据。</p>
      </div>
    );
  }
  if (!ready && error) {
    return (
      <EmptyState
        title="账号权限加载失败"
        description={`为避免使用过期授权，页面暂未加载：${error}`}
        action={<button type="button" className="rounded-md border border-line-strong px-3 py-1.5 text-[12.5px] cursor-pointer" onClick={() => void refresh()}>重新加载</button>}
      />
    );
  }
  if (!ready) {
    return <div className="flex flex-col items-center gap-3 py-16"><Spinner /><p className="text-[12.5px] text-muted">等待校验当前账号权限…</p></div>;
  }

  const allowed = permissive || (required ? can(required) : false) || Boolean(anyOf?.some((urn) => can(urn)));
  if (!allowed) {
    return (
      <div className="mx-auto max-w-[640px] py-16">
        <EmptyState
          title="没有访问该页面的权限"
          description={`当前路径 ${location.pathname} 需要 ${required ?? anyOf?.join(' 或 ') ?? '页面访问权限'}。菜单可见不代表已授权。`}
        />
      </div>
    );
  }
  return <>{children}</>;
}

/** 区域无权限时不挂载查询组件，避免页签/卡片在主页面放行后抢先请求。 */
export function PermRegion({ perm, children }: { perm: string; children: ReactNode }) {
  const { ready, permissive, can } = usePermission();
  if (!ready || (!permissive && !can(perm))) {
    return (
      <div className="rounded-md border border-warn-line bg-warn-soft px-3 py-2 text-[12.5px] text-warn">
        当前账号没有该区域的查询权限：{perm}
      </div>
    );
  }
  return <>{children}</>;
}
