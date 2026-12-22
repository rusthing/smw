import { describe, expect, it } from "vitest";
import {
  buildFilterParams,
  datePrecisionOf,
  hasActiveFilterValues,
  isFilterActive,
  keywordParamName,
  keywordPlaceholder,
  startOfDayMs,
  endOfDayMs,
  isValidDateRange,
  normalizeDateTimeInput,
} from "./filters";
import type { CrudFilterDef } from "./filters";

const start = new Date(2026, 10, 1, 0, 0, 0, 0).getTime();
const end = new Date(2026, 10, 2, 23, 59, 59, 999).getTime();

const filters: CrudFilterDef[] = [
  { type: "select", name: "status", label: "状态", options: [] },
  { type: "boolean", name: "enabled", label: "启用" },
  { type: "date-range", name: "create_ms", label: "创建时间" },
  { type: "entity", name: "user_id", label: "用户" },
];

describe("buildFilterParams", () => {
  it("未声明 precision 的 _ms 字段自动按 datetime：两端都选输出 bt 与两个毫秒值", () => {
    expect(
      buildFilterParams(filters, {
        create_ms: { start: "2026-11-01T00:00", end: "2026-11-02T23:59" },
      }),
    ).toEqual({
      "create_ms-op": "bt",
      "create_ms-0": start,
      "create_ms-1": end,
    });
  });

  it("只选开始 / 只选结束时分别降级为 ge / le", () => {
    expect(buildFilterParams(filters, { create_ms: { start: "2026-11-01T00:00" } })).toEqual({
      "create_ms-op": "ge",
      "create_ms-0": start,
    });
    expect(buildFilterParams(filters, { create_ms: { end: "2026-11-02T23:59" } })).toEqual({
      "create_ms-op": "le",
      "create_ms-0": end,
    });
  });

  it("_ms 字段不接受只有日期的值，避免整天放大", () => {
    expect(buildFilterParams(filters, { create_ms: { start: "2026-11-01" } })).toEqual({});
  });

  it("纯日期字段（字段名不带 _ms）默认按整天，结束补到当天末毫秒", () => {
    const dayFilters: CrudFilterDef[] = [{ type: "date-range", name: "birthday", label: "生日" }];
    expect(buildFilterParams(dayFilters, { birthday: { start: "2026-11-01", end: "2026-11-02" } })).toEqual({
      "birthday-op": "bt",
      "birthday-0": start,
      "birthday-1": end,
    });
  });

  it("datePrecisionOf：_ms 推导为 datetime，显式声明优先", () => {
    expect(datePrecisionOf({ name: "create_ms" })).toBe("datetime");
    expect(datePrecisionOf({ name: "login_ms" })).toBe("datetime");
    expect(datePrecisionOf({ name: "birthday" })).toBe("date");
    expect(datePrecisionOf({ name: "create_ms", precision: "date" })).toBe("date");
    expect(datePrecisionOf({ name: "birthday", precision: "datetime" })).toBe("datetime");
  });

  it("枚举、布尔、关联实体都按等值输出，布尔保留 false", () => {
    expect(buildFilterParams(filters, { status: "2", enabled: "false", user_id: "42" })).toEqual({
      status: "2",
      enabled: false,
      user_id: "42",
    });
  });

  it("空值、未激活的日期范围不会写入参数", () => {
    expect(buildFilterParams(filters, { status: "", create_ms: { start: "", end: "" } })).toEqual({});
    expect(buildFilterParams(filters, {})).toEqual({});
    expect(buildFilterParams(undefined, { status: "1" })).toEqual({});
  });

  it("datetime 精度按所选时刻下发，结束补到整分末", () => {
    const datetimeFilters: CrudFilterDef[] = [
      { type: "date-range", name: "login_ms", label: "登录时间", precision: "datetime" },
    ];
    const startMs = new Date(2026, 11, 9, 9, 30, 0, 0).getTime();
    const endMs = new Date(2026, 11, 9, 18, 0, 59, 999).getTime();
    expect(
      buildFilterParams(datetimeFilters, {
        login_ms: { start: "2026-12-09T09:30", end: "2026-12-09T18:00" },
      }),
    ).toEqual({ "login_ms-op": "bt", "login_ms-0": startMs, "login_ms-1": endMs });
  });

  it("datetime 只选一端时仍降级为 ge / le，非法值不写参数", () => {
    const datetimeFilters: CrudFilterDef[] = [
      { type: "date-range", name: "login_ms", label: "登录时间", precision: "datetime" },
    ];
    expect(
      buildFilterParams(datetimeFilters, { login_ms: { start: "2026-12-09T08:05" } }),
    ).toEqual({ "login_ms-op": "ge", "login_ms-0": new Date(2026, 11, 9, 8, 5).getTime() });
    expect(
      buildFilterParams(datetimeFilters, { login_ms: { end: "2026-12-09T08:05" } }),
    ).toEqual({ "login_ms-op": "le", "login_ms-0": new Date(2026, 11, 9, 8, 5, 0, 59999).getTime() });
    expect(buildFilterParams(datetimeFilters, { login_ms: { start: "2026-12-09" } })).toEqual({});
    expect(buildFilterParams(datetimeFilters, { login_ms: { start: "2026-13-09T10:00" } })).toEqual({});
  });

  it("datetime 带秒时按精确秒查询，结束包含该秒最后 999ms", () => {
    const datetimeFilters: CrudFilterDef[] = [
      { type: "date-range", name: "create_ms", label: "操作时间", precision: "datetime" },
    ];
    expect(
      buildFilterParams(datetimeFilters, {
        create_ms: {
          start: "2026-12-09T09:30:15",
          end: "2026-12-09T18:00:42",
        },
      }),
    ).toEqual({
      "create_ms-op": "bt",
      "create_ms-0": new Date(2026, 11, 9, 9, 30, 15, 0).getTime(),
      "create_ms-1": new Date(2026, 11, 9, 18, 0, 42, 999).getTime(),
    });
  });

  it("范围校验识别非法日期、溢出时分秒和倒置区间", () => {
    expect(isValidDateRange({ start: "2026-12-09T10:00:00", end: "2026-12-09T11:00:00" })).toBe(true);
    expect(isValidDateRange({ start: "2026-12-09T11:00:00", end: "2026-12-09T10:00:00" })).toBe(false);
    expect(isValidDateRange({ start: "2026-13-09T10:00:00" })).toBe(false);
    expect(isValidDateRange({ end: "2026-12-09T24:00:00" })).toBe(false);
    expect(isValidDateRange({ end: "2026-12-09T10:00:60" })).toBe(false);
  });

  it("datetime-local 省略秒时规范为 :00", () => {
    expect(normalizeDateTimeInput("2026-12-09T09:30")).toBe("2026-12-09T09:30:00");
    expect(normalizeDateTimeInput("2026-12-09T09:30:15")).toBe("2026-12-09T09:30:15");
  });

  it("keyword 类型不产生额外参数（由搜索框单独拼装）", () => {
    expect(
      buildFilterParams(
        [...filters, { type: "keyword", name: "_keyword", placeholder: "搜索" }],
        { status: "1" },
      ),
    ).toEqual({ status: "1" });
  });
});

