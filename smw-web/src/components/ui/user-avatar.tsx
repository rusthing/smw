/**
 * 账号头像的展示与选择。
 *
 * 头像是「有就用图、没有就回落到首字」的一处逻辑，散在各页面里很容易出现
 * 一半页面认图、一半页面认字。这里统一收口：
 *   · `UserAvatar` 只负责画，图片加载失败自动退回首字（对象被删、oss-rs-svr 重启中都不至于留个破图）
 *   · `AvatarPicker` 负责选文件并上传到 oss-rs-svr，回写相对路径
 *
 * 存的值是 `/oss-rs-svr/oss/file/preview/{refid}.{ext}`——网关按服务名前缀路由，
 * 同源请求会自动带上登录 Cookie，所以 img 直接引用即可，不需要额外签名。
 */
import { useRef, useState } from "react";
import { ImagePlus, LoaderCircle, Trash2 } from "lucide-react";
import { uploadAvatar } from "@/lib/avatar";
import { Button } from "@/components/ui/primitives";

/** 头像尺寸：列表里 28、卡片里 40、个人页 64 */
const SIZES = { sm: 28, md: 40, lg: 64 } as const;

export function UserAvatar({
  src,
  name,
  size = "md",
  className = "",
}: {
  src?: string | null;
  name?: string | null;
  size?: keyof typeof SIZES;
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  const px = SIZES[size];
  const initial = (name ?? "").trim().slice(0, 1).toUpperCase() || "U";
  const base = "inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full";

  if (!src || failed) {
    return (
      <span
        className={`${base} bg-row-hover font-medium text-muted ${className}`}
        style={{ width: px, height: px, fontSize: Math.round(px * 0.42) }}
        aria-hidden="true"
      >
        {initial}
      </span>
    );
  }
  return (
    <img
      src={src}
      alt={name ? `${name} 的头像` : "头像"}
      width={px}
      height={px}
      className={`${base} border border-line object-cover ${className}`}
      style={{ width: px, height: px }}
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

/** 头像上限：oss-rs-svr 单文件默认 100 MiB，但头像没必要收那么大 */
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

/**
 * 头像选择器：预览 + 上传 + 清除。
 *
 * `onChange` 回写的是相对路径，页面把它当普通表单值提交即可；
 * 清空传空串，由页面的 `toPayload` 折成 `null`（服务端 Some(None) = 清空）。
 */
export function AvatarPicker({
  value,
  name,
  onChange,
}: {
  value?: string;
  name?: string | null;
  onChange: (value: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pick = async (file: File | null | undefined) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setError("只能选图片文件");
      return;
    }
    if (file.size > MAX_AVATAR_BYTES) {
      setError("头像不能超过 5 MB");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onChange(await uploadAvatar(file));
    } catch (e) {
      setError(e instanceof Error ? e.message : "上传失败");
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  return (
    <div className="flex items-center gap-3">
      <UserAvatar src={value} name={name} size="lg" />
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            onClick={() => inputRef.current?.click()}
            disabled={busy}
          >
            {busy ? <LoaderCircle className="size-4 animate-spin" /> : <ImagePlus className="size-4" />}
            {busy ? "上传中…" : value ? "更换头像" : "上传头像"}
          </Button>
          {value && (
            <Button type="button" variant="ghost" onClick={() => onChange("")} disabled={busy}>
              <Trash2 className="size-4" />
              移除
            </Button>
          )}
        </div>
        <p className="text-[11px] leading-relaxed text-muted">
          JPG / PNG / GIF / WebP，5 MB 以内；文件落在对象存储（oss-rs-svr 的 img 桶），库里只存相对路径。
          {error && <span className="text-danger"> {error}</span>}
        </p>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => void pick(e.target.files?.[0])}
      />
    </div>
  );
}

/** 第三方头像（微信 / QQ / 钉钉）：只读展示，值来自第三方登录，不在本系统上传 */
export function ThirdPartyAvatars({
  wx,
  qq,
  dd,
}: {
  wx?: string;
  qq?: string;
  dd?: string;
}) {
  const items = [
    { label: "微信", src: wx },
    { label: "QQ", src: qq },
    { label: "钉钉", src: dd },
  ].filter((item) => item.src);
  if (items.length === 0) {
    return <p className="text-[11.5px] text-muted">没有第三方头像（微信 / QQ / 钉钉登录后才会带上）。</p>;
  }
  return (
    <div className="flex items-center gap-4">
      {items.map((item) => (
        <span key={item.label} className="inline-flex items-center gap-1.5">
          <UserAvatar src={item.src} name={item.label} size="sm" />
          <span className="text-[11.5px] text-muted">{item.label}</span>
        </span>
      ))}
    </div>
  );
}