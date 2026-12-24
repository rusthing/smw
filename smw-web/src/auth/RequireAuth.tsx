import type { ReactNode } from "react";
import { Link, Navigate, useLocation } from "react-router-dom";
import { useAuth } from "@/auth/AuthContext";
import { ShieldAlert } from "lucide-react";
import { EmptyState, Spinner } from "@/components/ui/primitives";

/** 未登录 → 登录页，并把当前地址带回去。 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { session } = useAuth();
  const location = useLocation();
  if (!session) {
    const returnUrl = `${location.pathname}${location.search}`;
    return <Navigate to={`/login?returnUrl=${encodeURIComponent(returnUrl)}`} replace />;
  }
  return <>{children}</>;
}

/**
 * 页面级权限门：后端菜单已按角色过滤，这里再按权限 URN 做一层界面兜底。
 * 真正的拒止由 adm-svr 的 Bearer 鉴权中间件负责。
 */
export function RequirePerm({ perm, children }: { perm: string; children: ReactNode }) {
  const { hasPerm, session, authzFresh, authzError, refreshAuthz } = useAuth();
  if (!session) return null;
  // 旧缓存只用于菜单展示，不能在当前 /me 完成前挂载业务页面；否则撤权或
  // 切换账号后的首轮查询仍会发出。加载与失败都不得渲染 children。
  if (!authzFresh) {
    if (authzError) {
      return (
        <EmptyState
          title="账号权限加载失败"
          description={`无法重新校验当前页面权限：${authzError}。为避免使用过期授权，页面暂未加载。`}
          action={<button type="button" className="rounded-md border border-line-strong px-3 py-1.5 text-[12.5px] cursor-pointer" onClick={() => void refreshAuthz()}>重新加载</button>}
        />
      );
    }
    return (
      <div className="flex flex-col items-center gap-3 py-20 text-center" role="status" aria-live="polite">
        <Spinner />
        <p className="text-[12.5px] text-muted">正在校验当前账号权限…</p>
      </div>
    );
  }
  if (hasPerm(perm)) return <>{children}</>;
  return (
    <section className="mx-auto max-w-lg px-6 py-20 text-center">
      <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-warn-soft text-warn">
        <ShieldAlert size={26} />
      </div>
      <h1 className="mt-5 text-[21px] font-semibold text-ink">没有访问权限</h1>
      <p className="mt-2 text-[13px] leading-relaxed text-muted">
        当前账号没有权限 URN 前缀 <code className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[12.5px] text-ink-soft">{perm}</code>
        。请让管理员在「角色 → 授权」里分配对应权限。
      </p>
      {/* 用 Link 而不是硬编码 "/"：部署在 /adm-web/ 子路径时不会跳出应用 */}
      <div className="mt-5 flex justify-center">
        <Link
          to="/"
          className="inline-flex h-9 items-center gap-2 rounded-lg border border-line-strong bg-surface px-3.5 text-[13px] font-medium text-ink transition-colors hover:bg-sunken"
        >
          回到工作台
        </Link>
      </div>
    </section>
  );
}
