/**
 * 旧页面 antd 调用形状 → kit 原语的**平台唯一**适配层（frontend-kit 受管文件）。
 *
 * 口径：
 * - 只承接历史页面的 props，实现全部落到 primitives/overlay，不引入第二套组件库；
 * - 新代码不要再用这里的组件，直接用 `@/components/ui/primitives|overlay|tabs|accordion`；
 * - 布局挂钩类名统一为 `legacy-card` / `legacy-card-body` / `legacy-col` / `legacy-mono`，
 *   端内 CSS 只允许挂这些类，不允许再出现以端名命名的挂钩类。
 */
import {
  Children, cloneElement, createContext, useContext, useEffect, useId, useMemo, useRef, useState,
  useSyncExternalStore, type CSSProperties, type ReactElement, type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import dayjs, { type Dayjs } from "@/lib/dayjs";
import {
  Badge as KitBadge, Button as KitButton, Checkbox as KitCheckbox, EmptyState, Hint, Input as KitInput,
  Select as KitSelect, Spinner, Switch as KitSwitch, Textarea, type Tone,
} from "./primitives";
import { Drawer as KitDrawer, Modal as KitModal, overlayPortalTarget, useConfirm, useToast } from "./overlay";
import { AuditPasswordField, verifyAuditPassword } from "./audit-password";
import { DateRangePicker } from "./date-range-picker";
import { TreeExpandControls } from "./tree-expand-controls";
import { copyText, cn } from "@/lib/utils";
import { Form } from "./form";
import type { ColumnsType } from "../table-types";

export { Form };
export type { FormRule } from "./form";

/**
 * antd 形状的 Button：`type` 既可能是 html type（submit/reset/button），
 * 也可能是旧样式类型（primary/link/text/dashed/default）。最终一律落到 kit Button。
 */
export function Button({
  type,
  danger,
  size,
  icon,
  loading,
  children,
  variant,
  block,
  ghost: _ghost,
  className,
  ...props
}: Omit<React.ComponentProps<typeof KitButton>, "size" | "type"> & {
  type?: "primary" | "default" | "link" | "text" | "dashed" | "reset" | "submit" | "button";
  danger?: boolean;
  size?: "small" | "middle" | "large" | "xs" | "sm" | "md";
  icon?: ReactNode;
  block?: boolean;
  ghost?: boolean;
}) {
  const resolvedVariant = variant
    ?? (danger ? "danger" : type === "primary" ? "primary" : type === "link" || type === "text" ? "ghost" : "secondary");
  const htmlType = type === "submit" || type === "reset" || type === "button" ? type : "button";
  return <KitButton
    {...props}
    type={htmlType}
    variant={resolvedVariant}
    className={block ? "w-full" : className}
    size={size === "small" || size === "xs" ? "xs" : size === "large" || size === "md" ? "md" : "sm"}
    icon={icon}
    loading={loading}
  >{children}</KitButton>;
}
/**
 * 兼容 Badge：antd 的 `status`/`text` 写法与 kit 的 `tone` 并存。
 * tone 未给时按 status 映射（success/warning/error/default/processing）。
 */
export function Badge({ status, text, tone, color, children, dot, ...rest }: {
  status?: "success" | "processing" | "default" | "error" | "warning";
  text?: ReactNode; tone?: Tone; color?: string; children?: ReactNode; dot?: boolean;
  [key: string]: unknown;
}) {
  const mapped: Tone = tone ?? (status === "success" ? "success" : status === "error" ? "danger"
    : status === "warning" ? "warn" : status === "processing" ? "info" : "neutral");
  void rest;
  return <KitBadge tone={mapped} color={color} dot={dot ?? Boolean(status)}>
    {text ?? children}
  </KitBadge>;
}

/** 高危删除统一走审核口令；普通确认仍由 kit ConfirmProvider 呈现。 */
export function useAuditConfirm() {
  const { modal } = App.useApp();
  return (options: ConfirmOptions) =>
    new Promise<void>((resolve) => {
      modal.confirm({
        ...options,
        audit: true,
        onOk: async () => {
          // 失败由 AuditDialogHost 保留弹窗并提示；成功后才结束等待。
          await options.onOk?.();
          resolve();
        },
        onCancel: () => resolve(),
      });
    });
}

type MessageContent = string | { content?: ReactNode; message?: ReactNode };
/** antd `modal.info/success/error/warning` 统一落到 toast：提示型弹窗无决策语义，不值得占一屏。 */
function makeNotice(toast: { success: (t: string) => void; error: (t: string) => void; info: (t: string) => void }) {
  return (options: ConfirmOptions, tone: "info" | "success" | "danger" | "warn") => {
    const text = textOf(options.content ?? options.title);
    if (tone === "danger") toast.error(text);
    else if (tone === "success") toast.success(text);
    else toast.info(text);
    return { destroy: () => undefined };
  };
}
type ConfirmOptions = {
  title: ReactNode; content?: ReactNode; okText?: string; cancelText?: string;
  okButtonProps?: Record<string, unknown>; cancelButtonProps?: Record<string, unknown>;
  /** 删除/移除等高危操作：弹窗内验证审核口令后才执行 onOk。 */
  audit?: boolean;
  onOk?: () => void | Promise<void>; onCancel?: () => void;
  /** 以下 antd 遗留属性统一接受但不做行为承诺。 */
  width?: number | string; style?: CSSProperties; className?: string; centered?: boolean;
  icon?: ReactNode; zIndex?: number; getContainer?: unknown; maskClosable?: boolean;
  [key: string]: unknown;
};

type AuditState = { options: ConfirmOptions; password: string; error?: string; busy: boolean };
let auditState: AuditState | null = null;
const auditListeners = new Set<() => void>();
function setAuditState(next: AuditState | null | ((state: AuditState | null) => AuditState | null)) {
  auditState = typeof next === "function" ? next(auditState) : next;
  auditListeners.forEach((listener) => listener());
}

/** 高危删除的审核口令弹窗；独立于调用 useApp 的页面渲染，保证只有一个实例。 */
export function AuditDialogHost() {
  const toast = useToast();
  useSyncExternalStore(
    (listener) => { auditListeners.add(listener); return () => auditListeners.delete(listener); },
    () => auditState,
    () => auditState,
  );
  const state = auditState;
  const close = (cancel = true) => {
    if (state?.busy) return;
    if (cancel) state?.options.onCancel?.();
    setAuditState(null);
  };
  const submit = async () => {
    if (!state) return;
    if (!state.password.trim()) {
      setAuditState((current) => current ? { ...current, error: "请输入审核口令" } : current);
      return;
    }
    setAuditState((current) => current ? { ...current, busy: true, error: undefined } : current);
    let verified = false;
    try {
      const result = await verifyAuditPassword(state.password);
      verified = true;
      if (result?.pswdKind === "login") toast.info("当前账号未设置审核口令，已按登录口令校验通过");
      await state.options.onOk?.();
      setAuditState(null);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      setAuditState((current) => current ? { ...current, busy: false, error: verified ? undefined : text } : current);
      if (verified) toast.error(text);
    }
  };
  if (!state) return null;
  return <KitModal open title={textOf(state.options.title)} onClose={() => close()} width="max-w-[480px]"
    footer={<><KitButton size="sm" disabled={state.busy} onClick={() => close()}>{state.options.cancelText ?? "取消"}</KitButton>
      <KitButton size="sm" variant="danger" loading={state.busy} onClick={() => void submit()}>{state.options.okText ?? "删除"}</KitButton></>}>
    {state.options.content && <div className="mb-3 text-[12.5px] leading-6 text-ink-soft">{state.options.content}</div>}
    <AuditPasswordField value={state.password} disabled={state.busy} error={state.error} autoFocus
      onChange={(password) => setAuditState((current) => current ? { ...current, password, error: undefined } : current)} />
  </KitModal>;
}

/** 兼容 Feedback.useApp；提示与确认仍走 kit Provider。 */
export const App = {
  useApp() {
    const toast = useToast();
    const confirm = useConfirm();
    return {
      message: {
        success: (value: MessageContent) => toast.success(textOf(value)),
        error: (value: MessageContent) => toast.error(textOf(value)),
        info: (value: MessageContent) => toast.info(textOf(value)),
        warning: (value: MessageContent) => toast.info(textOf(value)),
      },
      modal: {
        confirm: (options: ConfirmOptions) => {
          if (options.audit) {
            setAuditState({ options, password: "", busy: false });
            return { destroy: () => setAuditState(null) };
          }
          void (async () => {
            const ok = await confirm({
              title: textOf(options.title),
              description: options.content,
              confirmText: options.okText ?? "确定",
              cancelText: options.cancelText ?? "取消",
              tone: options.okButtonProps?.danger ? "danger" : "primary",
            });
            if (ok) await options.onOk?.();
            else options.onCancel?.();
          })();
          return { destroy: () => undefined };
        },
        /** antd `modal.error` 等：只做信息提示，不带 onOk 回调语义。 */
        info: (options: ConfirmOptions) => makeNotice(toast)(options, "info"),
        success: (options: ConfirmOptions) => makeNotice(toast)(options, "success"),
        error: (options: ConfirmOptions) => makeNotice(toast)(options, "danger"),
        warning: (options: ConfirmOptions) => makeNotice(toast)(options, "warn"),
      },
    };
  },
};

function textOf(value: MessageContent | ReactNode): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "content" in value) return String(value.content ?? "");
  if (value && typeof value === "object" && "message" in value) return String(value.message ?? "");
  return String(value ?? "");
}

