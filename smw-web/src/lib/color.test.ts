import { describe, expect, it } from "vitest";
import {
  contrastRatio,
  hexToHsv,
  hexToRgb,
  hsvToHex,
  normalizeHex,
  PRESET_COLORS,
  readableTextColor,
  rgbToHex,
} from "@/lib/color";

describe("normalizeHex", () => {
  it("兼容 3 位缩写、大小写与前缀缺失", () => {
    expect(normalizeHex("#ABC")).toBe("#aabbcc");
    expect(normalizeHex("4c7bd9")).toBe("#4c7bd9");
    expect(normalizeHex(" #Ff0000 ")).toBe("#ff0000");
  });

  it("空值与非法值返回 null", () => {
    expect(normalizeHex("")).toBeNull();
    expect(normalizeHex("#12")).toBeNull();
    expect(normalizeHex("#gggggg")).toBeNull();
    expect(normalizeHex(undefined)).toBeNull();
  });
});

describe("颜色空间互转", () => {
  it("hex -> rgb -> hex 无损", () => {
    expect(hexToRgb("#4c7bd9")).toEqual({ r: 76, g: 123, b: 217 });
    expect(rgbToHex({ r: 76, g: 123, b: 217 })).toBe("#4c7bd9");
    expect(rgbToHex({ r: 300, g: -5, b: 12.6 })).toBe("#ff000d");
  });

  it("RGB 三原色映射到正确的色相", () => {
    expect(hexToHsv("#ff0000")?.h).toBeCloseTo(0, 5);
    expect(hexToHsv("#00ff00")?.h).toBeCloseTo(120, 5);
    expect(hexToHsv("#0000ff")?.h).toBeCloseTo(240, 5);
    expect(hexToHsv("#000000")).toEqual({ h: 0, s: 0, v: 0 });
  });

  it("HSV -> hex -> HSV 往返保持稳定", () => {
    for (const hex of ["#ff0000", "#4c7bd9", "#7ed2b5", "#f6b95c", "#ffffff", "#111418"]) {
      const hsv = hexToHsv(hex);
      expect(hsv).not.toBeNull();
      expect(hsvToHex(hsv!)).toBe(hex);
    }
  });
});

describe("对比度", () => {
  it("黑白两端为 21:1，同色为 1:1", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#4c7bd9", "#4c7bd9")).toBeCloseTo(1, 5);
    expect(contrastRatio("#zzz", "#ffffff")).toBeNull();
  });

  it("按对比度挑选可读文字色", () => {
    expect(readableTextColor("#ffffff")).toBe("#191c21");
    expect(readableTextColor("#111418")).toBe("#ffffff");
  });
});

describe("预设色板", () => {
  it("全部为合法 6 位色值且不重复", () => {
    const list = PRESET_COLORS.map((hex) => normalizeHex(hex));
    expect(list.every((hex) => hex !== null)).toBe(true);
    expect(new Set(list).size).toBe(list.length);
  });
});
