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
});
