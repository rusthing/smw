import { describe, expect, it } from "vitest";
import {
  formatRangeText,
  inputValueOf,
  matchingPreset,
  msToRangeValue,
  nowValue,
  parseRangeValue,
  presetGroups,
  presetRange,
  rangeDaySpan,
  rangeIsEmpty,
  rangeIsValid,
  rangeValueFromInput,
  rangeValueToMs,
} from "./date-range";

/** 固定「现在」：2026-12-19 15:42 本地时间，跨月/跨年用例都从这天推。 */
const now = new Date(2026, 11, 19, 15, 42, 0, 0);

describe("presetRange", () => {
  it("date 精度按自然日给出闭区间", () => {
    expect(presetRange("today", now, "date")).toEqual({ start: "2026-12-19", end: "2026-12-19" });
    expect(presetRange("yesterday", now, "date")).toEqual({ start: "2026-12-18", end: "2026-12-18" });
    // 近 7 天含今天，共 7 个自然日
    expect(presetRange("last7", now, "date")).toEqual({ start: "2026-12-13", end: "2026-12-19" });
    expect(presetRange("last30", now, "date")).toEqual({ start: "2026-11-20", end: "2026-12-19" });
    expect(presetRange("thisMonth", now, "date")).toEqual({ start: "2026-12-01", end: "2026-12-19" });
    expect(presetRange("lastMonth", now, "date")).toEqual({ start: "2026-11-01", end: "2026-11-30" });
  });

  it("datetime 精度：相对区间结束到现在，自然日区间结束到 23:59", () => {
    expect(presetRange("today", now, "datetime")).toEqual({
      start: "2026-12-19T00:00",
      end: "2026-12-19T15:42",
    });
    expect(presetRange("yesterday", now, "datetime")).toEqual({
      start: "2026-12-18T00:00",
      end: "2026-12-18T23:59",
    });
    expect(presetRange("last7", now, "datetime")).toEqual({
      start: "2026-12-13T00:00",
      end: "2026-12-19T15:42",
    });
    expect(presetRange("lastMonth", now, "datetime")).toEqual({
      start: "2026-11-01T00:00",
      end: "2026-11-30T23:59",
    });
  });

  it("跨年时上个月仍是 12 月", () => {
    const january = new Date(2026, 0, 5, 9, 0, 0, 0);
    expect(presetRange("lastMonth", january, "date")).toEqual({ start: "2025-12-01", end: "2025-12-31" });
  });
});

describe("formatRangeText", () => {
  it("两端、单端、空值各有明确文案", () => {
    expect(formatRangeText({ start: "2026-12-01", end: "2026-12-19" }, "date")).toBe("2026-12-01 ~ 2026-12-19");
    expect(
      formatRangeText({ start: "2026-12-01T08:05", end: "2026-12-19T10:30" }, "datetime"),
    ).toBe("2026-12-01 08:05 ~ 2026-12-19 10:30");
    expect(formatRangeText({ start: "2026-12-01" }, "date")).toBe("2026-12-01 起");
    expect(formatRangeText({ end: "2026-12-19T10:30" }, "datetime")).toBe("截至 2026-12-19 10:30");
    expect(formatRangeText({}, "date")).toBe("");
  });
});

describe("rangeIsValid", () => {
  it("允许单端与空值，拒绝倒置与非法日期", () => {
    expect(rangeIsValid({})).toBe(true);
    expect(rangeIsValid({ start: "2026-12-01" })).toBe(true);
    expect(rangeIsValid({ start: "2026-12-19", end: "2026-12-01" })).toBe(false);
    expect(rangeIsValid({ start: "2026-12-19T10:30", end: "2026-12-19T10:30" })).toBe(true);
    expect(rangeIsValid({ start: "2026-02-30" })).toBe(false);
    expect(rangeIsValid({ start: "2026-12-01", end: "abc" })).toBe(false);
  });
});

describe("输入值与状态互转", () => {
  it("datetime 秒级历史值收敛到分钟，date 只留日期", () => {
    expect(inputValueOf("2026-12-19T10:30:45", "datetime")).toBe("2026-12-19T10:30");
    expect(inputValueOf("2026-12-19", "date")).toBe("2026-12-19");
    expect(inputValueOf(undefined, "date")).toBe("");
    expect(rangeValueFromInput("2026-12-19T10:30", "datetime")).toBe("2026-12-19T10:30");
    expect(rangeValueFromInput("", "date")).toBe("");
  });

  it("非法日期不产生值", () => {
    expect(parseRangeValue("2026-13-01")).toBeNull();
    expect(parseRangeValue("2026-12-01T24:00")).toBeNull();
  });
});

