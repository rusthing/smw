import { useEffect, useState } from 'react';
import { Button, Input, Select, Space, Typography } from 'antd';
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import {
  CONDITION_OP_OPTIONS, createsChild, formatConditionValue, isCondition, needsValue,
  parseConditionValue, patchCondition, type ConditionOp,
} from './conditionModel';

export interface ConditionEditorProps {
  value: unknown;
  onChange: (value: unknown) => void;
}

/** 只修改当前条件节点；未知扩展键由 patchCondition 原样保留。 */
export default function ConditionEditor({ value, onChange }: ConditionEditorProps) {
  if (value === undefined) {
    return <Button size="small" icon={<PlusOutlined />}
      onClick={() => onChange({ op: 'all', conditions: [] })}>添加守卫</Button>;
  }
  return <ConditionNodeEditor node={value} path="root" onChange={onChange} />;
}

function ConditionNodeEditor({ node, path, onChange }: {
  node: unknown;
  path: string;
  onChange: (value: unknown) => void;
}) {
  const op = isCondition(node) ? node.op as ConditionOp : 'eq';
  const update = (patch: Record<string, unknown>) => onChange(patchCondition(node, patch));
  const children = op === 'all' || op === 'any'
    ? Array.isArray((node as { conditions?: unknown[] })?.conditions)
      ? (node as { conditions: unknown[] }).conditions : []
    : op === 'not' ? [(node as { condition?: unknown })?.condition] : [];

  return <div className="smw-condition-node" data-condition-path={path}>
    <Space.Compact size="small" style={{ width: '100%' }}>
      <Select
        size="small"
        value={op}
        style={{ width: 132 }}
        options={CONDITION_OP_OPTIONS.map((item) => ({ value: item.value, label: item.label }))}
        onChange={(next) => update({ op: next })}
      />
      {path !== 'root' && <Button size="small" danger icon={<DeleteOutlined />} aria-label="删除条件"
        onClick={() => onChange(REMOVE_NODE)} />}
    </Space.Compact>
    {!createsChild(op) && <Space direction="vertical" size={6} style={{ width: '100%', marginTop: 6 }}>
      <Input size="small" value={String((node as { path?: unknown })?.path ?? '')}
        addonBefore="路径" placeholder="variables.order.amount"
        onChange={(event) => update({ path: event.target.value })} />
      {needsValue(op) && <ConditionValueInput op={op} node={node} update={update} />}
    </Space>}
    {(op === 'all' || op === 'any') && <div className="smw-condition-children">
      {children.map((child, index) => <ConditionNodeEditor
        key={index}
        node={child}
        path={`${path}.conditions.${index}`}
        onChange={(next) => {
          const nextChildren = [...children];
          if (next === REMOVE_NODE) nextChildren.splice(index, 1);
          else nextChildren[index] = next;
          update({ conditions: nextChildren });
        }}
      />)}
      <Button size="small" type="dashed" icon={<PlusOutlined />}
        onClick={() => update({ conditions: [...children, { op: 'eq', path: 'variables.', value: '' }] })}>
        添加条件
      </Button>
    </div>}
    {op === 'not' && <div className="smw-condition-children">
      <ConditionNodeEditor
        node={children[0]}
        path={`${path}.condition`}
        onChange={(next) => update({
          condition: next === REMOVE_NODE ? { op: 'exists', path: 'variables.' } : next,
        })}
      />
    </div>}
    {!isCondition(node) && <Typography.Text type="warning" className="smw-condition-unknown">
      原始条件缺少 op，可切换操作符后继续；未确认前请保留 JSON 备份。
    </Typography.Text>}
  </div>;
}

function ConditionValueInput({ op, node, update }: {
  op: ConditionOp;
  node: unknown;
  update: (patch: Record<string, unknown>) => void;
}) {
  const external = formatConditionValue((node as { value?: unknown })?.value);
  const [text, setText] = useState(external);
  useEffect(() => setText(external), [external]);
  return <Input
    size="small"
    value={text}
    addonBefore="值"
    placeholder="字符串、数字、true、JSON 数组"
    onChange={(event) => setText(event.target.value)}
    onBlur={() => {
      const parsed = parseConditionValue(text, op);
      if (formatConditionValue((node as { value?: unknown })?.value) !== text
          || JSON.stringify(parsed) !== JSON.stringify((node as { value?: unknown })?.value)) {
        update({ value: parsed });
      }
    }}
    onPressEnter={(event) => event.currentTarget.blur()}
  />;
}

export const REMOVE_NODE = Symbol('remove-condition-node');
