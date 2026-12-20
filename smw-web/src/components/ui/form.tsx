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

export interface FormRule {
  required?: boolean;
  whitespace?: boolean;
  pattern?: RegExp;
  min?: number;
  max?: number;
  len?: number;
  type?: "string" | "number" | "url" | "email" | "integer";
  message?: string;
  validator?: (rule: FormRule, value: any) => void | Promise<void>;
}

export type FormValues = Record<string, unknown>;

/**
 * 规则可以是静态对象，也可以是 `(form) => FormRule` 惰性函数——跨字段校验
 * （如「目标应用不能等于源应用」）依赖在同一时刻读取其它字段值，因此函数在**校验时**
 * 才求值，而不是表单渲染时。
 */
export type FormRuleInput = FormRule | ((form: FormInstance) => FormRule);

export interface FormErrorInfo {
  values: FormValues;
  errorFields: Array<{ name: string; errors: string[] }>;
}

export interface FormInstance<V extends object = FormValues> {
  getFieldsValue(): V;
  getFieldValue(name: string): unknown;
  setFieldsValue(values: Partial<V>): void;
  setFieldValue(name: string, value: unknown): void;
  resetFields(names?: string[]): void;
  validateFields(names?: string[]): Promise<V>;
  /** 供自定义提交按钮触发整表校验与 onFinish */
  submit(): void;
  isFieldsTouched(): boolean;
  getFieldError(name: string): string | undefined;
  /** 服务端校验失败时把错误挂到字段上（`[{ name, errors: ['...'] }]`）。 */
  setFields(fields: Array<{ name: string; errors?: string[] }>): void;
}

