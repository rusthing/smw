import { Button, type ButtonProps } from '@/components/ui/primitives';
import { usePermission } from './PermissionContext';

type LegacyType = 'primary' | 'default' | 'text' | 'link' | 'dashed';
type LegacySize = 'small' | 'middle' | 'large' | 'xs' | 'sm' | 'md';

export interface PermButtonProps extends Omit<ButtonProps, 'type' | 'size'> {
  /** 完整权限 URN 模板；不传表示只读/导航按钮。 */
  perm?: string;
  /** 兼容旧调用方：primary→主按钮，text/link→文字按钮，其余二次按钮。 */
  type?: LegacyType;
  /** 兼容旧调用方：small→xs，middle→sm，large→md。 */
  size?: LegacySize;
  danger?: boolean;
  /** 兼容旧调用方：文字按钮无边框。 */
  ghost?: boolean;
}

/** 无权限只禁用入口，不隐藏只读信息；最终拒止仍由网关和服务端执行。 */
export default function PermButton({ perm, disabled, title, type = 'default', size, danger, ghost, variant, ...props }: PermButtonProps) {
  const { can, loading } = usePermission();
  const allowed = !perm || can(perm);
  const denied = !!perm && !allowed;
  const mappedVariant = variant
    ?? (danger ? 'danger' : ghost || type === 'text' || type === 'link' ? 'ghost' : type === 'primary' ? 'primary' : 'secondary');
  const mappedSize = size === 'large' || size === 'md' ? 'md'
    : size === 'middle' || size === 'sm' ? 'sm'
      : 'xs';
  return <Button {...props} variant={mappedVariant} size={mappedSize} disabled={disabled || denied} aria-disabled={disabled || denied} title={denied ? '当前账号缺少该操作权限（后端仍会再次校验）' : title} data-perm={perm} data-perm-loading={loading ? 'true' : undefined}/>;
}
