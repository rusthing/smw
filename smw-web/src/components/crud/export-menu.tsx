import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Download, FileSpreadsheet, FileText, Loader2 } from "lucide-react";
import { overlayPortalTarget } from "@/components/ui/overlay";
import { cn } from "@/lib/utils";

export type ExportFormat = "csv" | "xlsx";

/** 导出范围：当前筛选结果 / 已选行。 */
export type ExportScope = "filtered" | "selected";

export interface ExportMenuSelected {
  /** 已选且可导出的行数；0 视为没有选中范围。 */
  count: number;
  /** 按指定格式导出已选行。 */
  onExport: (format: ExportFormat) => void;
}

/** 导出范围的可选项（按「已选优先，其次当前筛选」排序）。 */
export function exportScopeOptions(selectedCount: number): Array<{ value: ExportScope; label: string }> {
  if (selectedCount <= 0) return [{ value: "filtered", label: "当前筛选结果" }];
  return [
    { value: "selected", label: `已选 ${selectedCount} 条` },
    { value: "filtered", label: "当前筛选结果" },
  ];
}

/** 打开菜单时默认范围：有已选行就默认导出已选，否则导出当前筛选结果。 */
export function defaultExportScope(selectedCount: number): ExportScope {
  return selectedCount > 0 ? "selected" : "filtered";
}

/**
 * 列表工具栏的「导出」紧凑下拉：按当前筛选结果或已选行导出 CSV / Excel。
 *
 * 触发按钮与刷新 / 密度 / 列设置 / 全屏同款：**只显示图标 + 下拉箭头，不带文字**
 * （文字只进 `aria-label` 与 `title`，菜单项里再写清格式）。整张列表只有这一个导出入口：
 * 有已选行时菜单顶部多出「导出范围」选择（已选 N 条 / 当前筛选结果），选中汇总条里
 * 不再另放「导出所选」图标。固定显示在工具区，正在导出时禁用并转圈，避免重复触发；
 * 菜单用 portal 贴在按钮下方（靠近底部时上翻），不被表格滚动容器裁切。键盘可达：
 * 打开后自动聚焦首个菜单项，↑↓ / Home / End 在项间移动，Esc / Tab 关闭并把焦点还给
 * 触发按钮（菜单挂在 body 末尾，不管理焦点会让 Tab 穿过整页）。
 */
export function ExportMenu({
  onExport,
  exporting,
  label = "导出",
  selected,
}: {
  /** 导出当前筛选结果。 */
  onExport: (format: ExportFormat) => void;
  exporting: ExportFormat | null;
  label?: string;
  /** 显式多选场景传入已选行信息；传入且 count > 0 时菜单出现「导出范围」。 */
  selected?: ExportMenuSelected;
}) {
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<ExportScope>("filtered");
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const selectedCount = selected?.count ?? 0;
  const scoped = selectedCount > 0;
  const activeScope: ExportScope = scoped ? scope : "filtered";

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
    menuRef.current?.querySelector<HTMLButtonElement>("[data-export-item]")?.focus();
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
      const items = Array.from(
        menuRef.current?.querySelectorAll<HTMLButtonElement>("[data-export-item]") ?? [],
      );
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
  const toggle = () => {
    if (!open) setScope(defaultExportScope(selectedCount));
    setOpen((value) => !value);
  };
  const selectFormat = (format: ExportFormat) => {
    setOpen(false);
    // 导出开始后触发按钮会进入禁用态，异步回调里仍尝试归还焦点。
    window.setTimeout(() => buttonRef.current?.focus(), 0);
    if (activeScope === "selected" && selected && selected.count > 0) selected.onExport(format);
    else onExport(format);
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
        onClick={toggle}
        className={cn(
          "inline-flex h-7 select-none items-center gap-0.5 rounded-md border border-transparent px-1 text-ink-soft transition-colors",
          "hover:bg-sunken disabled:cursor-wait disabled:opacity-60",
          open && "bg-sunken text-ink",
        )}
        title={
          busy
            ? "正在导出…"
            : scoped
              ? `导出（可选已选 ${selectedCount} 条或当前筛选结果）`
              : label
        }
      >
        {busy ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
        <ChevronDown size={10} className="opacity-55" aria-hidden />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={`${label}选项`}
            style={{ top: position.top, left: position.left }}
            className="fixed z-[80] min-w-[196px] rounded-lg border border-line bg-surface p-1 shadow-lg"
          >
            {scoped ? (
              <div role="group" aria-label="导出范围" className="mb-1 border-b border-line pb-1">
                <p className="px-2.5 pb-0.5 pt-1 text-[11px] font-medium text-muted">导出范围</p>
                {exportScopeOptions(selectedCount).map((option) => {
                  const checked = activeScope === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={checked}
                      data-export-item
                      className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12.5px] text-ink outline-none transition-colors hover:bg-row-hover focus-visible:bg-row-hover focus-visible:ring-2 focus-visible:ring-accent/50"
                      onClick={() => setScope(option.value)}
                    >
                      <span
                        className={cn(
                          "inline-flex size-3.5 shrink-0 items-center justify-center rounded-full border",
                          checked ? "border-accent bg-accent text-on-accent" : "border-line-strong",
                        )}
                        aria-hidden
                      >
                        {checked ? <Check size={10} strokeWidth={3} /> : null}
                      </span>
                      <span className="whitespace-nowrap">{option.label}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}
            <button
              type="button"
              role="menuitem"
              data-export-item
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
              type="button"
              role="menuitem"
              data-export-item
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
