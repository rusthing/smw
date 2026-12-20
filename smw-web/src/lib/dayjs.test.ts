import { describe, expect, it } from "vitest";
import dayjs, { Dayjs } from "@/lib/dayjs";

describe("dayjs 轻量实现", () => {
  it("按浏览器本地时间解析 datetime-local 并格式化回同一字符串", () => {
    const value = dayjs("2026-12-20T08:30:15");
    expect(value.isValid()).toBe(true);
    expect(value.format("YYYY-MM-DDTHH:mm:ss")).toBe("2026-12-20T08:30:15");
    expect(value.format("YYYY-MM-DD HH:mm")).toBe("2026-12-20 08:30");
  });

  it("空值无效且格式化回占位符", () => {
    expect(dayjs(null).isValid()).toBe(false);
    expect(dayjs("").format("YYYY-MM-DD")).toBe("--");
  });

  it("add/subtract 跨月与跨年保持日历语义", () => {
    expect(dayjs("2026-01-31T10:00:00").add(1, "month").format("YYYY-MM-DD")).toBe("2026-03-03");
    expect(dayjs("2026-12-31T23:00:00").add(2, "hour").format("YYYY-MM-DD HH")).toBe("2027-01-01 01");
    expect(dayjs("2026-03-01T00:00:00").subtract(1, "day").format("YYYY-MM-DD")).toBe("2026-02-28");
  });

  it("startOf/endOf 覆盖日与月边界", () => {
    const value = dayjs("2026-12-20T13:45:30");
    expect(value.startOf("day").format("YYYY-MM-DD HH:mm:ss")).toBe("2026-12-20 00:00:00");
    expect(value.endOf("day").format("YYYY-MM-DD HH:mm:ss")).toBe("2026-12-20 23:59:59");
    expect(value.startOf("month").format("YYYY-MM-DD")).toBe("2026-12-01");
    expect(value.endOf("month").format("YYYY-MM-DD")).toBe("2026-12-31");
  });

  it("diff/isBefore/isSame 与 valueOf 一致", () => {
    const a = dayjs("2026-12-20T00:00:00");
    const b = dayjs("2026-12-19T23:00:00");
    expect(a.diff(b, "hour")).toBe(1);
    expect(a.isAfter(b)).toBe(true);
    expect(b.isBefore(a)).toBe(true);
    expect(a.isSame(dayjs("2026-12-20T00:00:00"))).toBe(true);
    expect(new Dayjs(1_000).valueOf()).toBe(1000);
  });

  it("支持读取器与不可变的写入器", () => {
    const value = dayjs("2026-12-20T08:30:15");
    expect(value.hour()).toBe(8);
    expect(value.minute()).toBe(30);
    expect(value.second()).toBe(15);
    expect(value.hour(9).format("HH:mm")).toBe("09:30");
    expect(value.format("HH:mm")).toBe("08:30");
  });

  it("毫秒时间戳与 unix 秒互通", () => {
    const value = dayjs(1_766_000_000_000);
    expect(value.valueOf()).toBe(1_766_000_000_000);
    expect(dayjs.unix(value.unix()).valueOf()).toBe(1_766_000_000_000);
    expect(dayjs.isDayjs(value)).toBe(true);
  });
});