describe("筛选激活与关键字声明", () => {
  it("空日期范围不算激活，任一端有值才算", () => {
    const def = filters[2];
    expect(isFilterActive(def, {})).toBe(false);
    expect(isFilterActive(def, { start: "", end: "" })).toBe(false);
    expect(isFilterActive(def, { start: "2026-11-01" })).toBe(true);
    expect(hasActiveFilterValues(filters, { create_ms: { start: "", end: "" } })).toBe(false);
  });

  it("可读取 keyword 声明的参数名与占位文案", () => {
    const keywordFilters: CrudFilterDef[] = [
      { type: "keyword", name: "q", placeholder: "搜索名称" },
    ];
    expect(keywordParamName(keywordFilters)).toBe("q");
    expect(keywordPlaceholder(keywordFilters, "默认")).toBe("搜索名称");
    expect(keywordParamName()).toBe("_keyword");
    expect(keywordPlaceholder(undefined, "默认")).toBe("默认");
  });

  it("日期边界按本地时区取当天首尾", () => {
    expect(startOfDayMs("2026-11-01")).toBe(start);
    expect(endOfDayMs("2026-11-02")).toBe(end);
    expect(startOfDayMs("")).toBeUndefined();
    expect(startOfDayMs("2026-13-01")).toBeUndefined();
  });
});
