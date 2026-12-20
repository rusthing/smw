/**
 * # 字典驱动的状态标签（全站唯一实现）
 *
 * 「状态列」在业务页面里几乎都是一个整数 + 一张字典表（值 → 文案 → 颜色）。
 * 渲染与悬停明细都在 `ui/status-tag`，本组件只做「字典直通」这一层，
 * 让各端不必为了 `dic={...} value={...}` 这种固定用法各写一份 20 行的适配文件
 * （msg/alarm/dbz 原来各有一份，逐行同构）。
 *
 * 端内若还要把枚举名映射成 items（dcc 的检查状态、pong 的探测状态那样），
 * 那属于业务语义，仍留在端内，但渲染同样走 `ui/status-tag`。
 */
import type { ReactNode } from "react";
import { StatusTag, type StatusDetail, type StatusItem } from "@/components/ui/status-tag";

/** 字典项：`dic` 表的每一项。与各端 `DicItem` 结构一致，可直接传。 */
export interface DicItem {
  value: number;
  label: ReactNode;
  color?: string;
}

export interface DicStatusTagProps {
  dic: DicItem[];
  value?: number | null;
  /** 悬停详情：一句话概括 + 明细行 + 长文本原因 */
  detail?: StatusDetail;
  /** 空值文案，默认 `—`；各端字典的空值口径不同，显式传 */
  emptyText?: ReactNode;
  /** `tag` 描边标签（默认）；`badge` 带状态点徽标 */
  variant?: "tag" | "badge";
}

/** 按字典渲染状态标签。 */
export function DicStatusTag({ dic, value, detail, emptyText, variant }: DicStatusTagProps) {
  return (
    <StatusTag<number>
      items={dic as StatusItem<number>[]}
      value={value}
      detail={detail}
      emptyText={emptyText}
      variant={variant}
    />
  );
}
