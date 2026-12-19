import { ChevronsDownUp, ChevronsUpDown } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * 树形组件通用的「全部展开 / 全部收起」按钮对。
 *
 * 各树组件只负责维护自己的折叠状态（多数是 `collapsed: Set`，权限清单这类
 * 默认折叠的会额外维护 `expanded`），把「是否已全展开 / 全收起」与两个回调传给
 * 本组件即可。按钮在对应状态已达成时禁用，避免空操作。
 *
 * 样式与侧栏、树形表格、个人页里已有的展开/收起按钮保持一致。
 */
export function TreeExpandControls({
  allExpanded,
  allCollapsed,
  onExpandAll,
  onCollapseAll,
  label = "节点",
  size = 14,
  dense = false,
  className,
}: {
  allExpanded: boolean;
  allCollapsed: boolean;
  onExpandAll: () => void;
  onCollapseAll: () => void;
  /** 无障碍标签里的对象名，如「分组」「菜单」「权限分组」。 */
  label?: string;
  size?: number;
  /** 窄面板（如弹窗选择器）里用更小的点击区。 */
  dense?: boolean;
  className?: string;
}) {
  const buttonClass = cn(
    "inline-flex shrink-0 items-center justify-center rounded-md border border-transparent text-muted transition-colors hover:bg-sunken hover:text-ink disabled:cursor-default disabled:text-muted/35 disabled:hover:bg-transparent disabled:hover:text-muted/35",
    dense ? "size-5" : "size-7",
  );
  return (
    <div className={cn("flex items-center gap-0.5", className)}>
      <button
        type="button"
        onClick={onExpandAll}
        disabled={allExpanded}
        aria-label={`展开所有${label}`}
        title={`展开所有${label}`}
        className={buttonClass}
      >
        <ChevronsUpDown size={size} />
      </button>
      <button
        type="button"
        onClick={onCollapseAll}
        disabled={allCollapsed}
        aria-label={`收起所有${label}`}
        title={`收起所有${label}`}
        className={buttonClass}
      >
        <ChevronsDownUp size={size} />
      </button>
    </div>
  );
}
