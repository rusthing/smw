/**
 * # JSON 展示（全站唯一实现）
 *
 * 列表里 `labels` / `annotations` / `detail` 这类列是压缩成一行的 JSON 文本，
 * 详情里展开成缩进格式才看得懂。统一等宽、可滚动、按原文兜底：
 * 解析失败照原样显示，绝不吞内容——排查时原文比「解析失败」有用。
 */
import { cn } from "@/lib/utils";
import { prettyJson } from "@/lib/json";

export interface JsonViewProps {
  text?: string | null;
  /** 空内容占位，默认「—」 */
  emptyText?: string;
  /** 最大高度（px），超出滚动，默认 320 */
  maxHeight?: number;
  className?: string;
}

export function JsonView({ text, emptyText = "--", maxHeight = 320, className }: JsonViewProps) {
  if (!text) {
    return <span className="text-[12.5px] text-muted">{emptyText}</span>;
  }
  return (
    <pre
      className={cn(
        "overflow-auto whitespace-pre-wrap break-all rounded-md bg-sunken/60 p-2 font-mono text-[12.5px] leading-5 text-ink",
        className,
      )}
      style={{ maxHeight }}
      title={text}
    >
      {prettyJson(text)}
    </pre>
  );
}