export function Input({
  allowClear: _allowClear, prefix, suffix, onClear, onPressEnter, className, value, onChange,
  showCount: _showCount, size: _size, addonAfter: _addonAfter, ...props
}: Omit<React.InputHTMLAttributes<HTMLInputElement>, "size" | "prefix" | "value" | "onChange"> & {
  value?: string | number | readonly string[]; onChange?: React.ChangeEventHandler<HTMLInputElement>;
  allowClear?: boolean; prefix?: ReactNode; suffix?: ReactNode; onClear?: () => void; onPressEnter?: () => void;
  showCount?: boolean; size?: string | number; addonAfter?: ReactNode;
  /** 遗留页面把 data-* 校验钩子挂在控件上，统一放行。 */
  [key: string]: unknown;
}) {
  return (
    <span className={cn("relative block", className)}>
      {prefix && <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted">{prefix}</span>}
      <KitInput
        {...props}
        value={value as string | number | undefined ?? ""}
        onChange={onChange}
        onKeyDown={(event) => {
          props.onKeyDown?.(event);
          if (event.key === "Enter" && !event.nativeEvent.isComposing) onPressEnter?.();
        }}
        className={cn(prefix ? "pl-8" : "", suffix || (_allowClear && value) ? "pr-16" : "")}
      />
      {suffix && <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-muted">{suffix}</span>}
      {_allowClear && value ? (
        <button type="button" aria-label="清空" className="absolute right-1 top-1/2 grid size-7 -translate-y-1/2 place-items-center text-muted"
          onClick={() => {
            onChange?.({ target: { value: "" } } as React.ChangeEvent<HTMLInputElement>);
            onClear?.();
          }}>×</button>
      ) : null}
    </span>
  );
}
Input.TextArea = function TextArea({
  autoSize: _autoSize, showCount, maxLength, rows, className, value, ...props
}: React.TextareaHTMLAttributes<HTMLTextAreaElement> & { autoSize?: unknown; showCount?: boolean; status?: string; [key: string]: unknown }) {
  return (
    <span className="block">
      <Textarea {...props} rows={rows} maxLength={maxLength} value={value ?? ""} className={className} />
      {showCount && maxLength !== undefined && (
        <span className="mt-0.5 block text-right text-[10.5px] text-muted">{String(value ?? "").length}/{maxLength}</span>
      )}
    </span>
  );
};
Input.Password = function Password(props: Omit<React.InputHTMLAttributes<HTMLInputElement>, "size"> & {
  size?: string | number; [key: string]: unknown;
}) {
  return <KitInput {...(props as Record<string, unknown>)} type="password" />;
};

export function InputNumber({
  value, onChange, min, max, precision: _precision, style, className, placeholder, disabled,
  step, addonAfter: _addonAfter, suffix: _suffix, ...props
}: {
  value?: number | null; onChange?: (value: number | null) => void; min?: number; max?: number;
  precision?: number; style?: CSSProperties; className?: string; placeholder?: string; disabled?: boolean;
  step?: number; addonAfter?: ReactNode; suffix?: ReactNode; size?: string | number; status?: string;
  [key: string]: unknown;
}) {
  return (
    <KitInput
      {...(props as Record<string, unknown>)}
      type="number" inputMode="numeric" step={step ?? 1} min={min} max={max}
      value={value ?? ""} placeholder={placeholder} disabled={disabled} style={style} className={className}
      onChange={(event) => onChange?.(event.target.value === "" ? null : Number(event.target.value))}
    />
  );
}

Input.Search = function SearchInput({
  onSearch, allowClear: _allowClear, value, onChange, prefix, ...props
}: Omit<React.InputHTMLAttributes<HTMLInputElement>, "prefix" | "size"> & {
  onSearch?: (value: string) => void; allowClear?: boolean; prefix?: ReactNode; onClear?: () => void;
  size?: string | number; [key: string]: unknown;
}) {
  return <Input {...props} value={value} onChange={onChange} prefix={prefix}
    onKeyDown={(event) => {
      props.onKeyDown?.(event);
      if (event.key === "Enter" && !event.nativeEvent.isComposing) onSearch?.(event.currentTarget.value);
    }} />;
};

/**
 * 下拉选项的**结构下限**：只声明渲染必需字段。
 * 不要加索引签名——页面自己的 `interface XxxOption` 没有索引签名，加了反而赋值不进去。
 */
type SelectOption = { value?: string | number | boolean; label: ReactNode; disabled?: boolean; options?: ReadonlyArray<SelectOption> };
export type SelectProps = {
  showSearch?: boolean; optionFilterProp?: string;
  filterOption?: (input: string, option?: any) => boolean;
  optionRender?: (option: any) => ReactNode;
};
export function Select<T = unknown>({
  options = [], value, onChange, allowClear, mode, className, style,
  disabled, loading: _loading, showSearch: _showSearch, optionFilterProp: _optionFilterProp,
  popupMatchSelectWidth: _popupMatchSelectWidth, filterOption: _filterOption, placeholder,
  tokenSeparators: _tokenSeparators, maxTagCount: _maxTagCount, notFoundContent: _notFoundContent,
  optionRender: _optionRender, labelRender: _labelRender, ...props
}: Omit<React.SelectHTMLAttributes<HTMLSelectElement>, "onChange" | "value" | "size" | "placeholder"> & {
  options?: ReadonlyArray<SelectOption>; value?: T | string | number | boolean | string[]; size?: string; placeholder?: string;
  onChange?: (value: any, option?: any) => void; allowClear?: boolean; mode?: "multiple" | "tags" | string;
  loading?: boolean; showSearch?: boolean; optionFilterProp?: string; popupMatchSelectWidth?: boolean;
  filterOption?: boolean | ((input: string, option?: any) => boolean); tokenSeparators?: string[]; maxTagCount?: unknown;
  notFoundContent?: ReactNode; optionRender?: (option: any) => ReactNode; labelRender?: (option: any) => ReactNode;
  children?: ReactNode;
  [key: string]: unknown;
}) {
  const multiple = mode === "multiple" || mode === "tags";
  const selected = Array.isArray(value) ? value.map(String) : [];
  if (mode === "tags") {
    return <TagEditor values={selected} onChange={onChange} placeholder={placeholder} disabled={disabled} />;
  }
  if (multiple) {
    return (
      <select
        multiple
        aria-label={placeholder}
        disabled={disabled}
        className={cn("min-h-24 w-full rounded-lg border border-line-strong bg-surface p-2 text-[13px] text-ink", className)}
        style={style}
        value={selected}
        onChange={(event) => {
          const next = Array.from(event.target.selectedOptions, (option) => option.value);
          onChange?.(next);
        }}
      >
        {options.map((option) => option.options?.length ? (
          <optgroup key={String(option.label)} label={textOf(option.label)}>
            {option.options.map((child) => <option key={String(child.value)} value={String(child.value)} disabled={child.disabled}>{textOf(child.label)}</option>)}
          </optgroup>
        ) : <option key={String(option.value)} value={String(option.value)} disabled={option.disabled}>{textOf(option.label)}</option>)}
      </select>
    );
  }
  return (
    <KitSelect
      {...(props as React.SelectHTMLAttributes<HTMLSelectElement>)} disabled={disabled} className={className} style={style}
      value={value === undefined || value === null ? "" : String(value)}
      onChange={(event) => {
        const raw = event.target.value;
        const option = options.find((item) => String(item.value) === raw);
        onChange?.(raw === "" ? undefined : option?.value ?? raw, option);
      }}
    >
      <option value="">{placeholder ?? (allowClear === false ? "请选择" : "全部")}</option>
      {options.map((option) => option.options?.length ? (
        <optgroup key={String(option.label)} label={textOf(option.label)}>
          {option.options.map((child) => <option key={String(child.value)} value={String(child.value)} disabled={child.disabled}>{textOf(child.label)}</option>)}
        </optgroup>
      ) : <option key={String(option.value)} value={String(option.value)} disabled={option.disabled}>{textOf(option.label)}</option>)}
    </KitSelect>
  );
}

/** 自由文本标签用于 SQL IN 条件；不引入第二个弹层/下拉库。 */
function TagEditor({ values, onChange, placeholder, disabled }: {
  values: string[]; onChange?: (values: string[]) => void; placeholder?: string; disabled?: boolean;
}) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const parts = draft.split(/[,，;；\n]/).map((item) => item.trim()).filter(Boolean);
    if (parts.length) onChange?.(Array.from(new Set([...values, ...parts])));
    setDraft("");
  };
  return <span className="mt-1 flex flex-wrap items-center gap-1 rounded-lg border border-line p-1">
    {values.map((item) => <button key={item} type="button" disabled={disabled}
      className="rounded bg-accent-soft px-1.5 py-0.5 text-[11px] text-accent-strong"
      onClick={() => onChange?.(values.filter((value) => value !== item))}>{item} ×</button>)}
    <input value={draft} disabled={disabled} placeholder={placeholder}
      className="min-w-32 flex-1 border-0 bg-transparent px-1 py-1 text-[12px] outline-none"
      onChange={(event) => setDraft(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === "," || event.key === ";") {
          event.preventDefault(); add();
        }
        if (event.key === "Backspace" && !draft && values.length) onChange?.(values.slice(0, -1));
      }}
      onBlur={add} />
  </span>;
}

