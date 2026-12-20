/**
 * 办理表单的 schema 契约与本地预校验。
 *
 * 后端 `smw-core/src/form.rs` 是唯一权威：这里只做两件事——把 schema 渲染成
 * 控件，以及在提交前拦住明显没填完的单据，避免为一句“意见不能为空”跑一次后端。
 * 两边规则必须一致：必填项的空串、空数组、空对象、null 都算未填。
 */

export interface FormUiHints {
  layout?: 'one-column' | 'two-column';
  sections?: { title: string; fields?: string[] }[];
  submit_label?: string;
}

export interface FormSchemaNode {
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';
  title?: string;
  description?: string;
  properties?: Record<string, FormSchemaNode>;
  required?: string[];
  items?: FormSchemaNode;
  enum?: unknown[];
  const?: unknown;
  format?: 'date' | 'date-time' | 'email' | string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  additionalProperties?: boolean;
  'x-widget'?: string;
  'x-labels'?: Record<string, string>;
  'x-unit'?: string;
  'x-ui'?: FormUiHints;
}

export interface FieldError {
  /** 与后端一致的路径，例如 `opinion`、`lines[0].amount`。 */
  path: string;
  message: string;
}

export function isFormSchema(value: unknown): value is FormSchemaNode {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && (value as FormSchemaNode).type === 'object'
    && !!Object.keys((value as FormSchemaNode).properties ?? {}).length;
}

/** 初始值：开关默认关，明细表默认空表，其余留空由占位提示引导填写。 */
export function initialFormValue(schema: FormSchemaNode | undefined): Record<string, unknown> {
  const value: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(schema?.properties ?? {})) {
    if (field.type === 'boolean') value[name] = false;
    else if (field.type === 'array' && field.items?.type === 'object') value[name] = [];
  }
  return value;
}

export function isBlank(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value as object).length === 0;
  return false;
}

function joinPath(parent: string, name: string): string {
  return parent ? `${parent}.${name}` : name;
}

/** 提交前校验：必填（含空值）、类型、区间、枚举、日期格式、明细逐行。 */
export function validateForm(
  schema: FormSchemaNode,
  value: Record<string, unknown>,
): FieldError[] {
  const errors: FieldError[] = [];
  walk(schema, value, '', errors);
  return errors;
}

function walk(
  schema: FormSchemaNode,
  value: unknown,
  path: string,
  errors: FieldError[],
) {
  if (schema.type === 'object') {
    const map = (value ?? {}) as Record<string, unknown>;
    if (value !== undefined && (typeof value !== 'object' || Array.isArray(value))) {
      errors.push({ path: path || '$', message: '表单数据必须是对象' });
      return;
    }
    for (const name of schema.required ?? []) {
      if (isBlank(map[name])) {
        errors.push({ path: joinPath(path, name), message: '必填项未填写' });
      }
    }
    for (const [name, child] of Object.entries(schema.properties ?? {})) {
      const childValue = map[name];
      if (childValue === undefined) continue;
      // 空值不再往下走：必填的空已在上面报过缺失，非必填的空本来就合法。
      if (isBlank(childValue) && child.type !== 'boolean') continue;
      walk(child, childValue, joinPath(path, name), errors);
    }
    return;
  }
  if (value === undefined) return;

  if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      errors.push({ path: path || '$', message: '应为列表' });
      return;
    }
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push({ path, message: `至少需要 ${schema.minItems} 项` });
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push({ path, message: `最多允许 ${schema.maxItems} 项` });
    }
    if (schema.items) {
      value.forEach((item, index) => walk(schema.items!, item, `${path}[${index}]`, errors));
    }
    return;
  }

  if (schema.enum && !schema.enum.some((option) => option === value)) {
    errors.push({ path, message: '取值不在允许范围内' });
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') {
      errors.push({ path, message: '应为文本' });
      return;
    }
    const text = value.trim();
    if (text === '') return;
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push({ path, message: `至少 ${schema.minLength} 个字符` });
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push({ path, message: `最多 ${schema.maxLength} 个字符` });
    }
    if (schema.format === 'date' && !isPlainDate(value)) {
      errors.push({ path, message: '日期格式应为 YYYY-MM-DD' });
    }
    if (schema.format === 'email' && !/.+@.+\..+/.test(value)) {
      errors.push({ path, message: '邮箱格式不正确' });
    }
  }
  if (schema.type === 'number' || schema.type === 'integer') {
    if (typeof value !== 'number' || Number.isNaN(value)) {
      errors.push({ path, message: '应为数字' });
      return;
    }
    if (schema.type === 'integer' && !Number.isInteger(value)) {
      errors.push({ path, message: '应为整数' });
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push({ path, message: `不能小于 ${schema.minimum}` });
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push({ path, message: `不能大于 ${schema.maximum}` });
    }
  }
}

