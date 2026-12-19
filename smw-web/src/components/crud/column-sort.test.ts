import { describe, expect, it } from "vitest";
import { formatOrderBy, nextColumnSort, toSnakeCase } from "./column-sort";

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
