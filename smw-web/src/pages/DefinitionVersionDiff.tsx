import { useState } from 'react';
import { ArrowLeftRight } from 'lucide-react';
import { workflowApi } from '../api/workflow';
import type { DefinitionVersion } from '../api/types';

import { Badge, Button, EmptyState, Panel, Select, type Tone } from "@/components/ui/primitives";

import { useToast } from "@/components/ui/overlay";

interface DefinitionDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

/** 选择两个已发布/草稿版本，按稳定资源 ID 比较；不比较画布坐标。 */
export default function DefinitionVersionDiff({ appCode, definitionId, versions }: {
  appCode: string;
  definitionId: string;
  versions: DefinitionVersion[];
}) {
  const toast = useToast();
  const [oldId, setOldId] = useState<string>();
  const [newId, setNewId] = useState<string>();
  const [diff, setDiff] = useState<DefinitionDiff>();
  const [loading, setLoading] = useState(false);

  const options = versions.map((version) => ({ value: version.id, label: `v${version.version_no}（${version.version_status === 1 ? '已发布' : '草稿'}）` }));
  const run = async () => {
    if (!oldId || !newId || oldId === newId) {
      toast.info('请选择两个不同版本');
      return;
    }
    setLoading(true);
    try {
      const [oldDetail, newDetail] = await Promise.all([
        workflowApi.versionDetail(appCode, oldId),
        workflowApi.versionDetail(appCode, newId),
      ]);
      setDiff(await workflowApi.diff(oldDetail.definition, newDetail.definition) as DefinitionDiff);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  };

  return <Panel title="版本差异" actions={<div className="flex flex-row gap-2">
    <Select placeholder="旧版本" value={oldId ?? ""} onChange={(selectEvent) => setOldId(selectEvent.target.value || undefined)} className="w-[130px]">{(options).map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}</Select>
    <ArrowLeftRight className="size-3.5 self-center text-muted" aria-hidden />
    <Select placeholder="新版本" value={newId ?? ""} onChange={(selectEvent) => setNewId(selectEvent.target.value || undefined)} className="w-[130px]">{(options).map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}</Select>
    <Button variant="primary" size="sm" loading={loading} onClick={() => void run()}>比较</Button>
  </div>}>
    {!diff ? <EmptyState title="选择版本后比较节点、转移、任务、计时器、动作和子流程" /> : <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <DiffColumn title="新增" items={diff.added} tone="success" />
      <DiffColumn title="删除" items={diff.removed} tone="danger" />
      <DiffColumn title="修改" items={diff.changed} tone="info" />
      {diff.added.length + diff.removed.length + diff.changed.length === 0 && <span className="text-muted">两个版本的可执行定义相同（画布坐标不参与比较）。</span>}
    </div>}
    <p className="mt-2.5 mb-0 text-muted">
      当前定义 ID：<span className="font-mono text-[12.5px]">{definitionId}</span>；迁移运行中实例前请先在实例详情执行 dry-run。
    </p>
  </Panel>;
}

function DiffColumn({ title, items, tone }: { title: string; items: string[]; tone: Tone }) {
  return <div className="flex flex-col gap-1.5">
    <span className="font-medium text-ink">{title}（{items.length}）</span>
    <div className="smw-diff-list">
      {items.length === 0 ? <span className="text-muted">无</span> : items.map((item) => <Badge tone={tone} key={item} className="smw-diff-tag">{item}</Badge>)}
    </div>
  </div>;
}
