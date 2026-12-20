import type { ReactNode } from 'react';
import { ConfirmProvider, ToastProvider } from '@/components/ui/overlay';

/**
 * 测试用的最小外壳：页面只依赖 toast / confirm 两个上下文。
 *
 * 真实 `App.tsx` 里还套了路由与鉴权，测试不需要；但**上下文必须齐**，
 * 少了任何一个，页面里的 `useToast()` / `useConfirm()` 会直接抛错，
 * 报出来的现象像"页面挂了"，其实只是外壳缺了一层。
 */
export function KitTestProviders({ children }: { children: ReactNode }) {
  return (
    <ToastProvider>
      <ConfirmProvider>{children}</ConfirmProvider>
    </ToastProvider>
  );
}
