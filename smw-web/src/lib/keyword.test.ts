import { describe, expect, it } from "vitest";
import { formatKeywordQuery, keywordMatcher, matchesKeywords, parseKeywords } from "./keyword";

/**
 * 关键字口径必须与后端 `robotech::keyword` 一一对应：
 * 测试用例与 `robotech-rs/robotech/src/keyword.rs` 的单元测试保持镜像。
 */
describe("keyword 统一口径（前端镜像）", () => {
  it("按空白拆分（含全角空格 / Tab / 换行）", () => {
    expect(parseKeywords(" 张三  138 ")).toEqual(["张三", "138"]);
    expect(parseKeywords("张三\u3000138\tadmin\nuser")).toEqual(["张三", "138", "admin", "user"]);
  });

  it("引号短语内部空格不拆，未闭合引号按剩余内容处理", () => {
    expect(parseKeywords('"a b" c')).toEqual(["a b", "c"]);
    expect(parseKeywords("“张 三” 138")).toEqual(["张 三", "138"]);
    expect(parseKeywords('"a b c')).toEqual(["a b c"]);
    expect(parseKeywords('x "y z')).toEqual(["x", "y z"]);
  });

  it("按小写去重并保留首次出现的大小写与顺序", () => {
    expect(parseKeywords("Admin admin ADMIN 138")).toEqual(["Admin", "138"]);
  });

  it("空白或只有分隔符视为无关键字", () => {
    expect(parseKeywords("")).toEqual([]);
    expect(parseKeywords(" \t\n\u3000 ")).toEqual([]);
    expect(parseKeywords('""')).toEqual([]);
  });

  it("formatKeywordQuery 规范化展示并可往返解析", () => {
    expect(formatKeywordQuery("  张三   138  ")).toBe("张三 138");
    expect(formatKeywordQuery('"a  b"   c')).toBe('"a  b" c');
    expect(parseKeywords(formatKeywordQuery('"a  b"   c'))).toEqual(["a  b", "c"]);
    expect(formatKeywordQuery("   ")).toBe("");
  });

  it("matchesKeywords 要求全部关键字命中（AND）且不区分大小写", () => {
    const haystack = "张三 13800000000 南宁";
    expect(matchesKeywords(haystack, "张三 138")).toBe(true);
    expect(matchesKeywords(haystack, "张三\t138")).toBe(true);
    expect(matchesKeywords(haystack, "张三 139")).toBe(false);
    expect(matchesKeywords("张三", "张三 138")).toBe(false);
    expect(matchesKeywords("Admin User", "admin USER")).toBe(true);
    expect(matchesKeywords("张三", "  ")).toBe(true);
  });

  it("本地匹配是字面量包含：% / _ 不是通配符", () => {
    expect(matchesKeywords("a_b", "A_B")).toBe(true);
    expect(matchesKeywords("axb", "a_b")).toBe(false);
    expect(matchesKeywords("进度 100% 完成", "100%")).toBe(true);
    expect(matchesKeywords("进度 1000 完成", "100%")).toBe(false);
  });

  it("keywordMatcher 只解析一次关键字，可复用在多条候选上", () => {
    const match = keywordMatcher("ALARM rule");
    expect(match("/alarm/rule/save")).toBe(true);
    expect(match("/alarm/rule/list")).toBe(true);
    expect(match("/alarm/event/save")).toBe(false);
    expect(keywordMatcher("   ")(anything())).toBe(true);
  });
});

function anything(): string {
  return "任意文本";
}