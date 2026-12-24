import { describe, expect, it } from "vitest";
import { EMAIL_ERROR, MOBILE_ERROR, validateEmail, validateMobile } from "@/lib/validate";

describe("validateMobile", () => {
  it("空值与纯空白按「不填」放过，由调用方决定是否必填", () => {
    expect(validateMobile("")).toBeNull();
    expect(validateMobile("   ")).toBeNull();
  });

  it("11 位、以 1 开头的手机号通过，并忽略两端空白", () => {
    expect(validateMobile("13800138000")).toBeNull();
    expect(validateMobile(" 13800138000 ")).toBeNull();
  });

  it("位数不对、不是 1 开头、含非数字都报同一句文案", () => {
    expect(validateMobile("1380013800")).toBe(MOBILE_ERROR);
    expect(validateMobile("23800138000")).toBe(MOBILE_ERROR);
    expect(validateMobile("1380013800a")).toBe(MOBILE_ERROR);
  });
});

describe("validateEmail", () => {
  it("空值放过", () => {
    expect(validateEmail("")).toBeNull();
    expect(validateEmail("  ")).toBeNull();
  });

  it("常见邮箱通过", () => {
    expect(validateEmail("admin@example.com")).toBeNull();
    expect(validateEmail(" a.b+c@sub.example.cn ")).toBeNull();
  });

  it("缺 @、缺域名后缀、含空白都报错", () => {
    expect(validateEmail("admin")).toBe(EMAIL_ERROR);
    expect(validateEmail("admin@example")).toBe(EMAIL_ERROR);
    expect(validateEmail("ad min@example.com")).toBe(EMAIL_ERROR);
  });
});