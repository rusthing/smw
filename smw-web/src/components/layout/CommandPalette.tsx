import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentType } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight, ExternalLink, RotateCw, Search } from "lucide-react";
import type { AdmMenuContract } from "@/lib/adm-contract";
import { buildNavTree, flattenNav, pruneNav } from "@/components/layout/nav";
import { overlayPortalTarget, useBodyScrollLock, useToast } from "@/components/ui/overlay";
import { openJump } from "@/lib/shell";
import { cn } from "@/lib/utils";

/**
 * ⌘K / Ctrl+K 命令面板：跳转、动作、搜索一处在手。
 *
 * 跳转项按后端菜单动态生成（与侧栏同一棵树，折叠的分组也能直接搜到），
 * 应用自己再往 `actions` 里塞业务动作（新建 / 切换数据源…）。
 * 这是 jobx-web 的设计，抽成通用组件后各端共用。
 */
export interface PaletteAction {
  id: string;
  label: string;
  /** 右侧的灰色小字：类型（动作 / 列表）或对象标识 */
  hint?: string;
  icon: ComponentType<{ size?: number; className?: string; strokeWidth?: number }>;
  /** 额外的匹配关键词（英文 / 别名），不参与展示 */
  keywords?: string;
  run: () => void;
}

/**
 * 页面级动作注册表：命令面板挂在 AppShell（全站一份），而「新建用户」这类主操作
 * 属于当前页面。AppShell 提供 registry（按 owner 前缀去重），页面用 usePaletteActions
 * 声明自己的动作，离开页面自动撤下。
 */
export interface PaletteRegistry {
  /** 用 `actions` 整体替换 `owner` 名下的动作；传空数组等于注销。 */
  register: (owner: string, actions: PaletteAction[]) => void;
}

export const PaletteRegistryContext = createContext<PaletteRegistry | null>(null);

const OWNER_SEP = "\u0001";

/**
 * 把当前页面的主操作接进命令面板（⌘K）。`owner` 用「模块:标识」命名，如 `crud:users`。
 * 每次渲染可传新数组：内部按 id+label 签名比较，内容没变不触发上层重渲染；
 * 动作的 run 在调用时取最新闭包，页面状态变了不需要重新注册。
 */
