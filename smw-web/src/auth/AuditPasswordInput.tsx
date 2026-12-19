import { useId, useState } from 'react';
import { AuditPasswordField } from '@/components/ui/audit-password';

/** 高危操作的二次确认；未设置审核口令时由 adm 按既有规则回退登录口令。 */
export function AuditPasswordInput({ value, onChange, disabled, id }: {
  value?: string;
  onChange?: (value: string) => void;
  disabled?: boolean;
  id?: string;
}) {
  const autoId = useId();
  const [local, setLocal] = useState('');
  const current = value ?? local;
  return <AuditPasswordField
    id={id ?? autoId}
    value={current}
    onChange={(next) => { setLocal(next); onChange?.(next); }}
    disabled={disabled}
  />;
}
