import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * 折叠面板：作业执行尝试、调试信息、长说明这类「默认收起、按需展开」的内容共用一份实现。
 *
 * - `mode="multiple"`（默认）可同时展开多项；`mode="single"` 同时只展开一项，用于互斥的详情区。
 * - 受控（传 `openKeys` + `onChange`）与非受控（只传 `defaultOpenKeys`）都支持。
 * - 标题区是整行可点的 `button`，带 `aria-expanded` / `aria-controls`；`extra` 里只放**不可交互**
 *   的状态标记，避免在按钮里再嵌按钮。
 */
export interface AccordionItemDef {
  key: string;
  title: ReactNode;
  children: ReactNode;
  /** 标题行右侧的状态信息（徽标、耗时等），不要放按钮。 */
  extra?: ReactNode;
}

export function Accordion({
  items,
  defaultOpenKeys = [],
  openKeys,
  onChange,
  mode = "multiple",
  size = "md",
  className,
}: {
  items: AccordionItemDef[];
  /** 非受控时的初始展开项。 */
  defaultOpenKeys?: string[];
  /** 受控展开项；与 `onChange` 配合使用。 */
  openKeys?: string[];
  onChange?: (openKeys: string[]) => void;
  mode?: "multiple" | "single";
  size?: "sm" | "md";
  className?: string;
}) {
  const controlled = openKeys !== undefined;
  const [inner, setInner] = useState<string[]>(defaultOpenKeys);
  const current = controlled ? openKeys : inner;

  const toggle = (key: string) => {
    const opened = current.includes(key);
    const next = opened
      ? current.filter((item) => item !== key)
      : mode === "single"
        ? [key]
        : [...current, key];
    if (!controlled) setInner(next);
    onChange?.(next);
  };

  return (
    <div className={cn("divide-y divide-line overflow-hidden rounded-lg border border-line", className)}>
      {items.map((item) => {
        const open = current.includes(item.key);
        const regionId = `accordion-region-${item.key}`;
        return (
          <section key={item.key}>
            <h3 className="m-0">
              <button
                type="button"
                aria-expanded={open}
                aria-controls={regionId}
                onClick={() => toggle(item.key)}
                className={cn(
                  "flex w-full flex-row items-start gap-2 text-left transition-colors hover:bg-sunken/70",
                  size === "sm" ? "px-2.5 py-1.5" : "px-3 py-2",
                )}
              >
                <ChevronRight
                  aria-hidden
                  className={cn(
                    "mt-[2px] size-3.5 shrink-0 text-muted transition-transform",
                    open && "rotate-90",
                  )}
                />
                <span className="min-w-0 flex-1">{item.title}</span>
                {item.extra ? <span className="shrink-0">{item.extra}</span> : null}
              </button>
            </h3>
            {open ? (
              <div id={regionId} className="border-t border-line/70 bg-surface px-3 py-2.5">
                {item.children}
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