export function isPlainDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const [year, month, day] = text.split('-').map(Number);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const limit = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  return day <= limit;
}

/**
 * 用上一版已提交的整表填初值，只按当前 schema 认字段。
 *
 * 退回发起人重填时，原样把上一版带回来最省事，但直接铺上去有两个坑：历史数据里
 * 可能有 schema 已删掉的字段（会被一起提交、被后端判多余），也可能缺必填项（用户
 * 看不到"没填"的提示）。所以按 schema 逐层取值：schema 有的字段用历史值，历史里
 * 没有的退回默认值，schema 里没有的字段一律丢弃。
 */
export function applyFormPrefill(
  schema: FormSchemaNode | undefined,
  prefill: unknown,
): Record<string, unknown> {
  const base = initialFormValue(schema);
  if (!prefill || typeof prefill !== 'object' || Array.isArray(prefill)) return base;
  return mergePrefill(schema, prefill as Record<string, unknown>, base);
}

function mergePrefill(
  schema: FormSchemaNode | undefined,
  source: Record<string, unknown>,
  fallback: Record<string, unknown>,
): Record<string, unknown> {
  const value: Record<string, unknown> = { ...fallback };
  for (const [name, field] of Object.entries(schema?.properties ?? {})) {
    if (!(name in source)) continue;
    const incoming = source[name];
    if (incoming === undefined || incoming === null) continue;
    if (field.type === 'object' && field.properties) {
      value[name] = mergePrefill(
        field,
        typeof incoming === 'object' && !Array.isArray(incoming)
          ? incoming as Record<string, unknown>
          : {},
        {},
      );
      continue;
    }
    if (field.type === 'array' && field.items?.type === 'object' && Array.isArray(incoming)) {
      value[name] = incoming
        .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
        .map((item) => mergePrefill(field.items, item as Record<string, unknown>, {}));
      continue;
    }
    value[name] = incoming;
  }
  return value;
}

/**
 * 提交前去掉空的可选字段：留空的输入框不该以 `""` 送去撞字段的 minLength。
 * 必填项已在 validateForm 拦下，这里只清理可选字段。
 */
export function compactForm(
  schema: FormSchemaNode,
  value: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, child] of Object.entries(schema.properties ?? {})) {
    const current = value[name];
    if (current === undefined) continue;
    if (child.type === 'boolean') {
      out[name] = current === true;
      continue;
    }
    if (isBlank(current)) continue;
    if (child.type === 'array' && Array.isArray(current) && child.items) {
      out[name] = current.map((item) => (child.items?.type === 'object' && item && typeof item === 'object'
        ? compactForm(child.items, item as Record<string, unknown>)
        : item));
      continue;
    }
    if (child.type === 'object' && current && typeof current === 'object') {
      out[name] = compactForm(child, current as Record<string, unknown>);
      continue;
    }
    out[name] = typeof current === 'string' ? current.trim() : current;
  }
  return out;
}

/**
 * 解析后端 `SMW_FORM_INVALID` 的拼接消息：`$.lines[0].amount: 不能小于 0.01; ...`
 */
export function parseViolations(message: string): FieldError[] {
  const body = message.replace(/^\s*表单校验失败[:：]\s*/, '');
  return body
    .split(/;\s*/)
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => {
      const index = chunk.indexOf(':');
      const rawPath = index < 0 ? '' : chunk.slice(0, index).trim();
      // 没有 `$.字段` 前缀的片段（例如整体失败原因）留在表单级提示里。
      if (!rawPath.startsWith('$')) return { path: '', message: chunk };
      return {
        path: rawPath.replace(/^\$\.?/, ''),
        message: chunk.slice(index + 1).trim(),
      };
    });
}

export function toErrorMap(errors: FieldError[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const error of errors) {
    if (!error.path) continue;
    map[error.path] ??= error.message;
  }
  return map;
}

/** 取某个字段（或它的子字段）的第一条错误，容器字段也能红。 */
export function errorFor(errors: Record<string, string>, path: string): string | undefined {
  const direct = errors[path];
  if (direct) return direct;
  const prefix = `${path}.`;
  const prefixArray = `${path}[`;
  return Object.entries(errors).find(
    ([key]) => key.startsWith(prefix) || key.startsWith(prefixArray),
  )?.[1];
}
