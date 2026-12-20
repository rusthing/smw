/**
 * # smw 登录页
 *
 * 与其余各站共用 adm 账号体系：走 `lib/auth-core.ts` 的 SM3 两段式登录，
 * 成功后把会话写入统一 key，业务请求由 `authHeaders()` 带 Bearer 与真实 X-User-Id。
 */
import { useNavigate, useSearchParams } from "react-router-dom";
import { useAuth } from "@/auth/AuthContext";
import { LoginShell } from "@/login/LoginShell";
import { resolveSelfLoginReturn } from "@/lib/login-return";

export function LoginPage() {
  const navigate = useNavigate();
  const { login } = useAuth();
  const [params] = useSearchParams();
  const returnUrl = resolveSelfLoginReturn(params.get("returnUrl"));

  async function submit(account: string, password: string) {
    await login(account, password);
    navigate(returnUrl, { replace: true });
  }

  return <LoginShell brand="smw" onSubmit={submit} />;
}
