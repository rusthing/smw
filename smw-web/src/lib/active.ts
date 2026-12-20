/**
 * 「停用的数据只在它自己的维护界面出现」——全站统一口径（母版：adm，经 frontend-kit 分发）。
 *
 * 维护界面（带「启用」开关那一页）要看得到停用行，否则没法重新启用；除此之外的
 * 界面——下拉选项、选择器候选、关联实体筛选、分组/角色候选、统计之外的引用列表——
 * 都只能出现启用中的数据。停用数据一旦混进候选，用户选完提交才被后端拒，或者更糟：
 * 悄悄绑定到一个已经停用的对象上。
 *
 * 判定只看两个明确的布尔字段，不做猜测：
 * - `enabled === false`：绝大多数实体的启停位；
 * - `disabled === true`：个别接口用「反向开关」表示停用。
 * 字段不存在、为 `null`/`undefined` 一律视为启用——历史数据没有这个位，不该被藏掉。
 *
 * 用法（选项/候选的取数处，不是维护列表）：
 * ```tsx
 * // ✅ 候选源统一过一层
 * options={activeRecords(rolesQuery.data ?? []).map((role) => ({ value: role.id, label: role.name }))}
 *
 * // ❌ 维护页自己的列表：不能过滤，否则停用行再也点不回来
 * <CrudPage columns={columns} ... />
 * ```
 */

interface DisableFlags {
  enabled?: unknown;
  disabled?: unknown;
}

/** 单条记录是否停用。字段缺失视为启用。 */
export function isDisabled(record: unknown): boolean {
  if (!record || typeof record !== "object") return false;
  const flags = record as DisableFlags;
  return flags.enabled === false || flags.disabled === true;
}

/** 单条记录是否可用（启用）。 */
export function isActive(record: unknown): boolean {
  return !isDisabled(record);
}

/**
 * 过滤掉停用记录，保留原顺序；`null`/`undefined` 视作空数组，
 * 让调用处不必再写 `?? []` 之外的分支。
 */
export function activeRecords<T>(list: readonly T[] | null | undefined): T[] {
  if (!list || list.length === 0) return [];
  return list.filter((item) => !isDisabled(item));
}
