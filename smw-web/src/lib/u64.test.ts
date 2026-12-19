import { describe, expect, it } from "vitest";
import { rawU64, rawU64Array, requireRawU64, restoreU64 } from "@/lib/u64";

describe("rawU64", () => {
  it("字符串与安全 number 都保留原始数字文本", () => {
    expect(rawU64("2003", "区域 ID")?.toJSON()).toBe("__RAW_U64__2003");
    expect(rawU64(2003, "区域 ID")?.toJSON()).toBe("__RAW_U64__2003");
  });

  it("超过 2^53 的 ID 不被改写", () => {
    const big = "4241580703522361344";
    const json = restoreU64(
      JSON.stringify({ regionId: requireRawU64(big, "区域 ID") }),
    );
    expect(json).toBe(`{"regionId":${big}}`);
    expect(rawU64Array([big], "区域 ID")).toHaveLength(1);
  });

  it("空值返回 undefined，必填版本报错", () => {
    expect(rawU64("", "父区域")).toBeUndefined();
    expect(rawU64(null, "父区域")).toBeUndefined();
    expect(() => requireRawU64("  ", "区域")).toThrow(/不能为空/);
  });

  it("非数字、负数与不精确 number 直接拒绝", () => {
    expect(() => rawU64("abc", "区域")).toThrow(/不是合法的非负整数/);
    expect(() => rawU64("-1", "区域")).toThrow(/不是合法的非负整数/);
    expect(() => rawU64("1.5", "区域")).toThrow(/不是合法的非负整数/);
    expect(() => rawU64(9999999999999999999, "区域")).toThrow(/精度破坏/);
  });
});
