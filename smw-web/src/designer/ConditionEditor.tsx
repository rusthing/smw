import { useEffect, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import {
  CONDITION_OP_OPTIONS, createsChild, formatConditionValue, isCondition, needsValue,
  parseConditionValue, patchCondition, type ConditionOp,
} from './conditionModel';

import { Button, Input, Select } from "@/components/ui/primitives";

export interface ConditionEditorProps {
  value: unknown;
  onChange: (value: unknown) => void;
}

/** 只修改当前条件节点；未知扩展键由 patchCondition 原样保留。 */
export default function ConditionEditor({ value, onChange }: ConditionEditorProps) {
  if (value === undefined) {
    return <Button variant="secondary" icon={<Plus className="size-3.5" aria-hidden />} onClick={() => onChange({ op: 'all', conditions: [] })}>添加守卫</Button>;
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
    <div className="flex w-full flex-row items-center gap-1.5">
      <Select value={op} onChange={(selectEvent) => update({ op: selectEvent.target.value })} className="w-[132px]">{(CONDITION_OP_OPTIONS.map((item) => ({ value: item.value, label: item.label }))).map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}</Select>
      {path !== 'root' && <Button variant="danger" icon={<Trash2 className="size-3.5" aria-hidden />} aria-label="删除条件" onClick={() => onChange(REMOVE_NODE)}/>}
    </div>
    {!createsChild(op) && <div className="flex flex-col gap-2" style={ { width: '100%', marginTop: 6 } }>
      <Input value={String((node as { path?: unknown })?.path ?? '')} placeholder="variables.order.amount" onChange={(event) => update({ path: event.target.value })}/>
      {needsValue(op) && <ConditionValueInput op={op} node={node} update={update} />}
    </div>}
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
      <Button variant="secondary" icon={<Plus className="size-3.5" aria-hidden />} onClick={() => update({ conditions: [...children, { op: 'eq', path: 'variables.', value: '' }] })}>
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
    {!isCondition(node) && <span className="text-warn smw-condition-unknown">
      原始条件缺少 op，可切换操作符后继续；未确认前请保留 JSON 备份。
    </span>}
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
  return <Input value={text} placeholder="字符串、数字、true、JSON 数组" onChange={(event) => setText(event.target.value)} onBlur={() => {
      const parsed = parseConditionValue(text, op);
      if (formatConditionValue((node as { value?: unknown })?.value) !== text
          || JSON.stringify(parsed) !== JSON.stringify((node as { value?: unknown })?.value)) {
        update({ value: parsed });
      }
    }} onPressEnter={(event) => event.currentTarget.blur()}/>;
}

export const REMOVE_NODE = Symbol('remove-condition-node');
