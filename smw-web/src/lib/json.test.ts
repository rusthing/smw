import { describe, expect, it } from "vitest";
import { isValidJson, prettyJson, validateJson } from "./json";

describe("prettyJson", () => {
  it("整理缩进但不改内容", () => {
    expect(prettyJson('{"a":1,"b":[1,2]}')).toBe('{\n  "a": 1,\n  "b": [\n    1,\n    2\n  ]\n}');
  });

  it("空串返回空串，不变成 null", () => {
    expect(prettyJson("")).toBe("");
    expect(prettyJson("   ")).toBe("   ");
  });

  it("解析失败原样返回，不吞内容", () => {
    expect(prettyJson("{a:1}")).toBe("{a:1}");
  });
});

describe("validateJson", () => {
  it("空文本算合法，非空才判", () => {
    expect(validateJson("")).toBeNull();
    expect(validateJson('{"a":1}')).toBeNull();
  });

  it("非法文本给出可读原因", () => {
    expect(validateJson('{"a":}')).toBeTruthy();
  });
});

describe("isValidJson", () => {
  it("与 validateJson 同口径", () => {
    expect(isValidJson("[]")).toBe(true);
    expect(isValidJson("]")).toBe(false);
  });
});
