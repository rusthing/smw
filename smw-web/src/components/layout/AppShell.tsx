import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentProps } from "react";
import { Link, Outlet, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "@/auth/AuthContext";
import {
  buildNavSections,
  findNavTrail,
  groupNodeIds,
  iconOf,
  sectionNodes,
} from "@/components/layout/nav";
import { CommandPalette, PaletteRegistryContext } from "@/components/layout/CommandPalette";
import type { PaletteAction, PaletteRegistry } from "@/components/layout/CommandPalette";
import type { NavNode, NavSection } from "@/components/layout/nav";
import { useScopedAppMenus, useShellApps } from "./use-shell-apps";
import { appConfig } from "@/app.config";
import { BUILD_STAMP } from "@/lib/build-info";
import { shellKind } from "@/lib/shell";
import { applyColorScheme, readColorScheme, writeColorScheme } from "@/lib/theme";
import type { ColorScheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import {
  AlertTriangle,
  AppWindow,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  ExternalLink,
  LogOut,
  Menu,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Sun,
  UserCircle,
  X,
} from "lucide-react";
import { Badge, Button } from "@/components/ui/primitives";

/** 桌面侧栏折叠状态；只影响 ≥ lg，移动端始终是抽屉 */
const COLLAPSE_KEY = appConfig.shellPrefsKey;
const COLLAPSED_WIDTH = 64;

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSE_KEY) === "1";
  } catch {
    return false;
  }
}

const MENU_ITEM_CLASS =
  "flex items-center gap-2 px-3 py-2 text-[12.5px] text-ink-soft transition-colors hover:bg-sunken hover:text-ink";

/** 顶栏右上角账号菜单：头像 / 账号名 / 角色名 + 下拉操作 */
function AccountMenu({
  name,
  roleText,
  onLogout,
  showThemeToggle,
  scheme,
  onToggleScheme,
}: {
  name: string;
  roleText: string;
  onLogout: () => void;
  /** 只有独立站且端上声明 themeSwitch 才给外观切换入口（联邦窗口由宿主决定主题） */
  showThemeToggle: boolean;
  scheme: ColorScheme;
  onToggleScheme: () => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div className="relative shrink-0" ref={rootRef} data-federated-hide-user>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-haspopup="menu"
        aria-expanded={open}
        className={cn(
          "flex items-center gap-2 rounded-lg border border-transparent py-1 pl-1 pr-1.5 text-left transition-colors hover:bg-sunken",
          open && "bg-sunken",
        )}
      >
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent-soft text-[11px] font-semibold text-accent-strong">
          {name.slice(0, 1).toUpperCase()}
        </span>
        <span className="min-w-0">
          <span className="block max-w-[112px] truncate text-[12.5px] font-medium leading-tight text-ink sm:max-w-[150px]">
            {name}
          </span>
          {/* 空间不足时只隐藏角色名，账号名保留 */}
          <span className="mt-0.5 hidden max-w-[150px] truncate text-[11px] leading-tight text-muted sm:block">
            {roleText}
          </span>
        </span>
        <ChevronDown size={14} className={cn("shrink-0 text-muted transition-transform", open && "rotate-180")} />
      </button>

      {open && (
        <div
          role="menu"
          className="absolute right-0 top-[calc(100%+6px)] z-40 w-[190px] overflow-hidden rounded-[12px] border border-line bg-surface py-1 shadow-panel"
        >
          <Link to="/profile" role="menuitem" className={MENU_ITEM_CLASS} onClick={() => setOpen(false)}>
            <UserCircle size={14} className="text-muted" /> {appConfig.profileLabel ?? "个人中心 / 修改口令"}
          </Link>
          {showThemeToggle && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onToggleScheme();
              }}
              className={cn(MENU_ITEM_CLASS, "w-full")}
            >
              {scheme === "dark" ? (
                <Sun size={14} className="text-muted" />
              ) : (
                <Moon size={14} className="text-muted" />
              )}
              {scheme === "dark" ? "切换为浅色" : "切换为深色"}
            </button>
          )}
          <div className="my-1 border-t border-line" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onLogout();
            }}
            className={cn(
              MENU_ITEM_CLASS,
              "w-full text-danger hover:bg-danger-soft hover:text-danger",
            )}
          >
            <LogOut size={14} /> 退出登录
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * 多应用时的分组头。折叠态只留一个图标作分隔，避免 64px 侧栏里挤出文字。
 * 是否渲染由 `buildNavSections()` 按「可见菜单里的应用数」动态决定。
 */
