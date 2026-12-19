import { useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { AppRoutes } from "@/App";
import "@/app-navigation";
import { AuthProvider, useAuth } from "@/auth/AuthContext";
import { PermissionProvider } from "@/auth/PermissionContext";
import { useScopedAppMenus } from "@/components/layout/use-shell-apps";
import { ConfirmProvider, ToastProvider } from "@/components/ui/overlay";
import { markFederated } from "@/lib/shell";
import "@/styles.css";
import "./federation.css";

markFederated();

export interface SmwFederatedProps {
  theme?: "light" | "dark";
  initialPath?: string;
  onRoute?: (path: string, title: string) => void;
  navRef?: { current: { go: (path: string) => void } | null };
  /** 兼容旧宿主注入的 URN 清单；授权已统一由 kit `AuthProvider` 取数，此参数不再生效。 */
  permUrns?: readonly string[];
}

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, staleTime: 10_000, refetchOnWindowFocus: false } },
});

function RouteReporter({ onRoute }: { onRoute?: SmwFederatedProps["onRoute"] }) {
  const { pathname } = useLocation();
  const { authz } = useAuth();
  const { menus: scopedMenus } = useScopedAppMenus(authz?.menus, authz?.ephemeral === true);
  const title = scopedMenus.find((menu) => menu.path && pathname.startsWith(menu.path))?.name ?? "状态机工作流";
  useEffect(() => {
    if (pathname !== "/login") onRoute?.(pathname, title);
  }, [pathname, title, onRoute]);
  return null;
}

function NavBridge({ navRef }: { navRef?: SmwFederatedProps["navRef"] }) {
  const navigate = useNavigate();
  useEffect(() => {
    if (!navRef) return;
    navRef.current = { go: (path: string) => navigate(path, { replace: true }) };
    return () => { navRef.current = null; };
  }, [navRef, navigate]);
  return null;
}

export default function SmwFederatedApp({ theme = "light", initialPath = "/", onRoute, navRef }: SmwFederatedProps) {
  const entry = initialPath.startsWith("/") && !initialPath.startsWith("//") ? initialPath : "/";
  return (
    <div className="smw-federated" data-theme={theme}>
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <ConfirmProvider>
            <MemoryRouter initialEntries={[entry]}>
              <AuthProvider>
                <PermissionProvider>
                <RouteReporter onRoute={onRoute} />
                <NavBridge navRef={navRef} />
                <AppRoutes />
                </PermissionProvider>
              </AuthProvider>
            </MemoryRouter>
          </ConfirmProvider>
        </ToastProvider>
      </QueryClientProvider>
    </div>
  );
}
