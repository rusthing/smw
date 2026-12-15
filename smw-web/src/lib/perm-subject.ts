/**
 * 权限主体字典。
 *
 * `adm_perm.subject` 直接存中文主体名（人员 / 组织 / 用户 ...），不再存 `person`/`org` 编码。
 * 取值是**闭集**，由种子数据里的权限分组第三层固定下来；这里维护一份与 `init-data.sql`
 * 完全一致的清单，新增主体时两处一起改。
 *
 * 权限名只作展示，日志用「主体 + 操作」表达，例如「对人员执行查询」。
 */
export interface PermSubjectOption {
  /** 与 `adm_perm.subject` 一致，直接是中文主体名 */
  value: string;
  /** 中文主体名，与权限分组第三层同名 */
  label: string;
  /** 所属菜单一级，便于在表单里分组展示 */
  section: string;
}

export const PERM_SUBJECTS: PermSubjectOption[] = [
  { value: "组织", label: "组织", section: "组织与人员" },
  { value: "组织类型", label: "组织类型", section: "系统配置" },
  { value: "组织成员", label: "组织成员", section: "组织与人员" },
  { value: "人员", label: "人员", section: "组织与人员" },
  { value: "人员编码类型", label: "人员编码类型", section: "系统配置" },
  { value: "人员类型", label: "人员类型", section: "系统配置" },
  { value: "人员标签类型", label: "人员标签类型", section: "系统配置" },
  { value: "用户", label: "用户", section: "组织与人员" },
  { value: "角色分组", label: "角色分组", section: "角色与授权" },
  { value: "角色", label: "角色", section: "角色与授权" },
  { value: "权限分组", label: "权限分组", section: "系统配置" },
  { value: "权限", label: "权限", section: "系统配置" },
  { value: "菜单", label: "菜单", section: "系统配置" },
  { value: "菜单绑定", label: "菜单绑定", section: "角色与授权" },
  { value: "角色菜单", label: "角色菜单", section: "角色与授权" },
  { value: "角色权限", label: "角色权限", section: "角色与授权" },
  { value: "角色用户", label: "角色用户", section: "角色与授权" },
  { value: "领域", label: "领域", section: "系统配置" },
  { value: "领域成员", label: "领域成员", section: "系统配置" },
  { value: "领域组织", label: "领域组织", section: "系统配置" },
  { value: "应用", label: "应用", section: "系统配置" },
  { value: "操作类型", label: "操作类型", section: "系统配置" },
  { value: "选项", label: "选项", section: "系统配置" },
  { value: "首页配置", label: "首页配置", section: "系统配置" },
  { value: "widget 数据", label: "widget 数据", section: "系统配置" },
  { value: "登录日志", label: "登录日志", section: "审计日志" },
  { value: "操作日志", label: "操作日志", section: "审计日志" },
  { value: "锁定日志", label: "锁定日志", section: "审计日志" },
];

const BY_VALUE = new Map(PERM_SUBJECTS.map((item) => [item.value, item]));

/** 主体名 → 展示名；现在字段本身就是中文名，未知值原样返回。 */
export function subjectLabel(subject: string | undefined): string {
  if (!subject) return "";
  return BY_VALUE.get(subject)?.label ?? subject;
}

/** 权限分组第三层（主体）的 treeCode 长度：3 层 × 每层 3 位。 */
export const SUBJECT_TREE_LEN = 9;

/** 取分组所属主体的 treeCode；分组层级不足 3 层时退回自身。 */
export function subjectTreeCode(treeCode: string): string {
  return treeCode.length <= SUBJECT_TREE_LEN ? treeCode : treeCode.slice(0, SUBJECT_TREE_LEN);
}

/** 中文主体名 → 规范主体名；用于从分组名反查主体（分组第三层与主体同名）。 */
export function subjectNameByLabel(label: string): string | undefined {
  return PERM_SUBJECTS.find((item) => item.label === label)?.value;
}

/** @deprecated 使用 subjectNameByLabel；保留旧导出避免一次性改太多调用点。 */
export const subjectCodeByLabel = subjectNameByLabel;