/** 兼容旧页面 Checkbox 的 event.target.checked 与 children 调用形状。 */
export function Checkbox({
  checked, indeterminate, onChange, children, disabled,
}: {
  checked?: boolean;
  indeterminate?: boolean;
  onChange?: (event: { target: { checked: boolean } }) => void;
  children?: ReactNode;
  disabled?: boolean;
  style?: CSSProperties;
  [key: string]: unknown;
}) {
  return <KitCheckbox checked={Boolean(checked)} indeterminate={indeterminate} disabled={disabled}
    onChange={(next) => onChange?.({ target: { checked: next } })} label={children} />;
}

export const Switch = Object.assign(function Switch({
  checked, onChange, checkedChildren, unCheckedChildren, disabled, loading: _loading, value, size: _size
}: {
  checked?: boolean; value?: boolean; onChange?: (checked: boolean) => void;
  checkedChildren?: ReactNode; unCheckedChildren?: ReactNode; disabled?: boolean; loading?: boolean; size?: string;
  [key: string]: unknown;
}) {
  return <KitSwitch checked={Boolean(checked ?? value)} onChange={(next) => onChange?.(next)} disabled={disabled}
    onText={typeof checkedChildren === "string" ? checkedChildren : undefined}
    offText={typeof unCheckedChildren === "string" ? unCheckedChildren : undefined} size="sm" label="状态" />;
}, {});

function toInputValue(value?: Dayjs | null): string {
  return value?.isValid() ? value.format("YYYY-MM-DDTHH:mm:ss") : "";
}
export function DatePicker({
  disabled, value, onChange, placeholder, style, showTime: _showTime,
  disabledDate: _disabledDate, disabledTime: _disabledTime,
}: {
  value?: Dayjs | null; onChange?: (value: Dayjs | null) => void; showTime?: boolean | { format?: string };
  format?: string; style?: CSSProperties; placeholder?: string; disabled?: boolean;
  disabledDate?: (current: Dayjs) => boolean;
  disabledTime?: (current: Dayjs) => unknown;
  [key: string]: unknown;
}) {
  return <KitInput type="datetime-local" step={1} value={toInputValue(value)} disabled={disabled} style={style}
    aria-label={placeholder ?? "选择时间"} onChange={(event) => onChange?.(event.target.value ? dayjs(event.target.value) : null)} />;
}
DatePicker.RangePicker = function RangePicker({
  value, onChange, disabled, style, placeholder: _placeholder, allowEmpty: _allowEmpty, presets, showTime: _showTime, allowClear: _allowClear,
}: {
  value?: [Dayjs | null | undefined, Dayjs | null | undefined] | null;
  onChange?: (value: [Dayjs | null, Dayjs | null] | null) => void;
  disabled?: boolean | [boolean, boolean]; style?: CSSProperties; placeholder?: [string, string];
  allowEmpty?: [boolean, boolean]; allowClear?: boolean; presets?: Array<{ label: string; value: [Dayjs, Dayjs] }>;
  showTime?: boolean | { format?: string };
  [key: string]: unknown;
}) {
  // 统一走共享的时间范围组件：收起态一个按钮，展开后左列快捷区间（业务预设在上面）、
  // 右侧手填起止；不再并排两个 datetime-local 输入框。
  const format = (unit: Dayjs | null | undefined) => (unit && unit.isValid() ? unit.format("YYYY-MM-DDTHH:mm") : "");
  return (
    <DateRangePicker
      style={style}
      precision="datetime"
      disabled={disabled === true}
      value={{ start: format(value?.[0]), end: format(value?.[1]) }}
      onChange={(next) =>
        onChange?.([next.start ? dayjs(next.start) : null, next.end ? dayjs(next.end) : null])
      }
      presets={presets?.map((preset) => ({
        label: preset.label,
        value: { start: format(preset.value[0]), end: format(preset.value[1]) },
      }))}
    />
  );
};

