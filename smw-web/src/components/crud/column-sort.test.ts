import { describe, expect, it } from "vitest";
import type { ColumnSort } from "./column-sort";
import {
  columnSortFieldList,
  formatOrderBy,
  formatOrderByList,
  nextColumnSort,
  removeColumnSort,
  toSnakeCase,
  toggleColumnSort,
} from "./column-sort";

describe("toSnakeCase", () => {
  it("VO 的 camelCase 字段转数据库列名", () => {
    expect(toSnakeCase("updateMs")).toBe("update_ms");
    expect(toSnakeCase("namePinyinAbbr")).toBe("name_pinyin_abbr");
    expect(toSnakeCase("loginIp")).toBe("login_ip");
    expect(toSnakeCase("id")).toBe("id");
  });

  it("已是 snake_case 的原样返回", () => {
    expect(toSnakeCase("create_ms")).toBe("create_ms");
  });
});

describe("nextColumnSort", () => {
  it("未排序 → 升序 → 降序 → 回到默认", () => {
    const asc = nextColumnSort(null, "name");
    expect(asc).toEqual({ key: "name", direction: "asc" });
    const desc = nextColumnSort(asc, "name");
    expect(desc).toEqual({ key: "name", direction: "desc" });
    expect(nextColumnSort(desc, "name")).toBeNull();
  });

  it("换一列从升序重新开始", () => {
    expect(nextColumnSort({ key: "name", direction: "desc" }, "code")).toEqual({
      key: "code",
      direction: "asc",
    });
  });
});

describe("formatOrderBy", () => {
  it("默认排序在未点表头时原样下发", () => {
    expect(formatOrderBy(null, "name", "update_ms:desc")).toBe("update_ms:desc");
    expect(formatOrderBy(null, "name")).toBeUndefined();
  });

  it("列排序在前，默认排序作为次级键", () => {
    expect(formatOrderBy({ key: "name", direction: "asc" }, "name", "update_ms:desc")).toBe(
      "name:asc,update_ms:desc",
    );
    expect(formatOrderBy({ key: "name", direction: "desc" }, "name")).toBe("name:desc");
  });

  it("排序字段与默认字段相同时不重复拼接", () => {
    expect(formatOrderBy({ key: "updateMs", direction: "asc" }, "update_ms", "update_ms:desc")).toBe(
      "update_ms:asc",
    );
  });
});

describe("toggleColumnSort / removeColumnSort", () => {
  it("多列依次点击追加，不覆盖已有排序", () => {
    let sorts = toggleColumnSort([], "name");
    expect(sorts).toEqual([{ key: "name", direction: "asc" }]);
    sorts = toggleColumnSort(sorts, "code");
    expect(sorts).toEqual([
      { key: "name", direction: "asc" },
      { key: "code", direction: "asc" },
    ]);
  });

  it("同一列升序 → 降序 → 移除，只影响该列", () => {
    let sorts: ColumnSort[] = [
      { key: "name", direction: "asc" },
      { key: "code", direction: "asc" },
    ];
    sorts = toggleColumnSort(sorts, "code");
    expect(sorts).toEqual([
      { key: "name", direction: "asc" },
      { key: "code", direction: "desc" },
    ]);
    sorts = toggleColumnSort(sorts, "code");
    expect(sorts).toEqual([{ key: "name", direction: "asc" }]);
  });

  it("removeColumnSort 只删除指定列", () => {
    const sorts: ColumnSort[] = [
      { key: "name", direction: "asc" },
      { key: "code", direction: "desc" },
    ];
    expect(removeColumnSort(sorts, "name")).toEqual([{ key: "code", direction: "desc" }]);
  });
});

describe("formatOrderByList", () => {
  it("按顺序拼多个排序字段并把默认排序作为末尾次级键", () => {
    const fieldOf = (key: string) => (key === "name" ? "name" : key === "code" ? "code" : undefined);
    expect(
      formatOrderByList(
        [
          { key: "name", direction: "asc" },
          { key: "code", direction: "desc" },
        ],
        fieldOf,
        "update_ms:desc",
      ),
    ).toBe("name:asc,code:desc,update_ms:desc");
  });

  it("默认排序字段已存在时不重复", () => {
    const fieldOf = (key: string) => (key === "updateMs" ? "update_ms" : undefined);
    expect(
      formatOrderByList([{ key: "updateMs", direction: "asc" }], fieldOf, "update_ms:desc"),
    ).toBe("update_ms:asc");
  });

  it("没有用户排序时回落到默认排序", () => {
    expect(formatOrderByList([], () => undefined, "sort_order:asc")).toBe("sort_order:asc");
  });
});

describe("组合列（一列多字段）排序字段", () => {
  it("优先用显式 sortFields，其次按 filter.fields 顺序派生，单字段列退回 snake_case", () => {
    expect(columnSortFieldList({
      key: "combo",
      sortFields: ["display_name", "code"],
      filter: { fields: [{ field: "other" }] },
    })).toEqual(["display_name", "code"]);
    expect(columnSortFieldList({
      key: "combo",
      filter: { fields: [{ field: "name" }, { field: "event_code" }] },
    })).toEqual(["name", "event_code"]);
    expect(columnSortFieldList({ key: "updateMs" })).toEqual(["update_ms"]);
  });

  it("显式/子字段内重复字段去重且保持顺序", () => {
    expect(columnSortFieldList({
      key: "combo",
      sortFields: ["name", "name", "event_code"],
    })).toEqual(["name", "event_code"]);
  });

  it("formatOrderByList 把组合列字段按展示顺序整组同向展开，默认排序不重复", () => {
    const fieldsByKey: Record<string, string[]> = {
      combo: ["name", "event_code"],
      code: ["code"],
    };
    expect(
      formatOrderByList(
        [
          { key: "combo", direction: "asc" },
          { key: "code", direction: "desc" },
        ],
        (key) => fieldsByKey[key],
        "name:desc,update_ms:desc,event_code:asc",
      ),
    ).toBe("name:asc,event_code:asc,code:desc,update_ms:desc");
  });
});
