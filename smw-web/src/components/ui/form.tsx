import {
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from "react";
import { cn } from "@/lib/utils";
import { Field } from "@/components/ui/primitives";

/* ------------------------------------------------------------------ types */

/**
 * 字段路径：字符串是单段名；数组是嵌套路径（`['rules', 0, 'value']`）。
 * 平台不接受 antd 的 `"a.b"` 点号写法，嵌套一律用数组，避免字段名里出现点导致歧义。
 */
export type NamePath = string | number | Array<string | number>;

export interface FormRule {
  required?: boolean;
  whitespace?: boolean;
  pattern?: RegExp;
  min?: number;
  max?: number;
  len?: number;
  type?: "string" | "number" | "url" | "email" | "integer" | "array";
  message?: string;
  validator?: (rule: FormRule, value: any) => void | Promise<void>;
  /** 兼容旧内核声明的额外键（如 `enum`、`transform`），不参与校验。 */
  [key: string]: unknown;
}

export type FormValues = Record<string, any>;

/**
 * 规则可以是静态对象，也可以是 `(form) => FormRule` 惰性函数——跨字段校验
 * （如「目标应用不能等于源应用」）依赖在同一时刻读取其它字段值，因此函数在**校验时**
 * 才求值，而不是表单渲染时。
 */
export type FormRuleInput = FormRule | ((form: FormInstance) => FormRule);

export interface FormErrorInfo {
  values: FormValues;
  errorFields: Array<{ name: NamePath; errors: string[] }>;
}

export interface FormInstance<V extends object = FormValues> {
  /** `merged` 仅为兼容 antd 调用写法，始终返回全量值。 */
  getFieldsValue(merged?: boolean): V;
  getFieldValue<T = unknown>(name: NamePath): T;
  setFieldsValue(values: Partial<V>): void;
  setFieldValue(name: NamePath, value: unknown): void;
  resetFields(names?: NamePath[]): void;
  validateFields(names?: NamePath[]): Promise<V>;
  /** 单字段校验，返回首条错误或 null；失焦与跨字段联动用它。 */
  validateField(name: NamePath): Promise<string | null>;
  /** 供自定义提交按钮触发整表校验与 onFinish */
  submit(): void;
  isFieldsTouched(): boolean;
  isFieldTouched(name: NamePath): boolean;
  getFieldError(name: NamePath): string | undefined;
  /** 滚动到字段控件（控件 id 由 Form.Item 用路径生成）。 */
  scrollToField(name: NamePath, options?: ScrollIntoViewOptions): void;
  /** 服务端校验失败时把错误挂到字段上（`[{ name, errors: ['...'] }]`）。 */
  setFields(fields: Array<{ name: NamePath; value?: unknown; touched?: boolean; errors?: string[] }>): void;
  /** 订阅值变化（`Form.useWatch` 用）。 */
  subscribe(listener: () => void): () => void;
  readonly version: number;
}

/* --------------------------------------------------------------- name path */

function pathSegments(path: NamePath): Array<string | number> {
  if (Array.isArray(path)) return path;
  return [path];
}

function pathKey(path: NamePath): string {
  return JSON.stringify(pathSegments(path));
}

/** 按路径读取嵌套值：字符串是单段名，数组是嵌套路径。 */
export function getPathValue(root: unknown, path: NamePath): unknown {
  let current = root;
  for (const segment of pathSegments(path)) {
    if (current === undefined || current === null) return undefined;
    current = (current as Record<string | number, unknown>)[segment];
  }
  return current;
}

/** 按路径写入嵌套值，返回新对象（保持不可变，便于 React 依赖比较）。 */
export function setPathValue(root: FormValues, path: NamePath, value: unknown): FormValues {
  const parts = pathSegments(path);
  if (parts.length === 0) return root;
  const nextRoot: FormValues = Array.isArray(root) ? ([...root] as unknown as FormValues) : { ...root };
  let cursor = nextRoot as Record<string | number, unknown>;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const part = parts[index];
    const existing = cursor[part];
    const child = existing && typeof existing === "object" ? (existing as Record<string | number, unknown>) : {};
    const copied = Array.isArray(child) ? [...child] : { ...child };
    cursor[part] = copied;
    cursor = copied as Record<string | number, unknown>;
  }
  cursor[parts[parts.length - 1]] = value;
  return nextRoot;
}

