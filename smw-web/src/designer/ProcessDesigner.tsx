import { useEffect, useImperativeHandle, useMemo, useRef, useState, forwardRef } from 'react';
import { Redo2, Trash2, Undo2, ZoomIn, ZoomOut } from 'lucide-react';
import type { ProcessDefinition, StateKind, StateNode, Transition } from './types';
import {
  addState, connect, containerAt, createState, removeSelection, stateCenter, stateSize, transitionPath,
  updateDefinitionResource, updateState, updateTransition, type Point, type Selection,
} from './designerModel';
import ConditionEditor from './ConditionEditor';
import { selectionForIssue } from './conditionModel';
import { graphBounds, minimapLayout, minimapPoint, organizeLayout } from './layoutModel';
import './designer.css';

import { Badge, Button, Input, NumberInput, Panel, Select, Switch, Textarea } from "@/components/ui/primitives";
import { SegmentTabs } from "@/components/ui/tabs";

export interface ProcessDesignerProps {
  value: ProcessDefinition;
  onChange: (definition: ProcessDefinition) => void;
  validationIssues?: { node_id?: string; path: string; message: string }[];
  height?: number;
  /** 历史版本只读：保留选择、缩放和问题定位，禁止任何定义变更。 */
  readOnly?: boolean;
  /** 运行实例当前活动状态；会区分活动叶子与复合/并行容器。 */
  activeStateIds?: readonly string[];
  /** 本次回放或最近一次执行的转移 ID。 */
  recentTransitionIds?: readonly string[];
  /** 当前等待的人工任务定义 ID 或计时器定义 ID；仅用于只读运行标记。 */
  waitingTaskIds?: readonly string[];
}

export interface ProcessDesignerHandle {
  selectIssue: (issue: { node_id?: string; path: string }) => boolean;
}

export interface ProcessDesignerRef extends ProcessDesignerHandle {}

const PALETTE: { kind: StateKind; label: string }[] = [
  { kind: 'simple', label: '普通状态' },
  { kind: 'compound', label: '复合状态' },
  { kind: 'parallel', label: '并行状态' },
  { kind: 'region', label: '并行区域' },
  { kind: 'choice', label: '选择节点' },
  { kind: 'history', label: '历史节点' },
  { kind: 'subprocess', label: '子流程' },
  { kind: 'final', label: '终止状态' },
];

interface DragState { id: string; offset: Point }
interface Connecting { source: string; cursor: Point }

