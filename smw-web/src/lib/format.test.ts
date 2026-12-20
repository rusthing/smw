import { describe, expect, it } from "vitest";

import {
  EMPTY_TEXT,
  errorMessage,
  formatBytes,
  formatDuration,
  formatMs,
  formatMsExact,
  formatMsShort,
  formatPercent,
  orDash,
  prettyJson,
  secondsTextToMs,
  shortId,
  toTimestamp,
  todayStartMs,
  truncate,
} from "./format";

describe("toTimestamp", () => {
  it("空值、空串、0、非数字都算无值", () => {
    expect(toTimestamp(undefined)).toBeNull();
    expect(toTimestamp(null)).toBeNull();
    expect(toTimestamp("")).toBeNull();
    expect(toTimestamp(0)).toBeNull();
    expect(toTimestamp("abc")).toBeNull();
  });

  it("字符串时间戳按数字解析", () => {
    expect(toTimestamp("1760000000000")).toBe(1760000000000);
  });
});

describe("formatMs", () => {
  it("渲染到秒，且不把时间戳当日期字符串", () => {
    const value = new Date(2026, 0, 2, 3, 4, 5).getTime();
    expect(formatMs(value)).toBe("2026-01-02 03:04:05");
    expect(formatMs(String(value))).toBe("2026-01-02 03:04:05");
  });

  it("无值统一占位", () => {
    expect(formatMs(undefined)).toBe(EMPTY_TEXT);
    expect(formatMs(0)).toBe(EMPTY_TEXT);
  });

  it("formatMsExact 带毫秒位，formatMsShort 省掉年份", () => {
    const value = new Date(2026, 0, 2, 3, 4, 5, 6).getTime();
    expect(formatMsExact(value)).toBe("2026-01-02 03:04:05.006");
    expect(formatMsShort(value)).toBe("01-02 03:04:05");
  });
});

describe("formatDuration", () => {
  it("小于 1 秒给毫秒，之后走中文单位", () => {
    expect(formatDuration(30)).toBe("30 ms");
    expect(formatDuration(1500)).toBe("1秒");
    expect(formatDuration(90_000)).toBe("1分30秒");
    expect(formatDuration(3_600_000)).toBe("1小时");
    expect(formatDuration(90_000_000)).toBe("1天1小时");
  });

  it("负数与非数字按无值", () => {
    expect(formatDuration(-1)).toBe(EMPTY_TEXT);
    expect(formatDuration(Number.NaN)).toBe(EMPTY_TEXT);
  });
});

describe("orDash / shortId / truncate", () => {
  it("只把没有内容归为占位，0 原样展示", () => {
    expect(orDash(0)).toBe("0");
    expect(orDash("  ")).toBe(EMPTY_TEXT);
  });

  it("短 ID 原样，长 ID 保留头尾", () => {
    expect(shortId("1234567890")).toBe("1234567890");
    expect(shortId("1760000000000000001")).toBe("176000…0001");
  });

  it("截断加省略号", () => {
    expect(truncate("abcdef", 3)).toBe("abc…");
  });
});

describe("formatPercent / formatBytes", () => {
  it("总量为 0 时不给 0%", () => {
    expect(formatPercent(1, 0)).toBe(EMPTY_TEXT);
    expect(formatPercent(1, 4)).toBe("25.0%");
  });

  it("字节按单位换算", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.50 KB");
    expect(formatBytes(undefined)).toBe(EMPTY_TEXT);
  });
});

describe("errorMessage", () => {
  it("业务码提示优先，其次 HTTP 状态提示", () => {
    expect(errorMessage({ message: "名称重复", code: "RTW00001" }, { RTW00001: "换个名字" })).toBe(
      "名称重复（换个名字）",
    );
    expect(errorMessage({ message: "拒绝", status: 403 })).toBe("拒绝（当前账号没有权限执行该操作）");
  });

  it("没有提示时保留 detail，过长截断", () => {
    expect(errorMessage({ message: "失败", detail: "字段 a 类型不对" })).toBe("失败：字段 a 类型不对");
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage({})).toBe("操作失败，请稍后重试");
  });
});

describe("secondsTextToMs", () => {
  it("秒文本转毫秒字符串", () => {
    expect(secondsTextToMs("1.5")).toBe("1500");
    expect(secondsTextToMs("")).toBeUndefined();
  });
});

describe("todayStartMs", () => {
  it("是今天 00:00", () => {
    const start = new Date(Number(todayStartMs()));
    expect(start.getHours()).toBe(0);
    expect(start.getMinutes()).toBe(0);
  });
});

describe("prettyJson", () => {
  it("解析失败原样返回，空值返回空串", () => {
    expect(prettyJson('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(prettyJson("{oops")).toBe("{oops");
    expect(prettyJson(null)).toBe("");
  });
});