export function joinNamePath(prefix: NamePath, name: NamePath): Array<string | number> {
  return [...pathSegments(prefix), ...pathSegments(name)];
}

/* ------------------------------------------------------------------ store */

interface Store {
  values: FormValues;
  initial: FormValues;
  /** key 为 `pathKey` */
  errors: Record<string, string | undefined>;
  touched: Record<string, boolean>;
  rules: Record<string, { path: NamePath; rules: FormRuleInput[] }>;
  listeners: Set<() => void>;
  version: number;
  onValuesChange?: (changed: FormValues, all: FormValues) => void;
  onFinish?: (values: any) => void;
  onFinishFailed?: (info: FormErrorInfo) => void;
}

function createStore(initial?: FormValues): Store {
  return {
    values: { ...(initial ?? {}) },
    initial: { ...(initial ?? {}) },
    errors: {},
    touched: {},
    rules: {},
    listeners: new Set(),
    version: 0,
  };
}

function emit(store: Store) {
  store.version += 1;
  store.listeners.forEach((listener) => listener());
}

function subscribeStore(store: Store) {
  return (listener: () => void) => {
    store.listeners.add(listener);
    return () => store.listeners.delete(listener);
  };
}

/* ------------------------------------------------------------- validation */

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const URL_PATTERN = /^(https?:\/\/|\/)[^\s]*$/i;

