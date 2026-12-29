import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Download, FileSpreadsheet, FileText, Loader2 } from "lucide-react";
import { overlayPortalTarget } from "@/components/ui/overlay";
import { cn } from "@/lib/utils";

export type ExportFormat = "csv" | "xlsx";

/**
 * 列表工具栏的「导出」紧凑下拉：当前筛选结果导出 CSV / Excel。
 *
 * 触发按钮与刷新 / 密度 / 列设置 / 全屏同款：**只显示图标 + 下拉箭头，不带文字**
 * （文字只进 `aria-label` 与 `title`，菜单项里再写清格式）。固定显示在工具区，
 * 正在导出时禁用并转圈，避免重复触发；菜单用 portal 贴在按钮下方（靠近底部时
 * 上翻），不被表格滚动容器裁切。键盘可达：打开后自动聚焦首个菜单项，
 * ↑↓ / Home / End 在项间移动，Esc / Tab 关闭并把焦点还给触发按钮
 * （菜单挂在 body 末尾，不管理焦点会让 Tab 穿过整页）。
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
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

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
    // 菜单通过 portal 挂在页面末尾，打开后必须主动把焦点移进菜单，
    // 否则 Tab 会从按钮直接走到整页剩余的控件。
    itemRefs.current[0]?.focus();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
        return;
      }
      if (event.key === "Tab") {
        // 不让 Tab 跳进页面末尾的 portal 之外；关闭并把焦点还给触发按钮，
        // 用户再按一次 Tab 就按正常顺序继续往工具栏后面走。
        event.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
        return;
      }
      const items = itemRefs.current.filter((item): item is HTMLButtonElement => Boolean(item));
      if (items.length === 0) return;
      const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        items[currentIndex < 0 ? 0 : (currentIndex + 1) % items.length].focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        items[currentIndex <= 0 ? items.length - 1 : currentIndex - 1].focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        items[0].focus();
      } else if (event.key === "End") {
        event.preventDefault();
        items[items.length - 1].focus();
      }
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
  const selectFormat = (format: ExportFormat) => {
    setOpen(false);
    // 导出开始后触发按钮会进入禁用态，异步回调里仍尝试归还焦点。
    window.setTimeout(() => buttonRef.current?.focus(), 0);
    onExport(format);
  };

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
          "inline-flex h-7 select-none items-center gap-0.5 rounded-md border border-transparent px-1 text-ink-soft transition-colors",
          "hover:bg-sunken disabled:cursor-wait disabled:opacity-60",
          open && "bg-sunken text-ink",
        )}
        title={busy ? "正在导出当前筛选结果" : label}
      >
        {busy ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
        <ChevronDown size={10} className="opacity-55" aria-hidden />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={`${label}格式`}
            style={{ top: position.top, left: position.left }}
            className="fixed z-[80] min-w-[176px] rounded-lg border border-line bg-surface p-1 shadow-lg"
          >
            <button
              ref={(element) => {
                itemRefs.current[0] = element;
              }}
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12.5px] text-ink outline-none transition-colors hover:bg-row-hover focus-visible:bg-row-hover focus-visible:ring-2 focus-visible:ring-accent/50"
              onClick={() => selectFormat("csv")}
            >
              <FileText size={14} />
              <span className="inline-flex flex-col leading-tight">
                <span>导出 CSV</span>
                <span className="text-[11px] text-muted">通用格式，适合再处理</span>
              </span>
            </button>
            <button
              ref={(element) => {
                itemRefs.current[1] = element;
              }}
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12.5px] text-ink outline-none transition-colors hover:bg-row-hover focus-visible:bg-row-hover focus-visible:ring-2 focus-visible:ring-accent/50"
              onClick={() => selectFormat("xlsx")}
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
