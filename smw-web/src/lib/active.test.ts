import { describe, expect, it } from "vitest";
import { activeRecords, isActive, isDisabled } from "./active";

describe("isDisabled / isActive", () => {
  it("enabled === false 视为停用", () => {
    expect(isDisabled({ enabled: false })).toBe(true);
    expect(isActive({ enabled: false })).toBe(false);
  });

  it("disabled === true 视为停用（反向开关的接口）", () => {
    expect(isDisabled({ disabled: true })).toBe(true);
  });

  it("字段缺失或为 null 时视为启用，历史数据不会被藏掉", () => {
    expect(isDisabled({})).toBe(false);
    expect(isDisabled({ enabled: null, disabled: null })).toBe(false);
    expect(isDisabled(null)).toBe(false);
    expect(isDisabled(undefined)).toBe(false);
    expect(isDisabled("x")).toBe(false);
  });

  it("只有明确的 true/false 才改变判定", () => {
    expect(isDisabled({ enabled: true })).toBe(false);
    expect(isDisabled({ disabled: false })).toBe(false);
    // 后端偶尔给 0/1，这里不猜：0 不等于 false
    expect(isDisabled({ enabled: 0 })).toBe(false);
  });
});

describe("activeRecords", () => {
  it("按原顺序保留启用项", () => {
    const rows = [
      { id: "a", enabled: true },
      { id: "b", enabled: false },
      { id: "c" },
      { id: "d", disabled: true },
    ];
    expect(activeRecords(rows).map((row) => row.id)).toEqual(["a", "c"]);
  });

  it("null / undefined / 空数组都返回空数组", () => {
    expect(activeRecords(null)).toEqual([]);
    expect(activeRecords(undefined)).toEqual([]);
    expect(activeRecords([])).toEqual([]);
  });

  it("不修改入参", () => {
    const rows = [{ enabled: false }, { enabled: true }];
    const copy = [...rows];
    activeRecords(rows);
    expect(rows).toEqual(copy);
  });
});
