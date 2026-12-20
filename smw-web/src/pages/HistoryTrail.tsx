import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { workflowApi } from '../api/workflow';
import type { ReplayFrame } from './historyReplay';
import {
  buildReplayFrames, clampFrameIndex, diffActiveStates, previousFrameIndex,
  sortHistoryAscending, summarizeGuards,
} from './historyReplay';
import type { TransitionRecord } from '../api/types';
import { errorText, formatMs, JsonSnapshot, MonoText } from './consoleShared';
import { SpecTable, type SpecColumn } from '../components/SpecTable';

import { Badge, Button, Hint } from "@/components/ui/primitives";

interface HistoryCursor {
  beforeMs: number;
  beforeId?: string;
}

export interface HistoryTrailProps {
  appCode: string;
  instanceId: string;
  /** 实例 revision 变化后重新加载最新历史。 */
  currentRevision: number;
  /** 不改变 revision 的审计操作可显式触发刷新。 */
  refreshToken?: number;
  onReplayChange: (frame?: ReplayFrame) => void;
  onLatestTransitionChange: (transitionId?: string) => void;
}

const PAGE_SIZE = 100;

export default function HistoryTrail({
  appCode, instanceId, currentRevision, refreshToken = 0,
  onReplayChange, onLatestTransitionChange,
}: HistoryTrailProps) {
  const [records, setRecords] = useState<TransitionRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string>();
  const [hasMore, setHasMore] = useState(false);
  const [cursor, setCursor] = useState<HistoryCursor>();
  const [position, setPosition] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const requestId = useRef(0);

  const frames = useMemo(() => buildReplayFrames(records), [records]);
  const ordered = useMemo(() => sortHistoryAscending(records), [records]);
  const indexByRecord = useMemo(() => new Map(ordered.map((record, index) => [record.id, index + 1])), [ordered]);
  const maxFrame = Math.max(0, frames.length - 1);
  const currentFrame = position === null ? undefined : frames[clampFrameIndex(position, frames.length)];
  const latestTransitionId = ordered.at(-1)?.transition_id;

  useEffect(() => {
    onReplayChange(currentFrame);
  }, [currentFrame, onReplayChange]);

  useEffect(() => {
    onLatestTransitionChange(latestTransitionId);
  }, [latestTransitionId, onLatestTransitionChange]);

  const resetReplay = useCallback(() => {
    setPosition(null);
    setPlaying(false);
  }, []);

  const loadInitial = useCallback(async () => {
    const seq = ++requestId.current;
    setLoading(true);
    setError(undefined);
    setRecords([]);
    setHasMore(false);
    setCursor(undefined);
    resetReplay();
    try {
      const page = await workflowApi.history(appCode, instanceId, PAGE_SIZE);
      if (seq !== requestId.current) return;
      setRecords(page.items);
      setHasMore(page.has_more);
      if (page.next_before_ms !== undefined) {
        setCursor({ beforeMs: page.next_before_ms, beforeId: page.next_before_id });
      }
    } catch (cause) {
      if (seq === requestId.current) setError(errorText(cause));
    } finally {
      if (seq === requestId.current) setLoading(false);
    }
  }, [appCode, instanceId, resetReplay]);

  useEffect(() => {
    void loadInitial();
    return () => { requestId.current += 1; };
    // currentRevision/refreshToken 是显式刷新信号；instance/app 变化也会重新加载。
  }, [loadInitial, currentRevision, refreshToken]);

  const loadOlder = async () => {
    if (!cursor || loadingOlder) return;
    const seq = requestId.current;
    setLoadingOlder(true);
    setError(undefined);
    resetReplay();
    try {
      const page = await workflowApi.history(
        appCode, instanceId, PAGE_SIZE, cursor.beforeMs, cursor.beforeId,
      );
      if (seq !== requestId.current) return;
      setRecords((current) => [...current, ...page.items]);
      setHasMore(page.has_more);
      if (page.next_before_ms !== undefined) {
        setCursor({ beforeMs: page.next_before_ms, beforeId: page.next_before_id });
      }
    } catch (cause) {
      if (seq === requestId.current) setError(errorText(cause));
    } finally {
      if (seq === requestId.current) setLoadingOlder(false);
    }
  };

  useEffect(() => {
    if (!playing || position === null || frames.length === 0) return;
    if (position >= maxFrame) {
      setPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setPosition((current) => current === null
        ? current
        : clampFrameIndex(current + 1, frames.length));
    }, 900);
    return () => window.clearTimeout(timer);
  }, [playing, position, frames.length, maxFrame]);

  const togglePlay = () => {
    if (!frames.length) return;
    if (playing) {
      setPlaying(false);
      return;
    }
    if (position === null || position >= maxFrame) setPosition(0);
    setPlaying(true);
  };

  const columns: SpecColumn<TransitionRecord>[] = [
    {
      key: 'occurred', title: '时间 / 操作人', width: 185,
      render: (_, record) => <div className="flex flex-col gap-2">
        <span className="smw-compact-time">{formatMs(record.occurred_ms)}</span>
        <MonoText value={record.operator_id} />
        <span className="text-muted smw-compact-time">{record.source || '-'}</span>
      </div>,
    },
    {
      key: 'command', title: '命令 / 事件 / 转移', width: 245,
      render: (_, record) => <div className="flex flex-col gap-2">
        <MonoText value={record.command_id} />
        <span>{record.event_name || record.transition_id || '-'}</span>
        <span className="text-muted smw-id smw-break-all">{record.transition_id || '-'}</span>
      </div>,
    },
    {
      key: 'revision', title: 'revision', dataIndex: 'revision_after', width: 100,
      render: (_, record) => <span className="smw-id">{record.revision_before} → {record.revision_after}</span>,
    },
    {
      key: 'status', title: '状态 / 错误', width: 150,
      render: (_, record) => <div className="flex flex-col gap-2">
        {record.status === 1
          ? <Badge tone="success">成功</Badge>
          : <Badge tone="danger">状态 {record.status}</Badge>}
        {record.error_code && <span className="text-danger smw-break-all">{record.error_code}</span>}
      </div>,
    },
    {
      key: 'active', title: '本次进入 / 退出活动状态', width: 270,
      render: (_, record) => {
        const diff = diffActiveStates(record.before_state?.active ?? [], record.after_state?.active ?? []);
        return <div className="flex flex-col gap-2">
          <span className="text-success smw-compact-time">+ {diff.entered.join(', ') || '-'}</span>
          <span className="text-muted smw-compact-time">− {diff.exited.join(', ') || '-'}</span>
        </div>;
      },
    },
    {
      key: 'guards', title: 'guard 摘要', width: 280,
      render: (_, record) => <span className="smw-compact-time smw-break-all">
        {summarizeGuards(record.guard_results)}
      </span>,
    },
  ];

  return <div className="flex flex-col gap-2" style={ { width: '100%' } }>
    <Hint tone="info"><p className="font-medium">只读历史回放：不发送命令、不产生动作</p><p className="mt-0.5 text-[11.5px] leading-5">画面使用每条历史中持久化的 before/after 状态快照，不会在浏览器重跑流程，也不会补做任务、计时器或补偿。回放时不显示当前等待资源标记。</p></Hint>
    {error && <Hint tone="danger"><p className="font-medium">历史加载失败</p><p className="mt-0.5 text-[11.5px] leading-5">{error}</p><Button variant="secondary" size="sm" onClick={() => void loadInitial()}>重试</Button></Hint>}
    <div className="flex flex-row flex-wrap gap-2">
      <Button variant="secondary" onClick={() => { setPlaying(false); setPosition(0); }} disabled={!frames.length}>回到最早</Button>
      <Button variant="secondary" disabled={!frames.length || (position !== null && position <= 0)} onClick={() => {
          setPlaying(false);
          setPosition((current) => previousFrameIndex(current === null ? maxFrame : current, frames.length));
        }}>上一步</Button>
      <Button variant="secondary" disabled={!frames.length} onClick={togglePlay}>
        {playing ? '暂停' : position !== null && position >= maxFrame ? '重新播放' : '播放'}
      </Button>
      <Button variant="secondary" disabled={!frames.length || (position !== null && position >= maxFrame)} onClick={() => {
          setPlaying(false);
          setPosition((current) => clampFrameIndex((current ?? -1) + 1, frames.length));
        }}>下一步</Button>
      <Button variant="secondary" disabled={position === null} onClick={resetReplay}>回到实时</Button>
      <span className="text-muted smw-compact-time">
        {position === null
          ? `实时视图；已载入 ${ordered.length} 条历史`
          : position === 0
            ? `回放帧 0/${maxFrame}：最早记录执行前`
            : `回放帧 ${position}/${maxFrame}：revision ${currentFrame?.revision ?? '-'}`}
      </span>
    </div>
    {hasMore && <div className="flex flex-row flex-wrap gap-2">
      <Button variant="secondary" loading={loadingOlder} disabled={!cursor} onClick={() => void loadOlder()}>加载更早 100 条</Button>
      <span className="text-muted smw-compact-time">
        还有更早记录；未加载部分不会参与回放。加载更早记录会退出当前回放。
      </span>
    </div>}
    <SpecTable<TransitionRecord>
      pageKey="smw-history-trail"
      rowKey="id"
      columns={columns}
      dataSource={ordered}
      loading={loading}
      pagination={false}
      minWidth={1230}
      locale={{ emptyText: loading ? '正在加载历史…' : '暂无转移历史' }}
      rowClassName={(record) => currentFrame?.record?.id === record.id ? 'smw-history-row-selected' : ''}
      onRow={(record) => ({
        style: { cursor: 'pointer' },
        onClick: () => {
          const next = indexByRecord.get(record.id);
          if (next === undefined) return;
          setPlaying(false);
          setPosition(next);
        },
      })}
      expandable={{
        expandedRowRender: (record) => <div className="flex flex-col gap-2" style={ { width: '100%' } }>
          <div>
            <span className="font-medium text-ink">before_state.active</span>
            <div>{(record.before_state?.active ?? []).map((id) => <Badge tone="neutral" key={id}>{id}</Badge>)}</div>
          </div>
          <div>
            <span className="font-medium text-ink">after_state.active</span>
            <div>{(record.after_state?.active ?? []).map((id) => <Badge tone="success" key={id}>{id}</Badge>)}</div>
          </div>
          <div>
            <span className="font-medium text-ink">事件 / 启动输入（后端脱敏）</span>
            <JsonSnapshot value={record.event_payload} emptyText="该历史记录没有事件载荷" />
          </div>
          <div>
            <span className="font-medium text-ink">变量差异（仅变化路径，before → after，后端脱敏）</span>
            <JsonSnapshot value={record.variable_diff} emptyText="本次转移没有变量变化" />
          </div>
          <div>
            <span className="font-medium text-ink">guard 原始摘要</span>
            <JsonSnapshot value={record.guard_results} emptyText="本次转移没有 guard 记录" />
          </div>
        </div>,
      }}
    />
  </div>;
}
