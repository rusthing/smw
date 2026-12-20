import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import TemplateEditor from "./TemplateEditor";
import {
  DEFAULT_ENGINE,
  formatTemplateJson,
  looksLikeJson,
  mergeTemplate,
  resolveTypeOptions,
  splitTemplate,
  tokenizeTemplate,
} from "@/lib/template-editor";

/**
 * 模板编辑器收进 kit 后，两条最容易在搬家中丢掉的性质要钉住：
 * 拆/合是往返的（保存不会悄悄改用户的正文），以及语法高亮的分词不吞字符。
 */
describe("template-editor 纯逻辑", () => {
  it("没有首行时按默认引擎，正文原样", () => {
    const parts = splitTemplate("hello {{ name }}");
    expect(parts.engine).toBe(DEFAULT_ENGINE);
    expect(parts.body).toBe("hello {{ name }}");
    expect(parts.hadHeader).toBe(false);
  });

  it("拆开再合回去与原文一致", () => {
    const template = "@engine: minijinja\n{{ a | upper }}";
    const parts = splitTemplate(template);
    expect(parts.engine).toBe("minijinja");
    expect(mergeTemplate(parts.engine, parts.body, {
      hadHeader: parts.hadHeader,
      separator: parts.separator,
      headerMode: "auto",
    })).toBe(template);
  });

  it("未登记的引擎保留在选项里并标注未登记，保存时原样保留", () => {
    const options = resolveTypeOptions("mystery");
    const hit = options.find((item) => item.value === "mystery");
    expect(hit?.label).toContain("未登记");
    // 内置引擎一个不少，未知引擎排在最后而不是顶掉谁
    expect(options.map((item) => item.value)).toContain(DEFAULT_ENGINE);
    expect(options[options.length - 1].value).toBe("mystery");
  });

  it("分词结果拼回去等于原文", () => {
    const body = 'name: {{ user.name }}\n{% if ok %}yes{% endif %}';
    const tokens = tokenizeTemplate(body, DEFAULT_ENGINE);
    expect(tokens.map((token) => token.text).join("")).toBe(body);
  });

  it("JSON 模板格式化保留占位符", () => {
    expect(looksLikeJson('{"a":1}')).toBe(true);
    const result = formatTemplateJson('{"a":"{{ x }}"}', DEFAULT_ENGINE);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.text).toContain("{{ x }}");
  });

  it("坏 JSON 给错误而不是抛异常", () => {
    const result = formatTemplateJson("{oops", DEFAULT_ENGINE);
    expect(result.ok).toBe(false);
  });
});

describe("TemplateEditor 组件", () => {
  it("渲染类型按钮组与当前引擎徽标", () => {
    const html = renderToStaticMarkup(
      <TemplateEditor value={"@engine: minijinja\n{{ a }}"} onChange={() => {}} />,
    );
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain("@engine: minijinja");
    expect(html).toContain("模板类型");
  });

  it("只读时正文不可编辑且提示只读", () => {
    const html = renderToStaticMarkup(
      <TemplateEditor value={"@engine: robotech\nbody"} readOnly onChange={() => {}} />,
    );
    expect(html).toContain("只读");
    expect(html).toMatch(/<textarea[^>]*readOnly|readonly/);
  });

  it("正文等宽字体走 design token 而不是端前缀类名", () => {
    const html = renderToStaticMarkup(<TemplateEditor value={"x"} onChange={() => {}} />);
    expect(html).toContain("font-mono");
    expect(html).not.toContain("msg-json-editor");
    expect(html).not.toContain("alarm-json-editor");
  });
});