const ProcessDesigner = forwardRef<ProcessDesignerHandle, ProcessDesignerProps>(function ProcessDesigner(
  {
    value, onChange, validationIssues = [], height = 620, readOnly = false,
    activeStateIds = [], recentTransitionIds = [], waitingTaskIds = [],
  }, ref,
) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const dragSnapshot = useRef<{ before: ProcessDefinition; startX: number; startY: number; moved: boolean } | undefined>(undefined);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState<Point>({ x: 20, y: 20 });
  const [selection, setSelection] = useState<Selection>();
  const [transitionTab, setTransitionTab] = useState<'guard' | 'json'>('guard');
  const [drag, setDrag] = useState<DragState>();
  const [connecting, setConnecting] = useState<Connecting>();
  const [canvasPan, setCanvasPan] = useState<{ startX: number; startY: number; originPan: Point }>();
  const [past, setPast] = useState<ProcessDefinition[]>([]);
  const [future, setFuture] = useState<ProcessDefinition[]>([]);
  const lastPropertyCommit = useRef<{ at: number; serialized: string }>({ at: 0, serialized: '' });

  const stateById = useMemo(() => new Map(value.states.map((state) => [state.id, state])), [value.states]);
  const selectedState = selection?.type === 'state' ? stateById.get(selection.id) : undefined;
  const selectedTransition = selection?.type === 'transition' ? value.transitions.find((item) => item.id === selection.id) : undefined;
  const issueNodes = useMemo(() => new Set(validationIssues.map((issue) => issue.node_id).filter(Boolean)), [validationIssues]);
  const activeStates = useMemo(() => new Set(activeStateIds), [activeStateIds]);
  const recentTransitions = useMemo(() => new Set(recentTransitionIds), [recentTransitionIds]);
  const waitingTasks = useMemo(() => new Set(waitingTaskIds), [waitingTaskIds]);
  const activeLeafStates = useMemo(() => {
    const result = new Set<string>();
    for (const id of activeStates) {
      const state = stateById.get(id);
      if (state && state.kind !== 'compound' && state.kind !== 'parallel' && state.kind !== 'region') {
        result.add(id);
      }
    }
    return result;
  }, [activeStates, stateById]);
  const waitingStateIds = useMemo(() => {
    const result = new Set<string>();
    for (const task of value.tasks ?? []) {
      if (waitingTasks.has(task.id)) result.add(task.state_id);
    }
    for (const timer of value.timers ?? []) {
      if ((waitingTasks.has(timer.id) || (timer.state_id && waitingTasks.has(timer.state_id))) && timer.state_id) {
        result.add(timer.state_id);
      }
    }
    return result;
  }, [value.tasks, value.timers, waitingTasks]);
  const bounds = useMemo(() => graphBounds(value), [value]);
  const mini = useMemo(() => bounds ? minimapLayout(bounds) : undefined, [bounds]);

  useEffect(() => {
    const element = canvasRef.current;
    if (!element) return;
    const update = () => setViewport({ width: element.clientWidth, height: element.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const centerState = (item: StateNode) => {
    const center = stateCenter(item);
    setPan({
      x: Math.max(20, viewport.width / 2 - center.x * scale),
      y: Math.max(20, viewport.height / 2 - center.y * scale),
    });
  };

  useImperativeHandle(ref, () => ({
    selectIssue(issue) {
      const next = selectionForIssue(issue, value);
      if (!next) return false;
      setSelection(next);
      const item = next.type === 'state'
        ? value.states.find((state) => state.id === next.id)
        : undefined;
      if (item) centerState(item);
      return true;
    },
  }), [scale, value, viewport]);

  const commit = (next: ProcessDefinition) => {
    if (readOnly || next === value) return;
    const now = Date.now();
    const serialized = JSON.stringify(next);
    // 同一输入控件的连续按键合并为一个撤销步骤；离散操作始终单独入栈。
    const typing = now - lastPropertyCommit.current.at < 700
      && lastPropertyCommit.current.serialized !== serialized
      && (document.activeElement?.tagName === 'INPUT' || document.activeElement?.tagName === 'TEXTAREA');
    setPast((items) => typing ? items : [...items.slice(-49), value]);
    setFuture([]);
    lastPropertyCommit.current = { at: now, serialized };
    onChange(next);
  };

  const pointFromEvent = (clientX: number, clientY: number): Point => {
    const rect = canvasRef.current?.getBoundingClientRect();
    return {
      x: (clientX - (rect?.left ?? 0) - pan.x) / scale,
      y: (clientY - (rect?.top ?? 0) - pan.y) / scale,
    };
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (readOnly || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) {
          const previous = future[0];
          if (previous) { setFuture((items) => items.slice(1)); setPast((items) => [...items, value]); onChange(previous); }
        } else {
          const previous = past[past.length - 1];
          if (previous) { setPast((items) => items.slice(0, -1)); setFuture((items) => [value, ...items]); onChange(previous); }
        }
      } else if ((event.key === 'Delete' || event.key === 'Backspace') && selection) {
        event.preventDefault();
        commit(removeSelection(value, selection));
        setSelection(undefined);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [future, past, readOnly, selection, value]);

  const startDrag = (event: React.PointerEvent, state: StateNode) => {
    if (readOnly) return;
    // 连接模式下保留 connecting，让随后的 click 完成连线；不能冒泡到画布清空它。
    if (connecting) { event.stopPropagation(); return; }
    if (event.button !== 0 || event.altKey) return;
    event.stopPropagation();
    setSelection({ type: 'state', id: state.id });
    const point = pointFromEvent(event.clientX, event.clientY);
    dragSnapshot.current = { before: value, startX: state.x ?? 0, startY: state.y ?? 0, moved: false };
    setDrag({ id: state.id, offset: { x: point.x - (state.x ?? 0), y: point.y - (state.y ?? 0) } });
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (event: React.PointerEvent) => {
    const point = pointFromEvent(event.clientX, event.clientY);
    if (drag) {
      const x = Math.round(point.x - drag.offset.x);
      const y = Math.round(point.y - drag.offset.y);
      if (x !== dragSnapshot.current?.startX || y !== dragSnapshot.current?.startY) {
        if (dragSnapshot.current) dragSnapshot.current.moved = true;
      }
      onChange(updateState(value, drag.id, { x, y }));
    } else if (canvasPan) {
      setPan({ x: canvasPan.originPan.x + event.clientX - canvasPan.startX, y: canvasPan.originPan.y + event.clientY - canvasPan.startY });
    } else if (connecting) {
      setConnecting({ ...connecting, cursor: point });
    }
  };

  const endDrag = () => {
    if (drag && dragSnapshot.current?.moved) {
      const moved = value.states.find((state) => state.id === drag.id);
      if (moved) {
        const parentId = containerAt(value, moved.id, stateCenter(moved));
        if (parentId !== moved.parent_id) onChange(updateState(value, moved.id, { parent_id: parentId }));
      }
      // 撤销必须回到本次拖动前；移动过程中的每一帧不单独占用历史。
      const before = dragSnapshot.current.before;
      setPast((items) => [...items.slice(-49), before]);
      setFuture([]);
    }
    dragSnapshot.current = undefined;
    setDrag(undefined);
    setCanvasPan(undefined);
  };

  const add = (kind: StateKind) => {
    if (readOnly) return;
    const state = createState(value, kind, { x: 120 + value.states.length * 18, y: 120 + value.states.length * 12 });
    commit(addState(value, state));
    setSelection({ type: 'state', id: state.id });
  };

  return (
    <div className={`smw-designer ${readOnly ? 'smw-designer-readonly' : ''}`} style={{ height }}>
      <div className="smw-designer-palette">
        <span className="font-medium text-ink">节点</span>
        {PALETTE.map((item) => <Button variant="secondary" size="sm" key={item.kind} disabled={readOnly} onClick={() => add(item.kind)}>{item.label}</Button>)}
        <span className="text-muted smw-designer-hint">选中节点后点击右侧“连线目标”，再点目标节点完成连接。</span>
      </div>
      <div className="smw-designer-main">
        <div className="smw-designer-toolbar">
          <div className="flex flex-row gap-2">
            <Button variant="secondary" size="sm" title="撤销 (Ctrl/Cmd+Z)" data-testid="designer-undo" icon={<Undo2 className="size-3.5" aria-hidden />} disabled={readOnly || !past.length} onClick={() => {
              const previous = past[past.length - 1];
              setPast((items) => items.slice(0, -1)); setFuture((items) => [value, ...items]); onChange(previous);
            }}/>
            <Button variant="secondary" size="sm" title="重做 (Ctrl/Cmd+Shift+Z)" data-testid="designer-redo" icon={<Redo2 className="size-3.5" aria-hidden />} disabled={readOnly || !future.length} onClick={() => {
              const next = future[0];
              setFuture((items) => items.slice(1)); setPast((items) => [...items, value]); onChange(next);
            }}/>
            <Button variant="secondary" size="sm" title="缩小" data-testid="designer-zoom-out" icon={<ZoomOut className="size-3.5" aria-hidden />} onClick={() => setScale((value) => Math.max(0.4, value - 0.1))}/>
            <Badge tone="neutral">{Math.round(scale * 100)}%</Badge>
            <Button variant="secondary" size="sm" title="放大" data-testid="designer-zoom-in" icon={<ZoomIn className="size-3.5" aria-hidden />} onClick={() => setScale((value) => Math.min(2, value + 0.1))}/>
            <Button variant="secondary" size="sm" title="适应画布" onClick={() => {
              const bounds = graphBounds(value);
              const rect = canvasRef.current?.getBoundingClientRect();
              if (!bounds || !rect) { setScale(1); setPan({ x: 20, y: 20 }); return; }
              const nextScale = Math.max(0.4, Math.min(1.2,
                (rect.width - 80) / bounds.width, (rect.height - 80) / bounds.height));
              setScale(Math.round(nextScale * 10) / 10);
              setPan({
                x: Math.max(20, (rect.width - bounds.width * nextScale) / 2 - bounds.minX * nextScale),
                y: Math.max(20, (rect.height - bounds.height * nextScale) / 2 - bounds.minY * nextScale),
              });
            }}>适应画布</Button>
            <Button variant="secondary" size="sm" title="一键整理" data-testid="designer-organize" onClick={() => {
              const organized = organizeLayout(value);
              commit(organized);
              setSelection(undefined);
              setPan({ x: 40, y: 40 });
              setScale(1);
            }} disabled={readOnly || value.states.length < 2}>一键整理</Button>
          </div>
          <Button variant="danger" size="sm" icon={<Trash2 className="size-3.5" aria-hidden />} disabled={readOnly || !selection} onClick={() => {
            commit(removeSelection(value, selection)); setSelection(undefined);
          }}>删除</Button>
        </div>
        <div
          ref={canvasRef}
          className="smw-designer-canvas"
          data-testid="designer-canvas"
          data-scale={scale}
          data-pan-x={pan.x}
          data-pan-y={pan.y}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerDown={(event) => {
            setSelection(undefined);
            setConnecting(undefined);
            if (event.button === 1 || event.button === 2 || event.altKey) {
              event.preventDefault();
              setCanvasPan({ startX: event.clientX, startY: event.clientY, originPan: pan });
            }
          }}
          onContextMenu={(event) => event.preventDefault()}
        >
          <div className="smw-designer-world" style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})` }}>
            <svg className="smw-designer-edges" width="4000" height="3000">
              <defs>
                <marker id="smw-arrow" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto"><path d="M0,0 L0,6 L7,3 z" fill="#8c9aab" /></marker>
                <marker id="smw-arrow-recent" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto"><path d="M0,0 L0,6 L7,3 z" fill="#fa8c16" /></marker>
              </defs>
              {value.transitions.map((transition) => {
                const source = stateById.get(transition.source);
                const target = stateById.get(transition.target);
                if (!source || !target) return null;
                const middle = stateCenter(source);
                const targetCenter = stateCenter(target);
                const isRecent = recentTransitions.has(transition.id);
                return <g
                  key={transition.id}
                  className={`${selection?.id === transition.id ? 'selected' : ''} ${isRecent ? 'recent' : ''}`}
                  onClick={(event) => { event.stopPropagation(); setSelection({ type: 'transition', id: transition.id }); }}
                >
                  <path className="smw-edge-hit" d={transitionPath(source, target)} />
                  <path className="smw-edge-line" d={transitionPath(source, target)} markerEnd={isRecent ? 'url(#smw-arrow-recent)' : 'url(#smw-arrow)'} />
                  <text x={(middle.x + targetCenter.x) / 2} y={(middle.y + targetCenter.y) / 2 - 8}>{transition.name || transition.trigger?.event || transition.trigger?.kind}</text>
                </g>;
              })}
              {connecting && (() => {
                const source = stateById.get(connecting.source);
                if (!source) return null;
                const start = stateCenter(source);
                return <path className="smw-edge-preview" d={`M ${start.x} ${start.y} L ${connecting.cursor.x} ${connecting.cursor.y}`} />;
              })()}
            </svg>
            {value.states.map((state) => {
              const width = state.width ?? (state.kind === 'compound' || state.kind === 'parallel' ? 280 : 150);
              const height = state.height ?? (state.kind === 'compound' || state.kind === 'parallel' ? 180 : 64);
              const hasIssue = issueNodes.has(state.id);
              const isActiveLeaf = activeLeafStates.has(state.id);
              const isActiveContainer = activeStates.has(state.id) && !isActiveLeaf;
              const isWaiting = waitingStateIds.has(state.id);
              return <div
                key={state.id}
                className={[
                  'smw-state', `smw-state-${state.kind}`,
                  selection?.type === 'state' && selection.id === state.id ? 'selected' : '',
                  hasIssue ? 'has-issue' : '',
                  isActiveLeaf ? 'active-leaf' : '',
                  isActiveContainer ? 'active-container' : '',
                  isWaiting ? 'waiting-resource' : '',
                ].filter(Boolean).join(' ')}
                style={{ left: state.x ?? 0, top: state.y ?? 0, width, height }}
                data-state-id={state.id}
                data-parent-id={state.parent_id ?? ''}
                data-x={state.x ?? 0}
                data-y={state.y ?? 0}
                data-kind={state.kind}
                onPointerDown={(event) => startDrag(event, state)}
                onDoubleClick={(event) => { event.stopPropagation(); centerState(state); }}
                onClick={(event) => {
                  event.stopPropagation();
                  if (!readOnly && connecting && connecting.source !== state.id) {
                    commit(connect(value, connecting.source, state.id));
                    setConnecting(undefined);
                  } else {
                    setSelection({ type: 'state', id: state.id });
                  }
                }}
              >
                <span>{state.name}</span>
                <small>{state.kind}{isActiveLeaf ? ' · 活动' : isActiveContainer ? ' · 活动容器' : ''}{isWaiting ? ' · 等待任务/计时' : ''}</small>
                <button
                  type="button"
                  className="smw-state-port"
                  data-testid={`connect-${state.id}`}
                  title={readOnly ? '历史版本只读' : '从此节点连线'}
                  disabled={readOnly}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => { event.stopPropagation(); setConnecting({ source: state.id, cursor: stateCenter(state) }); }}
                />
              </div>;
            })}
          </div>
          {mini && bounds && <svg
            className="smw-designer-minimap"
            data-testid="designer-minimap"
            width={176}
            height={104}
            viewBox="0 0 176 104"
            role="button"
            aria-label="小地图：点击定位画布"
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              const px = (event.clientX - rect.left) * (176 / rect.width);
              const py = (event.clientY - rect.top) * (104 / rect.height);
              const worldX = (px - mini.offsetX) / mini.scale;
              const worldY = (py - mini.offsetY) / mini.scale;
              setPan({ x: viewport.width / 2 - worldX * scale, y: viewport.height / 2 - worldY * scale });
            }}
          >
            {value.states.map((state) => {
              const { width, height } = stateSize(state);
              const topLeft = minimapPoint(mini, { x: state.x ?? 0, y: state.y ?? 0 });
              return <rect
                key={state.id}
                x={topLeft.x}
                y={topLeft.y}
                width={Math.max(2, width * mini.scale)}
                height={Math.max(2, height * mini.scale)}
                rx={state.kind === 'region' ? 1 : 2}
                className={`smw-minimap-state smw-minimap-${state.kind}`}
              />;
            })}
            <rect
              className="smw-minimap-viewport"
              x={mini.offsetX + (-pan.x / scale) * mini.scale}
              y={mini.offsetY + (-pan.y / scale) * mini.scale}
              width={Math.max(4, (viewport.width / scale) * mini.scale)}
              height={Math.max(4, (viewport.height / scale) * mini.scale)}
            />
          </svg>}
        </div>
      </div>
      <Panel title={<div className="flex flex-row items-center gap-2">属性{readOnly && <Badge tone="warn">只读版本</Badge>}</div>} className="smw-designer-props">
        <fieldset disabled={readOnly} className="smw-designer-readonly-fields">
        {selectedState && <StateResources
          definition={value}
          state={selectedState}
          onChange={commit}
          onStateChange={(patch) => commit(updateState(value, selectedState.id, patch))}
        />}
        {selectedState && <div className="flex flex-col gap-2" style={ { width: '100%' } }>
          <span className="font-medium text-ink">动作与补偿</span>
          <ActionCompensationProps definition={value} onChange={commit} />
        </div>}
        {selectedTransition && <TransitionProps transition={selectedTransition} onChange={(patch) => commit(updateTransition(value, selectedTransition.id, patch))} />}
        {selectedTransition && <div className="flex flex-col gap-2" style={ { width: '100%' } }>
          <SegmentTabs
            ariaLabel="转移属性视图"
            size="sm"
            value={transitionTab}
            onChange={(next) => setTransitionTab(next as 'guard' | 'json')}
            tabs={[
              { key: 'guard', label: '事件与守卫' },
              { key: 'json', label: '转移 JSON' },
            ]}
          />
          {transitionTab === 'guard' ? <div className="flex flex-col gap-2" style={ { width: '100%' } }>
            <span className="font-medium text-ink">守卫条件</span>
            <ConditionEditor
              value={selectedTransition.guard}
              onChange={(guard) => commit(updateTransition(value, selectedTransition.id, { guard }))}
            />
            <span className="text-muted smw-designer-hint">
              可组合 AND/OR/NOT；未知扩展字段会保留。高级编辑可直接修改转移 JSON。
            </span>
          </div> : <TransitionJsonEditor
            key={selectedTransition.id}
            transition={selectedTransition}
            onApply={(next) => commit(updateTransition(value, selectedTransition.id, next))}
          />}
        </div>}
        {!selectedState && !selectedTransition && <span className="text-muted">选择节点或连线查看属性。</span>}
        </fieldset>
      </Panel>
    </div>
  );
});

export default ProcessDesigner;

function StateProps({ state, onChange }: { state: StateNode; onChange: (patch: Partial<StateNode>) => void; onCommit: () => void }) {
  return <div className="flex flex-col gap-2" style={ { width: '100%' } }>
    <Input value={state.name} onChange={(event) => onChange({ name: event.target.value })}/>
    <Input value={state.id} disabled/>
    <Select value={state.kind} onChange={(selectEvent) => { const kind = selectEvent.target.value; return onChange({ kind: kind as StateKind }); }} style={ { width: '100%' } }>{(PALETTE.map((item) => ({ value: item.kind, label: item.label }))).map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}</Select>
    <Input value={state.parent_id} placeholder="父状态 ID（可选）" onChange={(event) => onChange({ parent_id: event.target.value || undefined })}/>
    <div className="smw-state-xy"><NumberInput value={state.x} onChange={(x) => onChange({ x: x ?? 0 })}/><NumberInput value={state.y} onChange={(y) => onChange({ y: y ?? 0 })}/></div>
  </div>;
}

function StateResources({ definition, state, onChange, onStateChange }: {
  definition: ProcessDefinition;
  state: StateNode;
  onChange: (next: ProcessDefinition) => void;
  onStateChange: (patch: Partial<StateNode>) => void;
}) {
  const [selectedTaskId, setSelectedTaskId] = useState<string>();
  const [selectedTimerId, setSelectedTimerId] = useState<string>();
  const tasks = (definition.tasks ?? []).filter((task) => task.state_id === state.id);
  const timers = (definition.timers ?? []).filter((timer) => timer.state_id === state.id);
  const task = tasks.find((item) => item.id === selectedTaskId) ?? tasks[0];
  const timer = timers.find((item) => item.id === selectedTimerId) ?? timers[0];
  return <div className="flex flex-col gap-2" style={ { width: '100%' } }>
    <StateProps state={state} onChange={onStateChange} onCommit={() => undefined} />
    <Input value={(state.entry_actions ?? []).join(',')} placeholder="逗号分隔 action id" onChange={(event) => onStateChange({ entry_actions: splitIds(event.target.value) })}/>
    <Input value={(state.exit_actions ?? []).join(',')} placeholder="逗号分隔 action id" onChange={(event) => onStateChange({ exit_actions: splitIds(event.target.value) })}/>
    {tasks.length > 0 && <>
      <span className="font-medium text-ink">人工任务</span>
      <Select value={task?.id} onChange={(selectEvent) => setSelectedTaskId(selectEvent.target.value)} style={ { width: '100%' } }>{(tasks.map((item) => ({ value: item.id, label: item.name || item.id }))).map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}</Select>
      {task && <TaskFields task={task} onChange={(patch) => {
        onChange(updateDefinitionResource(definition, 'tasks', task.id, patch));
      }} />}
      {task && <label className="smw-switch-row">
        <span>申请人环节</span>
        <Switch size="sm" checked={definition.initiator_task === task.id} onChange={(checked) => onChange({
            ...definition,
            initiator_task: checked ? task.id : undefined,
          })}/>
      </label>}
    </>}
    {timers.length > 0 && <>
      <span className="font-medium text-ink">计时器</span>
      <Select value={timer?.id} onChange={(selectEvent) => setSelectedTimerId(selectEvent.target.value)} style={ { width: '100%' } }>{(timers.map((item) => ({ value: item.id, label: item.id }))).map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}</Select>
      {timer && <TimerFields timer={timer} onChange={(patch) => {
        onChange(updateDefinitionResource(definition, 'timers', timer.id, patch));
      }} />}
    </>}
  </div>;
}

function splitIds(value: string): string[] {
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

function TaskFields({ task, onChange }: {
  task: import('./types').TaskDefinition;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  return <div className="flex flex-col gap-2" style={ { width: '100%' } }>
    <Input value={task.name} onChange={(e) => onChange({ name: e.target.value })}/>
    <Input value={task.complete_event ?? ''} onChange={(e) => onChange({ complete_event: e.target.value || undefined })}/>
    <Input value={task.reject_event ?? ''} onChange={(e) => onChange({ reject_event: e.target.value || undefined })}/>
    <NumberInput value={task.due_ms} onChange={(v) => onChange({ due_ms: v ?? undefined })}/>
    <NumberInput value={task.reminder_ms} onChange={(v) => onChange({ reminder_ms: v ?? undefined })}/>
    {([
      ['claim_required', '必须签收'], ['allow_reassign', '允许转办'],
      ['allow_delegate', '允许委派'], ['allow_add_sign', '允许加减签'],
    ] as const).map(([key, label]) => <label key={key} className="smw-switch-row">
      <span>{label}</span>
      <Switch size="sm" checked={!!task[key]} onChange={(checked) => onChange({ [key]: checked })}/>
    </label>)}
  </div>;
}

function TimerFields({ timer, onChange }: {
  timer: import('./types').TimerDefinition;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  return <div className="flex flex-col gap-2" style={ { width: '100%' } }>
    <Select value={timer.kind} onChange={(selectEvent) => { const kind = selectEvent.target.value; return onChange({ kind }); }} style={ { width: '100%' } }>{([
      { value: 'state_timeout', label: '状态超时' }, { value: 'task_due', label: '任务到期' },
      { value: 'delay_event', label: '延迟事件' }, { value: 'absolute', label: '绝对时间' },
    ]).map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}</Select>
    <NumberInput value={timer.delay_ms} onChange={(v) => onChange({ delay_ms: v ?? undefined })}/>
    <Input value={timer.event ?? ''} onChange={(e) => onChange({ event: e.target.value || undefined })}/>
    <NumberInput value={timer.max_attempts} onChange={(v) => onChange({ max_attempts: v ?? undefined })}/>
  </div>;
}

function ActionCompensationProps({ definition, onChange }: {
  definition: ProcessDefinition;
  onChange: (next: ProcessDefinition) => void;
}) {
  const [actionId, setActionId] = useState<string>();
  const actions = definition.actions ?? [];
  const action = actions.find((item) => item.id === actionId) ?? actions[0];
  const patchAction = (patch: Record<string, unknown>) => {
    if (!action) return;
    onChange(updateDefinitionResource(definition, 'actions', action.id, patch));
  };
  return <div className="flex flex-col gap-2" style={ { width: '100%' } }>
    {actions.length === 0 && <span className="text-muted">当前定义没有动作；可在完整 JSON 中添加 actions。</span>}
    {actions.length > 0 && <>
      <Select value={action?.id} onChange={(selectEvent) => setActionId(selectEvent.target.value)} style={ { width: '100%' } }>{(actions.map((item) => ({ value: item.id, label: item.name || item.id }))).map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}</Select>
      {action && <>
        <Input value={action.name} onChange={(e) => patchAction({ name: e.target.value })}/>
        <Input value={action.handler_code ?? ''} onChange={(e) => patchAction({ handler_code: e.target.value || undefined })}/>
        <Input value={action.endpoint_id ?? ''} onChange={(e) => patchAction({ endpoint_id: e.target.value || undefined })}/>
        <Input value={action.path ?? ''} onChange={(e) => patchAction({ path: e.target.value || undefined })}/>
        <Input value={action.event_subject ?? ''} onChange={(e) => patchAction({ event_subject: e.target.value || undefined })}/>
        <NumberInput value={action.timeout_ms} onChange={(v) => patchAction({ timeout_ms: v ?? 10000 })}/>
        <Select value={action.failure_policy ?? 'retry'} onChange={(selectEvent) => { const failure_policy = selectEvent.target.value; return patchAction({ failure_policy }); }} style={ { width: '100%' } }>{([
          { value: 'retry', label: '重试' }, { value: 'fail_state', label: '转失败状态' },
          { value: 'suspend', label: '挂起人工处理' }, { value: 'compensate', label: '触发补偿' },
          { value: 'ignore', label: '忽略错误' },
        ]).map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}</Select>
        <label className="smw-switch-row"><span>等待结果</span><Switch size="sm" checked={!!action.wait_for_result} onChange={(wait_for_result) => patchAction({ wait_for_result })}/></label>
        <Input value={action.result_event ?? ''} onChange={(e) => patchAction({ result_event: e.target.value || undefined })}/>
        <Input value={action.failure_event ?? ''} onChange={(e) => patchAction({ failure_event: e.target.value || undefined })}/>
      </>}
    </>}
    {(definition.compensations ?? []).map((compensation) => <div key={compensation.id} className="smw-condition-node">
      <span className="font-medium text-ink">{compensation.id}</span>
      <Input value={compensation.action_id} onChange={(e) => onChange(updateDefinitionResource<import('./types').CompensationDefinition>(definition, 'compensations', compensation.id, { action_id: e.target.value }))} style={ { marginTop: 6 } }/>
      <Input value={compensation.compensation_action_id} onChange={(e) => onChange(updateDefinitionResource<import('./types').CompensationDefinition>(definition, 'compensations', compensation.id, { compensation_action_id: e.target.value }))} style={ { marginTop: 6 } }/>
      <Input value={compensation.scope ?? ''} onChange={(e) => onChange(updateDefinitionResource<import('./types').CompensationDefinition>(definition, 'compensations', compensation.id, { scope: e.target.value || undefined }))} style={ { marginTop: 6 } }/>
    </div>)}
  </div>;
}

function TransitionJsonEditor({ transition, onApply }: {
  transition: Transition;
  onApply: (next: Transition) => void;
}) {
  const formatted = JSON.stringify(transition, null, 2);
  const [text, setText] = useState(formatted);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => { setText(formatted); setInvalid(false); }, [formatted]);
  return <div className="flex flex-col gap-2" style={ { width: '100%' } }>
    <Textarea rows={16} value={text} onChange={(event) => {
        const nextText = event.target.value;
        setText(nextText);
        try {
          const parsed = JSON.parse(nextText) as Transition;
          if (parsed.id !== transition.id || !parsed.source || !parsed.target) {
            setInvalid(true);
            return;
          }
          setInvalid(false);
          onApply(parsed);
        } catch {
          setInvalid(true);
        }
      }}/>
    {invalid && <span className="text-danger smw-designer-hint">
      JSON 尚未应用：请保持合法，并保留原转移 id/source/target。
    </span>}
  </div>;
}

function TransitionProps({ transition, onChange }: { transition: Transition; onChange: (patch: Partial<Transition>) => void }) {
  return <div className="flex flex-col gap-2" style={ { width: '100%' } }>
    <Input value={transition.name} placeholder="转移名称" onChange={(event) => onChange({ name: event.target.value })}/>
    <Input value={transition.trigger?.event} placeholder="事件名" onChange={(event) => onChange({ trigger: { ...transition.trigger, kind: 'event', event: event.target.value } })}/>
    <NumberInput value={transition.priority} onChange={(priority) => onChange({ priority: priority ?? 100 })}/>
    <span className="text-muted">{transition.source} → {transition.target}</span>
  </div>;
}