function AppSectionHeader({ label, collapsed }: { label: string; collapsed: boolean }) {
  return (
    <div
      className={cn(
        "mt-3 flex items-center gap-2 px-2.5 pb-1 first:mt-0",
        collapsed && "lg:justify-center lg:px-0",
      )}
      title={label}
    >
      <AppWindow size={12} className="shrink-0 text-accent/70" />
      <span className={cn("truncate text-[11px] font-semibold tracking-wide text-ink-soft", collapsed && "lg:hidden")}>
        {label}
      </span>
      <span className={cn("h-px flex-1 bg-line-strong", collapsed && "lg:hidden")} />
    </div>
  );
}

/** 把分段按应用顺序渲染；空段已在纯逻辑层剪掉，这里不会再出现空标题。 */
function NavSections({
  sections,
  collapsed,
  ...treeProps
}: Omit<NavTreeProps, "nodes" | "level" | "collapsed"> & {
  sections: NavSection[];
  collapsed: boolean;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      {sections.map((section) => (
        <div key={section.id} className="flex flex-col gap-0.5">
          {section.showHeader && <AppSectionHeader label={section.label} collapsed={collapsed} />}
          <NavTree {...treeProps} nodes={section.nodes} level={0} collapsed={collapsed} />
        </div>
      ))}
    </div>
  );
}

interface NavTreeProps {
  nodes: NavNode[];
  level: number;
  collapsed: boolean;
  expanded: Set<string>;
  matchedId?: string;
  onToggle: (id: string) => void;
  onExpandFromCollapsed: (id: string) => void;
  onNavigate: () => void;
  showTooltip: (label: string, group: string, element: HTMLElement) => void;
  hideTooltip: () => void;
}

/**
 * 递归渲染侧栏：目录节点是可折叠分组，叶子节点只有可导航时才出现。
 * 层级由 treeCode 前缀推导，不再限制两级。
 */
