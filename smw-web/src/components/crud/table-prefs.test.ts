import { describe, expect, it } from "vitest";
import { defaultTablePrefs, normalizeTablePrefs, readTablePrefs } from "./table-prefs";

describe("normalizeTablePrefs", () => {
  it("缺省与坏数据都回到默认偏好", () => {
    expect(normalizeTablePrefs(null)).toEqual(defaultTablePrefs());
    expect(normalizeTablePrefs("bad")).toEqual(defaultTablePrefs());
    expect(normalizeTablePrefs({})).toEqual({ density: "small", hidden: [], order: [], widths: {} });
  });

  it("旧的 compact 密度迁移为母版的 small", () => {
    expect(normalizeTablePrefs({ density: "compact" }).density).toBe("small");
    expect(normalizeTablePrefs({ density: "middle" }).density).toBe("middle");
    expect(normalizeTablePrefs({ density: "default" }).density).toBe("default");
    expect(normalizeTablePrefs({ density: "巨大" }).density).toBe("small");
  });

  it("隐藏列与列顺序去重、去空、保序", () => {
    const prefs = normalizeTablePrefs({ hidden: ["a", " a ", "", 3, "b"], order: ["b", "b", "a"] });
    expect(prefs.hidden).toEqual(["a", "b"]);
    expect(prefs.order).toEqual(["b", "a"]);
  });

  it("列宽按母版上下限收敛，非法值丢弃", () => {
    const prefs = normalizeTablePrefs({ widths: { a: 10, b: 9999, c: "180", d: "x" } });
    expect(prefs.widths).toEqual({ a: 72, b: 720, c: 180 });
  });
});

describe("readTablePrefs / writeTablePrefs", () => {
  it("已收敛的偏好在存储层来回一次不变形", () => {
    const prefs = { density: "middle" as const, hidden: ["a"], order: ["b", "a"], widths: { a: 200 } };
    expect(normalizeTablePrefs(JSON.parse(JSON.stringify(prefs)))).toEqual(prefs);
  });

  it("没存过的表格读默认偏好", () => {
    expect(readTablePrefs("unit-test-missing")).toEqual(defaultTablePrefs());
  });
});
