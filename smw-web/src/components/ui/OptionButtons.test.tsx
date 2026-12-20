import { describe, expect, it, vi } from "vitest";
import type { LucideIcon } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
import { OptionButtons } from "./OptionButtons";

/**
 * 按钮组的两条硬口径：选中项只有一处高亮；`allowClear` 时「不限」是组里的第 0 项，
 * 键盘导航也把它算进去（否则用户用方向键永远回不到「不限」）。
 */
describe("OptionButtons", () => {
  const options = [
    { value: 1, label: "生产" },
    { value: 2, label: "预发" },
  ];

  it("按 value 只高亮一项", () => {
    const html = renderToStaticMarkup(
      <OptionButtons ariaLabel="环境" options={options} value={1} onChange={() => {}} />,
    );
    expect(html.match(/aria-checked="true"/g)?.length).toBe(1);
    // 高亮的是「生产」那一项
    const hit = html.slice(html.indexOf('aria-checked="true"'));
    expect(hit).toContain("生产");
  });

  it("不传 allowClear 时不渲染「全部」，也不会冒出一个空值项", () => {
    const html = renderToStaticMarkup(
      <OptionButtons ariaLabel="环境" options={options} value={1} onChange={() => {}} />,
    );
    expect(html).not.toContain("全部");
    expect(html.match(/role="radio"/g)?.length).toBe(2);
  });

  it("allowClear 把「全部」放在最前，value 为空串时高亮它", () => {
    const html = renderToStaticMarkup(
      <OptionButtons
        ariaLabel="环境"
        options={options}
        value=""
        allowClear
        onClear={() => {}}
        onChange={() => {}}
      />,
    );
    expect(html.indexOf("全部")).toBeLessThan(html.indexOf("生产"));
    const hit = html.slice(html.indexOf('aria-checked="true"'));
    expect(hit.slice(0, 40)).toContain("全部");
  });

  it("allowClear 时「全部」也算进可选总数", () => {
    const html = renderToStaticMarkup(
      <OptionButtons ariaLabel="环境" options={options} value={2} allowClear onChange={() => {}} />,
    );
    expect(html.match(/role="radio"/g)?.length).toBe(3);
  });

  it("readOnly 时不可聚焦", () => {
    const html = renderToStaticMarkup(
      <OptionButtons ariaLabel="环境" options={options} value={1} readOnly onChange={vi.fn()} />,
    );
    expect(html).toContain('aria-disabled="true"');
    expect(html).not.toContain('tabindex="0"');
  });

  it("渲染图标与悬停提示", () => {
    // 图标位的类型是 lucide 的组件，测试里只需一个能渲染出标记的假组件。
    const Icon = ((props: { className?: string }) => <svg className={props.className} data-icon="1" />) as unknown as LucideIcon;
    const html = renderToStaticMarkup(
      <OptionButtons
        ariaLabel="环境"
        options={[{ value: "a", label: "甲", icon: Icon, title: "说明" }]}
        value="a"
        onChange={() => {}}
      />,
    );
    expect(html).toContain('data-icon="1"');
    expect(html).toContain('title="说明"');
  });
});
