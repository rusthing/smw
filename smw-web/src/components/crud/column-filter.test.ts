import { describe, expect, it } from "vitest";
import {
  activeColumnFilters,
  buildColumnFilterParams,
  describeColumnFilter,
  hasActiveColumnFilters,
  isColumnFilterActive,
  resolveColumnFilter,
} from "./column-filter";
import type { ColumnFilterableColumn, ColumnFilterValues } from "./column-filter";

const start = new Date(2026, 10, 1, 0, 0, 0, 0).getTime();
const end = new Date(2026, 10, 2, 23, 59, 59, 999).getTime();

const columns: ColumnFilterableColumn[] = [
  { key: "name", label: "名称", filter: true },
  { key: "orderNum", label: "排序", type: "number", filter: true },
  { key: "createdMs", label: "创建时间", type: "datetime", filter: true },
  { key: "enabled", label: "启用", type: "boolean", filter: true },
  {
    key: "status",
    label: "状态",
    filter: {
      options: [
        { value: "1", label: "启用" },
        { value: "0", label: "停用" },
      ],
    },
  },
  { key: "remark", label: "备注" },
];

describe("resolveColumnFilter", () => {
  it("开关列（toggle）即使没写 type 也按布尔筛：全部 / 是 / 否", () => {
    const resolved = resolveColumnFilter({ key: "enabled", label: "启用", filter: true, toggle: {} });
    expect(resolved).toMatchObject({ kind: "boolean", field: "enabled", emptyOp: "null", allowEmpty: false });
    // 布尔走等值参数，不是包含
    expect(
      buildColumnFilterParams(
        [{ key: "enabled", filter: true, toggle: {} }],
        { enabled: { kind: "boolean", value: "false" } },
      ),
    ).toEqual({ enabled: "false" });
  });

  it("必填列不给空值条件：布尔列、表单必填字段都算必填", () => {
    const requiredFields = new Set(["name", "owner_id"]);
    // 布尔列只有两态，没有「空」的语义
    expect(resolveColumnFilter({ key: "enabled", type: "boolean", filter: true })?.allowEmpty).toBe(false);
    // 表单里必填的字段落库非空，snake_case 对齐
    expect(resolveColumnFilter({ key: "name", filter: true }, { requiredFields })?.allowEmpty).toBe(false);
    expect(resolveColumnFilter({ key: "ownerId", filter: true }, { requiredFields })?.allowEmpty).toBe(false);
    // 没在必填清单里的字符列仍可筛空值
    expect(resolveColumnFilter({ key: "remark", filter: true }, { requiredFields })?.allowEmpty).toBe(true);
    // 显式声明优先于自动推断，历史数据可能为空的列可以强行保留
    expect(
      resolveColumnFilter({ key: "name", filter: { required: false } }, { requiredFields })?.allowEmpty,
    ).toBe(true);
    expect(resolveColumnFilter({ key: "ownerId", filter: { required: true } })?.allowEmpty).toBe(false);
  });

  it("未声明 filter 的列没有漏斗", () => {
    expect(resolveColumnFilter({ key: "remark" })).toBeNull();
  });

  it("文本列默认包含 + 忽略大小写，字段名走 snake_case", () => {
    expect(resolveColumnFilter({ key: "userName", filter: true })).toMatchObject({
      kind: "text",
      field: "user_name",
      ignoreCase: true,
      exact: false,
    });
  });

  it("id 列默认等值；sortKey 覆盖字段名", () => {
    expect(resolveColumnFilter({ key: "id", type: "id", filter: true })).toMatchObject({
      kind: "text",
      exact: true,
    });
    expect(resolveColumnFilter({ key: "updateMs", sortKey: "gmt_modified", filter: true })).toMatchObject({
      field: "gmt_modified",
    });
  });

  it("数值、时间、布尔按列类型推断，时间列缺省按天", () => {
    expect(resolveColumnFilter({ key: "orderNum", type: "number", filter: true })?.kind).toBe("number");
    expect(resolveColumnFilter({ key: "createdMs", type: "datetime", filter: true })).toMatchObject({
      kind: "date",
      precision: "datetime",
    });
    expect(resolveColumnFilter({ key: "birthday", type: "date", filter: true })?.precision).toBe("date");
    expect(resolveColumnFilter({ key: "enabled", type: "boolean", filter: true })?.kind).toBe("boolean");
  });

  it("给了静态选项即按枚举处理，优先于列类型", () => {
    const resolved = resolveColumnFilter({
      key: "status",
      type: "number",
      filter: { options: [{ value: "1", label: "启用" }] },
    });
    expect(resolved?.kind).toBe("enum");
    expect(resolved?.options).toHaveLength(1);
  });

  it("空值口径按列类型推断：字符列 ey/ny，数值时间布尔列 nl/nn，可显式覆盖", () => {
    expect(resolveColumnFilter({ key: "name", filter: true })?.emptyOp).toBe("blank");
    expect(resolveColumnFilter({ key: "createdMs", type: "datetime", filter: true })?.emptyOp).toBe("null");
    expect(resolveColumnFilter({ key: "orderNum", type: "number", filter: true })?.emptyOp).toBe("null");
    expect(resolveColumnFilter({ key: "enabled", type: "boolean", filter: true })?.emptyOp).toBe("null");
    // 枚举跟着列的 type 走：整数枚举必须显式声明 number，才不会被拿 '' 去比整数
    expect(
      resolveColumnFilter({ key: "kind", type: "number", filter: { options: [{ value: "1", label: "内链" }] } })
        ?.emptyOp,
    ).toBe("null");
    expect(
      resolveColumnFilter({ key: "kind", filter: { options: [{ value: "1", label: "内链" }] } })?.emptyOp,
    ).toBe("blank");
    expect(
      resolveColumnFilter({ key: "memo", filter: { emptyOp: "null" } })?.emptyOp,
    ).toBe("null");
  });
});