export function Tag({ color: _color, children, className, onClick, title, bordered: _bordered, style: _style }: {
  color?: string; children: ReactNode; className?: string; onClick?: () => void; title?: string; bordered?: boolean; style?: CSSProperties;
  [key: string]: unknown;
}) {
  const tone = _color === "success" || _color === "green" ? "success"
    : _color === "warning" || _color === "orange" || _color === "gold" ? "warn"
      : _color === "error" || _color === "red" ? "danger"
        : _color === "purple" ? "violet"
          : _color === "blue" || _color === "geekblue" || _color === "cyan" ? "info" : "neutral";
  return <span onClick={onClick} title={title} className={cn("inline-flex max-w-full", onClick && "cursor-pointer")}><Badge tone={tone} className={className}>{children}</Badge></span>;
}

export function Tooltip({ title, children, placement: _placement, styles: _styles, mouseEnterDelay: _mouseEnterDelay }: {
  title?: ReactNode; children: ReactNode; placement?: string; styles?: unknown; mouseEnterDelay?: number;
}) {
  const text = typeof title === "string" || typeof title === "number" ? String(title) : undefined;
  return <span title={text} className="inline-flex max-w-full">{children}</span>;
}

export type MenuProps = { items?: Array<Record<string, any>> };

export const Typography = {
  Title: function Title({ level = 1, className, style, children, ...props }: {
    level?: number; className?: string; style?: CSSProperties; children: ReactNode; [key: string]: unknown;
  }) {
    const size = level >= 5 ? "text-[13px]" : level === 4 ? "text-[14px]" : "text-[16px]";
    return <h3 className={cn("font-semibold text-ink", size, className)} style={style} {...props}>{children}</h3>;
  },
  Text: function Text({ type, strong, code, copyable, className, style, children, ...props }: {
    type?: "secondary" | "danger" | "warning" | "success"; strong?: boolean; code?: boolean;
    copyable?: boolean | { text?: string }; className?: string; style?: CSSProperties; children: ReactNode;
    ellipsis?: unknown; [key: string]: unknown;
  }) {
    const tone = type === "danger" ? "text-danger" : type === "warning" ? "text-warn" : type === "secondary" ? "text-muted" : "text-ink";
    return <span className={cn(tone, strong && "font-medium", code && "legacy-mono rounded bg-sunken px-1", className)} style={style} {...props}>
      {children}
      {copyable ? <button type="button" aria-label="复制" className="ml-1 text-muted hover:text-ink"
        onClick={() => void copyText(typeof copyable === "object" && copyable.text ? copyable.text : String(children))}>复制</button> : null}
    </span>;
  },
  Paragraph: function Paragraph({ className, style, children, type, strong, ...props }: React.HTMLAttributes<HTMLParagraphElement> & { type?: "secondary" | "danger" | "warning" | "success"; strong?: boolean; [key: string]: unknown }) {
    return <p className={cn("my-1 text-[12.5px] leading-6", strong && "font-semibold", type === "secondary" ? "text-muted" : type === "danger" ? "text-danger" : "text-ink-soft", className)} style={style} {...props}>{children}</p>;
  },
  Link: function Link({ children, onClick, className, style, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) {
    return <a role="button" tabIndex={0} onClick={onClick} onKeyDown={(event) => { if (event.key === "Enter") onClick?.(event as unknown as React.MouseEvent<HTMLAnchorElement>); }}
      className={cn("cursor-pointer font-medium text-accent-strong hover:underline", className)} style={style} {...props}>{children}</a>;
  },
};

/** `orientation` 是 ieh 旧页面的写法，与 `direction` 同义；两者都传时以 `direction` 为准。 */
export function SpaceBase({ direction, orientation, size = 8, wrap, align, className, style, children }: {
  direction?: "horizontal" | "vertical"; orientation?: "horizontal" | "vertical";
  size?: number | number[]; wrap?: boolean; align?: string;
  className?: string; style?: CSSProperties; children: ReactNode;
}) {
  const gapX = Array.isArray(size) ? size[0] ?? 8 : size;
  const gapY = Array.isArray(size) ? size[1] ?? gapX : gapX;
  const vertical = (direction ?? orientation) === "vertical";
  return <div className={cn("flex min-w-0", vertical ? "flex-col" : "flex-row", wrap && "flex-wrap", className)}
    style={{ columnGap: gapX, rowGap: gapY, alignItems: align === "start" ? "flex-start" : align === "center" ? "center" : undefined, ...style }}>{children}</div>;
}
SpaceBase.Compact = function Compact({ className, style, children }: { className?: string; style?: CSSProperties; children: ReactNode }) {
  return <div className={cn("flex min-w-0 items-center [&>*]:min-w-0 [&>*]:flex-1", className)} style={style}>{children}</div>;
};
export const Space = SpaceBase;

export function Row({ gutter = 0, children, className, align, ...props }: React.HTMLAttributes<HTMLDivElement> & { gutter?: number | [number, number]; align?: string }) {
  const colGap = Array.isArray(gutter) ? gutter[0] : gutter;
  const rowGap = Array.isArray(gutter) ? gutter[1] : gutter;
  return <div {...props} className={cn("grid grid-cols-24", className)} style={{ columnGap: colGap, rowGap, alignItems: align === "middle" ? "center" : undefined, ...props.style }}>{children}</div>;
}
export function Col({ span = 24, xs: _xs, sm: _sm, md: _md, lg: _lg, xl: _xl, xxl: _xxl, children, className, style, ...props }: React.HTMLAttributes<HTMLDivElement> & { span?: number; xs?: number; sm?: number; md?: number; lg?: number; xl?: number; xxl?: number; [key: string]: unknown }) {
  return <div {...props} className={cn("legacy-col min-w-0", className)} style={{ "--legacy-span": span, ...style } as CSSProperties}>{children}</div>;
}

export function Card({ title, extra, children, className, style, styles, loading, variant: _variant, size: _size }: {
  title?: ReactNode; extra?: ReactNode; children: ReactNode; className?: string; style?: CSSProperties;
  styles?: { body?: CSSProperties }; variant?: string; loading?: boolean; size?: string; [key: string]: unknown;
}) {
  return (
    <section className={cn("legacy-card flex min-h-0 flex-col rounded-[14px] border border-line bg-surface shadow-panel", className)} style={style}>
      {(title || extra) && <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
        <div className="min-w-0 text-[13.5px] font-semibold text-ink">{title}</div>{extra && <div className="flex min-w-0 flex-wrap items-center gap-2">{extra}</div>}
      </header>}
      <div className="legacy-card-body min-h-0 flex-1 p-4" style={styles?.body}>{loading ? <Spinner /> : children}</div>
    </section>
  );
}

export function Alert({ type = "info", message, description, action, title, showIcon: _showIcon, style, className, closable: _closable, onClose: _onClose }: {
  type?: "info" | "success" | "warning" | "error"; message?: ReactNode; title?: ReactNode;
  description?: ReactNode; action?: ReactNode; showIcon?: boolean; style?: CSSProperties; className?: string;
  closable?: boolean; onClose?: () => void; icon?: ReactNode; [key: string]: unknown;
}) {
  return <div style={style}><Hint tone={type === "error" ? "danger" : type === "warning" ? "warn" : "neutral"} className={className}>
    <div className="flex items-start justify-between gap-3"><div className="min-w-0"><div className="font-medium">{message ?? title}</div>
      {description && <div className="mt-1 leading-5">{description}</div>}</div>{action}</div>
  </Hint></div>;
}

export function Empty({ description, children }: { image?: unknown; description?: ReactNode; children?: ReactNode; style?: CSSProperties; [key: string]: unknown }) {
  return <EmptyState title={textOf(description ?? "暂无数据")} action={children} />;
}
Empty.PRESENTED_IMAGE_SIMPLE = "simple";

export function Descriptions({ children, items, column = 1, bordered: _bordered, size: _size, className }: {
  children?: ReactNode;
  items?: Array<{ key?: string; label: ReactNode; children: ReactNode; span?: number }>;
  column?: number; bordered?: boolean; size?: string; className?: string;
  labelStyle?: CSSProperties; contentStyle?: CSSProperties; [key: string]: unknown;
}) {
  return <dl className={cn("grid gap-x-4 rounded-lg border border-line p-2", className)}
    style={{ gridTemplateColumns: `repeat(${Math.max(1, column)}, minmax(0, 1fr))` }}>
    {items?.map((item, index) => <Descriptions.Item key={item.key ?? index} label={item.label} span={item.span}>{item.children}</Descriptions.Item>)}
    {children}
  </dl>;
}
Descriptions.Item = function DescriptionItem({ label, children, className, span = 1 }: {
  label: ReactNode; children: ReactNode; className?: string; span?: number;
}) {
  return <div className={cn("grid min-w-0 grid-cols-[110px_minmax(0,1fr)] gap-2 border-b border-line/70 px-2 py-2 text-[12.5px] last:border-0", className)}
    style={{ gridColumn: `span ${span} / span ${span}` }}>
    <dt className="text-muted">{label}</dt><dd className="min-w-0 break-words text-ink-soft">{children}</dd></div>;
};

export function Tabs({ items, activeKey, onChange, size: _size }: {
  items: Array<{ key: string; label: ReactNode; children?: ReactNode; forceRender?: boolean }>;
  activeKey?: string; onChange?: (key: any) => void; size?: string; [key: string]: unknown;
}) {
  const [internal, setInternal] = useState(activeKey ?? items[0]?.key);
  const active = activeKey ?? internal;
  return <div>
    <div role="tablist" className="mb-3 flex gap-1 overflow-x-auto border-b border-line">{items.map((item) => (
      <button key={item.key} type="button" role="tab" aria-selected={active === item.key}
        onClick={() => { setInternal(item.key); onChange?.(item.key); }}
        className={cn("whitespace-nowrap px-3 py-2 text-[12.5px]", active === item.key ? "border-b-2 border-accent font-medium text-accent-strong" : "text-muted")}>{item.label}</button>
    ))}</div>
    {items.map((item) => <div key={item.key} hidden={active !== item.key}>{item.children ?? null}</div>)}
  </div>;
}

export function Collapse({ items, ghost: _ghost, size: _size, style }: {
  items: Array<{ key: string; label: ReactNode; children: ReactNode }>; ghost?: boolean; size?: string; style?: CSSProperties;
  [key: string]: unknown;
}) {
  return <div className="rounded-lg border border-line" style={style}>{items.map((item) => (
    <details key={item.key} className="border-b border-line last:border-0"><summary className="cursor-pointer px-3 py-2 text-[12.5px] font-medium text-ink-soft">{item.label}</summary>
      <div className="px-3 pb-3">{item.children}</div></details>
  ))}</div>;
}

export function Divider({ children, className, style, titlePlacement: _titlePlacement, plain: _plain }: {
  children?: ReactNode; className?: string; style?: CSSProperties; titlePlacement?: string; plain?: boolean;
}) {
  if (!children) return <div className={cn("h-px w-full bg-line", className)} style={style} />;
  return <div className={cn("my-3 flex items-center gap-3 text-[12px] font-medium text-ink-soft", className)} style={style}>
    <span className="h-px flex-1 bg-line" />{children}<span className="h-px flex-1 bg-line" /></div>;
}

export const Modal = function Modal({
  open, title, onCancel, onOk, okText = "确定", cancelText = "取消", confirmLoading, width,
  children, maskClosable = true, okButtonProps, afterOpenChange, className: _className, footer, ...props
}: {
  open: boolean; title: ReactNode; onCancel?: () => void; onOk?: () => void | Promise<void>;
  okText?: string; cancelText?: string; confirmLoading?: boolean; width?: number | string;
  children: ReactNode; maskClosable?: boolean; closable?: boolean; destroyOnHidden?: boolean;
  footer?: ReactNode;
  afterClose?: () => void; afterOpenChange?: (open: boolean) => void; className?: string;
  okButtonProps?: Record<string, unknown>; cancelButtonProps?: Record<string, unknown>;
  styles?: Record<string, CSSProperties>; style?: CSSProperties; centered?: boolean; [key: string]: unknown;
}) {
  useEffect(() => { afterOpenChange?.(open); if (!open) props.afterClose?.(); /* 仅在开合时通知 */ // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const wide = typeof width === "number" && width >= 900 ? "max-w-[960px]" : typeof width === "number" && width >= 700 ? "max-w-[760px]" : "max-w-[600px]";
  return <KitModal open={open} title={title} onClose={() => onCancel?.()} dismissable={maskClosable && !confirmLoading}
    width={typeof width === "string" ? width : `w-[94vw] ${wide}`}
    footer={footer === undefined ? <><KitButton size="sm" onClick={() => onCancel?.()} disabled={confirmLoading}>{cancelText}</KitButton>
      <KitButton size="sm" variant={okButtonProps?.danger ? "danger" : "primary"} loading={confirmLoading} disabled={Boolean(okButtonProps?.disabled)} onClick={() => void onOk?.()}>{okText}</KitButton></> : footer}>
    {children}
  </KitModal>;
};

export const Drawer = function Drawer({ open, title, onClose, width = 560, children, extra, destroyOnClose: _destroyOnClose }: {
  open: boolean; title: ReactNode; onClose?: () => void; width?: number | string; children: ReactNode;
  extra?: ReactNode; destroyOnClose?: boolean; [key: string]: unknown;
}) {
  const cssWidth = typeof width === "number" ? `w-full max-w-[${Math.min(width, 860)}px]` : width;
  return <KitDrawer open={open} title={title} onClose={() => onClose?.()} width={cssWidth}>
    {extra && <div className="mb-3 flex justify-end">{extra}</div>}{children}
  </KitDrawer>;
};

/** 固定定位菜单，避免被高密度表格的 overflow 容器裁切。 */
export function Dropdown({ menu, children, trigger: _trigger = ["click"], placement: _placement }: {
  menu: { items: Array<{ key?: string; label?: ReactNode; icon?: ReactNode; danger?: boolean; disabled?: boolean; type?: string; onClick?: () => void }>; onClick?: (info: { key: string }) => void };
  children: ReactElement; trigger?: string[]; placement?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [open]);
  const child = cloneElement(children as ReactElement<Record<string, unknown>>, {
    onClick: (event: React.MouseEvent) => {
      event.stopPropagation();
      const rect = ref.current?.getBoundingClientRect();
      if (rect) setPos({ x: Math.max(8, rect.right - 190), y: rect.bottom + 4 });
      setOpen((value) => !value);
      (children.props as any).onClick?.(event);
    },
  });
  return <>
    <span ref={ref} className="inline-flex">{child}</span>
    {open && createPortal(<div className="fixed z-[75] w-[190px] overflow-hidden rounded-lg border border-line bg-surface py-1 shadow-float" style={{ left: pos.x, top: pos.y }} onClick={(event) => event.stopPropagation()}>
      {menu.items.map((item, index) => item.type === "divider" ? <div key={`divider-${index}`} className="my-1 h-px bg-line" /> : (
        <button key={item.key} type="button" disabled={item.disabled}
          className={cn("flex w-full items-center gap-2 px-3 py-2 text-left text-[12.5px] hover:bg-sunken disabled:opacity-45", item.danger ? "text-danger" : "text-ink-soft")}
          onClick={() => {
            setOpen(false);
            item.onClick?.();
            if (item.key) menu.onClick?.({ key: item.key });
          }}>{item.icon ? <span className="inline-flex shrink-0 items-center">{item.icon}</span> : null}{item.label}</button>
      ))}
    </div>, overlayPortalTarget())}
  </>;
}

export function Popover({ content, title, children, trigger: _trigger = "hover", styles: _styles, mouseEnterDelay: _mouseEnterDelay }: {
  content: ReactNode; title?: ReactNode; children: ReactNode; trigger?: string | string[];
  styles?: unknown; mouseEnterDelay?: number; placement?: string; [key: string]: unknown;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  return <span ref={ref} className="inline-flex"
    onMouseEnter={() => { const r = ref.current?.getBoundingClientRect(); if (r) setPos({ x: r.left, y: r.bottom + 4 }); setOpen(true); }}
    onMouseLeave={() => setOpen(false)}>
    {children}
    {open && createPortal(<div className="fixed z-[75] max-w-[340px] rounded-lg border border-line bg-surface p-3 text-[12px] shadow-float" style={{ left: pos.x, top: pos.y }}>
      {title && <div className="mb-1 font-medium text-ink">{title}</div>}{content}
    </div>, overlayPortalTarget())}
  </span>;
}

export function ColorPicker({ value, onChangeComplete, onClear, showText: _showText, size: _size, allowClear }: {
  value?: string; onChangeComplete?: (color: { cleared: boolean; toHexString: () => string }) => void;
  onClear?: () => void; showText?: boolean; size?: string; allowClear?: boolean;
}) {
  return <span className="inline-flex items-center gap-1">
    <input type="color" aria-label="选择颜色" value={value ?? "#000000"} className="h-7 w-9 cursor-pointer rounded border border-line bg-surface"
      onChange={(event) => onChangeComplete?.({ cleared: false, toHexString: () => event.target.value })} />
    {allowClear && value && <KitButton size="xs" variant="ghost" onClick={onClear}>清空</KitButton>}
  </span>;
}

export function AutoComplete({ value, onChange, options = [], placeholder, disabled, className, style, maxLength, allowClear: _allowClear, filterOption: _filterOption, onSelect, notFoundContent: _notFoundContent, ...props }: {
  value?: string; onChange?: (value: string) => void; onSelect?: (value: string) => void;
  options?: Array<{ value: string; label?: ReactNode }>; placeholder?: string; disabled?: boolean;
  className?: string; style?: CSSProperties; maxLength?: number; allowClear?: boolean;
  filterOption?: boolean | ((input: string, option?: any) => boolean); [key: string]: unknown;
}) {
  const id = useId();
  return <>
    <KitInput {...props as any} list={id} value={value ?? ""} disabled={disabled} placeholder={placeholder} maxLength={maxLength} style={style} className={className}
      onChange={(event) => { const next = event.target.value; onChange?.(next); if (options.some((option) => option.value === next)) onSelect?.(next); }} />
    <datalist id={id}>{options.map((option) => <option key={option.value} value={option.value}>{textOf(option.label)}</option>)}</datalist>
  </>;
}

type TreeNode = { value: string; title: ReactNode; disabled?: boolean; selectable?: boolean; children?: TreeNode[] };
export type TreeSelectProps = { treeData?: TreeNode[] };
export function TreeSelect({ treeData = [], value, onChange, allowClear: _allowClear, placeholder, disabled, style, className, showSearch: _showSearch, treeNodeFilterProp: _treeNodeFilterProp, treeDefaultExpandAll: _treeDefaultExpandAll, ...props }: {
  treeData?: TreeNode[]; value?: string; onChange?: (value?: string) => void; allowClear?: boolean;
  showSearch?: boolean; treeNodeFilterProp?: string; treeDefaultExpandAll?: boolean; style?: CSSProperties;
  className?: string; disabled?: boolean; placeholder?: string; [key: string]: unknown;
}) {
  const options = useMemo(() => {
    const result: Array<{ value: string; label: string; disabled?: boolean }> = [];
    const walk = (nodes: TreeNode[], depth: number) => nodes.forEach((node) => {
      result.push({ value: node.value, label: `${"　".repeat(depth)}${textOf(node.title)}`, disabled: node.disabled || node.selectable === false });
      if (node.children) walk(node.children, depth + 1);
    });
    walk(treeData, 0);
    return result;
  }, [treeData]);
  return <KitSelect value={value ?? ""} disabled={disabled} style={style} className={className}
    onChange={(event) => onChange?.(event.target.value || undefined)} {...props as any}>
    <option value="">{placeholder ?? "请选择"}</option>
    {options.map((option) => <option key={option.value || "__empty"} value={option.value} disabled={option.disabled}>{option.label}</option>)}
  </KitSelect>;
}

export const Spin = function Spin({ spinning = true, children, size: _size }: { spinning?: boolean; children?: ReactNode; size?: string }) {
  if (children) return <div className="relative">{children}{spinning && <div className="absolute inset-0 grid place-items-center bg-surface/60"><Spinner /></div>}</div>;
  return <Spinner />;
};

/** 旧 theme.useToken 的只读 CSS 变量出口，避免暗色下写死颜色。 */
export const theme = {
  useToken: () => ({
    token: {
      colorText: "var(--color-ink)", colorTextSecondary: "var(--color-muted)",
      colorBorder: "var(--color-line-strong)", colorPrimary: "var(--color-accent)",
      colorPrimaryBg: "var(--color-accent-soft)", colorBgLayout: "var(--color-canvas)",
      colorBgContainer: "var(--color-surface)", colorError: "var(--color-danger)",
      colorWarning: "var(--color-warn)", colorWarningText: "var(--color-warn)",
      colorFillTertiary: "var(--color-sunken)",
    },
  }),
};

export const Grid = { useBreakpoint: () => ({ lg: window.matchMedia("(min-width: 1024px)").matches }) };

export type ThemeConfig = Record<string, unknown>;
export const Layout = ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>;
Layout.Sider = Layout;
Layout.Header = Layout;
Layout.Content = Layout;
export const Menu = (_props: Record<string, unknown>) => null;

/** 向导步骤条：所有步骤保持可切换，前进校验由业务 onChange 决定。 */
export function Steps({ items, current = 0, onChange, className }: {
  items: Array<{ title: ReactNode }>; current?: number; onChange?: (index: number) => void;
  type?: string; className?: string; [key: string]: unknown;
}) {
  return <ol className={cn("mb-5 flex flex-wrap gap-1 border-b border-line", className)}>
    {items.map((item, index) => <li key={index} className="min-w-0 flex-1">
      <button type="button" onClick={() => onChange?.(index)}
        aria-current={current === index ? "step" : undefined}
        className={cn("flex w-full items-center justify-center gap-2 border-b-2 px-2 py-2.5 text-[12.5px]",
          current === index ? "border-accent font-medium text-accent-strong" : index < current ? "border-accent/35 text-ink-soft" : "border-transparent text-muted")}>
        <span className={cn("grid size-5 shrink-0 place-items-center rounded-full text-[10.5px]",
          current === index ? "bg-accent text-on-accent" : "bg-sunken text-muted")}>{index + 1}</span>
        <span className="truncate">{item.title}</span>
      </button>
    </li>)}
  </ol>;
}

/** 行内删除确认；需要审核口令的业务删除应直接使用 useAuditConfirm。 */
export function Popconfirm({ title, description, onConfirm, onCancel, okText = "确定", cancelText = "取消",
  okButtonProps, children }: {
  title: ReactNode; description?: ReactNode; onConfirm?: () => void | Promise<void>; onCancel?: () => void;
  okText?: string; cancelText?: string; okButtonProps?: Record<string, unknown>; children: ReactNode;
  audit?: boolean; placement?: string; [key: string]: unknown;
}) {
  const { modal } = App.useApp();
  const child = Children.only(children) as ReactElement<Record<string, unknown>>;
  return cloneElement(child, {
    onClick: (event: React.MouseEvent) => {
      event.stopPropagation();
      modal.confirm({
        title, content: description, okText, cancelText, okButtonProps,
        onOk: async () => { await onConfirm?.(); }, onCancel,
      });
      (child.props as { onClick?: (event: React.MouseEvent) => void }).onClick?.(event);
    },
  });
}

/** 分组/分类树：保留展开、选择、拖放的领域行为。 */
export interface LegacyTreeNode {
  key: string;
  title: ReactNode;
  children?: LegacyTreeNode[];
  selectable?: boolean;
  disabled?: boolean;
}

function TreeRows({ nodes, depth, selectedKeys, onSelect, draggable, onDrop, expanded, toggle }: {
  nodes: LegacyTreeNode[]; depth: number; selectedKeys: string[];
  onSelect?: (keys: string[]) => void; draggable?: boolean;
  onDrop?: (info: { dragNode: { key: string }; node: { key: string }; dropPosition: number }) => void;
  expanded: Set<string>; toggle: (key: string) => void;
}) {
  return <>{nodes.map((node) => {
    const hasChildren = Boolean(node.children?.length);
    const open = expanded.has(node.key);
    return <div key={node.key}>
      <div
        className={cn("group flex min-h-9 items-center gap-1 rounded-lg px-1.5 py-1 hover:bg-sunken",
          selectedKeys.includes(node.key) && "bg-accent-soft")}
        style={{ paddingLeft: 6 + depth * 18 }}
        draggable={draggable}
        onDragStart={(event) => { event.dataTransfer.setData("application/x-legacy-tree-key", node.key); event.stopPropagation(); }}
        onDragOver={(event) => { if (draggable) event.preventDefault(); }}
        onDrop={(event) => {
          if (!draggable) return;
          event.preventDefault(); event.stopPropagation();
          const dragKey = event.dataTransfer.getData("application/x-legacy-tree-key");
          if (dragKey) onDrop?.({ dragNode: { key: dragKey }, node: { key: node.key }, dropPosition: 0 });
        }}
      >
        {hasChildren ? <button type="button" aria-label={open ? "收起子树" : "展开子树"}
          className="size-5 shrink-0 text-muted" onClick={() => toggle(node.key)}>{open ? "▾" : "▸"}</button> : <span className="size-5 shrink-0" />}
        <button type="button" disabled={node.disabled}
          className="min-w-0 flex-1 text-left text-[12.5px] text-ink-soft disabled:cursor-not-allowed"
          onClick={() => node.selectable !== false && onSelect?.([node.key])}>
          {node.title}
        </button>
      </div>
      {hasChildren && open && <TreeRows nodes={node.children!} depth={depth + 1} {...{ selectedKeys, onSelect, draggable, onDrop, expanded, toggle }} />}
    </div>;
  })}</>;
}

export function defaultExpandedKeys(groupKeys: string[], expandAll = false): Set<string> {
  return new Set(expandAll ? groupKeys : []);
}

export function Tree({ treeData = [], selectedKeys = [], onSelect, draggable, onDrop, defaultExpandAll }: {
  treeData?: LegacyTreeNode[]; selectedKeys?: string[];
  onSelect?: (keys: string[]) => void; draggable?: boolean;
  allowDrop?: (info: { dropPosition: number }) => boolean;
  onDrop?: (info: { dragNode: { key: string }; node: { key: string }; dropPosition: number }) => void;
  defaultExpandAll?: boolean; blockNode?: boolean; showLine?: boolean;
}) {
  const allKeys = useMemo(() => {
    const keys: string[] = [];
    const walk = (nodes: LegacyTreeNode[]) => nodes.forEach((node) => { if (node.children?.length) { keys.push(node.key); walk(node.children); } });
    walk(treeData); return keys;
  }, [treeData]);
  const groupKeySignature = allKeys.join("\u0000");
  const [expanded, setExpanded] = useState<Set<string>>(() => defaultExpandedKeys(allKeys, defaultExpandAll));
  useEffect(() => {
    // 异步 treeData 从空到有时也要应用默认值：false=全部折叠，true=全部展开。
    setExpanded(defaultExpandedKeys(allKeys, defaultExpandAll));
    // 只在分组 key 集合变化时应用默认值，父级重建 treeData 不覆盖用户展开状态。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupKeySignature, defaultExpandAll]);
  const toggle = (key: string) => setExpanded((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  return <div className="min-w-0">
    {allKeys.length > 0 && <div className="mb-1 flex justify-end">
      <TreeExpandControls
        label="分组"
        dense
        allExpanded={allKeys.every((key) => expanded.has(key))}
        allCollapsed={allKeys.every((key) => !expanded.has(key))}
        onExpandAll={() => setExpanded(new Set(allKeys))}
        onCollapseAll={() => setExpanded(new Set())}
      />
    </div>}
    <TreeRows nodes={treeData} depth={0} selectedKeys={selectedKeys}
      onSelect={onSelect} draggable={draggable} onDrop={onDrop} expanded={expanded} toggle={toggle} />
  </div>;
}

export function Statistic({ title, value, prefix, suffix, valueStyle }: {
  title: ReactNode; value: ReactNode; prefix?: ReactNode; suffix?: ReactNode; valueStyle?: CSSProperties;
  styles?: { content?: CSSProperties }; [key: string]: unknown;
}) {
  return <div className="min-w-0">
    <div className="flex items-center gap-1.5 text-[12px] text-muted">{prefix}{title}</div>
    <div className="mt-1.5 text-[26px] font-semibold leading-tight text-ink" style={valueStyle}>{value}{suffix}</div>
  </div>;
}

export function Segmented<T extends string | number>({ value, onChange, options, className, size: _size }: {
  value?: T; onChange?: (value: T) => void; size?: string; block?: boolean;
  options?: Array<{ value: T; label: ReactNode; disabled?: boolean }>; className?: string; [key: string]: unknown;
}) {
  return <div className={cn("inline-flex flex-wrap rounded-lg border border-line bg-sunken p-0.5", className)}>
    {options?.map((option) => <button key={String(option.value)} type="button" disabled={option.disabled}
      onClick={() => onChange?.(option.value)}
      className={cn("rounded-md px-3 py-1.5 text-[12px]", value === option.value ? "bg-surface font-medium text-accent shadow-sm" : "text-muted hover:text-ink")}>
      {option.label}
    </button>)}
  </div>;
}

/** 试跑样本等轻量只读表；主列表统一使用 SpecTable。 */
export function Table<T extends object>({ columns = [], dataSource = [], rowKey, size: _size, pagination: _pagination, scroll, style }: {
  columns?: ColumnsType<T>;
  dataSource?: T[]; rowKey?: string | ((record: T, index?: number) => string);
  size?: string; pagination?: unknown; scroll?: { x?: number | string; y?: number | string }; style?: CSSProperties;
}) {
  const keyOf = (record: T, index: number) => typeof rowKey === "function" ? rowKey(record, index) : String(rowKey ? (record as Record<string, unknown>)[rowKey] : index);
  return <div className="max-w-full overflow-auto rounded-lg border border-line" style={{ maxHeight: scroll?.y, ...style }}>
    <table className="w-full border-separate border-spacing-0 text-[12px]" style={{ minWidth: scroll?.x }}>
      <thead><tr>
        {columns.map((column, index) => <th key={String(column.key ?? column.dataIndex ?? index)}
          className="sticky top-0 z-20 whitespace-nowrap border-b border-line-strong bg-sunken px-2.5 py-2 text-left text-[11px] font-semibold text-ink-soft"
          style={{ width: column.width }}>{column.title}</th>)}
      </tr></thead>
      <tbody>{dataSource.map((record, rowIndex) => <tr key={keyOf(record, rowIndex)} className="hover:bg-row-hover">
        {columns.map((column, index) => {
          const dataKey = Array.isArray(column.dataIndex) ? column.dataIndex[0] : column.dataIndex;
          const value = dataKey != null ? (record as Record<string, unknown>)[String(dataKey)] : undefined;
          return <td key={String(column.key ?? column.dataIndex ?? index)}
            className="max-w-[320px] break-words border-b border-line/70 px-2.5 py-1.5 text-ink-soft">
            {column.render ? column.render(value, record, rowIndex) : String(value ?? "--")}
          </td>;
        })}
      </tr>)}</tbody>
    </table>
  </div>;
}

/* ------------------------------------------------------------------ 单选 */

const RadioContext = createContext<{ value?: unknown; onChange?: (value: unknown) => void } | null>(null);

/** 同时兼容 `Radio.Group` 的受控分组（context）与裸 `<Radio checked onChange>`（ieh 旧写法）。 */
function RadioBase({ value, checked, onChange, disabled, children }: {
  value?: unknown; checked?: boolean; disabled?: boolean; children?: ReactNode;
  onChange?: (event: { target: { value?: unknown; checked?: boolean } }) => void;
}) {
  const group = useContext(RadioContext);
  const active = group ? group.value === value : Boolean(checked);
  return <label className={cn("inline-flex cursor-pointer items-start gap-2 text-[12.5px] text-ink-soft", disabled && "opacity-50")}>
    <input type="radio" className="mt-0.5" value={value === undefined ? undefined : String(value)}
      checked={active} disabled={disabled}
      onChange={() => {
        group?.onChange?.(value);
        onChange?.({ target: { value, checked: true } });
      }} />
    <span>{children}</span>
  </label>;
}

function RadioGroup({ value, onChange, options, children, disabled, style, className }: {
  value?: unknown; disabled?: boolean;
  onChange?: (event: { target: { value: unknown } }) => void;
  options?: Array<{ value: unknown; label: ReactNode; disabled?: boolean }>;
  children?: ReactNode; style?: CSSProperties; className?: string; [key: string]: unknown;
}) {
  return <RadioContext.Provider value={{ value, onChange: (next: unknown) => onChange?.({ target: { value: next } }) }}>
    <div role="radiogroup" style={style} className={cn("flex flex-wrap items-center gap-3", className)}>
      {options?.map((option) => <RadioBase key={String(option.value)} value={option.value} disabled={disabled || option.disabled}>{option.label}</RadioBase>)}
      {children}
    </div>
  </RadioContext.Provider>;
}

export const Radio = Object.assign(RadioBase, { Button: RadioBase, Group: RadioGroup });

/** antd 的 Tree 节点类型名，遗留页面按旧名导入。 */
export type DataNode = LegacyTreeNode;
export type TreeNodeData = LegacyTreeNode;

/* ---------------------------------------------------------------- 上传 */

/** 只承接遗留页面的选择文件交互，实际上传由调用方的 beforeUpload 决定。 */
function UploadBase({ children, beforeUpload, accept, disabled, className }: {
  children?: ReactNode;
  beforeUpload?: (file: File) => boolean | Promise<boolean>;
  showUploadList?: boolean; maxCount?: number; accept?: string; disabled?: boolean; className?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const choose = (files: FileList | null) => {
    const file = files?.[0];
    if (file) void beforeUpload?.(file);
    if (inputRef.current) inputRef.current.value = "";
  };
  return <div className={className} onDragOver={(event) => { event.preventDefault(); }}
    onDrop={(event) => { event.preventDefault(); if (!disabled) choose(event.dataTransfer.files); }}>
    <button type="button" disabled={disabled} className="block w-full border-0 bg-transparent p-0 text-left disabled:cursor-not-allowed"
      onClick={() => inputRef.current?.click()}>{children}</button>
    <input ref={inputRef} type="file" className="hidden" accept={accept} disabled={disabled} onChange={(event) => choose(event.target.files)} />
  </div>;
}
export const Upload = Object.assign(UploadBase, {
  Dragger: UploadBase,
  LIST_IGNORE: "__LIST_IGNORE__",
});

export function Avatar({ children, size: _size, icon }: { children?: ReactNode; size?: number | string; icon?: ReactNode }) {
  return <span className="inline-flex size-7 items-center justify-center rounded-full bg-accent-soft text-accent-strong">{icon ?? children}</span>;
}

/* ------------------------------------------------------------------ 树 */

/** ieh 旧页面的折叠集合语义：分组默认收起。 */
export function defaultCollapsedKeys(groupKeys: string[], expandAll = false): Set<string> {
  return new Set(expandAll ? [] : groupKeys);
}

/** 旧页面共享的列描述类型。 */
export type { ColumnsType, ColumnType } from "../table-types";
