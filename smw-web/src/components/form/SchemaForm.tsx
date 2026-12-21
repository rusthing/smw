import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button, Checkbox, Field, Hint, Input, NumberInput, Select, Switch, Textarea } from "@/components/ui/primitives";
import { OptionButtons } from "@/components/ui/OptionButtons";
import type { FormSchemaNode } from "../../lib/form-schema";
import { errorFor } from "../../lib/form-schema";
import { attachmentUrl, uploadAttachment, type FileRef } from "../../api/file";

interface SchemaFormProps {
  schema: FormSchemaNode;
  value: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  errors?: Record<string, string>;
  disabled?: boolean;
  /** 附件上传/下载要带业务应用域：附件和单据一样归属 app_code。 */
  appCode?: string;
}

function labelOf(name: string, schema: FormSchemaNode): string {
  return schema.title ?? name;
}

/**
 * 按 `form_schema` 渲染办理表单：schema 是唯一事实源，前端不硬编码单据字段。
 * 未识别的字段类型不静默丢弃，而是明确提示改用 JSON 模式，避免“填了没提交上去”。
 */
export default function SchemaForm({ schema, value, onChange, errors = {}, disabled, appCode }: SchemaFormProps) {
  const properties = schema.properties ?? {};
  const twoColumn = schema["x-ui"]?.layout === "two-column";
  const declared = schema["x-ui"]?.sections?.length ? schema["x-ui"].sections : undefined;
  const covered = new Set((declared ?? []).flatMap((section) => section.fields ?? []));
  // 声明了分组也必须把漏掉的字段兜住：schema 里的字段一个都不能不渲染。
  const rest = Object.keys(properties).filter((name) => !covered.has(name));
  const sections = declared
    ? [
      ...declared
        .map((section) => ({
          title: section.title,
          fields: (section.fields ?? []).filter((name) => properties[name]),
        }))
        .filter((section) => section.fields.length > 0),
      ...(rest.length ? [{ title: "其他", fields: rest }] : []),
    ]
    : [{ title: "", fields: Object.keys(properties) }];

  const setField = (name: string, next: unknown) => {
    const draft = { ...value };
    if (next === undefined) delete draft[name];
    else draft[name] = next;
    onChange(draft);
  };

  return (
    <div className="flex flex-col gap-3">
      {schema.description ? <p className="text-[12px] leading-5 text-muted">{schema.description}</p> : null}
      {sections.map((section, index) => {
        const fields = section.fields;
        if (!section.title && fields.length === 0) return null;
        return (
          <section key={`${section.title}-${index}`} className="flex flex-col gap-2.5">
            {section.title ? <h3 className="text-[12.5px] font-medium text-ink">{section.title}</h3> : null}
            <div className={twoColumn ? "grid gap-3 sm:grid-cols-2" : "grid gap-3"}>
              {fields.map((name) => (
                <FieldControl
                  key={name}
                  name={name}
                  path={name}
                  schema={properties[name]}
                  required={(schema.required ?? []).includes(name)}
                  value={value[name]}
                  errors={errors}
                  disabled={disabled}
                  appCode={appCode}
                  onChange={(next) => setField(name, next)}
                />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

interface FieldControlProps {
  name: string;
  path: string;
  schema: FormSchemaNode;
  required?: boolean;
  value: unknown;
  errors: Record<string, string>;
  disabled?: boolean;
  appCode?: string;
  onChange: (next: unknown) => void;
}

function FieldControl({ name, path, schema, required, value, errors, disabled, appCode, onChange }: FieldControlProps) {
  const error = errorFor(errors, path);
  const unit = schema["x-unit"];
  return (
    <div data-field={path} className="min-w-0">
      <Field
        label={unit ? `${labelOf(name, schema)}（${unit}）` : labelOf(name, schema)}
        required={required}
        hint={schema.description}
        error={error}
      >
        <Control path={path} schema={schema} value={value} errors={errors} disabled={disabled} appCode={appCode} onChange={onChange} />
      </Field>
    </div>
  );
}

function Control({ path, schema, value, errors, disabled, appCode, onChange }: Omit<FieldControlProps, "name" | "required">) {
  // 附件字段：array + x-widget=upload，元素是上传接口返回的引用。
  if (schema["x-widget"] === "upload") {
    return <AttachmentField path={path} schema={schema} value={value} disabled={disabled} appCode={appCode} onChange={onChange} />;
  }

  if (schema.type === "boolean") {
    if (schema["x-widget"] === "checkbox") {
      return <Checkbox checked={value === true} disabled={disabled} onChange={(next) => onChange(next)} />;
    }
    return <Switch checked={value === true} disabled={disabled} onText="是" offText="否" onChange={(next) => onChange(next)} />;
  }

  if (schema.type === "array") {
    if (schema.items?.type === "object") {
      return (
        <ObjectRows
          path={path}
          schema={schema}
          rows={Array.isArray(value) ? (value as Record<string, unknown>[]) : []}
          errors={errors}
          disabled={disabled}
          onChange={onChange}
        />
      );
    }
    // 标量数组：一行一个值，避免再引入多选控件；空行自动忽略。
    const text = Array.isArray(value) ? (value as unknown[]).map((item) => String(item)).join("\n") : "";
    return (
      <Textarea
        rows={3}
        disabled={disabled}
        value={text}
        placeholder="一行一个值"
        onChange={(event) => {
          const items = event.target.value
            .split("\n")
            .map((item) => item.trim())
            .filter((item) => item !== "");
          onChange(items.length ? items : undefined);
        }}
      />
    );
  }

  if (schema.type === "object") {
    return (
      <div className="flex flex-col gap-3 border-l-2 border-line pl-3">
        {Object.entries(schema.properties ?? {}).map(([childName, child]) => (
          <FieldControl
            key={childName}
            name={childName}
            path={`${path}.${childName}`}
            schema={child}
            required={(schema.required ?? []).includes(childName)}
            value={(value as Record<string, unknown> | undefined)?.[childName]}
            errors={errors}
            disabled={disabled}
            appCode={appCode}
            onChange={(next) => {
              const draft = { ...((value as Record<string, unknown>) ?? {}) };
              if (next === undefined) delete draft[childName];
              else draft[childName] = next;
              onChange(draft);
            }}
          />
        ))}
      </div>
    );
  }

  if (schema.type === "number" || schema.type === "integer") {
    return (
      <NumberInput
        disabled={disabled}
        value={typeof value === "number" ? value : null}
        min={schema.minimum}
        max={schema.maximum}
        step={schema.type === "integer" ? 1 : 0.01}
        precision={schema.type === "integer" ? 0 : undefined}
        onChange={(next) => onChange(next ?? undefined)}
      />
    );
  }

  if (schema.enum) {
    if (schema["x-widget"] === "radio") {
      return (
        <OptionButtons
          value={value === undefined || value === null ? "" : String(value)}
          disabled={disabled}
          ariaLabel={`${labelOf(schema.title ?? "枚举", schema)}单选`}
          onChange={(next) => onChange(next)}
          options={schema.enum.map((option) => ({
            value: String(option),
            label: labelForOption(schema, option),
          }))}
        />
      );
    }
    return (
      <Select
        disabled={disabled}
        value={value === undefined || value === null ? "" : String(value)}
        onChange={(event) => onChange(event.target.value === "" ? undefined : event.target.value)}
      >
        <option value="">请选择</option>
        {schema.enum.map((option) => (
          <option key={String(option)} value={String(option)}>
            {labelForOption(schema, option)}
          </option>
        ))}
      </Select>
    );
  }

  if (schema.format === "date" || schema.format === "date-time") {
    const text = typeof value === "string" ? value : "";
    const local = schema.format === "date-time" ? text.slice(0, 16) : text.slice(0, 10);
    return (
      <Input
        type={schema.format === "date-time" ? "datetime-local" : "date"}
        disabled={disabled}
        value={local}
        onChange={(event) => {
          const next = event.target.value;
          if (!next) return onChange(undefined);
          onChange(schema.format === "date-time" ? `${next.length === 16 ? `${next}:00` : next}` : next.slice(0, 10));
        }}
      />
    );
  }

  const long = (schema.maxLength ?? 0) >= 200 || schema["x-widget"] === "textarea";
  const text = typeof value === "string" ? value : "";
  const handleChange = (event: { target: { value: string } }) => onChange(event.target.value);
  if (long) {
    return <Textarea disabled={disabled} value={text} rows={3} placeholder="请输入" maxLength={schema.maxLength} onChange={handleChange} />;
  }
  return <Input disabled={disabled} value={text} placeholder="请输入" maxLength={schema.maxLength} onChange={handleChange} />;
}

function labelForOption(schema: FormSchemaNode, option: unknown): string {
  const key = String(option);
  return schema["x-labels"]?.[key] ?? key;
}

interface ObjectRowsProps {
  path: string;
  schema: FormSchemaNode;
  rows: Record<string, unknown>[];
  errors: Record<string, string>;
  disabled?: boolean;
  onChange: (next: unknown) => void;
}

/** 明细行：schema.items 决定字段，增删行即增删数组元素。 */
function newRowKey(): string {
  return globalThis.crypto?.randomUUID?.() ?? `row-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function ObjectRows({ path, schema, rows, errors, disabled, onChange }: ObjectRowsProps) {
  const items = schema.items as FormSchemaNode;
  const atMax = schema.maxItems !== undefined && rows.length >= schema.maxItems;
  return (
    <div className="flex flex-col gap-2">
      {rows.length === 0 ? <Hint tone="neutral">暂无明细，请添加</Hint> : null}
      {rows.map((row, index) => (
        <div
          key={typeof row.__rowKey === "string" ? row.__rowKey : `row-${index}`}
          data-row={index}
          className="rounded-lg border border-line p-2.5"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-[11.5px] text-muted">第 {index + 1} 行</span>
            <Button
              variant="ghost"
              size="xs"
              aria-label={`删除第 ${index + 1} 行`}
              disabled={disabled}
              icon={<Trash2 className="size-3.5" />}
              onClick={() => onChange(rows.filter((_row, rowIndex) => rowIndex !== index))}
            />
          </div>
          <div className="grid gap-2.5 sm:grid-cols-2">
            {Object.entries(items.properties ?? {}).map(([name, child]) => (
              <FieldControl
                key={name}
                name={name}
                path={`${path}[${index}].${name}`}
                schema={child}
                required={(items.required ?? []).includes(name)}
                value={row[name]}
                errors={errors}
                disabled={disabled}
                onChange={(next) => {
                  const nextRows = rows.map((current, rowIndex) => (rowIndex === index ? { ...current, [name]: next } : current));
                  onChange(nextRows);
                }}
              />
            ))}
          </div>
        </div>
      ))}
      {errorFor(errors, path) ? <Hint tone="danger">{errorFor(errors, path)}</Hint> : null}
      <Button
        variant="secondary"
        size="sm"
        className="self-start"
        disabled={disabled || atMax}
        icon={<Plus className="size-3.5" />}
        onClick={() => onChange([...rows, { __rowKey: newRowKey() }])}
      >
        添加一行
      </Button>
    </div>
  );
}

interface AttachmentFieldProps {
  path: string;
  schema: FormSchemaNode;
  value: unknown;
  disabled?: boolean;
  appCode?: string;
  onChange: (next: unknown) => void;
}

/** 人可读的文件大小；附件只存引用，体积信息是为了让人判断「是不是传错了」。 */
function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 附件字段：选文件 → 上传到 oss-rs → 落引用。
 *
 * 不在这里做「本地暂存」：引用一拿到就已入库，提交单据只是把引用写进表单，
 * 中途放弃会由 oss 侧的孤儿清理收走，不会留下悬空单据字段。
 */
function AttachmentField({ path, schema, value, disabled, appCode, onChange }: AttachmentFieldProps) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const items = (Array.isArray(value) ? value : []).filter(
    (item): item is FileRef => !!item && typeof item === "object" && "ref_id" in (item as Record<string, unknown>),
  );
  const maxItems = schema.maxItems;
  const atMax = typeof maxItems === "number" && items.length >= maxItems;

  const pick = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    // 同一个文件连续选两次也要能触发 change，选完就把 input 清空。
    event.target.value = "";
    if (!files.length) return;
    if (!appCode) {
      setFailure("缺少应用域（app_code），无法上传附件");
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      const next = [...items];
      for (const file of files) {
        if (typeof maxItems === "number" && next.length >= maxItems) break;
        next.push(await uploadAttachment(file, appCode));
      }
      onChange(next);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      {items.length ? (
        <ul className="flex flex-col gap-1">
          {items.map((item, index) => (
            <li key={`${item.ref_id}-${index}`} className="flex items-center gap-2 text-[12px]">
              <a
                className="truncate text-accent underline underline-offset-2"
                href={attachmentUrl(item, appCode ?? "")}
                // 一律下载而不是新开标签预览：附件可能是别人上传的内容。
                download={item.name}
              >
                {item.name}
              </a>
              <span className="shrink-0 text-muted">{formatSize(item.size)}</span>
              <Button
                variant="ghost"
                size="sm"
                disabled={disabled || busy}
                icon={<Trash2 className="size-3.5" />}
                onClick={() => onChange(items.filter((_, at) => at !== index))}
              >
                移除
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[12px] text-muted">还没有上传附件</p>
      )}
      <label className="self-start">
        <input
          type="file"
          className="hidden"
          multiple={maxItems !== 1}
          disabled={disabled || busy || atMax}
          onChange={(event) => void pick(event)}
        />
        <Button
          variant="secondary"
          size="sm"
          loading={busy}
          disabled={disabled || busy || atMax}
          icon={<Plus className="size-3.5" />}
          onClick={(event) => {
            // 阻止冒泡到 label 造成二次触发。
            event.preventDefault();
            (event.currentTarget.parentElement?.querySelector("input[type=file]") as HTMLInputElement | null)?.click();
          }}
        >
          {busy ? "上传中…" : atMax ? `已达上限 ${maxItems} 个` : "选择文件"}
        </Button>
      </label>
      {failure ? <p className="text-[12px] text-danger" data-field={path}>{failure}</p> : null}
    </div>
  );
}
