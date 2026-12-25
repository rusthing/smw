import { describe, expect, it } from "vitest";
import {
  effectiveScopeValue,
  idInQuery,
  initialScopeValue,
  narrowToSubtrees,
  scopeCreateValue,
  scopeIndent,
  scopeOptionIsLeaf,
  scopePanelVisible,
  subtreeIds,
  treeGroupQuery,
} from "@/components/crud/scope";
import type { CrudScopeDef } from "@/components/crud/scope";

function scope(overrides: Partial<CrudScopeDef> = {}): CrudScopeDef {
  return {
    title: "应用",
    param: "app_id",
    field: "appId",
    options: [
      { value: "a", label: "甲" },
      { value: "b", label: "乙" },
    ],
    ...overrides,
  };
}

describe("scopePanelVisible", () => {
  it("未配置时不显示", () => {
    expect(scopePanelVisible(undefined)).toBe(false);
  });

  it("默认只在两个及以上选项时显示（0/1 个应用不分组）", () => {
    expect(scopePanelVisible(scope({ options: [] }))).toBe(false);
    expect(scopePanelVisible(scope({ options: [{ value: "a", label: "甲" }] }))).toBe(false);
    expect(scopePanelVisible(scope())).toBe(true);
  });

  it("hideWhenSingle=false 时只要有一个选项就显示", () => {
    expect(scopePanelVisible(scope({ options: [{ value: "a", label: "甲" }], hideWhenSingle: false }))).toBe(true);
    expect(scopePanelVisible(scope({ options: [], hideWhenSingle: false }))).toBe(false);
  });
});

describe("initialScopeValue", () => {
  it("默认恒为「全部」——分组栏隐藏时绝不能隐式收窄", () => {
    expect(initialScopeValue(undefined)).toBeNull();
    // 只有一个选项（分组栏隐藏）也不能默认选中它，否则用户看不到筛选入口却只看到部分数据
    expect(initialScopeValue(scope({ options: [{ value: "a", label: "甲" }] }))).toBeNull();
    expect(initialScopeValue(scope())).toBeNull();
  });
});

describe("effectiveScopeValue", () => {
  it("分组栏不可见时恒为全部，即使调用方传了选中值", () => {
    const single = scope({ options: [{ value: "a", label: "甲" }] });
    expect(effectiveScopeValue(single, "a")).toBeNull();
    expect(effectiveScopeValue(undefined, "a")).toBeNull();
  });

  it("可见时保留有效选择", () => {
    expect(effectiveScopeValue(scope(), "a")).toBe("a");
  });

  it("null / 空串表示全部", () => {
    expect(effectiveScopeValue(scope(), null)).toBeNull();
    expect(effectiveScopeValue(scope(), "")).toBeNull();
  });

  it("选项被删除后回落为全部，不让列表停在永远查不到数据的范围", () => {
    expect(effectiveScopeValue(scope(), "已删除")).toBeNull();
  });
});

describe("scopeCreateValue", () => {
  it("优先当前范围，否则取第一个分组", () => {
    expect(scopeCreateValue(scope(), "b")).toBe("b");
    expect(scopeCreateValue(scope(), null)).toBe("a");
    expect(scopeCreateValue(scope({ options: [] }), null)).toBe("");
    expect(scopeCreateValue(undefined, null)).toBe("");
  });
});

describe("scopeIndent", () => {
  it("按每层 3 位推导缩进，平级分组不缩进", () => {
    expect(scopeIndent({ value: "a", label: "甲" })).toBe(0);
    expect(scopeIndent({ value: "a", label: "甲", treeCode: "001" })).toBe(0);
    expect(scopeIndent({ value: "a", label: "甲", treeCode: "001001" })).toBe(1);
    expect(scopeIndent({ value: "a", label: "甲", treeCode: "001001001" })).toBe(2);
  });
});

describe("treeGroupQuery", () => {
  // 分组树脱钩领域后 treeCode 全局唯一，子孙判定只看前缀
  const groups = [
    { id: "g1", treeCode: "001" },
    { id: "g2", treeCode: "001001" },
    { id: "g3", treeCode: "001002" },
    { id: "g4", treeCode: "002" },
  ];

  it("选中父分组时展开为本组 + 全局树中所有子孙，走 Bean Searcher 的 il 运算符", () => {
    const params = treeGroupQuery("group_id", "g1", groups);
    expect(params["group_id-op"]).toBe("il");
    expect([params["group_id-0"], params["group_id-1"], params["group_id-2"]]).toEqual(["g1", "g2", "g3"]);
    expect(params["group_id-3"]).toBeUndefined();
  });

  it("叶子分组退化成等值查询，兄弟根分组不会被误纳", () => {
    expect(treeGroupQuery("group_id", "g2", groups)).toEqual({ group_id: "g2" });
    expect(treeGroupQuery("group_id", "g4", groups)).toEqual({ group_id: "g4" });
  });

  it("未知分组退化成等值查询", () => {
    expect(treeGroupQuery("group_id", "nope", groups)).toEqual({ group_id: "nope" });
  });

  it("前缀必须按整层对齐，脏编码 0010 不算 001 的子孙", () => {
    const dirty = [
      { id: "g1", treeCode: "001" },
      { id: "bad", treeCode: "0010" },
      { id: "ok", treeCode: "001001" },
    ];
    const params = treeGroupQuery("group_id", "g1", dirty);
    const ids = [params["group_id-0"], params["group_id-1"]].filter(Boolean);
    expect(ids).toContain("ok");
    expect(ids).not.toContain("bad");
  });
});

