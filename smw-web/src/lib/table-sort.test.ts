import { describe, expect, it } from "vitest";
import { nextSort, orderByParam, removeSort, sortRows, toggleSort, type SortState } from "./table-sort";

interface Row {
  name: string;
  value?: number | null;
  enabled?: boolean;
}

const rows: Row[] = [
  { name: "b", value: 2, enabled: false },
  { name: "a", value: null, enabled: true },
  { name: "c", value: 10, enabled: true },
];

const key = (sort: SortState | null) => sortRows(rows, sort).map((row) => row.name);

describe("nextSort", () => {
  it("点同一列：升序 → 降序 → 取消", () => {
    const asc = nextSort(null, "value");
    expect(asc).toEqual({ field: "value", dir: "asc" });
    const desc = nextSort(asc, "value");
    expect(desc).toEqual({ field: "value", dir: "desc" });
    expect(nextSort(desc, "value")).toBeNull();
  });

  it("换一列从升序重新开始", () => {
    expect(nextSort({ field: "value", dir: "desc" }, "name")).toEqual({ field: "name", dir: "asc" });
  });
});

describe("orderByParam", () => {
  it("未排序用默认口径，排序后拼 field:dir", () => {
    expect(orderByParam(null, "id:desc")).toBe("id:desc");
    expect(orderByParam({ field: "value", dir: "asc" }, "id:desc")).toBe("value:asc");
  });
});

describe("sortRows", () => {
  it("空值恒沉底，升序降序都一样", () => {
    expect(key({ field: "value", dir: "asc" })).toEqual(["b", "c", "a"]);
    expect(key({ field: "value", dir: "desc" })).toEqual(["c", "b", "a"]);
  });

  it("数字按数值比，不是按字符串比", () => {
    expect(key({ field: "value", dir: "asc" })).toEqual(["b", "c", "a"]);
  });

  it("布尔按真假比，其余按本地化字符串比", () => {
    expect(key({ field: "enabled", dir: "asc" })).toEqual(["b", "a", "c"]);
    expect(key({ field: "name", dir: "asc" })).toEqual(["a", "b", "c"]);
  });

  it("不改入参，未排序时也返回新数组", () => {
    const sorted = sortRows(rows, { field: "name", dir: "asc" });
    expect(sorted).not.toBe(rows);
    expect(rows.map((row) => row.name)).toEqual(["b", "a", "c"]);
    expect(sortRows(rows, null)).not.toBe(rows);
  });

  it("getter 换算出比较值时用它", () => {
    // 列名是 update_ms，字段是毫秒数字符串：不换算会按字典序排错
    const items = [{ update_ms: "2026-12-9" }, { update_ms: "2026-12-20" }];
    const asMs = (value: string) => Date.parse(value.replace(/-(\d)(?=-|$)/g, "-0$1"));
    const sorted = sortRows(items, { field: "update_ms", dir: "asc" }, (field, row) =>
      asMs((row as Record<string, string>)[field]),
    );
    expect(sorted.map((row) => row.update_ms)).toEqual(["2026-12-9", "2026-12-20"]);
  });
});

describe("多字段排序", () => {
  it("toggleSort / removeSort 追加、切换、单独移除", () => {
    let sorts = toggleSort([], "value");
    expect(sorts).toEqual([{ field: "value", dir: "asc" }]);
    sorts = toggleSort(sorts, "name");
    expect(sorts).toEqual([
      { field: "value", dir: "asc" },
      { field: "name", dir: "asc" },
    ]);
    sorts = toggleSort(sorts, "name");
    expect(sorts[1]).toEqual({ field: "name", dir: "desc" });
    expect(toggleSort(sorts, "name")).toEqual([{ field: "value", dir: "asc" }]);
    expect(removeSort(sorts, "value")).toEqual([{ field: "name", dir: "desc" }]);
  });

  it("orderByParam 支持数组并追加不重复的默认次级键", () => {
    expect(
      orderByParam(
        [
          { field: "name", dir: "asc" },
          { field: "code", dir: "desc" },
        ],
        "update_ms:desc",
      ),
    ).toBe("name:asc,code:desc,update_ms:desc");
    expect(orderByParam([{ field: "update_ms", dir: "asc" }], "update_ms:desc")).toBe("update_ms:asc");
    expect(orderByParam([], "id:desc")).toBe("id:desc");
  });

  it("sortRows 按数组顺序多字段比较", () => {
    const items = [
      { group: "b", name: "x" },
      { group: "a", name: "z" },
      { group: "a", name: "a" },
    ];
    const sorted = sortRows(items, [
      { field: "group", dir: "asc" },
      { field: "name", dir: "desc" },
    ]);
    expect(sorted.map((item) => `${item.group}${item.name}`)).toEqual(["az", "aa", "bx"]);
  });
});

describe("组合列（一列多字段）排序", () => {
  it("orderByParam 把 fields 组按顺序同向展开（单对象与数组都支持）", () => {
    expect(orderByParam({ field: "name", dir: "asc", fields: ["name", "event_code"] }, "id:desc"))
      .toBe("name:asc,event_code:asc");
    expect(orderByParam([
      { field: "name", dir: "desc", fields: ["name", "event_code"] },
      { field: "id", dir: "asc" },
    ], "id:desc")).toBe("name:desc,event_code:desc,id:asc");
  });

  it("toggleSort 整组升降/移除并保持主字段状态标识", () => {
    let sorts = toggleSort([], "name", ["name", "event_code"]);
    expect(sorts).toEqual([{ field: "name", dir: "asc", fields: ["name", "event_code"] }]);
    sorts = toggleSort(sorts, "name");
    expect(sorts).toEqual([{ field: "name", dir: "desc", fields: ["name", "event_code"] }]);
    expect(toggleSort(sorts, "name")).toEqual([]);
  });

  it("sortRows 先按首个字段比较，相同时按组内后续字段同向比较", () => {
    const items = [
      { name: "b", event_code: "2" },
      { name: "a", event_code: "2" },
      { name: "a", event_code: "1" },
    ];
    const asc = sortRows(items, { field: "name", dir: "asc", fields: ["name", "event_code"] });
    expect(asc.map((item) => `${item.name}${item.event_code}`)).toEqual(["a1", "a2", "b2"]);
    const desc = sortRows(items, { field: "name", dir: "desc", fields: ["name", "event_code"] });
    expect(desc.map((item) => `${item.name}${item.event_code}`)).toEqual(["b2", "a2", "a1"]);
  });
});
