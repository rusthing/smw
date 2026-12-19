/**
 * # smw 登录页
 *
 * 与其余各站共用 adm 账号体系：走 `lib/auth-core.ts` 的 SM3 两段式登录，
 * 成功后把会话写入统一 key，业务请求由 `authHeaders()` 带 Bearer 与真实 X-User-Id。
 */
import { useNavigate, useSearchParams } from "react-router-dom";
import { useAuth } from "@/auth/AuthContext";
import { LoginShell } from "@/login/LoginShell";

/** 只接受站内绝对路径：拒绝 `//host`、反斜杠变形、控制字符与 /login 自跳转 */
function safeReturnUrl(raw: string | null): string {
  if (
    !raw ||
    !raw.startsWith("/") ||
    raw.startsWith("//") ||
    raw.includes("\\") ||
    /[\u0000-\u001f]/.test(raw)
  ) {
    return "/";
  }
  return raw.split(/[?#]/)[0] === "/login" ? "/" : raw;
}

export function LoginPage() {
  const navigate = useNavigate();
  const { login } = useAuth();
  const [params] = useSearchParams();
  const returnUrl = safeReturnUrl(params.get("returnUrl"));

  async function submit(account: string, password: string) {
    await login(account, password);
    navigate(returnUrl, { replace: true });
  }

  return <LoginShell brand="smw" onSubmit={submit} />;
}
