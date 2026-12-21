/**
 * # 表单附件接口
 *
 * 附件本体存 oss-rs，smw 只转发与校验；表单里落的是 `FileRef` 数组。
 *
 * ## 两个 ID 不能混用
 * - `ref_id` 是对象**引用** id，下载走它（oss-rs 按引用查对象）；
 * - `obj_id` 是对象 id，同一份内容被多次引用时只存一份，所以它不唯一对应一次上传。
 *
 * 上传/下载都要带 `app_code`：附件跟单据一样归属业务应用域，中间件按它做域校验。
 */
import { API_BASE } from '@/lib/http';
import { authHeaders, handleUnauthorized } from '@/lib/auth-core';

export interface FileRef {
  obj_id: string;
  ref_id: string;
  name: string;
  size: number;
}

interface Ro<T> {
  result?: number;
  code?: string;
  msg?: string;
  detail?: string;
  extra?: T;
}

/** 上传一个文件，返回可放进表单的引用。 */
export async function uploadAttachment(file: File, appCode: string): Promise<FileRef> {
  const form = new FormData();
  form.append('file', file, file.name);
  const response = await fetch(
    `${API_BASE}/smw/file/upload?app_code=${encodeURIComponent(appCode)}`,
    {
      method: 'POST',
      headers: authHeaders(),
      body: form,
      credentials: 'include',
    },
  );
  if (response.status === 401) handleUnauthorized();
  const text = await response.text();
  let body: Ro<FileRef> | undefined;
  try {
    body = text ? (JSON.parse(text) as Ro<FileRef>) : undefined;
  } catch {
    body = undefined;
  }
  if (!response.ok || !body) {
    throw new Error(body?.msg ?? `上传失败（HTTP ${response.status}）`);
  }
  if (body.result !== 1 || !body.extra) {
    // 后端把「超上限」「附件服务未就绪」都放在 msg 里，原样透出，别再包一层。
    throw new Error(body.detail ? `${body.msg}：${body.detail}` : (body.msg ?? '上传失败'));
  }
  // 读接口的 u64 以字符串下发（见 lib/u64.ts 的口径），这里不要转 number，
  // 雪花 ID 超过 2^53 会被 JS 静默改写。
  return body.extra;
}

/**
 * 下载地址。用 `<a href>` 走浏览器原生下载：HttpOnly Cookie 由浏览器自动带上，
 * 前端不接触令牌；服务端固定 `attachment`，不会在页面里内联执行。
 */
export function attachmentUrl(ref: FileRef | { ref_id: string; name?: string }, appCode: string): string {
  const refId = String(ref.ref_id);
  const name = ref.name ?? '';
  return `${API_BASE}/smw/file/${refId}?name=${encodeURIComponent(name)}&app_code=${encodeURIComponent(appCode)}`;
}
