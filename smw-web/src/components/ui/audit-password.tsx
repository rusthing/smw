/**
 * 高危操作的审核口令：统一的输入控件 + **可注入**的校验实现。
 *
 * 这个文件不认识任何后端：宿主在启动时调用 `setAuditPasswordVerifier`
 * 注册「明文 → 摘要 → 校验接口」的实现（adm 系各端由 `@/lib/adm-api` 模块级注册）。
 * 由此 `components/ui/*` 可以整体搬到任意宿主（admin、桌面宿主、控制台），
 * 不再被 adm 的接口前缀绑住。
 *
 * 审核口令为空时由服务端回退校验登录口令，前端只传一个口令字段、不做任何分支；
 * 服务端在响应里用 `pswdKind` 告知本次实际校验的类型，仅用于提示文案。
 */
import { useId } from "react";
import { Field, Input } from "@/components/ui/primitives";

/** 服务端回执：只约定弹窗需要用到的字段。 */
export interface AuditVerifyResult {
  pswdKind?: "audit" | "login" | string;
}

export type AuditPasswordVerifier = (plain: string) => Promise<AuditVerifyResult | undefined>;

let verifier: AuditPasswordVerifier | undefined;

/** 宿主接入点：传 `undefined` 表示关闭审核口令（调用时会给出明确报错）。 */
export function setAuditPasswordVerifier(next: AuditPasswordVerifier | undefined) {
  verifier = next;
}

export async function verifyAuditPassword(plain: string): Promise<AuditVerifyResult | undefined> {
  if (!verifier) {
    throw new Error("审核口令校验未接入：请在该端启动时调用 setAuditPasswordVerifier 注册实现");
  }
  return verifier(plain);
}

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