function isEmpty(value: unknown) {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

export async function validateValue(rules: FormRule[], value: unknown): Promise<string | undefined> {
  const empty = isEmpty(value);
  for (const rule of rules) {
    if (rule.required && (empty || (rule.whitespace && typeof value === "string" && !value.trim()))) {
      return rule.message ?? "此项为必填项";
    }
    // 自定义校验一律执行，空值也执行：antd 里「必填」由 `required` 单独负责，
    // `validator` 自己决定空值该怎么判。若在这里按空值跳过，
    // `{ validator }` 在空表单上永远不会触发，点确定会静默通过。
    if (rule.validator) {
      try {
        await rule.validator(rule, value);
      } catch (error) {
        return error instanceof Error ? error.message : typeof error === "string" ? error : rule.message ?? "校验未通过";
      }
      continue;
    }
    if (empty) continue;
    if (rule.pattern && typeof value === "string" && !rule.pattern.test(value)) {
      return rule.message ?? "格式不正确";
    }
    if (rule.type === "number" || rule.type === "integer") {
      const num = typeof value === "number" ? value : Number(value);
      if (!Number.isFinite(num) || (rule.type === "integer" && !Number.isInteger(num))) {
        return rule.message ?? "请输入数字";
      }
    }
    if (rule.type === "url" && typeof value === "string" && !URL_PATTERN.test(value)) {
      return rule.message ?? "请输入合法的链接";
    }
    if (rule.type === "email" && typeof value === "string" && !EMAIL.test(value)) {
      return rule.message ?? "请输入合法的邮箱";
    }
    // 数组规则的 min/max 按元素个数判定，其余按长度/数值判定。
    const size = Array.isArray(value)
      ? value.length
      : typeof value === "number"
        ? value
        : typeof value === "string"
          ? value.length
          : undefined;
    if (typeof rule.len === "number" && size !== undefined && size !== rule.len) {
      return rule.message ?? `长度需为 ${rule.len}`;
    }
    if (typeof rule.min === "number" && size !== undefined && size < rule.min) {
      return rule.message ?? (Array.isArray(value) ? `至少选择 ${rule.min} 项` : `不能小于 ${rule.min}`);
    }
    if (typeof rule.max === "number" && size !== undefined && size > rule.max) {
      return rule.message ?? (Array.isArray(value) ? `最多选择 ${rule.max} 项` : `不能大于 ${rule.max}`);
    }
  }
  return undefined;
}

async function validateKeys(store: Store, keys: string[], instance?: FormInstance) {
  const resolve = (rule: FormRuleInput): FormRule =>
    typeof rule === "function" ? rule((instance ?? new FormStoreInstance(store)) as FormInstance) : rule;
  const errorFields: Array<{ name: NamePath; errors: string[] }> = [];
  const nextErrors: Record<string, string | undefined> = { ...store.errors };
  for (const key of keys) {
    const registration = store.rules[key];
    if (!registration?.rules.length) continue;
    const message = await validateValue(registration.rules.map(resolve), getPathValue(store.values, registration.path));
    if (message) {
      nextErrors[key] = message;
      errorFields.push({ name: registration.path, errors: [message] });
    } else {
      nextErrors[key] = undefined;
    }
  }
  store.errors = nextErrors;
  emit(store);
  return errorFields;
}

/* ------------------------------------------------------------- instance */

class FormStoreInstance implements FormInstance {
  private store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  get version() {
    return this.store.version;
  }

  subscribe(listener: () => void) {
    return subscribeStore(this.store)(listener);
  }

  /** `merged` 参数仅为兼容 antd 调用写法：本实现始终返回全量值。 */
  getFieldsValue(_merged?: boolean) {
    return { ...this.store.values } as FormValues;
  }

  getFieldValue<T = unknown>(name: NamePath) {
    return getPathValue(this.store.values, name) as T;
  }

  setFieldsValue(values: FormValues) {
    let next = this.store.values;
    for (const [key, value] of Object.entries(values)) next = setPathValue(next, key, value);
    this.store.values = next;
    emit(this.store);
    this.store.onValuesChange?.(values, this.getFieldsValue());
  }

  setFieldValue(name: NamePath, value: unknown) {
    this.store.values = setPathValue(this.store.values, name, value);
    this.store.touched[pathKey(name)] = true;
    emit(this.store);
    const first = pathSegments(name)[0];
    this.store.onValuesChange?.({ [String(first)]: value }, this.getFieldsValue());
  }

  resetFields(names?: NamePath[]) {
    if (!names?.length) {
      this.store.values = { ...this.store.initial };
      this.store.errors = {};
      this.store.touched = {};
      emit(this.store);
      return;
    }
    for (const name of names) {
      this.store.values = setPathValue(this.store.values, name, getPathValue(this.store.initial, name));
      this.store.errors[pathKey(name)] = undefined;
    }
    emit(this.store);
  }

  async validateField(name: NamePath) {
    const key = pathKey(name);
    const registration = this.store.rules[key];
    if (!registration) return null;
    const resolve = (rule: FormRuleInput): FormRule =>
      typeof rule === "function" ? rule(this as unknown as FormInstance) : rule;
    const message = await validateValue(registration.rules.map(resolve), getPathValue(this.store.values, name));
    this.store.errors = { ...this.store.errors, [key]: message ?? undefined };
    emit(this.store);
    return message ?? null;
  }

  async validateFields(names?: NamePath[]) {
    const target = names?.length ? names.map(pathKey) : Object.keys(this.store.rules);
    const errorFields = await validateKeys(this.store, target, this as unknown as FormInstance);
    if (errorFields.length) {
      const info: FormErrorInfo = { values: this.getFieldsValue(), errorFields };
      throw info;
    }
    return this.getFieldsValue();
  }

  submit() {
    void this.validateFields()
      .then((values) => this.store.onFinish?.(values))
      .catch((info: FormErrorInfo) => {
        this.store.onFinishFailed?.(info);
        const first = info?.errorFields?.[0]?.name;
        if (first !== undefined) this.scrollToField(first);
      });
  }

  isFieldsTouched() {
    return Object.values(this.store.touched).some(Boolean);
  }

  isFieldTouched(name: NamePath) {
    return Boolean(this.store.touched[pathKey(name)]);
  }

  getFieldError(name: NamePath) {
    return this.store.errors[pathKey(name)];
  }

  scrollToField(name: NamePath, options?: ScrollIntoViewOptions) {
    const id = Array.isArray(name) ? name.join(".") : String(name);
    const element = typeof document === "undefined" ? null : document.getElementById(id);
    element?.scrollIntoView(options ?? { behavior: "smooth", block: "center" });
  }

  setFields(fields: Array<{ name: NamePath; value?: unknown; touched?: boolean; errors?: string[] }>) {
    const errors = { ...this.store.errors };
    let values = this.store.values;
    const touched = { ...this.store.touched };
    for (const field of fields) {
      const key = pathKey(field.name);
      if (Object.prototype.hasOwnProperty.call(field, "value")) values = setPathValue(values, field.name, field.value);
      if (field.touched) touched[key] = true;
      if (field.errors?.length) errors[key] = field.errors[0];
      else errors[key] = undefined;
    }
    this.store.values = values;
    this.store.errors = errors;
    this.store.touched = touched;
    emit(this.store);
  }
}

export function useForm<V extends object = FormValues>(initialValues?: Partial<V>) {
  const ref = useRef<{ store: Store; instance: FormStoreInstance } | null>(null);
  if (!ref.current) {
    const store = createStore(initialValues as FormValues | undefined);
    ref.current = { store, instance: new FormStoreInstance(store) };
  }
  return [ref.current.instance as unknown as FormInstance<V>] as const;
}

/* --------------------------------------------------------------- context */

const FormContext = createContext<{ store: Store; instance: FormStoreInstance; requiredMark?: boolean | "optional" } | null>(null);
/** `Form.List` 内的字段前缀路径。 */
const FormListContext = createContext<NamePath[]>([]);

export function useFormContext(): { form: FormInstance; onValuesChange?: (changed: FormValues, all: FormValues) => void } {
  const ctx = useContext(FormContext);
  if (!ctx) throw new Error("Form 控件必须位于 Form 内");
  return { form: ctx.instance as unknown as FormInstance, onValuesChange: ctx.store.onValuesChange };
}

function useStoreValue<T>(store: Store | undefined, read: () => T): T {
  useSyncExternalStore(
    store ? subscribeStore(store) : () => () => undefined,
    () => store?.version ?? 0,
    () => 0,
  );
  return read();
}

/* ------------------------------------------------------------------ Form */

export interface FormProps {
  form?: FormInstance<any>;
  layout?: "vertical" | "horizontal" | "inline";
  initialValues?: FormValues;
  /** 参数用 any：各端页面声明的是自己的表单值类型，逆变会挡住合法回调。 */
  onFinish?: (values: any) => void;
  onFinishFailed?: (info: FormErrorInfo) => void;
  onValuesChange?: (changed: FormValues, all: FormValues) => void;
  /** 与 antd 对齐：false 不显示必填星号，`optional` 在非必填项后标注「选填」。 */
  requiredMark?: boolean | "optional";
  children?: ReactNode;
  className?: string;
  style?: CSSProperties;
  disabled?: boolean;
  /** 与 antd 对齐的透传项，当前实现保留不生效（表单卸载即丢弃值） */
  preserve?: boolean;
  name?: string;
  id?: string;
  ["aria-label"]?: string;
}

function FormImpl({
  form,
  layout = "vertical",
  initialValues,
  onFinish,
  onValuesChange,
  children,
  className,
  style,
  disabled,
  id,
  name,
  requiredMark,
  onFinishFailed,
}: FormProps) {
  const [fallback] = useForm(initialValues);
  const instance = (form ?? fallback) as unknown as FormStoreInstance;
  const store = (instance as unknown as { store: Store }).store;
  const initialRef = useRef(initialValues);
  const mountedRef = useRef(false);

  if (!mountedRef.current) {
    mountedRef.current = true;
    if (initialValues && Object.keys(initialValues).length) {
      store.initial = { ...store.initial, ...initialValues };
      store.values = { ...store.initial, ...store.values };
      initialRef.current = initialValues;
    }
  }

  store.onValuesChange = onValuesChange;
  store.onFinish = onFinish;
  store.onFinishFailed = onFinishFailed;

  const ctx = useMemo(() => ({ store, instance, requiredMark }), [store, instance, requiredMark]);

  return (
    <FormContext.Provider value={ctx}>
      <form
        id={id}
        name={name}
        noValidate
        className={cn("flex flex-col gap-3", layout === "inline" && "flex-row flex-wrap items-end", className)}
        style={style}
        aria-disabled={disabled || undefined}
        onSubmit={(event) => {
          event.preventDefault();
          instance.submit();
        }}
      >
        {children}
      </form>
    </FormContext.Provider>
  );
}

/* -------------------------------------------------------------- Form.Item */

export interface FormItemProps {
  name?: NamePath;
  label?: ReactNode;
  /** 规则数组；数组里允许混入 `(form) => FormRule` 惰性函数（跨字段校验用）。 */
  rules?: FormRuleInput[];
  /** 只影响必填标记（例如值由外部状态接管时）。 */
  required?: boolean;
  /** 受控属性名，默认 value；勾选类用 checked */
  valuePropName?: string;
  /** 子组件的取值函数，默认取 event.target.value / 原生值 */
  getValueFromEvent?: (...args: unknown[]) => unknown;
  style?: CSSProperties;
  className?: string;
  noStyle?: boolean;
  hidden?: boolean;
  extra?: ReactNode;
  hint?: ReactNode;
  /** `shouldUpdate` + 函数式 children 时按表单值重渲染，与 antd 语义一致。 */
  children?: ReactNode | ((values: FormValues) => ReactNode);
  shouldUpdate?: boolean | ((previous: FormValues, next: FormValues) => boolean);
  /** 仅为对齐 antd 声明，值由 Form.initialValues 统一提供 */
  initialValue?: unknown;
  validateTrigger?: string | string[];
  dependencies?: string[];
  tooltip?: ReactNode;
  colon?: boolean;
}

function normalizeValue(arg: unknown, valuePropName: string): unknown {
  if (valuePropName === "checked") {
    if (typeof arg === "boolean") return arg;
    const target = (arg as { target?: { checked?: boolean } } | null)?.target;
    if (target && typeof target.checked === "boolean") return target.checked;
    return Boolean(arg);
  }
  const target = (arg as { target?: { value?: unknown; type?: string; checked?: boolean } } | null)?.target;
  if (target && typeof target === "object" && ("value" in target || "checked" in target)) {
    if (target.type === "checkbox") return target.checked;
    return target.value;
  }
  return arg;
}

function FormItem({
  name,
  label,
  rules: rulesProp,
  required: requiredMark,
  valuePropName = "value",
  getValueFromEvent,
  style,
  className,
  noStyle,
  hidden,
  extra,
  hint,
  children: childrenProp,
  shouldUpdate,
  initialValue,
}: FormItemProps) {
  const ctx = useContext(FormContext);
  const store = ctx?.store;
  const instance = ctx?.instance;
  const listPath = useContext(FormListContext);
  const rules = rulesProp;
  const path: NamePath | undefined = name === undefined
    ? undefined
    : listPath.length
      ? joinNamePath(listPath.length === 1 ? listPath[0] : listPath.flat(), name)
      : name;
  const key = path === undefined ? "" : pathKey(path);

  const rulesRef = useRef(rules);
  rulesRef.current = rules;
  useEffect(() => {
    if (!store || path === undefined) return;
    store.rules[key] = { path, rules: rulesRef.current ?? [] };
    return () => {
      delete store.rules[key];
    };
  }, [store, key, path]);

  useStoreValue(store, () => undefined);
  const error = store && path !== undefined ? store.errors[key] : undefined;
  const value = store && path !== undefined ? getPathValue(store.values, path) : undefined;

  useEffect(() => {
    if (!store || path === undefined) return;
    if (initialValue !== undefined && getPathValue(store.values, path) === undefined) {
      store.values = setPathValue(store.values, path, initialValue);
      emit(store);
    }
    // 只在字段首次挂载时应用 initialValue，后续由表单值接管。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, key]);

  const handleChange = useCallback(
    (...args: unknown[]) => {
      if (!store || !instance || path === undefined) return;
      const previous = getPathValue(store.values, path);
      const next = getValueFromEvent ? getValueFromEvent(...args) : normalizeValue(args[0], valuePropName);
      instance.setFieldValue(path, next);
      const rulesOfField = store.rules[key]?.rules ?? [];
      if (rulesOfField.length && (!isEmpty(next) || !isEmpty(previous))) {
        void validateKeys(store, [key], instance as unknown as FormInstance);
      }
    },
    [store, instance, path, key, getValueFromEvent, valuePropName],
  );

  // `shouldUpdate` + 函数式 children：无 name 时按整表值渲染，有 name 时也以整表值传参（antd 语义）。
  const renderFn = typeof childrenProp === "function" ? childrenProp : undefined;
  const shouldReactive = Boolean(renderFn) && (shouldUpdate === undefined || Boolean(shouldUpdate));
  const allValues = shouldReactive ? useStoreValue(store, () => store?.values ?? ({} as FormValues)) : undefined;
  const children = (renderFn ? (shouldReactive ? renderFn((allValues ?? {}) as FormValues) : null) : childrenProp) as ReactNode;

  if (path === undefined) {
    if (noStyle) return <>{children}</>;
    return (
      <div className={cn("flex flex-col gap-2", className)} style={style}>
        {children}
      </div>
    );
  }

  if (hidden) return null;

  // 字段名直接当控件 id：同一张表单里字段名唯一（组合字段用 `a.b` 也是唯一的），
  // 这样 `<label htmlFor>` 真的能点到控件，测试与读屏都不必再靠 placeholder 猜。
  // 控件自己传了 id / aria-label 时以控件为准，不覆盖调用方的显式声明。
  const controlId = Array.isArray(path) ? path.join(".") : String(path);
  const labelText = typeof label === "string" && label ? label : undefined;
  const ownProps = isValidElement(children) ? (children.props as Record<string, unknown>) : {};

  const rendered = isValidElement(children)
    ? cloneElement(children as ReactElement<Record<string, unknown>>, {
        ...(ownProps.id === undefined ? { id: controlId } : {}),
        ...(labelText && ownProps["aria-label"] === undefined ? { "aria-label": labelText } : {}),
        [valuePropName]: value,
        onChange: handleChange,
        onBlur: (...args: unknown[]) => {
          const original = ownProps.onBlur as ((...blurArgs: unknown[]) => void) | undefined;
          original?.(...args);
          if (store && store.rules[key]?.rules.length) void instance?.validateField(path);
        },
      })
    : children;

  if (noStyle) return <>{rendered}</>;

  const formRequiredMark = ctx?.requiredMark;
  const isRequired = requiredMark ?? Boolean(rules?.some((rule) => typeof rule !== "function" && rule.required));
  return (
    <Field
      label={label ?? ""}
      required={formRequiredMark === false ? false : isRequired}
      error={error}
      extra={extra ?? hint}
      className={className}
      htmlFor={controlId}
    >
      <div style={style}>{rendered}</div>
    </Field>
  );
}

/* -------------------------------------------------------------- Form.List */

export interface FormListFieldData {
  key: number;
  name: number;
}

export interface FormListOperations {
  add: (value?: unknown) => void;
  remove: (index: number) => void;
  move: (from: number, to: number) => void;
}

function FormList({ name, children }: {
  name: NamePath;
  children: (fields: FormListFieldData[], operations: FormListOperations) => ReactNode;
}) {
  const ctx = useContext(FormContext);
  const parentPath = useContext(FormListContext);
  const store = ctx?.store;
  const listPath = parentPath.length
    ? [joinNamePath(parentPath.length === 1 ? parentPath[0] : parentPath.flat(), name)]
    : [pathSegments(name) as NamePath];

  useStoreValue(store, () => undefined);
  const rows = store ? getPathValue(store.values, listPath[0]) : undefined;
  const list = Array.isArray(rows) ? rows : [];
  const fields = list.map((_, index) => ({ key: index, name: index }));
  const write = (next: unknown[]) => {
    if (!store || !ctx) return;
    store.values = setPathValue(store.values, listPath[0], next);
    emit(store);
  };
  return (
    <FormListContext.Provider value={listPath}>
      {children(fields, {
        add: (value) => write([...list, value ?? {}]),
        remove: (index) => write(list.filter((_, rowIndex) => rowIndex !== index)),
        move: (from, to) => {
          const next = [...list];
          const [moved] = next.splice(from, 1);
          next.splice(to, 0, moved);
          write(next);
        },
      })}
    </FormListContext.Provider>
  );
}

/* --------------------------------------------------------------- exports */

function useFormInstance(): FormInstance {
  const ctx = useContext(FormContext);
  if (!ctx) throw new Error("Form.useFormInstance 必须在 Form 内使用");
  return ctx.instance as unknown as FormInstance;
}

function useWatch(path: NamePath, form?: FormInstance): unknown {
  const ctx = useContext(FormContext);
  const store = form ? (form as unknown as { store: Store }).store : ctx?.store;
  if (!store) throw new Error("Form.useWatch 缺少 form 上下文");
  useSyncExternalStore(subscribeStore(store), () => store.version, () => 0);
  return getPathValue(store.values, path);
}

export const Form = Object.assign(FormImpl, {
  Item: FormItem,
  List: FormList,
  useForm,
  useFormInstance,
  useWatch,
});

export { FormItem, FormList };

export default Form;
