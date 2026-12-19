/**
 * 高危操作的审核口令：统一的输入控件与校验调用。
 *
 * 与 dbz 的删除交互保持一致：弹窗内输入明文 → SM3 → `POST /adm/auth/verify-audit-password`。
 * 审核口令为空时由服务端回退校验登录口令，前端只传一个口令字段、不做任何分支；
 * 服务端在响应里用 `pswdKind` 告知本次实际校验的类型，仅用于提示文案。
 */
import { useId } from "react";
import { Field, Input } from "@/components/ui/primitives";
import { verifyAuditPassword } from "@/lib/adm-api";

export { verifyAuditPassword };

export function AuditPasswordField({
  id,
  value,
  onChange,
  error,
  disabled,
  autoFocus,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  disabled?: boolean;
  autoFocus?: boolean;
}) {
  // 同一页面可能出现多个审核口令输入（删除确认叠在表单弹窗上），默认 id 用 useId 保证唯一
  const autoId = useId();
  const inputId = id ?? `audit-password${autoId}`;
  return (
    <Field
      label="审核口令（未设置时使用登录口令）"
      htmlFor={id}
      required
      hint="删除属于高风险操作，需要输入审核口令确认；没有设置审核口令时，输入登录口令即可。"
      error={error}
    >
      <Input
        id={inputId}
        type="password"
        autoComplete="off"
        autoFocus={autoFocus}
        value={value}
        disabled={disabled}
        placeholder="请输入审核口令（未设置时填登录口令）"
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
}
