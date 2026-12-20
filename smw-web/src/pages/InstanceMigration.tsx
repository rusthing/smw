import { useState } from 'react';
import { workflowApi, type MigrationMappings } from '../api/workflow';
import PermButton from '../auth/PermButton';
import { PERM } from '../auth/permissions';

import { Badge, Hint, NumberInput, Panel, Textarea } from '@/components/ui/primitives';

import { useToast } from '@/components/ui/overlay';

interface DryRunReport {
  compatible: boolean;
  issues: unknown[];
  active_states?: string[];
  task_count?: number;
  timer_count?: number;
}

export default function InstanceMigration({ appCode, instanceId, currentVersion, onMigrated }: {
  appCode: string;
  instanceId: string;
  currentVersion: number;
  onMigrated?: () => void;
}) {
  const toast = useToast();
  const [targetVersion, setTargetVersion] = useState<number>();
  const [reason, setReason] = useState('');
  const [mappingText, setMappingText] = useState('{}');
  const [report, setReport] = useState<DryRunReport>();
  const [checking, setChecking] = useState(false);
  const [migrating, setMigrating] = useState(false);

  const parseMappings = (): MigrationMappings | undefined => {
    const text = mappingText.trim();
    if (!text) return undefined;
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new Error('映射 JSON 必须是合法对象'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('映射 JSON 必须是对象');
    return value as MigrationMappings;
  };

  const dryRun = async () => {
    if (!targetVersion) { toast.info('请输入目标版本'); return; }
    setChecking(true);
    setReport(undefined);
    try {
      const mappings = parseMappings();
      const result = await workflowApi.migrationDryRun(appCode, instanceId, targetVersion, mappings) as DryRunReport;
      setReport(result);
      if (result.compatible) toast.success('预检通过，请确认原因后执行迁移');
      else toast.info('预检发现不兼容项，不能执行迁移');
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setChecking(false);
    }
  };

  const migrate = async () => {
    if (!report?.compatible || !targetVersion || !reason.trim()) return;
    setMigrating(true);
    try {
      const mappings = parseMappings();
      await workflowApi.migrateInstance(appCode, instanceId, {
        target_version: targetVersion,
        reason: reason.trim(),
        command_id: globalThis.crypto?.randomUUID?.() ?? `migration-${Date.now()}`,
        mappings,
      });
      toast.success('实例版本迁移完成');
      setReport(undefined);
      onMigrated?.();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setMigrating(false);
    }
  };

  return <Panel title="版本迁移" actions={<span className="text-muted">当前 v{currentVersion}；先 dry-run，再确认执行</span>}>
    <div className="flex flex-col gap-2" style={ { width: '100%' } }>
      <div className="flex flex-row flex-wrap gap-2">
        <NumberInput min={1} value={targetVersion} placeholder="目标版本" onChange={(value) => { setTargetVersion(value ?? undefined); setReport(undefined); }}/>
        <PermButton size="small" perm={PERM.migrationDryRun} loading={checking} onClick={() => void dryRun()}>迁移预检</PermButton>
      </div>
      {report && <Hint tone={report.compatible ? 'info' : 'warn'}>
        <p className="font-medium">{report.compatible ? '预检兼容' : `发现 ${report.issues.length} 个不兼容项`}</p>
        <p className="mt-0.5 text-[11.5px] leading-5">活动状态：{(report.active_states ?? []).join(', ') || '-'}；任务 {report.task_count ?? 0}，计时器 {report.timer_count ?? 0}</p>
        {report.issues.length > 0 && <div className="mt-1 flex flex-row flex-wrap gap-1">
          {report.issues.map((issue, index) => <Badge tone="warn" key={index}>{typeof issue === 'string' ? issue : JSON.stringify(issue)}</Badge>)}
        </div>}
      </Hint>}
      <Textarea rows={3} value={mappingText} placeholder={'可选映射 JSON：{"active_states":{"old":"new"},"tasks":{},"timers":{}}'} onChange={(event) => { setMappingText(event.target.value); setReport(undefined); }}/>
      <span className="text-muted smw-compact-time">
        仅在预检提示缺失或父级/区域不兼容时填写；执行与预检使用同一份映射，历史转移不改写。
      </span>
      <Textarea rows={2} value={reason} placeholder="迁移原因（执行时必填）" onChange={(event) => setReason(event.target.value)}/>
      <PermButton size="small" danger perm={PERM.migrationExecute} disabled={!report?.compatible || !reason.trim()} loading={migrating} onClick={() => void migrate()}>
        确认执行迁移
      </PermButton>
    </div>
  </Panel>;
}