describe("buildColumnFilterParams", () => {
  it("文本列发 ct + ic + 值", () => {
    expect(buildColumnFilterParams(columns, { name: { kind: "text", text: "abc" } })).toEqual({
      "name-op": "ct",
      "name-ic": "true",
      "name-0": "abc",
    });
  });

  it("exact 文本列直接等值，不带运算符", () => {
    expect(
      buildColumnFilterParams([{ key: "code", type: "id", filter: true }], {
        code: { kind: "text", text: "42" },
      }),
    ).toEqual({ code: "42" });
  });

  it("数值列两端按 bt，单端降级为 ge / le", () => {
    expect(
      buildColumnFilterParams(columns, { orderNum: { kind: "number", range: { start: "1", end: "10" } } }),
    ).toEqual({
      "order_num-op": "bt",
      "order_num-0": 1,
      "order_num-1": 10,
    });
    expect(
      buildColumnFilterParams(columns, { orderNum: { kind: "number", range: { start: "1" } } }),
    ).toEqual({
      "order_num-op": "ge",
      "order_num-0": 1,
    });
    expect(
      buildColumnFilterParams(columns, { orderNum: { kind: "number", range: { end: "10" } } }),
    ).toEqual({
      "order_num-op": "le",
      "order_num-0": 10,
    });
  });

  it("数值列写了非数字时整列跳过，不发必然失败的查询", () => {
    expect(
      buildColumnFilterParams(columns, { orderNum: { kind: "number", range: { start: "abc" } } }),
    ).toEqual({});
  });

  it("时间列按毫秒下发：datetime 精度结束补到该分钟末，date 精度结束包含当天", () => {
    expect(
      buildColumnFilterParams(columns, {
        createdMs: { kind: "date", range: { start: "2026-11-01T00:00", end: "2026-11-02T00:00" } },
      }),
    ).toEqual({
      "created_ms-op": "bt",
      "created_ms-0": new Date(2026, 10, 1, 0, 0).getTime(),
      "created_ms-1": new Date(2026, 10, 2, 0, 0).getTime() + 59_999,
    });
    expect(
      buildColumnFilterParams([{ key: "birthday", type: "date", filter: true }], {
        birthday: { kind: "date", range: { start: "2026-11-01", end: "2026-11-02" } },
      }),
    ).toEqual({
      "birthday-op": "bt",
      "birthday-0": start,
      "birthday-1": end,
    });
  });

  it("datetime 精度只给日期（缺时间）时整列跳过，不发口径错误的查询", () => {
    expect(
      buildColumnFilterParams(columns, { createdMs: { kind: "date", range: { start: "2026-11-01" } } }),
    ).toEqual({});
  });

  it("布尔列等值", () => {
    expect(buildColumnFilterParams(columns, { enabled: { kind: "boolean", value: "false" } })).toEqual({
      enabled: "false",
    });
  });

  it("枚举单选直接等值，多选走 il + 下标（同字段多值即 IN）", () => {
    expect(buildColumnFilterParams(columns, { status: { kind: "enum", values: ["1"] } })).toEqual({
      status: "1",
    });
    expect(buildColumnFilterParams(columns, { status: { kind: "enum", values: ["1", "0"] } })).toEqual({
      "status-op": "il",
      "status-0": "1",
      "status-1": "0",
    });
  });

  it("为空 / 不为空走无值运算符，字符列 ey/ny、数值与时间列 nl/nn", () => {
    expect(buildColumnFilterParams(columns, { name: { kind: "empty", mode: "blank" } })).toEqual({
      "name-op": "ey",
    });
    expect(buildColumnFilterParams(columns, { name: { kind: "empty", mode: "filled" } })).toEqual({
      "name-op": "ny",
    });
    expect(buildColumnFilterParams(columns, { createdMs: { kind: "empty", mode: "blank" } })).toEqual({
      "created_ms-op": "nl",
    });
    expect(buildColumnFilterParams(columns, { orderNum: { kind: "empty", mode: "filled" } })).toEqual({
      "order_num-op": "nn",
    });
  });

  it("空值条件下不带值参数，避免 ey 被值覆盖", () => {
    expect(buildColumnFilterParams(columns, { name: { kind: "empty", mode: "blank" } })).not.toHaveProperty(
      "name-0",
    );
  });

  it("空值不下发", () => {
    expect(
      buildColumnFilterParams(columns, {
        name: { kind: "text", text: "" },
        orderNum: { kind: "number", range: { start: "", end: "" } },
        status: { kind: "enum", values: [] },
        enabled: { kind: "boolean", value: "" },
      }),
    ).toEqual({});
    expect(buildColumnFilterParams(columns, {})).toEqual({});
  });

  it("未声明 filter 的列即使有残留状态也不下发", () => {
    expect(buildColumnFilterParams(columns, { remark: { kind: "text", text: "x" } })).toEqual({});
  });

  it("取值种类与列种类对不上时整列跳过（页面改了 type 的旧状态）", () => {
    expect(buildColumnFilterParams(columns, { orderNum: { kind: "text", text: "1" } })).toEqual({});
  });
});

