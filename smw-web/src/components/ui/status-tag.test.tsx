import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StatusTag, statusTone, type StatusItem } from "@/components/ui/status-tag";

const RUN_ITEMS: StatusItem[] = [
  { value: 0, label: "等待", color: "default" },
  { value: 1, label: "运行中", color: "processing" },
  { value: 2, label: "成功", color: "success" },
  { value: 3, label: "失败", color: "error" },
];

const markup = (props: Parameters<typeof StatusTag>[0]) =>
  renderToStaticMarkup(createElement(StatusTag, props));

describe("StatusTag 字典驱动", () => {
  it("命中字典时渲染字典文案", () => {
    expect(markup({ items: RUN_ITEMS, value: 2 })).toContain("成功");
  });

  it("空值渲染占位，不给空白格", () => {
    expect(markup({ items: RUN_ITEMS, value: null })).toContain("--");
    expect(markup({ items: RUN_ITEMS, value: undefined, emptyText: "无" })).toContain("无");
  });

  it("字典里没有的取值显式说出「未知」", () => {
    expect(markup({ items: RUN_ITEMS, value: 7 })).toContain("未知(7)");
  });

  it("badge 变体带状态圆点，tag 变体不带", () => {
    expect(markup({ items: RUN_ITEMS, value: 1, variant: "badge" })).toContain("rounded-full");
    expect(markup({ items: RUN_ITEMS, value: 1 })).not.toContain("rounded-full");
  });

  it("字符串值同样按字典匹配", () => {
    const items: StatusItem<string>[] = [{ value: "on", label: "已启用", color: "green" }];
    expect(markup({ items, value: "on" })).toContain("已启用");
  });
});

describe("statusTone 颜色映射", () => {
  it("antd 习惯色名落到 kit tone", () => {
    expect(statusTone("green")).toBe("success");
    expect(statusTone("processing")).toBe("info");
    expect(statusTone("orange")).toBe("warn");
    expect(statusTone("red")).toBe("danger");
    expect(statusTone("purple")).toBe("violet");
    expect(statusTone(undefined)).toBe("neutral");
    expect(statusTone("default")).toBe("neutral");
  });

  it("已经是 kit tone 的原样保留", () => {
    expect(statusTone("accent")).toBe("accent");
    expect(statusTone("info")).toBe("info");
  });
});
