import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Download, FileSpreadsheet, FileText, Loader2 } from "lucide-react";
import { overlayPortalTarget } from "@/components/ui/overlay";
import { cn } from "@/lib/utils";

export type ExportFormat = "csv" | "xlsx";

/**
 * 列表工具栏的「导出」紧凑下拉：当前筛选结果导出 CSV / Excel。
 *
 * 按钮固定显示在工具区，正在导出时禁用并转圈，避免重复触发；菜单用 portal
 * 贴在按钮下方（靠近底部时上翻），不被表格滚动容器裁切。
 */
export function ExportMenu({
  onExport,
  exporting,
  label = "导出",
}: {
  onExport: (format: ExportFormat) => void;
  exporting: ExportFormat | null;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open || !buttonRef.current || !menuRef.current) return;
    const rect = buttonRef.current.getBoundingClientRect();
    const menuHeight = menuRef.current.offsetHeight;
    const menuWidth = menuRef.current.offsetWidth;
    const below = window.innerHeight - rect.bottom;
    const top = below >= menuHeight + 12 ? rect.bottom + 4 : Math.max(8, rect.top - menuHeight - 4);
    const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
    setPosition({ top, left });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onScroll = () => setOpen(false);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [open]);

  const busy = exporting !== null;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-label={busy ? "正在导出" : label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-[12px] text-ink-soft transition-colors",
          "hover:bg-sunken hover:text-ink disabled:cursor-wait disabled:opacity-60",
          open && "bg-sunken text-ink",
        )}
        title={busy ? "正在导出当前筛选结果" : "导出当前筛选结果"}
      >
        {busy ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
        <span>{busy ? "导出中" : label}</span>
        <ChevronDown size={12} className="opacity-70" aria-hidden />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            style={{ top: position.top, left: position.left }}
            className="fixed z-[80] min-w-[176px] rounded-lg border border-line bg-surface p-1 shadow-lg"
          >
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-row-hover"
              onClick={() => {
                setOpen(false);
                onExport("csv");
              }}
            >
              <FileText size={14} />
              <span className="inline-flex flex-col leading-tight">
                <span>导出 CSV</span>
                <span className="text-[11px] text-muted">通用格式，适合再处理</span>
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12.5px] text-ink transition-colors hover:bg-row-hover"
              onClick={() => {
                setOpen(false);
                onExport("xlsx");
              }}
            >
              <FileSpreadsheet size={14} />
              <span className="inline-flex flex-col leading-tight">
                <span>导出 Excel</span>
                <span className="text-[11px] text-muted">.xlsx，可直接在表格打开</span>
              </span>
            </button>
          </div>,
          overlayPortalTarget(),
        )}
    </>
  );
}