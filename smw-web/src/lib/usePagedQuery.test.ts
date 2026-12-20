import { describe, expect, it } from "vitest";
import { clampPageNum, toApiError } from "./usePagedQuery";
import { ApiError } from "./http";

/**
 * 分页最容易错在页码边界：删掉最后一页最后一条后页码会越界、总数归零还停在第 N 页。
 * 这两条纯逻辑单独钉住，hook 本身靠类型与页面回归。
 */
describe("clampPageNum", () => {
  it("页码在范围内时原样返回", () => {
    expect(clampPageNum(2, 100, 10)).toBe(2);
  });

  it("超出总页数时夹到最后一页", () => {
    // 删掉最后一页的最后一条后，页码会停在 6，而实际只剩 3 页
    expect(clampPageNum(6, 25, 10)).toBe(3);
  });

  it("总数为 0 时回到第 1 页", () => {
    expect(clampPageNum(4, 0, 10)).toBe(1);
  });

  it("总数或页大小非法的脏数据不把页码改坏", () => {
    expect(clampPageNum(3, Number.NaN, 10)).toBe(3);
    expect(clampPageNum(3, 50, 0)).toBe(3);
  });
});

describe("toApiError", () => {
  it("已经是 ApiError 就原样返回", () => {
    const error = new ApiError("boom");
    expect(toApiError(error)).toBe(error);
  });

  it("普通异常收敛成 ApiError，保留消息", () => {
    const converted = toApiError(new Error("network down"));
    expect(converted).toBeInstanceOf(ApiError);
    expect(converted.message).toContain("network down");
  });

  it("非 Error 的抛出值也能收敛", () => {
    expect(toApiError("weird").message).toContain("weird");
  });
});