describe("matchingPreset / rangeDaySpan", () => {
  it("命中预设时高亮，否则为空", () => {
    expect(matchingPreset({ start: "2026-12-13", end: "2026-12-19" }, now, "date")).toBe("last7");
    expect(matchingPreset({ start: "2026-12-02", end: "2026-12-19" }, now, "date")).toBeNull();
    expect(matchingPreset({}, now, "date")).toBeNull();
  });

  it("跨天数首尾都算", () => {
    expect(rangeDaySpan({ start: "2026-12-13", end: "2026-12-19" })).toBe(7);
    expect(rangeDaySpan({ start: "2026-12-19", end: "2026-12-19" })).toBe(1);
    expect(rangeDaySpan({ start: "2026-12-19" })).toBeNull();
    expect(rangeDaySpan({ start: "2026-12-20", end: "2026-12-19" })).toBeNull();
  });

  it("空范围判定", () => {
    expect(rangeIsEmpty({})).toBe(true);
    expect(rangeIsEmpty({ start: "2026-12-19" })).toBe(false);
  });
});

describe("毫秒互转（列表把后端字段存成 ms 时用）", () => {
  it("msToRangeValue 按精度输出", () => {
    const ms = new Date(2026, 11, 19, 10, 30, 45, 123).getTime();
    expect(msToRangeValue(ms, "datetime")).toBe("2026-12-19T10:30");
    expect(msToRangeValue(ms, "date")).toBe("2026-12-19");
    expect(msToRangeValue("", "date")).toBe("");
    expect(msToRangeValue(null, "date")).toBe("");
    expect(msToRangeValue("abc", "date")).toBe("");
  });

  it("rangeValueToMs 起点取 00.000，终点补到边界末", () => {
    const start = new Date(2026, 11, 19, 10, 30, 0, 0).getTime();
    expect(rangeValueToMs("2026-12-19T10:30", "datetime", "start")).toBe(start);
    expect(rangeValueToMs("2026-12-19T10:30", "datetime", "end")).toBe(start + 59_999);
    expect(rangeValueToMs("2026-12-19", "date", "start")).toBe(new Date(2026, 11, 19).getTime());
    expect(rangeValueToMs("2026-12-19", "date", "end")).toBe(new Date(2026, 11, 19, 23, 59, 59, 999).getTime());
    // datetime 精度只给日期视为非法，避免整天放大
    expect(rangeValueToMs("2026-12-19", "datetime", "start")).toBeUndefined();
    expect(rangeValueToMs("", "date", "start")).toBeUndefined();
  });
});

describe("相对现在的小时档", () => {
  it("半小时到 12 小时都以现在为终点、按小时回推", () => {
    expect(presetRange("last30m", now, "datetime")).toEqual({ start: "2026-12-19T15:12", end: "2026-12-19T15:42" });
    expect(presetRange("last1h", now, "datetime")).toEqual({ start: "2026-12-19T14:42", end: "2026-12-19T15:42" });
    expect(presetRange("last3h", now, "datetime")).toEqual({ start: "2026-12-19T12:42", end: "2026-12-19T15:42" });
    expect(presetRange("last12h", now, "datetime")).toEqual({ start: "2026-12-19T03:42", end: "2026-12-19T15:42" });
  });

  it("跨零点回推到前一天", () => {
    const early = new Date(2026, 11, 19, 0, 20, 0, 0);
    expect(presetRange("last1h", early, "datetime")).toEqual({ start: "2026-12-18T23:20", end: "2026-12-19T00:20" });
  });

  it("小时档参与高亮匹配，且不会误判自然日档", () => {
    expect(matchingPreset({ start: "2026-12-19T15:12", end: "2026-12-19T15:42" }, now, "datetime")).toBe("last30m");
    expect(matchingPreset({ start: "2026-12-19T14:42", end: "2026-12-19T15:42" }, now, "datetime")).toBe("last1h");
    expect(matchingPreset({ start: "2026-12-19T00:00", end: "2026-12-19T15:42" }, now, "datetime")).toBe("today");
  });

  it("按天精度不提供小时档", () => {
    const labels = presetGroups("date").flatMap((group) => group.presets.map((preset) => preset.label));
    expect(labels).not.toContain("半小时");
    expect(presetGroups("datetime").map((group) => group.label)).toEqual(["相对现在", "按自然日"]);
  });

  it("nowValue 与「现在」按钮同口径（分钟精度）", () => {
    expect(nowValue("datetime")).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(nowValue("date")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
