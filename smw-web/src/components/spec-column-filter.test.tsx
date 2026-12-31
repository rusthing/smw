import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpecTable, specColumnFilterParams, specFilterableColumns } from "./SpecTable";
import type { SpecColumn } from "./SpecTable";
import source from "./SpecTable.tsx?raw";

afterEach(() => {
  vi.unstubAllGlobals();
});

type Row = { id: string; name: string; enabled: boolean; updateMs: string };

const columns: SpecColumn<Row>[] = [
  { title: "名称", dataIndex: "name", filter: true },
  { title: "启用", dataIndex: "enabled", filter: { type: "boolean" } },
  { title: "更新时间", dataIndex: "updateMs", filter: { type: "datetime", required: true } },
  { title: "操作", key: "action" },
];

describe("SpecTable 列筛选", () => {
  it("只把声明了 filter 的列映射成可筛列，字段名按 dataIndex 转 snake_case", () => {
    const list = specFilterableColumns(columns);
    expect(list.map((item) => item.key)).toEqual(["name", "enabled", "updateMs"]);
    expect(list.map((item) => item.column.sortKey)).toEqual(["name", "enabled", "update_ms"]);
    expect(list[0].column.label).toBe("名称");
  });

  it("开关列（toggle）没写 type 也按布尔列出漏斗，启用列永远可筛", () => {
    const toggleColumns: SpecColumn<Row>[] = [
      { title: "名称", dataIndex: "name", filter: true },
      { title: "启用", dataIndex: "enabled", filter: true, toggle: {}, fixed: "right" },
      { title: "显示", key: "visible", filter: true, toggle: { labels: { on: "显示", off: "隐藏" } } },
    ];
    const list = specFilterableColumns(toggleColumns);
    // 右固定的开关列也在可筛列里——固定列不是「不给筛」的理由
    expect(list.map((item) => item.key)).toEqual(["name", "enabled", "visible"]);
    const byKey = new Map(list.map((item) => [item.key, item.column]));
    const visible = byKey.get("visible")!;
    expect(visible.toggle).toBeDefined();
    // key 当字段名时按 snake_case 走
    expect(visible.sortKey).toBeUndefined();
  });

  it("sortFields 声明的后端字段名优先于 dataIndex 推断", () => {
    const list = specFilterableColumns(columns, { updateMs: "update_at_ms" });
    expect(list[2].column.sortKey).toBe("update_at_ms");
  });

  it("文本列走 ct + 忽略大小写，布尔列等值，时间列按区间", () => {
    expect(
      specColumnFilterParams(columns, { name: { kind: "text", text: "火焰" } }),
    ).toEqual({ "name-op": "ct", "name-ic": "true", "name-0": "火焰" });

    expect(
      specColumnFilterParams(columns, { enabled: { kind: "boolean", value: "false" } }),
    ).toEqual({ enabled: "false" });

    expect(
      specColumnFilterParams(columns, {
        updateMs: {
          kind: "date",
          range: { start: "2026-12-19 10:00", end: "2026-12-19 11:00" },
        },
      }),
    ).toMatchObject({ "update_ms-op": "bt" });
  });

  it("必填列不给空值条件，非必填列给 ey/ny", () => {
    const params = specColumnFilterParams(
      [{ title: "名称", dataIndex: "name", filter: { required: false } }],
      { name: { kind: "empty", mode: "blank" } },
    );
    expect(params).toEqual({ "name-op": "ey" });
  });

  it("组合列（fields）按子字段拼参数，表头仍只出这一个漏斗", () => {
    const compositeColumns: SpecColumn<Row>[] = [
      {
        title: "事件编码 / 名称",
        dataIndex: "code",
        filter: {
          fields: [
            { label: "名称", field: "name", type: "text" },
            { label: "事件编码", field: "event_code", type: "code" },
          ],
        },
      },
    ];
    const list = specFilterableColumns(compositeColumns);
    expect(list).toHaveLength(1);
    expect(list[0].key).toBe("code");
    expect(list[0].column.label).toBe("事件编码 / 名称");
    expect(
      specColumnFilterParams(compositeColumns, {
        code: { kind: "multi", values: { event_code: { kind: "text", text: "temp" } } },
      }),
    ).toEqual({ "event_code-op": "ct", "event_code-ic": "true", "event_code-0": "temp" });
    const html = renderToStaticMarkup(createElement(SpecTable<Row>, {
      pageKey: "spec-filter-composite", rowKey: "id", dataSource: [], columns: compositeColumns,
      columnFilters: {}, onColumnFiltersChange: vi.fn(),
    }));
    expect(html).toContain("按「事件编码 / 名称」筛选");
  });

  it("树形列筛选（tree）按 toParams 拼参数并显示条件标签", () => {
    const treeColumns: SpecColumn<Row>[] = [
      {
        title: "事件级别",
        dataIndex: "alertLevelId",
        filter: {
          type: "tree",
          tree: {
            data: [
              {
                value: "g:1",
                label: "安全分级（sec）",
                children: [{ value: "l:10", label: "严重（p0）" }],
              },
            ],
            toParams: (value) =>
              value.startsWith("g:")
                ? { levelGroupId: value.slice(2) }
                : { alertLevelId: value.slice(2) },
          },
        },
      },
    ];
    expect(
      specColumnFilterParams(treeColumns, { alertLevelId: { kind: "tree", value: "l:10" } }),
    ).toEqual({ alertLevelId: "10" });
    expect(
      specColumnFilterParams(treeColumns, { alertLevelId: { kind: "tree", value: "g:1" } }),
    ).toEqual({ levelGroupId: "1" });
    const html = renderToStaticMarkup(createElement(SpecTable<Row>, {
      pageKey: "spec-filter-tree", rowKey: "id", dataSource: [], columns: treeColumns,
      columnFilters: { alertLevelId: { kind: "tree", value: "l:10" } },
      onColumnFiltersChange: vi.fn(),
    }));
    expect(html).toContain("「事件级别」已有筛选");
    expect(html).toContain("事件级别等于「严重（p0）」");
  });

  it("未声明 onColumnFiltersChange 时不渲染漏斗，声明后每列一个", () => {
    const plain = renderToStaticMarkup(createElement(SpecTable<Row>, {
      pageKey: "spec-filter-off", rowKey: "id", dataSource: [], columns,
    }));
    expect(plain).not.toContain("按「名称」筛选");

    const withFilter = renderToStaticMarkup(createElement(SpecTable<Row>, {
      pageKey: "spec-filter-on", rowKey: "id", dataSource: [], columns,
      columnFilters: {}, onColumnFiltersChange: vi.fn(),
    }));
    expect(withFilter).toContain("按「名称」筛选");
    expect(withFilter).toContain("按「启用」筛选");
    expect(withFilter).not.toContain("按「操作」筛选");
  });

  it("有激活条件时在表头下方显示条件标签，不再重复放清除全部", () => {
    const html = renderToStaticMarkup(createElement(SpecTable<Row>, {
      pageKey: "spec-filter-chips", rowKey: "id", dataSource: [], columns,
      columnFilters: { name: { kind: "text", text: "火焰" } },
      onColumnFiltersChange: vi.fn(),
    }));
    expect(html).toContain("名称包含「火焰」");
    expect(html).not.toContain("清除全部");
  });

  it("CrudPage 已在条件行内渲染列筛选标签时可关闭表头下方标签行", () => {
    const html = renderToStaticMarkup(createElement(SpecTable<Row>, {
      pageKey: "spec-filter-chips-off", rowKey: "id", dataSource: [], columns,
      columnFilters: { name: { kind: "text", text: "火焰" } },
      onColumnFiltersChange: vi.fn(),
      showActiveFilterChips: false,
    }));
    expect(html).not.toContain("名称包含「火焰」");
  });
});

describe("母版列偏好与行拖拽", () => {
  it("列偏好可以受控：外部给了 prefs 就不再读写本地", () => {
    expect(source).toContain("prefs?: SpecPrefs");
    expect(source).toContain("const density = prefs?.density ?? localDensity");
    expect(source).toContain("const widths = prefs?.widths ?? localWidths");
    expect(source).toContain("const hidden = prefs?.hidden ?? localHidden");
    expect(source).toContain("if (prefs) { onPrefsChange?.(");
  });

  it("列设置面板能保存为默认与恢复默认，交给调用方落库", () => {
    expect(source).toContain("onSavePrefs");
    expect(source).toContain("保存为我的默认");
    expect(source).toContain("onResetPrefs");
  });

  it("行拖拽排序只做手势，落库规则留给调用方", () => {
    expect(source).toContain("render: (record: T, index: number) => ReactNode");
    expect(source).toContain("rowDrag.onReorder(from, rowIndex)");
    expect(source).toContain("rowDrag.render(record, rowIndex)");
    expect(source).toContain("ROW_DRAG_WIDTH");
  });
});
