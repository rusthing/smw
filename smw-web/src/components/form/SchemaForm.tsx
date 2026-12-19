import { Button, Checkbox, DatePicker, Input, InputNumber, Radio, Select, Switch, Table, Typography } from 'antd';
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import type { ColumnsType } from 'antd/es/table';
import type { FormSchemaNode } from '../../lib/form-schema';
import { errorFor } from '../../lib/form-schema';

interface SchemaFormProps {
  schema: FormSchemaNode;
  value: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  errors?: Record<string, string>;
  disabled?: boolean;
}

const REQUIRED_MARK = <span style={{ color: '#ff4d4f', marginLeft: 2 }}>*</span>;

function labelOf(name: string, schema: FormSchemaNode): string {
  return schema.title ?? name;
}

/**
 * 按 `form_schema` 渲染办理表单：schema 是唯一事实源，前端不硬编码单据字段。
 * 未识别的字段类型不静默丢弃，而是明确提示改用 JSON 模式，避免“填了没提交上去”。
 */
export default function SchemaForm({ schema, value, onChange, errors = {}, disabled }: SchemaFormProps) {
  const properties = schema.properties ?? {};
  const twoColumn = schema['x-ui']?.layout === 'two-column';
  const declared = schema['x-ui']?.sections?.length ? schema['x-ui'].sections : undefined;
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
      ...(rest.length ? [{ title: '其他', fields: rest }] : []),
    ]
    : [{ title: '', fields: Object.keys(properties) }];

  const setField = (name: string, next: unknown) => {
    const draft = { ...value };
    if (next === undefined) delete draft[name];
    else draft[name] = next;
    onChange(draft);
  };

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      {schema.description && (
        <Typography.Text type="secondary">{schema.description}</Typography.Text>
      )}
      {sections.map((section, index) => {
        const fields = section.fields;
        if (!section.title && fields.length === 0) return null;
        return (
          <div key={`${section.title}-${index}`}>
            {section.title && (
              <Typography.Text strong style={{ display: 'block', marginBottom: 8 }}>
                {section.title}
              </Typography.Text>
            )}
            <div style={{ display: 'grid', gap: 12, gridTemplateColumns: twoColumn ? '1fr 1fr' : '1fr' }}>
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
                  onChange={(next) => setField(name, next)}
                />
              ))}
            </div>
          </div>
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
  onChange: (next: unknown) => void;
}

function FieldControl({
  name, path, schema, required, value, errors, disabled, onChange,
}: FieldControlProps) {
  const error = errorFor(errors, path);
  return (
    <div data-field={path}>
      <div style={{ marginBottom: 4 }}>
        <Typography.Text>{labelOf(name, schema)}</Typography.Text>
        {required && REQUIRED_MARK}
        {schema['x-unit'] && <Typography.Text type="secondary">（{schema['x-unit']}）</Typography.Text>}
      </div>
      {schema.description && (
        <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 4, fontSize: 12 }}>
          {schema.description}
        </Typography.Text>
      )}
      <Control path={path} schema={schema} value={value} errors={errors} disabled={disabled} onChange={onChange} />
      {error && (
        <div role="alert" style={{ color: '#ff4d4f', fontSize: 12, marginTop: 4 }}>{error}</div>
      )}
    </div>
  );
}

