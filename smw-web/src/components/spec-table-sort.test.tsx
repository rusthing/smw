import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpecTable, nextSpecSorts, pickResidualTargets, pinnedSides, shouldCompactPins } from "./SpecTable";
import type { SpecColumn } from "./SpecTable";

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

describe("SpecTable 组合列排序", () => {
  it("nextSpecSorts：组合列整组升序 → 整组降序 → 移除，不拆散字段组", () => {
    const fields = ["name", "event_code"];
    const first = nextSpecSorts([], fields);
    expect(first).toEqual([{ field: "name", dir: "asc", fields }]);
    const second = nextSpecSorts(first, fields);
    expect(second).toEqual([{ field: "name", dir: "desc", fields }]);
    expect(nextSpecSorts(second, fields)).toEqual([]);
  });

  it("单字段列保持 { field, dir } 形状，不附加空的 fields", () => {
    const next = nextSpecSorts([], ["name"]);
    expect(next).toEqual([{ field: "name", dir: "asc" }]);
    expect("fields" in next[0]).toBe(false);
  });

  it("组合列排序态按主字段高亮，filter.fields 派生的组合列也进入可排序列", () => {
    const html = renderToStaticMarkup(createElement(SpecTable<{ id: string }>, {
      pageKey: "combo-sort-render-test",
      rowKey: "id",
      dataSource: [],
      sorts: [{ field: "name", dir: "desc", fields: ["name", "event_code"] }],
      onSortsChange: vi.fn(),
      columns: [
        {
          title: "名称 / 事件编码",
          dataIndex: "name",
          filter: {
            fields: [
              { field: "name", label: "名称" },
              { field: "event_code", label: "事件编码" },
            ],
          },
        },
        { title: "详情", dataIndex: "id", sortable: false },
      ],
    }));
    expect(html).toContain('aria-sort="descending"');
    expect(html.match(/tabindex="0"/g)).toHaveLength(1);
  });
});

describe("pickResidualTargets（列宽拖拽后余量不再撑回已拖列）", () => {
  type Row = { id: string };
  const column = (title: string, width?: number): SpecColumn<Row> =>
    ({ title, dataIndex: title, ...(width !== undefined ? { width } : {}) });
  const item = (key: string, width: number, col: SpecColumn<Row>, pin?: "left" | "right") =>
    ({ key, width, column: col, ...(pin ? { pin } : {}) });
  const isStruct = (_col: SpecColumn<Row>, key: string) => key === "status";

  it("未拖过的弹性首列继续吸收余量", () => {
    const visible = [
      item("name", 468, column("名称"), "left"),
      item("floor", 80, column("楼层", 80)),
    ];
    const result = pickResidualTargets(visible, {}, isStruct);
    expect(result.allSized).toBe(false);
    expect(result.targets.map((entry) => entry.key)).toEqual(["name"]);
  });

  it("用户拖过弹性首列后，余量转给下一个未拖过的内容列，不再把首列撑回原宽", () => {
    const visible = [
      item("name", 300, column("名称"), "left"),
      item("floor", 80, column("楼层", 80)),
      item("tags", 200, column("标签", 200)),
    ];
    const result = pickResidualTargets(visible, { name: 300 }, isStruct);
    expect(result.allSized).toBe(false);
    expect(result.targets.map((entry) => entry.key)).toEqual(["floor"]);
  });

  it("全列声明宽度时默认补给首个内容列；它被拖过后换下一列", () => {
    const visible = [
      item("region", 710, column("区域", 360), "left"),
      item("person", 130, column("在区人数", 130)),
      item("vehicle", 130, column("在区车辆", 130)),
      item("updateMs", 180, column("最后更新时间", 180)),
    ];
    expect(pickResidualTargets(visible, {}, isStruct).targets.map((entry) => entry.key)).toEqual(["region"]);
    expect(pickResidualTargets(visible, { region: 500 }, isStruct).targets.map((entry) => entry.key)).toEqual(["person"]);
  });

  it("所有内容列都被用户拖过时按列宽之和定宽，不再改回任何一列", () => {
    const visible = [
      item("region", 300, column("区域", 360), "left"),
      item("person", 130, column("在区人数", 130)),
    ];
    const result = pickResidualTargets(visible, { region: 300, person: 130 }, isStruct);
    expect(result.allSized).toBe(true);
    expect(result.targets).toEqual([]);
  });

  it("结构列不吸收余量，也不挡在内容列前面", () => {
    const visible = [
      item("status", 70, column("状态", 70)),
      item("floor", 80, column("楼层", 80)),
    ];
    expect(pickResidualTargets(visible, {}, isStruct).targets.map((entry) => entry.key)).toEqual(["floor"]);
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

describe("pinnedSides 分档让位", () => {
  it("两组都放得下就都钉", () => {
    expect(pinnedSides(222, 268, 606)).toBe("none");
    expect(pinnedSides(222, 268, 538)).toBe("none");
  });

  it("只放得下左组时右固定组让位，行身份列继续钉（角色管理 1152 视口的旧全关场景）", () => {
    expect(pinnedSides(222, 397, 606)).toBe("right");
    expect(pinnedSides(278, 397, 606)).toBe("right");
  });

  it("左组自己就超宽时反过来只留右组", () => {
    expect(pinnedSides(600, 200, 400)).toBe("left");
  });

  it("连一组都放不下才整体放弃钉列", () => {
    expect(pinnedSides(400, 380, 400)).toBe("both");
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
