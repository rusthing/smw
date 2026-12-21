import { describe, expect, it } from "vitest";
import crudPage from "./CrudPage.tsx?raw";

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

  /** 上下两块结构必须有隔离栏（规范 §7）：底部详情面板不再写死高度。 */
  it("底部详情面板带可拖动隔离栏", () => {
    expect(crudPage).toContain('label="调整详情面板高度"');
    expect(crudPage).toContain("usePaneSize({ storageKey: `${prefix}-footer-panel`");
  });
});
