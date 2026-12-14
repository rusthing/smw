import { Button } from 'antd';
import type { ButtonProps } from 'antd';
import { usePermission } from './PermissionContext';

export interface PermButtonProps extends ButtonProps {
  /** 完整权限 URN 模板；不传表示只读/导航按钮。 */
  perm?: string;
}

/** 无权限只禁用入口，不隐藏只读信息；最终拒止仍由网关和服务端执行。 */
export default function PermButton({ perm, disabled, title, ...props }: PermButtonProps) {
  const { can, loading } = usePermission();
  const allowed = !perm || can(perm);
  const denied = !!perm && !allowed;
  return <Button
    {...props}
    disabled={disabled || denied}
    title={denied ? '当前账号缺少该操作权限（后端仍会再次校验）' : title}
    aria-disabled={disabled || denied}
    data-perm={perm}
    data-perm-loading={loading ? 'true' : undefined}
  />;
}