function NavTree({
  nodes,
  level,
  collapsed,
  expanded,
  matchedId,
  onToggle,
  onExpandFromCollapsed,
  onNavigate,
  showTooltip,
  hideTooltip,
}: NavTreeProps) {
  return (
    <div className={cn("flex flex-col gap-0.5", level > 0 && "ml-2.5 border-l border-line pl-2")}>
      {nodes.map((node) => {
        const hasChildren = node.children.length > 0;
        const Icon = node.icon;
        const active = matchedId === node.id;
        const groupLabel = node.trail.length > 0 ? node.trail.join(" / ") : "顶层菜单";
        // 既能挂在 button 也能挂在 a / Link 上；currentTarget 只取公共的 HTMLElement。
        const tooltipProps = collapsed
          ? {
              "aria-label": node.label,
              onMouseEnter: (event: { currentTarget: HTMLElement }) => showTooltip(node.label, groupLabel, event.currentTarget),
              onMouseLeave: hideTooltip,
              onFocus: (event: { currentTarget: HTMLElement }) => showTooltip(node.label, groupLabel, event.currentTarget),
              onBlur: hideTooltip,
            }
          : {};
        const toggle = () => (collapsed ? onExpandFromCollapsed(node.id) : onToggle(node.id));

        if (hasChildren) {
          const isOpen = expanded.has(node.id);
          const groupClass = cn(
            "flex min-h-[34px] flex-1 items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] font-semibold transition-colors",
            active ? "text-accent-strong" : "text-ink-soft hover:bg-row-hover hover:text-ink",
            collapsed && "lg:h-10 lg:justify-center lg:gap-0 lg:px-0 lg:py-0",
          );
          const groupInner = (
            <>
              <Icon size={14} className={active ? "text-accent" : "text-muted"} />
              <span className={cn("flex-1 truncate text-left", collapsed && "lg:hidden")}>{node.label}</span>
            </>
          );
          return (
            <div key={node.id} className={cn("flex flex-col gap-0.5", level === 0 && "mt-1 first:mt-0")}>
              <div className="flex items-center gap-0.5">
                {/*
                 * 既是页面又是父目录的节点必须两个入口都保留：
                 * 名称部分跳页面，右侧箭头只负责折叠 / 展开。
                 */}
                {node.navigable ? (
                  node.external || node.crossShell ? (
                    <a
                      href={node.jumpUrl ?? node.path}
                      target={node.crossShell ? crossShellTarget() : "_blank"}
                      rel="noreferrer"
                      onClick={onNavigate}
                      className={groupClass}
                      aria-current={active ? "page" : undefined}
                      {...tooltipProps}
                    >
                      {groupInner}
                      <ExternalLink size={12} className="text-muted" />
                    </a>
                  ) : (
                    <Link
                      to={node.path}
                      onClick={onNavigate}
                      className={groupClass}
                      aria-current={active ? "page" : undefined}
                      {...tooltipProps}
                    >
                      {groupInner}
                    </Link>
                  )
                ) : (
                  <button
                    type="button"
                    onClick={toggle}
                    title={collapsed ? `${node.label}（点击展开侧栏）` : node.label}
                    className={groupClass}
                    {...tooltipProps}
                  >
                    {groupInner}
                  </button>
                )}
                <button
                  type="button"
                  onClick={toggle}
                  aria-expanded={!collapsed && isOpen}
                  aria-label={`${isOpen ? "折叠" : "展开"}${node.label}的子菜单`}
                  className="flex h-8 w-7 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-sunken hover:text-ink"
                >
                  <ChevronDown size={12} className={cn("transition-transform", !isOpen && "-rotate-90")} />
                </button>
              </div>
              {/* 折叠态没有空间展示缩进子级，改为点击箭头时展开整条侧栏 */}
              {isOpen && !collapsed && (
                <NavTree
                  nodes={node.children}
                  level={level + 1}
                  collapsed={collapsed}
                  expanded={expanded}
                  matchedId={matchedId}
                  onToggle={onToggle}
                  onExpandFromCollapsed={onExpandFromCollapsed}
                  onNavigate={onNavigate}
                  showTooltip={showTooltip}
                  hideTooltip={hideTooltip}
                />
              )}
            </div>
          );
        }

        // 目录节点（不可导航）且没有子级时没有展示价值，直接跳过。
        if (!node.navigable) return null;

        const className = cn(
          "relative flex min-h-[38px] items-center gap-2.5 rounded-lg px-2.5 py-2 text-[12.5px] font-medium transition-colors",
          active ? "bg-accent-soft text-accent-strong" : "text-ink-soft hover:bg-sunken hover:text-ink",
          collapsed && "lg:h-10 lg:justify-center lg:gap-0 lg:px-0 lg:py-0",
        );
        const inner = (
          <>
            <Icon size={15} className={active ? "text-accent" : "text-muted"} />
            <span className={cn("truncate", collapsed && "lg:hidden")}>{node.label}</span>
            {(node.external || node.crossShell) && (
              <ExternalLink
                size={12}
                className={cn("text-muted", collapsed && "lg:hidden")}
                aria-label={node.crossShell ? "另一个应用" : "外部链接"}
              />
            )}
            {active && <span className={cn("ml-auto h-1.5 w-1.5 rounded-full bg-accent", collapsed && "lg:hidden")} />}
            {active && collapsed && (
              <span className="absolute left-0 top-1/2 hidden h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-accent lg:block" />
            )}
          </>
        );
        const linkProps: ComponentProps<"a"> = collapsed
          ? {
              "aria-label": node.label,
              onMouseEnter: (event) => showTooltip(node.label, groupLabel, event.currentTarget),
              onMouseLeave: hideTooltip,
              onFocus: (event) => showTooltip(node.label, groupLabel, event.currentTarget),
              onBlur: hideTooltip,
            }
          : {};
        return node.external || node.crossShell ? (
          <a
            key={node.id}
            href={node.jumpUrl ?? node.path}
            target={node.crossShell ? crossShellTarget() : "_blank"}
            rel="noreferrer"
            onClick={onNavigate}
            className={className}
            aria-current={active ? "page" : undefined}
            {...linkProps}
          >
            {inner}
          </a>
        ) : (
          <Link
            key={node.id}
            to={node.path}
            onClick={onNavigate}
            className={className}
            aria-current={active ? "page" : undefined}
            {...linkProps}
          >
            {inner}
          </Link>
        );
      })}
    </div>
  );
}