describe("subtreeIds", () => {
  const items = [
    { id: "1", treeCode: "001" },
    { id: "2", treeCode: "001001" },
    { id: "3", treeCode: "001001001" },
    { id: "4", treeCode: "001002" },
    { id: "5", treeCode: "002" },
  ];

  it("选中节点返回自身 + 全部子孙（含多层）", () => {
    expect(subtreeIds(items, "1")).toEqual(["1", "2", "3", "4"]);
    expect(subtreeIds(items, "2")).toEqual(["2", "3"]);
  });

  it("叶子只含自身，兄弟根不被误纳", () => {
    expect(subtreeIds(items, "3")).toEqual(["3"]);
    expect(subtreeIds(items, "5")).toEqual(["5"]);
  });

  it("未知 id 退回只含自身，至少能按等值查", () => {
    expect(subtreeIds(items, "nope")).toEqual(["nope"]);
  });
});

describe("narrowToSubtrees", () => {
  const items = [
    { id: "1", treeCode: "001" },
    { id: "2", treeCode: "001001" },
    { id: "3", treeCode: "001001001" },
    { id: "4", treeCode: "001002" },
    { id: "5", treeCode: "002" },
    { id: "6", treeCode: "002001" },
  ];
  const ids = (rows: typeof items) => rows.map((row) => row.id);

  it("按子树根收窄：保留根及其全部子孙", () => {
    expect(ids(narrowToSubtrees(items, ["1"]))).toEqual(["1", "2", "3", "4"]);
  });

  it("多个根取并集，根之间有重叠时去重", () => {
    // 根 1 已含 2、3；再给根 2 不应重复，且并上根 5 的子树。
    expect(ids(narrowToSubtrees(items, ["1", "2", "5"]))).toEqual(["1", "2", "3", "4", "5", "6"]);
  });

  it("根集合为空返回空数组——领域无组织绑定时收窄出空树", () => {
    expect(narrowToSubtrees(items, [])).toEqual([]);
  });

  it("先在全量树展开再过滤，子孙不因根缺失而漏掉", () => {
    // 根 2 的父 1 不在 rootIds 里，但孙 3 仍应保留（按 treeCode 前缀展开不依赖父在结果中）。
    expect(ids(narrowToSubtrees(items, ["2"]))).toEqual(["2", "3"]);
  });
});

describe("scopeOptionIsLeaf", () => {
  const tree = scope({
    options: [
      { value: "1", label: "管理", treeCode: "001" },
      { value: "2", label: "岗位", treeCode: "002" },
      { value: "3", label: "生产", treeCode: "002001" },
      { value: "4", label: "安全", treeCode: "002002" },
    ],
  });

  it("分组树只有末级节点可排序，选中父分组不算", () => {
    expect(scopeOptionIsLeaf(tree, "1")).toBe(true);
    expect(scopeOptionIsLeaf(tree, "3")).toBe(true);
    expect(scopeOptionIsLeaf(tree, "2")).toBe(false);
  });

  it("平级分组（无 treeCode）每个都是末级，全部/不存在不算", () => {
    const flat = scope();
    expect(scopeOptionIsLeaf(flat, "a")).toBe(true);
    expect(scopeOptionIsLeaf(flat, null)).toBe(false);
    expect(scopeOptionIsLeaf(flat, "missing")).toBe(false);
  });

  it("未配置分组栏时不可排序", () => {
    expect(scopeOptionIsLeaf(undefined, "1")).toBe(false);
  });
});

describe("idInQuery", () => {
  it("空集用 -1 哨兵表达「该范围下没有数据」，而不是退化成查全部", () => {
    expect(idInQuery([])).toEqual({ "id-op": "il", "id-0": "-1" });
  });

  it("单个 id 走等值查询", () => {
    expect(idInQuery(["7"])).toEqual({ id: "7" });
  });

  it("多个 id 走 Bean Searcher 的 il（is_in）运算符", () => {
    const params = idInQuery(["7", "8", "9"]);
    expect(params["id-op"]).toBe("il");
    expect([params["id-0"], params["id-1"], params["id-2"]]).toEqual(["7", "8", "9"]);
    expect(params["id-3"]).toBeUndefined();
  });
});
