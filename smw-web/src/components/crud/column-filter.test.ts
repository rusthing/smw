import { describe, expect, it } from "vitest";
import {
  activeColumnFilters,
  buildColumnFilterParams,
  describeColumnFilter,
  hasActiveColumnFilters,
  filterRowsByColumnFilters,
  isColumnFilterActive,
  matchColumnFilter,
  mergeColumnValueSearchMatches,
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

  it("枚举列不给空值条件：不为空等于全选、为空等于查脏数据", () => {
    const opts = [
      { value: "1", label: "启用" },
      { value: "0", label: "停用" },
    ];
    expect(resolveColumnFilter({ key: "status", filter: { options: opts } })?.allowEmpty).toBe(false);
    expect(
      resolveColumnFilter({ key: "roleIds", filter: { options: opts, required: false } })?.allowEmpty,
    ).toBe(false);
    // 异步枚举（角色、应用这类）同理
    expect(
      resolveColumnFilter({ key: "roleId", filter: { loadOptions: async () => opts } })?.allowEmpty,
    ).toBe(false);
  });

  it("布尔列取值文案可定制：开关列用「启用 / 停用」，缺省「是 / 否」", () => {
    expect(resolveColumnFilter({ key: "enabled", type: "boolean", filter: true })?.booleanLabels).toEqual({
      on: "是",
      off: "否",
    });
    expect(
      resolveColumnFilter({
        key: "locked",
        type: "boolean",
        filter: { booleanLabels: { on: "锁定", off: "解锁" } },
      })?.booleanLabels,
    ).toEqual({ on: "锁定", off: "解锁" });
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

describe("本地行过滤：与拼参数同一套口径", () => {
  const localColumns: ColumnFilterableColumn[] = [
    { key: "name", label: "名称", filter: true },
    { key: "orderNum", label: "顺序", type: "number", filter: true },
    { key: "kind", label: "类型", filter: { options: [{ value: "1", label: "HTTP" }, { value: "2", label: "TCP" }] } },
    { key: "enable", label: "启用", type: "boolean", filter: true },
    { key: "effectiveMs", label: "生效时间", type: "datetime", filter: true },
    { key: "remark", label: "备注", filter: { required: false } },
  ];
  const rows = [
    { name: "gw-main", orderNum: 1, kind: 1, enable: true, effectiveMs: start, remark: "" },
    { name: "gw-backup", orderNum: 5, kind: 2, enable: false, effectiveMs: end, remark: "备用" },
    { name: "GW-exp", orderNum: 9, kind: 1, enable: 1, effectiveMs: end, remark: null },
  ];

  it("文本列：缺省包含且忽略大小写，exact 时等值", () => {
    expect(filterRowsByColumnFilters(rows, localColumns, { name: { kind: "text", text: "GW" } })).toHaveLength(3);
    expect(filterRowsByColumnFilters(rows, localColumns, { name: { kind: "text", text: "backup" } })).toHaveLength(1);
    expect(filterRowsByColumnFilters(rows, localColumns, { name: { kind: "text", text: "gw" } }).length).toBe(3);
  });

  it("数值列按区间两端比较", () => {
    const hits = filterRowsByColumnFilters(rows, localColumns, {
      orderNum: { kind: "number", range: { start: "2", end: "6" } },
    });
    expect(hits.map((r) => r.name)).toEqual(["gw-backup"]);
  });

  it("枚举列属于多值（或语义）", () => {
    expect(filterRowsByColumnFilters(rows, localColumns, { kind: { kind: "enum", values: ["2"] } }).map((r) => r.name))
      .toEqual(["gw-backup"]);
    expect(filterRowsByColumnFilters(rows, localColumns, { kind: { kind: "enum", values: ["1", "2"] } })).toHaveLength(3);
  });

  it("开关列认 真布尔 / 0-1 / 字符串", () => {
    expect(filterRowsByColumnFilters(rows, localColumns, { enable: { kind: "boolean", value: "true" } }).map((r) => r.name))
      .toEqual(["gw-main", "GW-exp"]);
    expect(filterRowsByColumnFilters(rows, localColumns, { enable: { kind: "boolean", value: "false" } }).map((r) => r.name))
      .toEqual(["gw-backup"]);
  });

  it("时间列按精度取边界：当天 00:00 起的记录要被「大于等于该日」命中", () => {
    const day = new Date(start);
    const text = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
    const hits = filterRowsByColumnFilters(rows, localColumns, {
      effectiveMs: { kind: "date", range: { start: text, end: text } },
    });
    expect(hits.map((r) => r.name)).toEqual(["gw-main"]);
  });

  it("为空 / 不为空落在同一判定里，且必填列不给空值条件", () => {
    // 显式 `required: false` 就是"允许留空值条件"，页面必填字段的推断只在没声明时生效
    expect(resolveColumnFilter(localColumns[5])?.allowEmpty).toBe(true);
    expect(resolveColumnFilter({ key: "remark", filter: true }, { requiredFields: new Set(["remark"]) })?.allowEmpty)
      .toBe(false);
    expect(filterRowsByColumnFilters(rows, localColumns, { remark: { kind: "empty", mode: "blank" } }).map((r) => r.name))
      .toEqual(["gw-main", "GW-exp"]);
    expect(filterRowsByColumnFilters(rows, localColumns, { remark: { kind: "empty", mode: "filled" } }).map((r) => r.name))
      .toEqual(["gw-backup"]);
  });

  it("多列是与关系；未生效的取值不参与", () => {
    const hits = filterRowsByColumnFilters(rows, localColumns, {
      name: { kind: "text", text: "gw" },
      kind: { kind: "enum", values: ["1"] },
      orderNum: { kind: "number", range: { start: "", end: "" } },
    });
    expect(hits.map((r) => r.name)).toEqual(["gw-main", "GW-exp"]);
  });

  it("未声明筛选的列永远不命中条件", () => {
    const plain: ColumnFilterableColumn[] = [{ key: "name", label: "名称" }];
    expect(matchColumnFilter(plain[0], { kind: "text", text: "zzz" }, "anything")).toBe(true);
  });
});

describe("一列多字段（组合列）", () => {
  const compositeColumns: ColumnFilterableColumn[] = [
    {
      key: "nameCode",
      label: "事件编码 / 名称",
      filter: {
        fields: [
          { label: "名称", field: "name", type: "text", placeholder: "名称包含…" },
          { label: "事件编码", field: "event_code", type: "code" },
        ],
      },
    },
    {
      key: "route",
      label: "来源 / 队列",
      filter: {
        fields: [
          {
            label: "来源",
            field: "event_source_id",
            type: "number",
            options: [{ value: "1", label: "消防" }],
          },
          { label: "队列", field: "message_queue_id", type: "number", required: false },
        ],
      },
    },
  ];

  it("resolveColumnFilter 展开子字段，各自按自己的类型解析", () => {
    const resolved = resolveColumnFilter(compositeColumns[0]);
    expect(resolved?.kind).toBe("multi");
    expect(resolved?.parts?.map((part) => part.key)).toEqual(["name", "event_code"]);
    expect(resolved?.parts?.map((part) => part.label)).toEqual(["名称", "事件编码"]);
    expect(resolved?.parts?.[0].resolved).toMatchObject({
      kind: "text",
      field: "name",
      allowEmpty: true,
      placeholder: "名称包含…",
    });
    expect(resolved?.parts?.[1].resolved).toMatchObject({ kind: "text", field: "event_code" });
  });

  it("子字段必须显式 field；缺字段或重复字段被跳过，没填子项时整列不算可筛", () => {
    const resolved = resolveColumnFilter({
      key: "bad",
      filter: {
        fields: [
          { label: "空字段", field: "  " },
          { label: "名称", field: "name" },
          { label: "重复", field: "name" },
        ],
      },
    });
    expect(resolved?.parts?.map((part) => part.key)).toEqual(["name"]);
    expect(
      resolveColumnFilter({ key: "empty", filter: { fields: [] } })?.kind,
    ).toBeUndefined();
  });

  it("按子字段拼参数：只填一个字段就只下发一个条件，都填按 AND 一起下发", () => {
    expect(
      buildColumnFilterParams(compositeColumns, {
        nameCode: { kind: "multi", values: { name: { kind: "text", text: "温度" } } },
      }),
    ).toEqual({ "name-op": "ct", "name-ic": "true", "name-0": "温度" });

    expect(
      buildColumnFilterParams(compositeColumns, {
        nameCode: {
          kind: "multi",
          values: {
            name: { kind: "text", text: "温度" },
            event_code: { kind: "text", text: "temp" },
          },
        },
      }),
    ).toEqual({
      "name-op": "ct",
      "name-ic": "true",
      "name-0": "温度",
      "event_code-op": "ct",
      "event_code-ic": "true",
      "event_code-0": "temp",
    });
  });

  it("枚举子项走多选 IN，子项空文本不参与", () => {
    expect(
      buildColumnFilterParams(compositeColumns, {
        route: {
          kind: "multi",
          values: {
            event_source_id: { kind: "enum", values: ["1"] },
            name: { kind: "text", text: "  " },
          },
        },
      }),
    ).toEqual({ event_source_id: "1" });
  });

  it("激活判定与条件标签：任一子项生效即激活，标签按「列名：子项 且 子项」拼接", () => {
    const values: ColumnFilterValues = {
      nameCode: {
        kind: "multi",
        values: {
          name: { kind: "text", text: "温度" },
          event_code: { kind: "text", text: "temp" },
        },
      },
    };
    expect(isColumnFilterActive(values.nameCode)).toBe(true);
    expect(isColumnFilterActive({ kind: "multi", values: { name: { kind: "text", text: " " } } })).toBe(false);
    expect(hasActiveColumnFilters(compositeColumns, values)).toBe(true);
    expect(describeColumnFilter(compositeColumns[0], values.nameCode)).toBe(
      "：名称包含「温度」 且 事件编码包含「temp」",
    );
    expect(activeColumnFilters(compositeColumns, values)).toEqual([
      {
        key: "nameCode",
        label: "事件编码 / 名称：名称包含「温度」 且 事件编码包含「temp」",
      },
    ]);
  });

  it("本地行过滤：子字段按 snake_case / camelCase 取值并 AND", () => {
    const rows = [
      { name: "高温告警", eventCode: "temp_high" },
      { name: "温度超限", eventCode: "temp_low" },
      { name: "液位告警", eventCode: "level" },
    ];
    const hit = filterRowsByColumnFilters(rows, [compositeColumns[0]], {
      nameCode: {
        kind: "multi",
        values: {
          name: { kind: "text", text: "温度" },
          event_code: { kind: "text", text: "temp" },
        },
      },
    });
    expect(hit.map((row) => row.name)).toEqual(["温度超限"]);

    const onlyCode = filterRowsByColumnFilters(rows, [compositeColumns[0]], {
      nameCode: { kind: "multi", values: { event_code: { kind: "text", text: "TEMP" } } },
    });
    expect(onlyCode.map((row) => row.name)).toEqual(["高温告警", "温度超限"]);

    expect(
      matchColumnFilter(compositeColumns[0], {
        kind: "multi",
        values: { name: { kind: "text", text: "高温" } },
      }, { name: "高温告警", event_code: "temp_high" }),
    ).toBe(true);
  });

  it("本地行过滤 read 回调能拿到组合列的子字段信息", () => {
    const rows = [{ title: "高温告警", code: "temp_high" }];
    const hit = filterRowsByColumnFilters(
      rows,
      [compositeColumns[0]],
      { nameCode: { kind: "multi", values: { event_code: { kind: "text", text: "temp" } } } },
      (row, _column, part) => (part?.key === "event_code" ? row.code : row.title),
    );
    expect(hit).toHaveLength(1);
  });
});

describe("列筛选：数据库值筛选（dbValues）", () => {
  const dbColumns: ColumnFilterableColumn[] = [
    { key: "personId", label: "人员", type: "id", filter: { dbValues: true } },
    {
      key: "codeTypeId",
      label: "编码类型",
      type: "id",
      filter: {
        dbValues: { limit: 500, withCount: true },
        options: [
          { value: "1", label: "工号" },
          { value: "2", label: "卡号" },
        ],
      },
    },
    { key: "age", label: "年龄", type: "number", filter: { dbValues: true } },
    {
      key: "personType",
      label: "人员类型",
      type: "number",
      filter: {
        dbValues: true,
        options: [
          { value: "1", label: "员工" },
          { value: "2", label: "访客" },
        ],
      },
    },
    { key: "createdMs", label: "创建时间", type: "datetime", filter: { dbValues: true } },
    { key: "enabled", label: "启用", type: "boolean", filter: { dbValues: true } },
  ];

  it("解析：文本类与枚举列（含数值型枚举）接受 dbValues，上限夹在 1..200；纯数值范围 / 时间 / 布尔列忽略", () => {
    expect(resolveColumnFilter(dbColumns[0])?.dbValues).toEqual({ limit: 50, withCount: false });
    expect(resolveColumnFilter(dbColumns[1])?.dbValues).toEqual({ limit: 200, withCount: true });
    expect(resolveColumnFilter({ key: "x", filter: { dbValues: { limit: 0 } } })?.dbValues).toEqual({
      limit: 1,
      withCount: false,
    });
    expect(resolveColumnFilter(dbColumns[2])?.dbValues).toBeUndefined();
    expect(resolveColumnFilter(dbColumns[3])?.dbValues).toEqual({ limit: 50, withCount: false });
    expect(resolveColumnFilter(dbColumns[3])?.emptyOp).toBe("null");
    expect(resolveColumnFilter(dbColumns[4])?.dbValues).toBeUndefined();
    expect(resolveColumnFilter(dbColumns[5])?.dbValues).toBeUndefined();
  });

  it("声明 dbValues 的枚举列仍可按可空列提供为空：options 只做名称映射", () => {
    expect(resolveColumnFilter(dbColumns[1])?.allowEmpty).toBe(true);
    expect(
      resolveColumnFilter(
        { key: "codeTypeId", type: "id", filter: { dbValues: true, options: [{ value: "1", label: "工号" }] } },
        { requiredFields: new Set(["code_type_id"]) },
      )?.allowEmpty,
    ).toBe(false);
    expect(
      resolveColumnFilter({ key: "codeTypeId", type: "id", filter: { dbValues: true, required: true } })?.allowEmpty,
    ).toBe(false);
    // 未声明 dbValues 的静态枚举保持不提供空值条件
    expect(resolveColumnFilter({ key: "status", filter: { options: [{ value: "1", label: "启用" }] } })?.allowEmpty).toBe(
      false,
    );
  });

  it("拼参沿用「等值 / il」：单选走字段等值，多选走 -op=il + 序号", () => {
    expect(
      buildColumnFilterParams(dbColumns, {
        personId: { kind: "values", values: ["12"] },
      }),
    ).toEqual({ person_id: "12" });
    expect(
      buildColumnFilterParams(dbColumns, {
        personId: { kind: "values", values: ["12", "13"] },
      }),
    ).toEqual({ "person_id-op": "il", "person_id-0": "12", "person_id-1": "13" });
    // 枚举列（有 options）同样接受数据库值选出的 values 形态
    expect(
      buildColumnFilterParams(dbColumns, {
        codeTypeId: { kind: "values", values: ["1", "2"] },
      }),
    ).toEqual({ "code_type_id-op": "il", "code_type_id-0": "1", "code_type_id-1": "2" });
  });

  it("空选不算激活；标签文案复用枚举映射（有 options 显示名称，没有显示原值）", () => {
    expect(isColumnFilterActive({ kind: "values", values: [] })).toBe(false);
    expect(isColumnFilterActive({ kind: "values", values: ["1"] })).toBe(true);
    expect(hasActiveColumnFilters(dbColumns, {})).toBe(false);
    expect(
      describeColumnFilter(dbColumns[0], { kind: "values", values: ["u-1"] }),
    ).toBe("等于「u-1」");
    expect(
      describeColumnFilter(dbColumns[1], { kind: "values", values: ["1", "2"] }),
    ).toBe("属于「工号、卡号」");
    // 枚举列声明 dbValues 前已选的 values 形态也要能描述
    expect(
      describeColumnFilter(dbColumns[1], { kind: "enum", values: ["2"] }),
    ).toBe("等于「卡号」");
  });

  it("本地全量列表匹配：文本列按 values 多选 OR，空值仍按原有口径", () => {
    const rows = [
      { id: "1", personId: 12, codeTypeId: 1 },
      { id: "2", personId: 13, codeTypeId: 2 },
      { id: "3", personId: null, codeTypeId: 3 },
    ];
    expect(
      filterRowsByColumnFilters(rows, dbColumns, {
        personId: { kind: "values", values: ["12", "13"] },
      }).map((row) => row.id),
    ).toEqual(["1", "2"]);
    // values 形态与枚举列兼容
    expect(
      filterRowsByColumnFilters(rows, dbColumns, {
        codeTypeId: { kind: "values", values: ["1"] },
      }).map((row) => row.id),
    ).toEqual(["1"]);
  });

  it("关键字搜索：基值截断时用完整 options 标签补齐，避免按姓名搜不到排在 50 条后的值", () => {
    const options = [
      { value: "1001", label: "张爱如" },
      { value: "1002", label: "李四" },
      { value: "1003", label: "张丙秀" },
      { value: "1004", label: "张柏子" },
    ];
    const merged = mergeColumnValueSearchMatches({
      // 当前范围前 50 条数据库值（人员 ID）里没有张姓人员
      base: { values: [{ value: "9001" }, { value: "9002" }], truncated: true },
      options,
      keyword: "张",
      serverValues: [],
    });
    expect(merged).toEqual([
      { value: "1001" },
      { value: "1003" },
      { value: "1004" },
    ]);
  });

  it("关键字搜索：基值未截断时只认当前范围实际出现过的值，不把范围外 options 列出来", () => {
    const options = [
      { value: "1001", label: "张爱如" },
      { value: "1003", label: "张丙秀" },
    ];
    expect(
      mergeColumnValueSearchMatches({
        base: { values: [{ value: "1001", count: 2 }, { value: "9001" }], truncated: false },
        options,
        keyword: "张",
        serverValues: [],
      }),
    ).toEqual([{ value: "1001", count: 2 }]);
  });

  it("关键字搜索：合并基值原值 / 标签命中与服务端 _value 原始值命中并去重，保留基值计数", () => {
    const options = [
      { value: "1001", label: "张爱如" },
      { value: "1003", label: "张丙秀" },
      { value: "2001", label: "Alice Zhang" },
    ];
    expect(
      mergeColumnValueSearchMatches({
        base: {
          values: [
            { value: "1001", count: 5 },
            { value: "1003", count: 1 },
          ],
          truncated: true,
        },
        options,
        keyword: "张",
        serverValues: [
          { value: "1001", count: 99 },
          { value: "9998" },
        ],
      }),
    ).toEqual([{ value: "1001", count: 5 }, { value: "1003", count: 1 }, { value: "9998" }]);
  });
});

describe("树形列筛选（type: tree）", () => {
  const treeColumn: ColumnFilterableColumn = {
    key: "alertLevelId",
    label: "事件级别",
    filter: {
      type: "tree",
      tree: {
        data: [
          { value: "g:1", label: "安全分级（sec）", children: [{ value: "l:10", label: "严重（p0）" }] },
          { value: "g:2", label: "运行分级（ops）", children: [{ value: "l:20", label: "提示（p2）" }] },
        ],
        toParams: (value) =>
          value.startsWith("g:")
            ? { levelGroupId: value.slice(2) }
            : { alertLevelId: value.slice(2) },
      },
    },
  };

  it("按树形解析：不给空值档位，树节点保留层级", () => {
    const resolved = resolveColumnFilter(treeColumn);
    expect(resolved?.kind).toBe("tree");
    expect(resolved?.allowEmpty).toBe(false);
    expect(resolved?.tree?.defaultExpandAll).toBe(true);
    expect(resolved?.tree?.nodes).toHaveLength(2);
    expect(resolved?.tree?.nodes[0].children?.[0].label).toBe("严重（p0）");
  });

  it("选中值走 toParams 映射；未给 toParams 时按字段等值", () => {
    expect(
      buildColumnFilterParams([treeColumn], { alertLevelId: { kind: "tree", value: "g:1" } }),
    ).toEqual({ levelGroupId: "1" });
    expect(
      buildColumnFilterParams([treeColumn], { alertLevelId: { kind: "tree", value: "l:10" } }),
    ).toEqual({ alertLevelId: "10" });
    expect(
      buildColumnFilterParams(
        [{ key: "groupCode", filter: { type: "tree", tree: { data: [] } } }],
        { groupCode: { kind: "tree", value: "cam" } },
      ),
    ).toEqual({ group_code: "cam" });
  });

  it("条件标签从树节点查 label，找不到退回原值", () => {
    expect(describeColumnFilter(treeColumn, { kind: "tree", value: "l:10" })).toBe(
      "等于「严重（p0）」",
    );
    expect(describeColumnFilter(treeColumn, { kind: "tree", value: "x" })).toBe("等于「x」");
  });

  it("本地过滤默认等值，也支持自定义 match", () => {
    const rows = [{ alertLevelId: "l:10" }, { alertLevelId: "l:20" }];
    expect(
      filterRowsByColumnFilters(rows, [treeColumn], {
        alertLevelId: { kind: "tree", value: "l:10" },
      }),
    ).toEqual([{ alertLevelId: "l:10" }]);
    const groupColumn: ColumnFilterableColumn = {
      key: "alertLevelId",
      filter: {
        type: "tree",
        tree: {
          data: [],
          match: (value, raw) => String(raw).startsWith(value),
        },
      },
    };
    expect(
      filterRowsByColumnFilters(rows, [groupColumn], {
        alertLevelId: { kind: "tree", value: "l:" },
      }),
    ).toHaveLength(2);
  });

  it("空值不算生效", () => {
    expect(isColumnFilterActive({ kind: "tree", value: "" })).toBe(false);
    expect(isColumnFilterActive({ kind: "tree", value: "l:10" })).toBe(true);
  });
});