describe("激活判定与文案", () => {
  it("空白、空数组、两端皆空的区间都不算激活，空值条件算激活", () => {
    expect(isColumnFilterActive(undefined)).toBe(false);
    expect(isColumnFilterActive({ kind: "text", text: "  " })).toBe(false);
    expect(isColumnFilterActive({ kind: "enum", values: [] })).toBe(false);
    expect(isColumnFilterActive({ kind: "date", range: { start: "", end: "" } })).toBe(false);
    expect(isColumnFilterActive({ kind: "date", range: { start: "2026-11-01" } })).toBe(true);
    expect(isColumnFilterActive({ kind: "empty", mode: "blank" })).toBe(true);
  });

  it("hasActiveColumnFilters 只看已声明筛选项的列", () => {
    expect(hasActiveColumnFilters(columns, { remark: { kind: "text", text: "x" } })).toBe(false);
    expect(hasActiveColumnFilters(columns, { name: { kind: "text", text: "x" } })).toBe(true);
    expect(hasActiveColumnFilters(columns, { createdMs: { kind: "empty", mode: "blank" } })).toBe(true);
  });

  it("条件标签带列名，便于在筛选行上辨认", () => {
    expect(describeColumnFilter(columns[0], { kind: "text", text: "abc" })).toBe("包含「abc」");
    expect(describeColumnFilter(columns[3], { kind: "boolean", value: "true" })).toBe("等于「是」");
    expect(describeColumnFilter(columns[5], { kind: "empty", mode: "blank" })).toBeNull();
    expect(describeColumnFilter(columns[0], { kind: "empty", mode: "blank" })).toBe("为空");
    expect(describeColumnFilter(columns[0], { kind: "empty", mode: "filled" })).toBe("不为空");
    expect(describeColumnFilter(columns[4], { kind: "enum", values: ["1", "0"] })).toBe(
      "属于「启用、停用」",
    );
    expect(
      activeColumnFilters(columns, {
        name: { kind: "text", text: "abc" },
        createdMs: {
          kind: "date",
          range: { start: "2026-11-01T00:00", end: "2026-11-02T00:00" },
        },
        enabled: { kind: "empty", mode: "blank" },
      } satisfies ColumnFilterValues),
    ).toEqual([
      { key: "name", label: "名称包含「abc」" },
      { key: "createdMs", label: "创建时间 2026-11-01 00:00 ~ 2026-11-02 00:00" },
      { key: "enabled", label: "启用为空" },
    ]);
  });
});