/**
 * 跨壳引用的 `target`：联邦窗口必须新开（窗口内没有对方路由），
 * 独立站用同标签整页换过去——中键 / ⌘ 点击仍能自己新开。
 */
function crossShellTarget(): string | undefined {
  return shellKind() === "federation" ? "_blank" : undefined;
}

export function AppShell() {
  const { session, authz, authzError, logout, refreshAuthz } = useAuth();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [tooltip, setTooltip] = useState<{ label: string; group: string; top: number } | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();

  /** 命令面板里的页面级动作：由当前页面通过 usePaletteActions 注册，按 owner 前缀整体替换。 */
  const [pageActions, setPageActions] = useState<PaletteAction[]>([]);
  const registerPageActions = useCallback((owner: string, actions: PaletteAction[]) => {
    const prefix = `${owner}\u0001`;
    setPageActions((current) => {
      const rest = current.filter((action) => !action.id.startsWith(prefix));
      if (actions.length === 0) return rest.length === current.length ? current : rest;
      return [...rest, ...actions.map((action) => ({ ...action, id: `${prefix}${action.id}` }))];
    });
  }, []);
  const paletteRegistry = useMemo<PaletteRegistry>(
    () => ({ register: registerPageActions }),
    [registerPageActions],
  );

  /** 外观切换只在独立站生效：联邦窗口的 data-theme 由宿主写，子应用不抢。 */
  const themeSwitchEnabled = Boolean(appConfig.themeSwitch) && shellKind() === "standalone";
  const [scheme, setScheme] = useState<ColorScheme>(readColorScheme);
  useEffect(() => {
    if (themeSwitchEnabled) applyColorScheme(scheme);
  }, [themeSwitchEnabled, scheme]);
  const toggleScheme = () => {
    const next: ColorScheme = scheme === "dark" ? "light" : "dark";
    writeColorScheme(next);
    applyColorScheme(next);
    setScheme(next);
  };

  // ⌘K / Ctrl+K 打开命令面板；输入框里按下时也打开，和常见后台一致。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((current) => !current);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 应用目录：既给分组标题用，也用来按 APP_CODE 定位本端 appId。
  // /auth/me 下发的是当前账号有权看到的全部菜单（平台管理员能拿到十几个应用），
  // 本壳只显示自己应用那棵，否则 overview 等重名组件会把别的应用入口带进侧栏。
  // 品牌图标按 app.config 的图标名取，侧栏不再因为各家图标不同而被端覆盖
  const BrandIcon = iconOf(appConfig.brandIcon ?? "shield-check");
  const brandGlyph = <BrandIcon size={16} />;

  const appsQuery = useShellApps(Boolean(authz?.menus?.length));
  const { navigationMenus: scopedMenus } = useScopedAppMenus(
    authz?.menus,
    authz?.ephemeral === true,
  );
  const sections = useMemo(
    () => buildNavSections(scopedMenus, appsQuery.data ?? []),
    [scopedMenus, appsQuery.data],
  );
  // 分段已经是剪枝后的结果，展平只用于路径匹配；有节点就一定有可展示入口。
  const navTree = useMemo(() => sectionNodes(sections), [sections]);
  const matched = useMemo(() => findNavTrail(navTree, location.pathname), [navTree, location.pathname]);
  const hasVisibleEntries = navTree.length > 0;
  /** 菜单默认全部展开；只有分组节点有折叠状态，叶子不参与。 */
  const groupIds = useMemo(() => groupNodeIds(navTree), [navTree]);
  const expandedInitRef = useRef(false);
  const roleNames = authz?.roles.map((role) => role.name) ?? [];
  const HeaderAccessory = appConfig.headerAccessory;
  const fullBleed = appConfig.fullBleed?.(location.pathname) ?? false;

  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSE_KEY, collapsed ? "1" : "0");
    } catch {
      /* 隐私模式 / 存储禁用时忽略 */
    }
    setTooltip(null);
  }, [collapsed]);

  // 菜单异步返回后初始化一次：只做一次，不能覆盖用户之后的手动收起。
  useEffect(() => {
    if (expandedInitRef.current || groupIds.length === 0) return;
    expandedInitRef.current = true;
    setExpanded(new Set(groupIds));
  }, [groupIds]);

  // 深链进来时自动展开当前页面所在的整条分支（默认全展开后通常已是恒等操作）。
  useEffect(() => {
    if (!matched || matched.ancestorIds.length === 0) return;
    setExpanded((current) => {
      const next = new Set(current);
      let changed = false;
      for (const id of matched.ancestorIds) {
        if (!next.has(id)) {
          next.add(id);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [matched]);

  const allGroupsExpanded = groupIds.length > 0 && groupIds.every((id) => expanded.has(id));
  const allGroupsCollapsed = groupIds.length > 0 && groupIds.every((id) => !expanded.has(id));
  const expandAllGroups = () => setExpanded(new Set(groupIds));
  const collapseAllGroups = () => setExpanded(new Set());

  const showTooltip = (label: string, group: string, element: HTMLElement) => {
    if (!collapsed) return;
    const rect = element.getBoundingClientRect();
    setTooltip({ label, group, top: rect.top + rect.height / 2 });
  };

  const hideTooltip = () => setTooltip(null);

  const toggleNode = (id: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const expandFromCollapsed = (id: string) => {
    setCollapsed(false);
    setExpanded((current) => new Set(current).add(id));
    hideTooltip();
  };

  const onLogout = async () => {
    await logout();
    navigate("/login", { replace: true });
  };

  return (
    /* 外壳按容器高度铺满（联邦窗口 / 独立站 #root），滚动只发生在内容区，
       侧栏 fixed inset-y-0 因此始终贴着窗口上下边，不会跟着右侧内容滚走。 */
    <div className="flex h-full min-h-0 bg-canvas">
      {/* 移动端遮罩 */}
      {mobileOpen && (
        <div className="fixed inset-0 z-40 bg-scrim lg:hidden" onClick={() => setMobileOpen(false)} />
      )}

      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-50 flex w-[238px] flex-col border-r border-line bg-surface transition-transform lg:translate-x-0 lg:transition-[width] lg:duration-200 lg:ease-out",
          collapsed ? "lg:w-[64px]" : "lg:w-[238px]",
          mobileOpen ? "translate-x-0" : "-translate-x-full",
        )}
      >
        <div
          className={cn(
            "flex h-[58px] items-center gap-2.5 border-b border-line px-4",
            collapsed && "lg:justify-center lg:gap-0 lg:px-0",
          )}
        >
          <div className={cn("flex h-7 w-7 items-center justify-center rounded-lg bg-accent text-on-accent", collapsed && "lg:hidden")}>
            {brandGlyph}
          </div>
          <div className={cn("min-w-0 flex-1", collapsed && "lg:hidden")}>
            <div className="text-[14px] font-semibold leading-tight text-ink">{appConfig.brandName}</div>
            <div className="text-[11px] leading-tight text-muted">{appConfig.brandSubtitle}</div>
          </div>
          <button
            type="button"
            onClick={() => setCollapsed((value) => !value)}
            aria-label={collapsed ? "展开侧栏" : "收起侧栏"}
            aria-expanded={!collapsed}
            title={collapsed ? "展开侧栏" : "收起侧栏"}
            className={cn(
              "ml-auto hidden h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-sunken hover:text-ink lg:inline-flex",
              collapsed && "lg:ml-0 lg:h-10 lg:w-10",
            )}
          >
            {collapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
          </button>
          <button
            type="button"
            className="inline-flex h-9 w-9 items-center justify-center rounded-md text-muted hover:bg-sunken hover:text-ink lg:hidden"
            onClick={() => setMobileOpen(false)}
            aria-label="关闭菜单"
          >
            <X size={16} />
          </button>
        </div>

        <nav aria-label="主导航" className={cn("flex-1 overflow-y-auto px-2.5 py-3", collapsed && "lg:px-2")}>
          {!hasVisibleEntries ? (
            <div className={cn("px-2 py-3 text-[12px] leading-relaxed text-muted", collapsed && "lg:hidden")}>
              当前账号没有可见菜单。
            </div>
          ) : (
            <>
              {groupIds.length > 0 && (
                <div className={cn("flex justify-end gap-0.5 px-1 pb-1", collapsed && "lg:hidden")}>
                  <button
                    type="button"
                    onClick={expandAllGroups}
                    disabled={allGroupsExpanded}
                    aria-label="展开所有菜单分组"
                    title="展开所有菜单分组"
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-muted transition-colors hover:bg-sunken hover:text-ink disabled:cursor-default disabled:text-muted/35 disabled:hover:bg-transparent disabled:hover:text-muted/35"
                  >
                    <ChevronsUpDown size={13} />
                  </button>
                  <button
                    type="button"
                    onClick={collapseAllGroups}
                    disabled={allGroupsCollapsed}
                    aria-label="收起所有菜单分组"
                    title="收起所有菜单分组"
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-muted transition-colors hover:bg-sunken hover:text-ink disabled:cursor-default disabled:text-muted/35 disabled:hover:bg-transparent disabled:hover:text-muted/35"
                  >
                    <ChevronsDownUp size={13} />
                  </button>
                </div>
              )}
              <NavSections
                sections={sections}
                collapsed={collapsed}
                expanded={expanded}
                matchedId={matched?.node.id}
                onToggle={toggleNode}
                onExpandFromCollapsed={expandFromCollapsed}
                onNavigate={() => setMobileOpen(false)}
                showTooltip={showTooltip}
                hideTooltip={hideTooltip}
              />
            </>
          )}
        </nav>

        <div className={cn("border-t border-line px-3 py-2.5", collapsed && "lg:px-2")}>
          <div
            className={cn(
              "flex items-center justify-between gap-2 text-[11px] text-muted",
              collapsed && "lg:justify-center",
            )}
          >
            <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
              <span className={cn("h-1.5 w-1.5 rounded-full", import.meta.env.DEV ? "bg-warn" : "bg-success")} />
              <span className={cn(collapsed && "lg:hidden")}>
                {import.meta.env.DEV ? "开发环境" : "生产环境"}
              </span>
            </span>
            <span className={cn("min-w-0 truncate font-mono", collapsed && "lg:hidden")}>{appConfig.commandBrand}</span>
          </div>
          {BUILD_STAMP && (
            <div className={cn("mt-1 truncate font-mono text-[11px] text-muted/70", collapsed && "lg:hidden")}>
              构建 {BUILD_STAMP}
            </div>
          )}
          {/* 移动端抽屉里也能进入个人中心 / 退出；联邦窗口由宿主统一提供，隐藏 */}
          <div className="mt-2.5 flex gap-1.5 lg:hidden" data-federated-hide-user>
            <Link
              to="/profile"
              onClick={() => setMobileOpen(false)}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-line px-2 py-1.5 text-[12px] text-ink-soft transition-colors hover:bg-sunken hover:text-ink"
            >
              <UserCircle size={13} /> 个人中心
            </Link>
            <button
              type="button"
              onClick={() => {
                setMobileOpen(false);
                void onLogout();
              }}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-line px-2 py-1.5 text-[12px] text-danger transition-colors hover:bg-danger-soft"
            >
              <LogOut size={13} /> 退出登录
            </button>
          </div>
        </div>
      </aside>

      {collapsed && tooltip && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed z-[60] hidden max-w-[240px] -translate-y-1/2 rounded-md border border-line bg-surface px-2 py-1 shadow-panel lg:block"
          style={{ top: tooltip.top, left: COLLAPSED_WIDTH + 8 }}
        >
          <div className="truncate text-[12px] font-medium text-ink">{tooltip.label}</div>
          <div className="line-clamp-2 break-words text-[11px] leading-snug text-muted">{tooltip.group}</div>
        </div>
      )}

      <div
        className={cn(
          "flex h-full min-h-0 min-w-0 flex-1 flex-col transition-[padding] duration-200",
          collapsed ? "lg:pl-[64px]" : "lg:pl-[238px]",
        )}
      >
        <header className="sticky top-0 z-30 flex h-[58px] shrink-0 items-center gap-3 border-b border-line bg-surface/95 px-4 backdrop-blur">
          <button
            type="button"
            className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-line text-muted hover:text-ink lg:hidden"
            onClick={() => setMobileOpen(true)}
            aria-label="打开菜单"
          >
            <Menu size={16} />
          </button>

          <div className="min-w-0 flex-1">
            {matched ? (
              <nav aria-label="面包屑" className="flex flex-wrap items-center gap-1.5 text-[12.5px] text-muted">
                {matched.trail.map((label, index) => (
                  <span key={`${label}-${index}`} className="inline-flex items-center gap-1.5">
                    <span className="truncate">{label}</span>
                    <ChevronRight size={12} />
                  </span>
                ))}
                <span className="truncate font-medium text-ink">{matched.node.label}</span>
              </nav>
            ) : location.pathname === "/profile" ? (
              <nav aria-label="面包屑" className="flex items-center gap-1.5 text-[12.5px] text-muted">
                <span>账号</span>
                <ChevronRight size={12} />
                <span className="font-medium text-ink">个人中心</span>
              </nav>
            ) : (
              <div className="text-[12.5px] text-muted">{appConfig.brandName}</div>
            )}
          </div>

          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            aria-label="打开命令面板"
            title="命令面板 ⌘K"
            className="hidden h-8 items-center gap-2 rounded-lg border border-line bg-surface px-2.5 text-[12px] text-muted transition-colors hover:border-line-strong hover:text-ink md:flex"
          >
            <Search size={14} />
            <span>搜索页面、执行动作</span>
            <kbd className="rounded border border-line bg-sunken px-1.5 py-0.5 font-mono text-[11px] text-muted">
              ⌘K
            </kbd>
          </button>
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            aria-label="打开命令面板"
            className="inline-flex size-9 items-center justify-center rounded-md border border-line text-muted hover:text-ink md:hidden"
          >
            <Search size={16} />
          </button>
          {HeaderAccessory && <HeaderAccessory />}
          {roleNames.length > 0 && (
            <div className="hidden md:block">
              <Badge tone="neutral">{roleNames.length} 个角色</Badge>
            </div>
          )}
          {session?.loginPswdDefault && (
            <div className="hidden sm:block">
              <Badge tone="warn">初始口令</Badge>
            </div>
          )}
          <AccountMenu
            name={session?.nickName || session?.name || "未登录"}
            roleText={roleNames.length > 0 ? roleNames.join(" · ") : "未分配角色"}
            onLogout={() => void onLogout()}
            showThemeToggle={themeSwitchEnabled}
            scheme={scheme}
            onToggleScheme={toggleScheme}
          />
        </header>

        {/* 内容区只排布提示条与 main；滚动收敛到 main 内部，长页面内容不会把
            整页撑出滚动条。flex-1/min-h-0 继续给 Outlet 传递确定高度，
            列表页表格仍在卡片内部滚动。品牌与构建戳已在左侧栏底栏，不再单独占一行页脚。 */}
        <div className="flex min-h-0 flex-1 flex-col">
          {session?.loginPswdDefault && (
            <div className="shrink-0 border-b border-warn/30 bg-warn-soft px-4 py-2 text-[12.5px] text-warn">
              当前账号仍在使用初始口令，请尽快到
              <Link to="/profile" className="mx-1 underline underline-offset-2">
                个人中心
              </Link>
              修改。
            </div>
          )}

          {(() => {
            const notice = authz ? appConfig.authzNotice?.(authz) : null;
            if (notice) {
              return (
                <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-warn/30 bg-warn-soft px-4 py-2 text-[12.5px] text-warn">
                  <AlertTriangle size={14} />
                  {notice}
                  <Button size="sm" variant="ghost" onClick={() => void refreshAuthz()}>
                    重试
                  </Button>
                </div>
              );
            }
            if (!authzError) return null;
            return (
              <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-danger/25 bg-danger-soft px-4 py-2 text-[12.5px] text-danger">
                <AlertTriangle size={14} />
                权限信息加载失败：{authzError}。
                {authz ? "暂时显示上次保存的菜单和权限，刷新成功后会自动更新。" : "菜单与页面暂不可用，可重试或重新登录。"}
                <Button size="sm" variant="ghost" onClick={() => void refreshAuthz()}>
                  重试
                </Button>
              </div>
            );
          })()}

          <main
            className={cn(
              "w-full flex-1 px-4 pt-5 sm:px-6",
              fullBleed
                ? "flex min-h-0 flex-col overflow-hidden pb-0"
                : "mx-auto flex min-h-0 max-w-[1680px] flex-col overflow-y-auto pb-2",
            )}
          >
            <PaletteRegistryContext.Provider value={paletteRegistry}>
              <Outlet />
            </PaletteRegistryContext.Provider>
          </main>
        </div>
      </div>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        brand={appConfig.commandBrand}
        actions={pageActions}
        // adm 是多应用管理与路由宿主，命令面板保留跨应用跳转；业务壳只传本应用菜单。
        menus={appConfig.crossShellPalette ? authz?.menus ?? [] : scopedMenus}
      />
    </div>
  );
}
