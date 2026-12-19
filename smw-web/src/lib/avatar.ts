import { authHeaders, handleUnauthorized } from "@/lib/auth-core";

/**
 * 头像统一走 oss-rs，不经过各业务服务的 API base。
 * 生产默认同源 `/oss-rs-svr`；独立开发若未配置代理，可用 VITE_OSS_RS_BASE 指向目标。
 */
const OSS_RS_BASE = String(import.meta.env.VITE_OSS_RS_BASE ?? "/oss-rs-svr").replace(/\/+$/, "");

export async function uploadAvatar(file: File): Promise<string> {
  const ext = /\.([A-Za-z0-9]+)$/.exec(file.name)?.[1]?.toLowerCase() ?? "";
  const form = new FormData();
  form.append("fileName", ext ? `avatar-${Date.now()}.${ext}` : `avatar-${Date.now()}`);
  form.append("file", file);

  const headers = new Headers();
  for (const [name, value] of Object.entries(authHeaders())) headers.set(name, value);

  const response = await fetch(`${OSS_RS_BASE}/oss/file/upload/img`, {
    method: "POST",
    credentials: "include",
    headers,
    body: form,
  });
  if (response.status === 401) handleUnauthorized();
  const text = await response.text();
  let payload: { result?: number; msg?: string; extra?: { previewUrl?: string } } | undefined;
  try {
    payload = text ? JSON.parse(text) : undefined;
  } catch {
    payload = undefined;
  }
  if (!response.ok || !payload || payload.result !== 1) {
    throw new Error(payload?.msg || `头像上传失败（HTTP ${response.status}）`);
  }
  const preview = payload.extra?.previewUrl;
  if (!preview) throw new Error("头像已上传，但对象存储没有返回预览地址");
  return `${OSS_RS_BASE}${preview}`;
}
