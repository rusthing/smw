import { Input } from 'antd';

/** 高危操作的二次确认；未设置审核口令时由 adm 按既有规则回退登录口令。 */
export function AuditPasswordInput({ value, onChange, disabled, id }: {
  value?: string;
  onChange?: (value: string) => void;
  disabled?: boolean;
  id?: string;
}) {
  return <Input.Password
    id={id}
    value={value}
    onChange={(event) => onChange?.(event.target.value)}
    disabled={disabled}
    autoComplete="off"
    placeholder="审核口令（未设置时填写登录口令）"
    aria-label="审核口令"
  />;
}