export function usePaletteActions(owner: string, actions: PaletteAction[]) {
  const register = useContext(PaletteRegistryContext)?.register;
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const signature = actions
    .map((action) => `${action.id}${OWNER_SEP}${action.label}`)
    .join("\u0002");
  useEffect(() => {
    if (!register || !owner) return;
    register(
      owner,
      actionsRef.current.map((action) => ({
        ...action,
        run: () => actionsRef.current.find((item) => item.id === action.id)?.run(),
      })),
    );
    return () => register(owner, []);
    // signature 已涵盖 actions 的 id / label；动作闭包变化由 actionsRef 兜住。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [register, owner, signature]);
}

export function CommandPalette({
  open,
  onClose,
  actions = [],
  brand = "命令面板",
  refresh = true,
  menus: scopedMenus,
}: {
  open: boolean;
  onClose: () => void;
  /** 应用自有的动作，排在菜单跳转项之前 */
  actions?: PaletteAction[];
  /** 底栏右侧的应用名 */
  brand?: string;
  /** 是否提供「刷新全部数据」内置动作 */
  refresh?: boolean;
  /** 调用方按本应用收敛后的菜单；缺省仅用于兼容独立调用，不应传全量 authz.menus。 */
  menus?: AdmMenuContract[];
}) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  useBodyScrollLock(open);

  const menus = scopedMenus ?? [];

  /** 站内可跳转的菜单项：外链 / 未登记组件 / 跨壳引用都不进面板的这一组 */
  const navActions = useMemo<PaletteAction[]>(() => {
    const tree = pruneNav(buildNavTree(menus.filter((menu) => menu.linkType === 1)));
    return flattenNav(tree)
      .filter((node) => node.navigable && !node.crossShell)
      .map((node) => ({
        id: `nav:${node.id}`,
        label: node.label,
        hint: node.trail.length > 0 ? node.trail.join(" / ") : "菜单",
        icon: node.icon,
        keywords: `${node.label} ${node.path} ${node.trail.join(" ")}`,
        run: () => {
          navigate(node.path);
          onClose();
        },
      }));
  }, [menus, navigate, onClose]);

  /** 跨壳引用：回车不能 `navigate()`（本壳没有对方的路由），统一走 `openJump` */
  const crossShellLinks = useMemo<PaletteAction[]>(() => {
    const tree = pruneNav(buildNavTree(menus.filter((menu) => menu.linkType === 1)));
    return flattenNav(tree)
      .filter((node) => node.navigable && node.crossShell && node.jumpUrl)
      .map((node) => ({
        id: `cross:${node.id}`,
        label: node.label,
        hint: node.trail.length > 0 ? `${node.trail.join(" / ")} · 另一个应用` : "另一个应用",
        icon: ExternalLink,
        keywords: `${node.label} ${node.path} ${node.trail.join(" ")}`,
        run: () => {
          openJump(node.jumpUrl!);
          onClose();
        },
      }));
  }, [menus, onClose]);

  const externalLinks = useMemo<PaletteAction[]>(() => {
    const tree = pruneNav(buildNavTree(menus.filter((menu) => menu.linkType !== 1)));
    return flattenNav(tree)
      .filter((node) => node.navigable)
      .map((node) => ({
        id: `ext:${node.id}`,
        label: node.label,
        hint: "外链",
        icon: ExternalLink,
        keywords: `${node.label} ${node.path}`,
        run: () => {
          window.open(node.path, "_blank", "noopener,noreferrer");
          onClose();
        },
      }));
  }, [menus, onClose]);

  const refreshAction = useMemo<PaletteAction[]>(
    () =>
      refresh
        ? [
            {
              id: "__refresh",
              label: "刷新全部数据",
              hint: "动作",
              icon: RotateCw,
              keywords: "refresh 刷新 重载",
              run: () => {
                void queryClient.invalidateQueries();
                toast.success("已触发刷新", "所有列表将在后台重新拉取");
                onClose();
              },
            },
          ]
        : [],
    [refresh, queryClient, toast, onClose],
  );

  const all = useMemo(() => {
    const seen = new Set<string>();
    return [...actions, ...refreshAction, ...navActions, ...crossShellLinks, ...externalLinks].filter(
      (action) => {
      if (seen.has(action.id)) return false;
        seen.add(action.id);
        return true;
      },
    );
  }, [actions, refreshAction, navActions, crossShellLinks, externalLinks]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return all.slice(0, 9);
    return all
      .filter((action) =>
        `${action.label} ${action.keywords ?? ""} ${action.hint ?? ""}`.toLowerCase().includes(needle),
      )
      .slice(0, 9);
  }, [all, query]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setCursor(0);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 30);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    setCursor(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const runAt = (index: number) => {
    filtered[index]?.run();
  };

  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-start justify-center p-4 pt-[12vh]">
      <div className="absolute inset-0 animate-fade bg-scrim" onClick={onClose} aria-hidden />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        className="relative w-full max-w-[560px] animate-rise overflow-hidden rounded-[14px] border border-line bg-surface shadow-float"
      >
        <div className="flex items-center gap-2.5 border-b border-line px-3.5">
          <Search size={16} className="text-muted" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setCursor((current) => Math.min(filtered.length - 1, current + 1));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setCursor((current) => Math.max(0, current - 1));
              } else if (event.key === "Enter") {
                event.preventDefault();
                runAt(cursor);
              }
            }}
            placeholder="跳转页面、执行动作…"
            className="h-11 flex-1 bg-transparent text-[14px] text-ink placeholder:text-muted/70 focus:outline-none"
          />
          <kbd className="rounded border border-line bg-sunken px-1.5 py-0.5 font-mono text-[11px] text-muted">
            ESC
          </kbd>
        </div>

        <div className="max-h-[360px] overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <p className="px-3 py-8 text-center text-[12.5px] text-muted">没有匹配项</p>
          ) : (
            filtered.map((action, index) => (
              <button
                key={action.id}
                type="button"
                onMouseEnter={() => setCursor(index)}
                onClick={() => runAt(index)}
                className={cn(
                  "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors",
                  index === cursor ? "bg-accent-soft text-accent-strong" : "text-ink-soft hover:bg-sunken",
                )}
              >
                <action.icon
                  size={16}
                  strokeWidth={1.8}
                  className={cn("shrink-0", index === cursor ? "text-accent" : "text-muted")}
                />
                <span className="min-w-0 flex-1 truncate text-[13px]">{action.label}</span>
                {action.hint && (
                  <span className="max-w-[220px] shrink-0 truncate font-mono text-[11px] text-muted">
                    {action.hint}
                  </span>
                )}
                {index === cursor && <ArrowRight size={12} className="text-accent/70" />}
              </button>
            ))
          )}
        </div>

        <div className="flex items-center gap-3 border-t border-line bg-sunken/60 px-3.5 py-1.5 text-[11px] text-muted">
          <span>↑↓ 选择</span>
          <span>↵ 执行</span>
          <span className="ml-auto font-mono">{brand}</span>
        </div>
      </div>
    </div>,
    overlayPortalTarget(),
  );
}