interface Store {
  values: FormValues;
  initial: FormValues;
  errors: Record<string, string | undefined>;
  touched: Record<string, boolean>;
  rules: Record<string, FormRuleInput[]>;
  listeners: Set<() => void>;
  version: number;
  onValuesChange?: (changed: FormValues, all: FormValues) => void;
  onFinish?: (values: FormValues) => void;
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

function subscribe(store: Store) {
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

async function runRules(rules: FormRule[], value: unknown): Promise<string | undefined> {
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
    if (typeof rule.len === "number" && (typeof value === "string" || Array.isArray(value)) && value.length !== rule.len) {
      return rule.message ?? `长度需为 ${rule.len}`;
    }
    if (typeof rule.min === "number") {
      const size = typeof value === "number" ? value : typeof value === "string" ? value.length : undefined;
      if (size !== undefined && size < rule.min) return rule.message ?? `不能小于 ${rule.min}`;
    }
    if (typeof rule.max === "number") {
      const size = typeof value === "number" ? value : typeof value === "string" ? value.length : undefined;
      if (size !== undefined && size > rule.max) return rule.message ?? `不能大于 ${rule.max}`;
    }
  }
  return undefined;
}

async function validateNames(store: Store, names: string[], instance?: FormInstance) {
  const resolve = (rule: FormRuleInput): FormRule =>
    typeof rule === "function" ? rule((instance ?? new FormStoreInstance(store)) as FormInstance) : rule;
  const errorFields: Array<{ name: string; errors: string[] }> = [];
  const nextErrors: Record<string, string | undefined> = { ...store.errors };
  for (const name of names) {
    const rules = store.rules[name];
    if (!rules?.length) continue;
    const message = await runRules(rules.map(resolve), store.values[name]);
    if (message) {
      nextErrors[name] = message;
      errorFields.push({ name, errors: [message] });
    } else {
      nextErrors[name] = undefined;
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

  getFieldsValue() {
    return { ...this.store.values } as FormValues;
  }

  getFieldValue(name: string) {
    return this.store.values[name];
  }

  setFieldsValue(values: FormValues) {
    this.store.values = { ...this.store.values, ...values };
    emit(this.store);
    this.store.onValuesChange?.(values, this.getFieldsValue());
  }

  setFieldValue(name: string, value: unknown) {
    this.store.values = { ...this.store.values, [name]: value };
    this.store.touched[name] = true;
    emit(this.store);
    this.store.onValuesChange?.({ [name]: value }, this.getFieldsValue());
  }

  resetFields(names?: string[]) {
    if (!names?.length) {
      this.store.values = { ...this.store.initial };
      this.store.errors = {};
      this.store.touched = {};
      emit(this.store);
      return;
    }
    const values = { ...this.store.values };
    const errors = { ...this.store.errors };
    for (const name of names) {
      values[name] = this.store.initial[name];
      errors[name] = undefined;
    }
    this.store.values = values;
    this.store.errors = errors;
    emit(this.store);
  }

  async validateFields(names?: string[]) {
    const target = names?.length ? names : Object.keys(this.store.rules);
    const errorFields = await validateNames(this.store, target, this);
    if (errorFields.length) {
      const info: FormErrorInfo = { values: this.getFieldsValue(), errorFields };
      throw info;
    }
    return this.getFieldsValue();
  }

  submit() {
    void this.validateFields()
      .then((values) => this.store.onFinish?.(values))
      .catch(() => undefined);
  }

  isFieldsTouched() {
    return Object.values(this.store.touched).some(Boolean);
  }

  getFieldError(name: string) {
    return this.store.errors[name];
  }

  setFields(fields: Array<{ name: string; errors?: string[] }>) {
    const errors = { ...this.store.errors };
    for (const field of fields) errors[field.name] = field.errors?.[0];
    this.store.errors = errors;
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

const FormContext = createContext<{ store: Store; instance: FormStoreInstance } | null>(null);

/* ------------------------------------------------------------------ Form */

export interface FormProps {
  form?: FormInstance<any>;
  layout?: "vertical" | "horizontal" | "inline";
  initialValues?: FormValues;
  onFinish?: (values: FormValues) => void;
  onValuesChange?: (changed: FormValues, all: FormValues) => void;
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

  const ctx = useMemo(() => ({ store, instance }), [store, instance]);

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
  name?: string;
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
  children?: ReactNode;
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
  children,
}: FormItemProps) {
  const ctx = useContext(FormContext);
  const store = ctx?.store;
  const instance = ctx?.instance;
  const rules = rulesProp;

  useEffect(() => {
    if (!store || !name) return;
    store.rules[name] = rules ?? [];
    return () => {
      delete store.rules[name];
    };
  }, [store, name, rules]);

  const version = useSyncExternalStore(
    store ? subscribe(store) : () => () => undefined,
    () => store?.version ?? 0,
    () => 0,
  );
  const error = name ? store?.errors[name] : undefined;
  const value = name ? store?.values[name] : undefined;

  const handleChange = useCallback(
    (...args: unknown[]) => {
      if (!store || !instance || !name) return;
      const previous = store.values[name];
      const next = getValueFromEvent ? getValueFromEvent(...args) : normalizeValue(args[0], valuePropName);
      instance.setFieldValue(name, next);
      if (store.rules[name]?.length) {
        if (!isEmpty(next) || isEmpty(previous) === false) {
          void validateNames(store, [name], instance);
        }
      }
    },
    [store, instance, name, getValueFromEvent, valuePropName],
  );

  if (!name) {
    if (noStyle) return <>{children}</>;
    return (
      <div className={cn("flex flex-col gap-2", className)} style={style}>
        {children}
      </div>
    );
  }

  if (hidden) return null;
  void version;

  // 字段名直接当控件 id：同一张表单里字段名唯一（组合字段用 `a.b` 也是唯一的），
  // 这样 `<label htmlFor>` 真的能点到控件，测试与读屏都不必再靠 placeholder 猜。
  // 控件自己传了 id / aria-label 时以控件为准，不覆盖调用方的显式声明。
  const controlId = typeof name === "string" ? name : undefined;
  const labelText = typeof label === "string" && label ? label : undefined;
  const ownProps = isValidElement(children) ? (children.props as Record<string, unknown>) : {};

  const rendered = isValidElement(children)
    ? cloneElement(children as ReactElement<Record<string, unknown>>, {
        ...(controlId && ownProps.id === undefined ? { id: controlId } : {}),
        ...(labelText && ownProps["aria-label"] === undefined ? { "aria-label": labelText } : {}),
        [valuePropName]: value,
        onChange: handleChange,
      })
    : children;

  if (noStyle) return <>{rendered}</>;

  return (
    <Field
      label={label ?? ""}
      required={requiredMark ?? rules?.some((rule) => typeof rule !== "function" && rule.required)}
      error={error}
      extra={extra}
      className={className}
      htmlFor={controlId}
    >
      <div style={style}>{rendered}</div>
    </Field>
  );
}


/* --------------------------------------------------------------- exports */

export const Form = Object.assign(FormImpl, {
  Item: FormItem,
  useForm,
});

export { FormItem };

export default Form;
