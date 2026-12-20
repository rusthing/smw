import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Form, getPathValue, setPathValue, validateValue, type FormRule } from "@/components/ui/form";
import { Input } from "@/components/ui/primitives";

describe("Form 路径内核", () => {
  it("字符串是单段名，数组是嵌套路径", () => {
    const root = { profile: { name: "abc" }, list: [{ value: 1 }] };
    expect(getPathValue(root, "profile")).toBe(root.profile);
    expect(getPathValue(root, ["profile", "name"])).toBe("abc");
    expect(getPathValue(root, ["list", 0, "value"])).toBe(1);
    expect(getPathValue(root, ["missing", "deep"])).toBeUndefined();
  });

  it("写入保持不可变并自动补出中间层级", () => {
    const root = { profile: { name: "abc" } };
    const next = setPathValue(root, ["profile", "kind"], "a");
    expect(next).not.toBe(root);
    expect(next.profile).not.toBe(root.profile);
    expect(root.profile).toEqual({ name: "abc" });
    expect(next.profile).toEqual({ name: "abc", kind: "a" });
    expect(setPathValue({} as Record<string, unknown>, ["a", "b", "c"], 1)).toEqual({ a: { b: { c: 1 } } });
  });

  it("必填只由 required 负责，空值也执行自定义 validator", async () => {
    expect(await validateValue([{ required: true }], "")).toBe("此项为必填项");
    const rules: FormRule[] = [{ validator: (_rule, value) => { if (!value) throw new Error("必须填写"); } }];
    expect(await validateValue(rules, "")).toBe("必须填写");
  });

  it("数组规则按元素个数判定 min/max", async () => {
    expect(await validateValue([{ type: "array", min: 2 }], ["a"])).toBe("至少选择 2 项");
    expect(await validateValue([{ type: "array", max: 1 }], ["a", "b"])).toBe("最多选择 1 项");
    expect(await validateValue([{ type: "array", min: 2 }], ["a", "b"])).toBeUndefined();
  });

  it("Form.Item 用路径生成控件 id 并关联 label，必填带星号", () => {
    const markup = renderToStaticMarkup(
      createElement(Form, null,
        createElement(Form.Item, { name: ["profile", "name"], label: "名称", rules: [{ required: true }] }, createElement(Input)),
      ),
    );
    expect(markup).toContain('for="profile.name"');
    expect(markup).toContain('id="profile.name"');
    expect(markup).toContain('aria-label="名称"');
    expect(markup).toContain("*");
  });
});
