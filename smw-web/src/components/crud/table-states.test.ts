import { describe, expect, it } from "vitest";
import crudPage from "./CrudPage.tsx?raw";
import specTable from "../SpecTable.tsx?raw";

describe("CrudPage 表格骨架唯一", () => {
  it("列表一律走母版 SpecTable：三态、刷新、列设置都由母版负责", () => {
    expect(crudPage).toContain("<SpecTable<T>");
    expect(crudPage).toContain("loading={query.isLoading}");
    expect(crudPage).toContain("onReload={() => void refreshTable()}");
    expect(crudPage).toContain('title="列表加载失败"');
    expect(crudPage).toContain('onRetry={() => void query.refetch()}');
    expect(crudPage).toContain("prefs={{");
    expect(crudPage).toContain("onPrefsChange=");
    // 自建表格骨架（thead / 分页组件 / 表格工具条）在 adm 已经没有第二份。
    expect(crudPage).not.toContain("<thead>");
    expect(crudPage).not.toContain("TableTools");
    expect(crudPage).not.toContain("<Pagination");
  });

  /**
   * 序号列（规范 §4.1）：CrudPage 一度把 seq 写死 false，整站列表都没有序号列。
   * 口径固定为「平铺列表出、树形表与手动排序表不出」，这里把它钉住。
   */
  it("平铺列表带序号列，树形表与手动排序表不出", () => {
    expect(crudPage).toContain("seq={!isTreeTable && !showSortColumn}");
    expect(crudPage).not.toContain("seq={false}");
  });

  /** 列宽（规范 §2.1 / §6b）：页面声明的 width / minWidth / fitWidth 必须透传给表格。 */
  it("列宽声明透传给 SpecTable", () => {
    expect(crudPage).toContain("width: column.width");
    expect(crudPage).toContain("minWidth: column.minWidth");
    expect(crudPage).toContain("fitWidth: column.fitWidth");
  });

  /** 上下两块结构必须有隔离栏（规范 §7）：底部详情面板按容器比例自适应，不写死像素。 */
  it("底部详情面板带可拖动隔离栏且按比例自适应", () => {
    expect(crudPage).toContain('label="调整详情面板高度"');
    expect(crudPage).toContain("usePaneRatio({");
    expect(crudPage).toContain("`${prefix}-footer-panel-ratio`");
    expect(crudPage).toContain("flexBasis: `${effectiveFooterRatio * 100}%`");
  });

  /**
   * 列宽余量（规范 §2.2）：列宽全写像素、总和又小于容器时，`table-layout: fixed` 会把
   * 余量按比例摊给每一列，序号列 56 会变成 65、字典列 67 会变成 90。
   */
  it("容器余量只补给弹性列，序号与结构列保持像素宽", () => {
    expect(specTable).toContain("余量归弹性列");
    expect(specTable).toContain("const residual = viewportW > 0 ? viewportW - structuralWidth - visibleSum : 0");
    expect(specTable).toContain("typeof item.column.width !== \"number\"");
  });

  /**
   * 结构列识别（规范 §2.2）：`alertStatus` / `sendStatus` / `orgTypeId` 这类驼峰复合 key
   * 曾经漏判成「普通内容列」，线上就出现同一张表里「状态」能拖、旁边的字典列不能拖。
   * 口径按**词尾单词**判定，`template` / `prototype` 这类词不会被误判。
   */
  it("字典列按 key 词尾识别，复合 key 不漏判", () => {
    expect(specTable).toContain("const keyTailWord = (key: string): string =>");
    expect(specTable).toContain('words[words.length - 1] === "id"');
    expect(specTable).toContain("ENUM_WORDS.has(keyTailWord(key))");
    expect(specTable).not.toContain("ENUM_KEY_RE");
  });

  /**
   * 工具四件套（规范 §4）：刷新是位置固定的第一颗图标，页面没接 `onReload` 时只能置灰，
   * 不许整颗按钮消失——少一颗图标会让相邻端之间错位。
   */
  it("没接刷新时渲染禁用态，按钮不消失", () => {
    expect(specTable).toContain('aria-label="刷新数据"');
    expect(specTable).toContain("disabled={!onReload || refreshing}");
    expect(specTable).not.toContain("{onReload && tools.includes(\"refresh\")");
  });

  /**
   * 工具四件套的顺序与层级（规范 §4）：刷新 → 密度 → 列设置 → 全屏，页面不得改序；
   * 下拉面板走 Portal 且 `z-58`，全屏 `fixed inset-0 z-[70]`。
   */
  it("工具四件套顺序固定，面板与全屏按规范层级", () => {
    const refresh = specTable.indexOf('aria-label="刷新数据"');
    const density = specTable.indexOf("aria-label={`表格密度：${densityLabel}`}");
    const columns = specTable.indexOf('aria-label="列设置"');
    const fullscreen = specTable.indexOf('aria-label={fullscreen ? "退出全屏" : "全屏"}');
    expect(refresh).toBeGreaterThan(-1);
    expect(refresh).toBeLessThan(density);
    expect(density).toBeLessThan(columns);
    expect(columns).toBeLessThan(fullscreen);
    expect(specTable).toContain("createPortal");
    expect(specTable).toContain('z-[58]');
    expect(specTable).toContain('fixed inset-0 z-[70]');
  });

  /** 密度（规范 §4）：只改 th/td 的上下内边距，8 / 6 / 4，由 CSS 变量统一生效。 */
  it("密度按 8/6/4 改上下内边距，表头与单元格同步", () => {
    expect(specTable).toContain('const rowPy = density === "default" ? 8 : density === "middle" ? 6 : 4;');
    expect(specTable).toContain('"--spec-row-py"');
  });

  /** 列设置（规范 §4）：只列业务列、第一列不可隐藏、至少保留一列。 */
  it("列设置不列结构列，第一列不可隐藏", () => {
    expect(specTable).toContain("const entries = rankedColumns.filter(({ key }) => !structural.has(key));");
    expect(specTable).toContain("const locked = key === firstKey;");
    expect(specTable).toContain("key === firstBusinessKey || !hidden.includes(key)");
  });

});
