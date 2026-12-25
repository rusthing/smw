import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpecTable, shouldCompactPins } from "./SpecTable";

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubStorage(store: Record<string, string>): void {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => {
      store[key] = value;
    },
  });
}

describe("SpecTable 列设置与列宽", () => {
  it("列设置触发按钮暴露弹层状态与受控面板 id", () => {
    const html = renderToStaticMarkup(createElement(SpecTable<{ id: string }>, {
      pageKey: "column-a11y-test",
      rowKey: "id",
      dataSource: [],
      columns: [{ title: "名称", dataIndex: "name" }],
    }));
    expect(html).toContain('aria-label="列设置"');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="column-a11y-test-columns"');
  });

  it("已保存的用户列宽同时作用于 col 与 th，覆盖列声明宽度", () => {
    const store: Record<string, string> = {
      "width-restore-test.table.widths": JSON.stringify({ name: 265 }),
    };
    stubStorage(store);
    const html = renderToStaticMarkup(createElement(SpecTable<{ id: string; name: string }>, {
      pageKey: "width-restore-test",
      rowKey: "id",
      dataSource: [],
      columns: [{ title: "名称", dataIndex: "name", width: 180 }],
    }));
    expect(html).toContain('<col style="width:265px"/>');
    expect(html).toContain("width:265px");
    expect(html).not.toContain("width:180px");
  });
});

describe("SpecTable 排序表头", () => {
  it("仅可排序列进入 Tab 顺序并暴露排序方向", () => {
    const html = renderToStaticMarkup(createElement(SpecTable<{ id: string }>, {
      pageKey: "sort-semantics-test",
      rowKey: "id",
      dataSource: [],
      sort: { field: "create_ms", dir: "asc" },
      onSortChange: vi.fn(),
      columns: [
        { title: "创建时间", dataIndex: "createMs" },
        { title: "详情", dataIndex: "id", sortable: false },
      ],
    }));
    expect(html).toContain('aria-sort="ascending"');
    expect(html.match(/tabindex="0"/g)).toHaveLength(1);
  });
});

describe("shouldCompactPins", () => {
  it("只有左右固定组把容器占满、留不出内容区时才收敛固定列", () => {
    expect(shouldCompactPins(100, 80, 227)).toBe(true);
    expect(shouldCompactPins(100, 80, 228)).toBe(false);
    expect(shouldCompactPins(250, 232, 554)).toBe(false);
    expect(shouldCompactPins(56, 170, 1118)).toBe(false);
  });
});

describe("SpecTable 行勾选可访问性", () => {
  it("按 getCheckboxProps 禁用行，并用行名区分单选标签", () => {
    const html = renderToStaticMarkup(createElement(SpecTable<{ id: string; name: string }>, {
      pageKey: "row-select-test",
      rowKey: "id",
      dataSource: [{ id: "1", name: "当前账号" }, { id: "2", name: "其他账号" }],
      columns: [{ title: "名称", dataIndex: "name" }],
      rowSelection: {
        type: "checkbox",
        selectedRowKeys: [],
        onChange: vi.fn(),
        getCheckboxProps: (row) => ({ disabled: row.id === "1" }),
      },
    }));
    expect(html).toContain('aria-label="选择 当前账号"');
    expect(html).toContain('aria-label="选择 其他账号"');
    expect(html).toContain('title="该行不允许批量操作"');
    expect(html).toMatch(/aria-label="选择 当前账号"[^>]*disabled=""/);
    expect(html).not.toMatch(/aria-label="选择 其他账号"[^>]*disabled=""/);
  });
});