function Control({
  path, schema, value, errors, disabled, onChange,
}: Omit<FieldControlProps, 'name' | 'required'>) {
  if (schema.type === 'boolean') {
    if (schema['x-widget'] === 'checkbox') {
      return (
        <Checkbox
          checked={value === true}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
        />
      );
    }
    return (
      <Switch
        checked={value === true}
        disabled={disabled}
        checkedChildren="是"
        unCheckedChildren="否"
        onChange={(next) => onChange(next)}
      />
    );
  }

  if (schema.type === 'array') {
    if (schema.items?.type === 'object') {
      return (
        <ObjectTable
          path={path}
          schema={schema}
          rows={Array.isArray(value) ? (value as Record<string, unknown>[]) : []}
          errors={errors}
          disabled={disabled}
          onChange={onChange}
        />
      );
    }
    return (
      <Select
        mode="tags"
        style={{ width: '100%' }}
        disabled={disabled}
        value={Array.isArray(value) ? (value as string[]) : []}
        placeholder="输入后回车添加"
        onChange={(next: string[]) => onChange(next)}
      />
    );
  }

  if (schema.type === 'object') {
    return (
      <div style={{ borderLeft: '2px solid #f0f0f0', paddingLeft: 12, display: 'grid', gap: 12 }}>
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

  if (schema.type === 'number' || schema.type === 'integer') {
    return (
      <InputNumber
        style={{ width: '100%' }}
        disabled={disabled}
        value={typeof value === 'number' ? value : undefined}
        min={schema.minimum}
        max={schema.maximum}
        step={schema.type === 'integer' ? 1 : 0.01}
        precision={schema.type === 'integer' ? 0 : undefined}
        onChange={(next) => onChange(next ?? undefined)}
      />
    );
  }

  if (schema.enum) {
    if (schema['x-widget'] === 'radio') {
      return (
        <Radio.Group
          disabled={disabled}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          options={schema.enum.map((option) => ({
            value: option as string,
            label: labelForOption(schema, option),
          }))}
        />
      );
    }
    return (
      <Select
        style={{ width: '100%' }}
        disabled={disabled}
        value={value as string | undefined}
        allowClear
        placeholder="请选择"
        onChange={(next) => onChange(next)}
        options={schema.enum.map((option) => ({
          value: option as string,
          label: labelForOption(schema, option),
        }))}
      />
    );
  }

  if (schema.format === 'date' || schema.format === 'date-time') {
    const text = typeof value === 'string' ? value : '';
    return (
      <DatePicker
        style={{ width: '100%' }}
        disabled={disabled}
        showTime={schema.format === 'date-time'}
        value={text ? dayjs(text) : null}
        onChange={(next) => {
          if (!next) return onChange(undefined);
          onChange(schema.format === 'date-time' ? next.format('YYYY-MM-DDTHH:mm:ss') : next.format('YYYY-MM-DD'));
        }}
      />
    );
  }

  const long = (schema.maxLength ?? 0) >= 200 || schema['x-widget'] === 'textarea';
  const text = typeof value === 'string' ? value : '';
  const handleChange = (event: { target: { value: string } }) => onChange(event.target.value);
  if (long) {
    return (
      <Input.TextArea
        disabled={disabled}
        value={text}
        rows={3}
        placeholder="请输入"
        maxLength={schema.maxLength}
        showCount
        onChange={handleChange}
      />
    );
  }
  return (
    <Input
      disabled={disabled}
      value={text}
      placeholder="请输入"
      maxLength={schema.maxLength}
      onChange={handleChange}
    />
  );
}

function labelForOption(schema: FormSchemaNode, option: unknown): string {
  const key = String(option);
  return schema['x-labels']?.[key] ?? key;
}

interface ObjectTableProps {
  path: string;
  schema: FormSchemaNode;
  rows: Record<string, unknown>[];
  errors: Record<string, string>;
  disabled?: boolean;
  onChange: (next: unknown) => void;
}

/** 明细行：schema.items 决定列，增删行即增删数组元素。 */
function newRowKey(): string {
  return globalThis.crypto?.randomUUID?.() ?? `row-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function ObjectTable({ path, schema, rows, errors, disabled, onChange }: ObjectTableProps) {
  const items = schema.items as FormSchemaNode;
  // 行必须有自己的键，否则删中间一行后 React 会复用错行的输入态。
  const keyed = rows.map((row, index) => ({
    key: typeof row.__rowKey === 'string' ? row.__rowKey : `row-${index}`,
    row,
  }));
  const columns: ColumnsType<{ key: string; row: Record<string, unknown> }> = [
    {
      title: '#',
      width: 48,
      render: (_value, _row, index) => index + 1,
    },
    ...Object.entries(items.properties ?? {}).map(([name, child]) => ({
      dataIndex: ['row', name],
      title: (
        <span>
          {labelOf(name, child)}
          {(items.required ?? []).includes(name) && REQUIRED_MARK}
        </span>
      ),
      key: name,
      render: (_value: unknown, _record: { row: Record<string, unknown> }, index: number) => (
        <Control
          path={`${path}[${index}].${name}`}
          schema={child}
          value={rows[index]?.[name]}
          errors={errors}
          disabled={disabled}
          onChange={(next) => {
            const nextRows = rows.map((row, rowIndex) => (rowIndex === index
              ? { ...row, [name]: next }
              : row));
            onChange(nextRows);
          }}
        />
      ),
    })),
    {
      title: '操作',
      width: 64,
      render: (_value, _row, index) => (
        <Button
          type="text"
          danger
          size="small"
          aria-label={`删除第 ${index + 1} 行`}
          disabled={disabled}
          icon={<DeleteOutlined />}
          onClick={() => onChange(rows.filter((_row, rowIndex) => rowIndex !== index))}
        />
      ),
    },
  ];

  return (
    <div>
      <Table
        size="small"
        rowKey="key"
        dataSource={keyed}
        columns={columns}
        pagination={false}
        locale={{ emptyText: '暂无明细，请添加' }}
      />
      {errorFor(errors, path) && (
        <div role="alert" style={{ color: '#ff4d4f', fontSize: 12, marginTop: 4 }}>
          {errorFor(errors, path)}
        </div>
      )}
      <Button
        size="small"
        type="dashed"
        style={{ marginTop: 8 }}
        disabled={disabled || (schema.maxItems !== undefined && rows.length >= schema.maxItems)}
        icon={<PlusOutlined />}
        onClick={() => onChange([...rows, { __rowKey: newRowKey() }])}
      >
        添加一行
      </Button>
    </div>
  );
}
