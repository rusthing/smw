import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  AutoComplete,
  Select,
  Tree,
  TreeSelect,
  defaultExpandedKeys,
  type LegacyTreeNode,
} from "./compat";

const nodes: LegacyTreeNode[] = [
  { key: "root", title: "根分组", children: [{ key: "child", title: "子分组" }] },
];

function render(defaultExpandAll: boolean): string {
  return renderToStaticMarkup(createElement(Tree, { treeData: nodes, defaultExpandAll }));
}

describe("兼容 Tree 的展开状态", () => {
  it("默认折叠时不渲染子节点，并提供全部展开/收起操作", () => {
    const html = render(false);
    expect(html).not.toContain("子分组");
    expect(html).toContain("展开所有分组");
    expect(html).toContain("收起所有分组");
  });

  it("defaultExpandAll 时初始渲染全部层级", () => {
    expect(render(true)).toContain("子分组");
  });

  it("异步分组到达后仍应用默认折叠策略", () => {
    expect(defaultExpandedKeys([], false).size).toBe(0);
    // treeData 从 [] 变为含 root/child 后，effect 以完整 key 集合重建展开集。
    expect(defaultExpandedKeys(["root", "child"], false).size).toBe(0);
    expect([...defaultExpandedKeys(["root", "child"], true)]).toEqual(["root", "child"]);
  });

  it("TreeSelect 不把 antd 搜索/展开属性透传到 select DOM", () => {
    const html = renderToStaticMarkup(createElement(TreeSelect, {
      treeData: [{ value: "root", title: "根分组", children: [{ value: "child", title: "子分组" }] }],
      showSearch: true,
      treeDefaultExpandAll: true,
      treeNodeFilterProp: "title",
    }));
    expect(html).toContain("<select");
    expect(html).not.toContain("showsearch");
    expect(html).not.toContain("treedefaultexpandall");
    expect(html).not.toContain("treenodefilterprop");
  });
});

describe("兼容 Select / AutoComplete 的属性收敛", () => {
  it("不把 antd 渲染属性透传到原生 DOM", () => {
    const select = renderToStaticMarkup(createElement(Select, {
      options: [{ value: 0, label: "文件列" }],
      // 用可序列化标记：函数型 labelRender 在 SSR 中本来就不会出现，旧实现会漏检。
      labelRender: "should-not-reach-dom",
      notFoundContent: "should-not-reach-dom",
    } as never));
    expect(select).not.toMatch(/labelRender|labelrender/i);
    expect(select).not.toMatch(/notFoundContent|notfoundcontent/i);

    const autoComplete = renderToStaticMarkup(createElement(AutoComplete, {
      options: [{ value: "demo_users" }],
      notFoundContent: "无数据",
    }));
    expect(autoComplete).not.toMatch(/notFoundContent|notfoundcontent/i);
  });
});
