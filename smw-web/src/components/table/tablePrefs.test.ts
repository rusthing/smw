import { describe, expect, it } from "vitest";
import {
  DEFAULT_TABLE_PREFS,
  applyColumnPrefs,
  columnRows,
  hasCustomPrefs,
  moveColumn,
  normalizeTablePrefs,
  orderColumns,
  readTablePrefs,
  shouldCompactPins,
  setColumnWidth,
  toggleHidden,
  type TablePrefs,
} from "./tablePrefs";

const COLUMNS = [
  { key: "code", label: "编码" },
  { key: "name", label: "名称" },
  { key: "remark", label: "备注" },
];

const prefs = (patch: Partial<TablePrefs> = {}): TablePrefs => ({
  ...DEFAULT_TABLE_PREFS,
  hidden: [],
  order: [],
  widths: {},
  ...patch,
});

describe("shouldCompactPins", () => {
  it("左右固定组无法保留 120px 内容区时收敛固定列", () => {
    expect(shouldCompactPins(112 + 117, 104 + 160, 356)).toBe(true);
    expect(shouldCompactPins(100, 80, 299)).toBe(true);
    expect(shouldCompactPins(100, 80, 300)).toBe(false);
    expect(shouldCompactPins(85, 104 + 47, 356)).toBe(false);
    expect(shouldCompactPins(112, 104 + 160, 1152)).toBe(false);
  });
});

describe("normalizeTablePrefs", () => {
  it("缺省与非法密度回落到 default", () => {
    expect(normalizeTablePrefs(null)).toEqual({ density: "default", hidden: [], order: [], widths: {} });
    expect(normalizeTablePrefs({ density: "huge" }).density).toBe("default");
    expect(normalizeTablePrefs({ density: "compact" }).density).toBe("compact");
  });

  it("数组去重、去空、只收字符串", () => {
    expect(
      normalizeTablePrefs({ hidden: ["name", "name", "", 3, " remark "], order: ["code"] }),
    ).toEqual({ density: "default", hidden: ["name", "remark"], order: ["code"], widths: {} });
  });

  it("结构损坏的字段按空数组处理", () => {
    expect(normalizeTablePrefs({ hidden: "name", order: {} })).toEqual({
      density: "default",
      hidden: [],
      order: [],
      widths: {},
    });
  });
});

describe("orderColumns / columnRows", () => {
  it("按保存顺序排，未登记的列保持声明顺序追加", () => {
    const ordered = orderColumns(COLUMNS, ["remark", "code"]);
    expect(ordered.map((column) => column.key)).toEqual(["remark", "code", "name"]);
  });

  it("空顺序不动原数组", () => {
    expect(orderColumns(COLUMNS, [])).toBe(COLUMNS);
    expect(columnRows(COLUMNS, prefs()).map((column) => column.key)).toEqual(["code", "name", "remark"]);
  });

  it("隐藏列从渲染序列里剔除，但列设置里仍能看到", () => {
    const current = prefs({ hidden: ["name"] });
    expect(applyColumnPrefs(COLUMNS, current).map((column) => column.key)).toEqual(["code", "remark"]);
    expect(columnRows(COLUMNS, current).map((column) => column.key)).toEqual(["code", "name", "remark"]);
  });
});

describe("toggleHidden", () => {
  it("勾选与取消勾选都不产生重复项", () => {
    expect(toggleHidden([], "name", false)).toEqual(["name"]);
    expect(toggleHidden(["name"], "name", false)).toEqual(["name"]);
    expect(toggleHidden(["name"], "name", true)).toEqual([]);
    expect(toggleHidden([], "name", true)).toEqual([]);
  });
});

describe("moveColumn", () => {
  it("往下拖插到目标位置", () => {
    expect(moveColumn([], COLUMNS, "code", "remark")).toEqual(["name", "remark", "code"]);
  });

  it("往上拖插到目标位置", () => {
    expect(moveColumn([], COLUMNS, "remark", "code")).toEqual(["remark", "code", "name"]);
  });

  it("保留已有顺序，不把未参与拖拽的列丢掉", () => {
    const order = ["remark", "name", "code"];
    expect(moveColumn(order, COLUMNS, "code", "remark")).toEqual(["code", "remark", "name"]);
  });

  it("未知 key 原样返回当前顺序", () => {
    expect(moveColumn(["remark"], COLUMNS, "ghost", "code")).toEqual(["remark", "code", "name"]);
  });
});

describe("hasCustomPrefs / readTablePrefs", () => {
  it("默认设置之外才算自定义", () => {
    expect(hasCustomPrefs(prefs())).toBe(false);
    expect(hasCustomPrefs(prefs({ density: "compact" }))).toBe(true);
    expect(hasCustomPrefs(prefs({ hidden: ["name"] }))).toBe(true);
    expect(hasCustomPrefs(prefs({ widths: { name: 180 } }))).toBe(true);
  });

  it("无 localStorage（测试 / 无痕禁用）时安全返回默认值", () => {
    expect(readTablePrefs("adm/user")).toEqual({ density: "default", hidden: [], order: [], widths: {} });
  });
});
describe("setColumnWidth", () => {
  it("写入时取整并夹在上下限之间", () => {
    expect(setColumnWidth({}, "name", 180.4)).toEqual({ name: 180 });
    expect(setColumnWidth({}, "name", 10)).toEqual({ name: 72 });
    expect(setColumnWidth({}, "name", 9999)).toEqual({ name: 720 });
  });

  it("传 undefined 删除该列，回到内容自适应", () => {
    expect(setColumnWidth({ name: 180, code: 120 }, "name", undefined)).toEqual({ code: 120 });
    expect(setColumnWidth({ name: 180 }, "ghost", undefined)).toEqual({ name: 180 });
  });

  it("不修改入参，返回新对象", () => {
    const widths = { name: 180 };
    const next = setColumnWidth(widths, "code", 140);
    expect(next).not.toBe(widths);
    expect(widths).toEqual({ name: 180 });
  });

  it("normalize 会丢弃非法列宽并对越界值收敛", () => {
    expect(normalizeTablePrefs({ widths: { name: 200, bad: "x", "": 100 } }).widths).toEqual({
      name: 200,
    });
    expect(normalizeTablePrefs({ widths: { name: -5 } }).widths).toEqual({ name: 72 });
    expect(normalizeTablePrefs({ widths: "200" }).widths).toEqual({});
  });
});
