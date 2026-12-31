import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DecimalInput, isDecimalDraft, normalizeDecimalText, NumberInput, statCardColumns } from "./primitives";

describe("小数输入", () => {
  it("中间态放行：空串、负号、前/后置小数点与结尾小数点", () => {
    for (const text of ["", "-", "12", "12.", "-12.", ".", ".5", "-.5", "0.25", "007"]) {
      expect(isDecimalDraft(text), text).toBe(true);
    }
  });

  it("非法文本与第二个小数点不放行", () => {
    for (const text of ["12..5", "1e5", "abc", "1,5", " 1", "1 "]) {
      expect(isDecimalDraft(text), text).toBe(false);
    }
  });

  it("中文输入法全角数字/标点归一成半角，不切输入法也能输小数", () => {
    expect(normalizeDecimalText("１２．５")).toBe("12.5");
    expect(normalizeDecimalText("12。5")).toBe("12.5");
    expect(normalizeDecimalText("－０.５")).toBe("-0.5");
    expect(isDecimalDraft(normalizeDecimalText("３。１４"))).toBe(true);
    expect(normalizeDecimalText("abc")).toBe("abc");
  });

  it("DecimalInput 用 text + decimal 键盘，避免 type=number 清空 12. 的受控值", () => {
    const markup = renderToStaticMarkup(createElement(DecimalInput, { value: "12.", onChange: () => {} }));
    expect(markup).toContain('type="text"');
    expect(markup).toMatch(/inputmode="decimal"/i);
    expect(markup).toContain('value="12."');
  });

  it("NumberInput 沿用文本口径并保留数值 aria 属性", () => {
    const markup = renderToStaticMarkup(
      createElement(NumberInput, { value: 12, min: 0, max: 100, step: 0.1, onChange: () => {} }),
    );
    expect(markup).toContain('type="text"');
    expect(markup).toMatch(/inputmode="decimal"/i);
    expect(markup).toContain('aria-valuenow="12"');
    expect(markup).toContain('aria-valuemin="0"');
    expect(markup).toContain('aria-valuemax="100"');
    expect(markup).not.toContain('step="0.1"');
  });
});

/**
 * 统计卡行列数口径（《前端表格统一规范》§4.2.1）：
 * 单卡下限 112px + 间距 12px 决定一行放几张；一行放不下时按「行数均衡」折，
 * 不允许出现 `repeat(auto-fit, …)` 那种 5+1 的孤卡第二行。
 */
describe("statCardColumns", () => {
  it("容器够宽时按卡片数铺满一行", () => {
    expect(statCardColumns(1106, 6)).toBe(6);
    expect(statCardColumns(1058, 4)).toBe(4);
    expect(statCardColumns(898, 5)).toBe(5);
    expect(statCardColumns(312, 2)).toBe(2);
    expect(statCardColumns(856, 1)).toBe(1);
  });

  it("下限 112px 以内仍铺满一行（紧凑档，不再提前折行）", () => {
    // 6 卡：6×112 + 5×12 = 732，正好塞满；再少 1px 就该折。
    expect(statCardColumns(732, 6)).toBe(6);
    expect(statCardColumns(898, 6)).toBe(6);
    expect(statCardColumns(946, 5)).toBe(5);
    // 4 卡：4×112 + 3×12 = 484
    expect(statCardColumns(484, 4)).toBe(4);
  });

  it("放不下时按行数均衡折，而不是把最后一张甩到第二行", () => {
    // 731px 只能放 5 张 → 两行 → 3+3
    expect(statCardColumns(731, 6)).toBe(3);
    // 646px（uiam 980 桌面窗口里的 dtw 内容区）同理 3+3，单卡 208px 读得清
    expect(statCardColumns(646, 6)).toBe(3);
    // 5 张只放得下 3 张 → 两行 → 3+2
    expect(statCardColumns(400, 5)).toBe(3);
    // 7 张只放得下 5 张 → 两行 → 4+3
    expect(statCardColumns(660, 7)).toBe(4);
    // 极窄：2 张也放不下 → 各占一行
    expect(statCardColumns(200, 2)).toBe(1);
  });

  it("还没测到宽度（首帧 / 无 ResizeObserver）不退化成单列", () => {
    expect(statCardColumns(0, 6)).toBe(6);
    expect(statCardColumns(Number.NaN, 4)).toBe(4);
  });
});
