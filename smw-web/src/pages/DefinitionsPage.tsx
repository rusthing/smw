import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  CloudUpload, Copy, Download, PlayCircle, Plus, RefreshCw, ShieldCheck, Square, Trash2, Upload,
} from 'lucide-react';
import { workflowApi } from '../api/workflow';
import type { DefinitionSummary, DefinitionVersion, ValidationIssue, ValidationResult } from '../api/types';
import { ProcessDesigner, type ProcessDesignerHandle, type ProcessDefinition } from '../designer';
import { errorText, readAppCode, rememberAppCode } from './consoleShared';
import EndpointSettings from './EndpointSettings';
import DefinitionVersionDiff from './DefinitionVersionDiff';
import DefinitionTrialPanel from './DefinitionTrialPanel';
import PermButton from '../auth/PermButton';
import { PermRegion } from '../auth/PagePerm';
import { PERM } from '../auth/permissions';
import { AuditPasswordInput } from '../auth/AuditPasswordInput';
import { verifyAuditPassword } from '../auth/auditPassword';
import {
  SpecTable, specColumnFilterParams, type SpecColumn,
} from '../components/SpecTable';
import type { ColumnFilterValues } from '../components/crud/column-filter';
import type { PageQuery } from '../lib/api-types';
import { columnValuesLoader } from '../lib/crud-api';
import expenseRequestExample from '../examples/expense-request.json';
import leaveRequestExample from '../examples/leave-request.json';
import purchaseRequestExample from '../examples/purchase-request.json';

import { Badge, Button, Hint, Input, Panel, Textarea } from "@/components/ui/primitives";

import { Modal, useConfirm, useToast } from "@/components/ui/overlay";

import { OptionButtons } from "@/components/ui/OptionButtons";

const APP_CODE_KEY = 'smw.definitions.appCode';

const EXAMPLE = {
  schema_version: 1,
  app_code: 'demo',
  process_key: 'order-lifecycle',
  name: '订单生命周期',
  states: [
    { id: '__start', name: '开始', kind: 'initial' },
    { id: 'draft', name: '草稿', kind: 'simple' },
    { id: 'done', name: '完成', kind: 'final' },
  ],
  transitions: [
    { id: 'start', source: '__start', target: 'draft', trigger: { kind: 'automatic' } },
    { id: 'finish', source: 'draft', target: 'done', trigger: { kind: 'event', event: 'finish' } },
  ],
};

function commandId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `publish-${Date.now()}`;
}

export default function DefinitionsPage() {
  const toast = useToast();
  const confirm = useConfirm();
  const [appCode, setAppCodeState] = useState(() => readAppCode(APP_CODE_KEY));
  /** 分类列的数据库值筛选：固定当前应用域，与流程定义列表范围同口径 */
  const loadColumnValues = useMemo(
    () =>
      columnValuesLoader('/smw/definition', appCode.trim() ? { app_code: appCode.trim() } : undefined),
    [appCode],
  );
  const appCodeRef = useRef(appCode);
  const definitionsRequest = useRef(0);
  const setAppCode = (value: string) => {
    // 立即更新 ref 并作废旧响应：旧保存/发布闭包在 await 后也不能请求旧应用域。
    appCodeRef.current = value;
    definitionsRequest.current += 1;
    setAppCodeState(value);
  };
  const [text, setText] = useState(JSON.stringify(EXAMPLE, null, 2));
  const [definition, setDefinition] = useState<unknown>(EXAMPLE);
  const [result, setResult] = useState<ValidationResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [published, setPublished] = useState<string>();
  const [mode, setMode] = useState<'visual' | 'json'>('visual');
  const [definitions, setDefinitions] = useState<DefinitionSummary[]>([]);
  const [definitionTotal, setDefinitionTotal] = useState(0);
  const [definitionsLoading, setDefinitionsLoading] = useState(false);
  const [definitionsError, setDefinitionsError] = useState<string>();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(8);
  // 表头列筛选：流程名 / process_key / 分类 / 状态都从筛选控件搬到这里
  const [columnFilters, setColumnFilters] = useState<ColumnFilterValues>({});
  const [columnParams, setColumnParams] = useState<PageQuery>({});
  const [versions, setVersions] = useState<DefinitionVersion[]>([]);
  const [versionTotal, setVersionTotal] = useState(0);
  const [versionPage, setVersionPage] = useState(1);
  const [selectedDefinition, setSelectedDefinition] = useState<DefinitionSummary>();
  const [viewingVersion, setViewingVersion] = useState<DefinitionVersion>();
  const [draftDirty, setDraftDirty] = useState(false);
  const [savedDraftVersionNo, setSavedDraftVersionNo] = useState<number>();
  const [deleteTarget, setDeleteTarget] = useState<DefinitionSummary>();
  const [deleteReason, setDeleteReason] = useState('');
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteError, setDeleteError] = useState<string>();
  const [deleting, setDeleting] = useState(false);
  const designerRef = useRef<ProcessDesignerHandle>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const columnKey = JSON.stringify(columnParams);
  const definitionsQueryRef = useRef({ page, pageSize, columnKey });
  definitionsQueryRef.current = { page, pageSize, columnKey };

  const refreshDefinitions = async () => {
    // 即使 appCode 为空也必须先作废在途请求，否则旧应用域响应仍会回填。
    const requestId = ++definitionsRequest.current;
    setDefinitionsError(undefined);
    const requestAppCode = appCodeRef.current.trim();
    const { page: requestPage, pageSize: requestPageSize, columnKey: requestColumnKey } = definitionsQueryRef.current;
    const currentAppCode = () => appCodeRef.current.trim();
    const isCurrentRequest = () => {
      const current = definitionsQueryRef.current;
      return requestId === definitionsRequest.current
        && currentAppCode() === requestAppCode
        && current.page === requestPage
        && current.pageSize === requestPageSize
        && current.columnKey === requestColumnKey;
    };
    if (!requestAppCode) {
      setDefinitions([]);
      setDefinitionTotal(0);
      setDefinitionsLoading(false);
      return undefined;
    }
    setDefinitionsLoading(true);
    try {
      const result = await workflowApi.definitions({
        ...columnParams,
        app_code: requestAppCode,
        _page: requestPage,
        _size: requestPageSize,
      });
      if (!isCurrentRequest()) return undefined;
      rememberAppCode(APP_CODE_KEY, requestAppCode);
      setDefinitions(result.items);
      setDefinitionTotal(result.total);
      if (result.items.length === 0 && requestPage > 1 && result.total > 0) setPage((current) => Math.max(1, current - 1));
      return result;
    } catch (cause) {
      if (!isCurrentRequest()) return undefined;
      setDefinitions([]);
      setDefinitionTotal(0);
      setDefinitionsError(errorText(cause));
      return undefined;
    } finally {
      if (requestId === definitionsRequest.current) setDefinitionsLoading(false);
    }
  };

  const versionRequest = useRef(0);
  useLayoutEffect(() => {
    // 只在切换应用域时作废旧版本/详情；列表分页不应取消版本面板请求。
    versionRequest.current += 1;
  }, [appCode]);
  useLayoutEffect(() => { void refreshDefinitions(); }, [appCode, page, pageSize, columnParams]);

  const refreshVersions = async (row: DefinitionSummary, nextPage = versionPage) => {
    const requestId = ++versionRequest.current;
    const result = await workflowApi.versions(row.app_code, row.id, 20, (nextPage - 1) * 20);
    if (requestId !== versionRequest.current || appCodeRef.current.trim() !== row.app_code) return undefined;
    setSelectedDefinition(row);
    setVersions(result.items);
    setVersionTotal(result.total);
    setVersionPage(nextPage);
    return result;
  };

  const applyDefinition = (next: unknown) => {
    setDefinition(next);
    setText(JSON.stringify(next, null, 2));
    setResult(undefined);
    setPublished(undefined);
    setViewingVersion(undefined);
    setDraftDirty(true);
  };

  const showVersion = (next: unknown, version: DefinitionVersion) => {
    setDefinition(next);
    setText(JSON.stringify(next, null, 2));
    setResult(undefined);
    setPublished(undefined);
    setViewingVersion(version);
    setDraftDirty(false);
    setSavedDraftVersionNo(undefined);
  };

  useEffect(() => {
    if (!draftDirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [draftDirty]);

  const parse = (): unknown => {
    const value = JSON.parse(text) as unknown;
    setDefinition(value);
    return value;
  };

  const switchMode = (next: 'visual' | 'json') => {
    if (next === 'visual' && mode === 'json') {
      try {
        parse();
        setError(undefined);
      } catch (cause) {
        setError(`JSON 解析失败，无法切换到可视化：${cause instanceof Error ? cause.message : String(cause)}`);
        return;
      }
    }
    setMode(next);
  };

  const validate = async () => {
    setBusy(true);
    setError(undefined);
    try {
      setResult(await workflowApi.validate(parse()));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const publish = async () => {
    let value: unknown;
    try { value = parse(); } catch (cause) {
      setError(`JSON 解析失败：${cause instanceof Error ? cause.message : String(cause)}`);
      return;
    }
    if (!result?.valid) {
      toast.info('请先校验通过再发布');
      return;
    }
    if (viewingVersion) {
      void confirm({
        title: `以 v${viewingVersion.version_no} 的内容发布新版本？`,
        description: '历史版本不会被修改；本次操作会生成一个新的已发布版本。',
        confirmText: '发布',
        onConfirm: () => doPublish(value),
      });
      return;
    }
    await doPublish(value);
  };

  const doPublish = async (value: unknown) => {
    setBusy(true);
    try {
      const publishAppCode = appCodeRef.current.trim();
      const response = await workflowApi.publish(value, commandId());
      if (appCodeRef.current.trim() !== publishAppCode) return;
      setPublished(`${response.definition_id} / v${response.version_no}`);
      setDraftDirty(false);
      setViewingVersion(undefined);
      setSavedDraftVersionNo(undefined);
      toast.success('发布成功');
      await refreshDefinitions();
      if (appCodeRef.current.trim() !== publishAppCode) return;
      if (selectedDefinition?.id === response.definition_id && selectedDefinition.app_code === publishAppCode) {
        await refreshVersions(selectedDefinition, 1);
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const saveDraft = async () => {
    let value: unknown;
    try { value = parse(); } catch (cause) {
      setError(`JSON 解析失败：${cause instanceof Error ? cause.message : String(cause)}`);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const saveAppCode = appCodeRef.current.trim();
      const response = await workflowApi.saveDraft(value);
      if (appCodeRef.current.trim() !== saveAppCode) return;
      setSavedDraftVersionNo(response.version_no);
      setDraftDirty(false);
      setViewingVersion(undefined);
      toast.success(`草稿已保存为 v${response.version_no}；不会影响已发布版本`);
      const list = await refreshDefinitions();
      if (appCodeRef.current.trim() !== saveAppCode) return;
      const row = list?.items.find((item) => item.id === response.definition_id && item.app_code === saveAppCode)
        ?? (selectedDefinition?.id === response.definition_id && selectedDefinition.app_code === saveAppCode ? selectedDefinition : undefined);
      if (row) await refreshVersions(row, 1);
      else {
        setSelectedDefinition(undefined);
        setVersions([]);
        setVersionTotal(0);
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const openDefinition = async (row: DefinitionSummary) => {
    try {
      const versionPage = await refreshVersions(row, 1);
      const latest = versionPage?.items[0];
      if (latest) {
        const detail = await workflowApi.versionDetail(row.app_code, latest.id);
        if (appCodeRef.current.trim() !== row.app_code) return;
        showVersion(detail.definition, latest);
      }
      toast.info(`已载入 ${row.process_key} 的 v${latest?.version_no ?? '-'}；修改后可另存草稿或发布新版本`);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const openVersion = async (version: DefinitionVersion) => {
    if (!selectedDefinition) return;
    try {
      const detail = await workflowApi.versionDetail(selectedDefinition.app_code, version.id);
      if (appCodeRef.current.trim() !== selectedDefinition.app_code) return;
      showVersion(detail.definition, version);
      toast.success(`正在查看 v${version.version_no}；画布与属性只读，可复制后编辑或以该内容发布新版本`);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const toggleEnabled = (row: DefinitionSummary) => {
    let reason = '';
    void confirm({
      title: row.enabled ? `停用 ${row.process_key}？` : `启用 ${row.process_key}？`,
      description: '操作原因必填并写入审计。',
      content: <Textarea rows={3} placeholder="请填写操作原因（必填）" onChange={(event) => { reason = event.target.value; }}/>,
      confirmText: row.enabled ? '停用' : '启用',
      tone: row.enabled ? 'danger' : 'primary',
      onConfirm: async () => {
        if (!reason.trim()) { toast.error('必须填写原因'); return; }
        try {
          await workflowApi.setDefinitionEnabled(row.app_code, row.id, !row.enabled, reason.trim());
          toast.success('操作已记录审计');
          await refreshDefinitions();
        } catch (cause) {
          toast.error(errorText(cause));
        }
      },
    });
  };

  const remove = (row: DefinitionSummary) => {
    setDeleteTarget(row);
    setDeleteReason('');
    setDeletePassword('');
    setDeleteError(undefined);
  };

  const cancelRemove = () => {
    if (deleting) return;
    setDeleteTarget(undefined);
    setDeletePassword('');
    setDeleteError(undefined);
  };

  const confirmRemove = async () => {
    if (!deleteTarget || deleting) return;
    if (!deleteReason.trim()) {
      setDeleteError('必须填写删除原因');
      return;
    }
    setDeleting(true);
    setDeleteError(undefined);
    let verified = false;
    try {
      await verifyAuditPassword(deletePassword);
      verified = true;
      await workflowApi.deleteDefinition(deleteTarget.app_code, deleteTarget.id, deleteReason.trim());
      toast.success('定义已删除');
      setDeleteTarget(undefined);
      setDeletePassword('');
      setDeleting(false);
      await refreshDefinitions();
    } catch (cause) {
      const text = cause instanceof Error ? cause.message : String(cause);
      if (!verified) setDeleteError(text);
      else toast.error(text);
    } finally {
      setDeleting(false);
    }
  };

  const editAsNewVersion = () => {
    if (!definition) return;
    const next = JSON.parse(JSON.stringify(definition)) as unknown;
    setDefinition(next);
    setText(JSON.stringify(next, null, 2));
    setResult(undefined);
    setPublished(undefined);
    setViewingVersion(undefined);
    setDraftDirty(true);
    setSavedDraftVersionNo(undefined);
    toast.info('已复制为新的工作草稿；保存草稿或校验发布均不会修改历史版本');
  };

  const copyDefinition = () => {
    const next = JSON.parse(JSON.stringify(definition ?? EXAMPLE)) as ProcessDefinition;
    next.process_key = `${next.process_key || 'process'}_copy`;
    next.name = `${next.name || '流程'} 副本`;
    next.app_code = appCode || next.app_code;
    applyDefinition(next);
    setMode('visual');
    toast.info('已复制为新 process_key；校验发布后生成独立流程');
  };

  const exportDefinition = () => {
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${(definition as ProcessDefinition)?.process_key || 'workflow'}.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const importDefinition = async (file: File) => {
    try {
      const value = JSON.parse(await file.text()) as unknown;
      applyDefinition(value);
      toast.success(`已导入 ${file.name}，请先校验`);
    } catch (cause) {
      toast.error(`导入失败：${cause instanceof Error ? cause.message : String(cause)}`);
    }
  };

  const definitionColumns: SpecColumn<DefinitionSummary>[] = [
    {
      key: 'name', title: '流程', dataIndex: 'name',
      filter: { field: 'name', type: 'text', placeholder: '流程名' },
      render: (name: string, row) => <Button variant="ghost" size="sm" onClick={() => void openDefinition(row)} className="text-accent">{name}</Button>,
    },
    {
      key: 'processKey', title: 'process_key', dataIndex: 'process_key', width: 220, ellipsis: true,
      filter: { field: 'process_key', type: 'text', placeholder: 'process_key' },
    },
    {
      key: 'category', title: '分类', dataIndex: 'category', width: 110,
      filter: { field: 'category', type: 'text', exact: true, placeholder: '分类', dbValues: true },
    },
    {
      key: 'enabled', title: '状态', dataIndex: 'enabled', width: 80,
      filter: { field: 'enabled', type: 'boolean', required: true },
      render: (enabled: boolean) => <Badge tone="neutral">{enabled ? '启用' : '停用'}</Badge>,
    },
    { key: 'actions', title: '操作', fixed: 'right', render: (_, row) => <div className="flex flex-row gap-2">
      <Button variant="ghost" size="sm" onClick={() => void openDefinition(row)} className="text-accent">版本</Button>
      <PermButton
        size="sm" type="text" perm={PERM.definitionEnabled}
        icon={row.enabled ? <Square className="size-3.5" aria-hidden /> : <PlayCircle className="size-3.5" aria-hidden />}
        aria-label={row.enabled ? '停用流程定义' : '启用流程定义'}
        title={row.enabled ? '停用流程定义' : '启用流程定义'}
        onClick={() => toggleEnabled(row)}
      />
      <PermButton
        size="sm" type="text" danger perm={PERM.definitionDelete}
        icon={<Trash2 className="size-3.5" aria-hidden />} aria-label="删除流程定义" title="删除流程定义"
        onClick={() => remove(row)}
      />
    </div> },
  ];
  // 列筛选变化即回第一页重查；参数现算，避免把 columns 放进 effect 依赖
  const onColumnFiltersChange = (next: ColumnFilterValues) => {
    setColumnFilters(next);
    setColumnParams(specColumnFilterParams(definitionColumns, next));
    setPage(1);
  };
  const issues: ValidationIssue[] = [...(result?.errors ?? []), ...(result?.warnings ?? [])];

  return <>
    <div className="flex flex-col gap-2" style={ { width: '100%' } }>
    {definitionsError && <Hint tone="danger"><p className="font-medium">流程定义查询失败</p><p className="mt-0.5 text-[11.5px] leading-5">{definitionsError}</p><Button size="sm" onClick={() => void refreshDefinitions()}>重试</Button></Hint>}
    <Panel title="流程定义" actions={<div className="flex flex-row flex-wrap items-center gap-2">
      <div className="flex flex-row items-center gap-1.5">
        <span className="text-muted">app_code</span>
        <Input value={appCode} aria-label="定义查询应用域 app_code" className="w-[150px]" onChange={(e) => { setAppCode(e.target.value); setPage(1); }} />
      </div>
      <Button
        icon={<RefreshCw className="size-3.5" aria-hidden />}
        aria-label="刷新流程定义" title="刷新流程定义"
        onClick={() => void refreshDefinitions()}
      />
      <Button icon={<Plus className="size-3.5" aria-hidden />} onClick={() => applyDefinition(EXAMPLE)}>新建示例</Button>
      <Button onClick={() => applyDefinition(leaveRequestExample)}>请假示例</Button>
      <Button onClick={() => applyDefinition(expenseRequestExample)}>报销示例</Button>
      <Button onClick={() => applyDefinition(purchaseRequestExample)}>采购示例</Button>
    </div>}>
      <SpecTable<DefinitionSummary>
        pageKey="smw-definitions"
        rowKey="id"
        dataSource={definitions}
        columns={definitionColumns}
        loading={definitionsLoading}
        columnFilters={columnFilters}
        onColumnFiltersChange={onColumnFiltersChange}
        loadColumnValues={loadColumnValues}
        minWidth={1080}
        onReload={() => void refreshDefinitions()}
        locale={{ emptyText: definitionsError ? '查询失败，请重试' : '当前条件下暂无流程定义' }}
        pagination={{
          current: page, pageSize, total: definitionTotal, showSizeChanger: true,
          showTotal: (total) => `共 ${total} 个流程`,
          onChange: (nextPage, nextSize) => {
            if (nextSize && nextSize !== pageSize) { setPageSize(nextSize); setPage(1); } else setPage(nextPage);
          },
        }}
      />
      {versions.length > 0 && <div style={{ marginTop: 10 }}>
        <div className="flex flex-row flex-wrap gap-2">
          <span className="font-medium text-ink">{selectedDefinition?.process_key} 版本（共 {versionTotal}）：</span>
          {versions.map((version) => <Button variant="secondary" size="sm" key={version.id} onClick={() => void openVersion(version)}>v{version.version_no} · {version.version_status === 1 ? '已发布' : '草稿'}</Button>)}
        </div>
        {versionTotal > 20 && <div className="flex flex-row gap-2" style={ { marginTop: 8 } }>
          <Button variant="secondary" size="sm" disabled={versionPage <= 1} onClick={() => selectedDefinition && void refreshVersions(selectedDefinition, versionPage - 1)}>上一页版本</Button>
          <span className="text-muted">第 {versionPage} 页</span>
          <Button variant="secondary" size="sm" disabled={versionPage * 20 >= versionTotal} onClick={() => selectedDefinition && void refreshVersions(selectedDefinition, versionPage + 1)}>下一页版本</Button>
        </div>}
      </div>}
    </Panel>

    <Panel title={<div className="flex flex-row flex-wrap items-center gap-2">流程定义编辑器{viewingVersion && <Badge tone="warn">正在只读查看 v{viewingVersion.version_no}{viewingVersion.version_status === 0 ? '（草稿）' : ''}</Badge>}{draftDirty && <Badge tone="info">有未保存修改</Badge>}{!draftDirty && savedDraftVersionNo && <Badge tone="success">草稿 v{savedDraftVersionNo} 已保存</Badge>}</div>} actions={<div className="flex flex-row flex-wrap items-center gap-2">
        <OptionButtons<'visual' | 'json'>
          ariaLabel="编辑器模式"
          value={mode}
          onChange={(value) => switchMode(value)}
          options={[{ value: 'visual', label: '可视化' }, { value: 'json', label: 'JSON' }]}
        />
        {viewingVersion && <Button variant="secondary" onClick={editAsNewVersion}>基于此版本编辑</Button>}
        <Button icon={<Copy className="size-3.5" aria-hidden />} onClick={copyDefinition}>复制</Button>
        <Button icon={<Download className="size-3.5" aria-hidden />} onClick={exportDefinition}>导出</Button>
        <Button icon={<Upload className="size-3.5" aria-hidden />} onClick={() => fileRef.current?.click()}>导入</Button>
        <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void importDefinition(file);
          e.target.value = '';
        }} />
        <PermButton loading={busy} perm={PERM.definitionDraft} disabled={!!viewingVersion}
          title={viewingVersion ? '历史版本只读；请先点击“基于此版本编辑”' : undefined}
          onClick={() => void saveDraft()}>保存草稿</PermButton>
        <PermButton icon={<ShieldCheck className="size-3.5" aria-hidden />} loading={busy} perm={PERM.definitionValidate} onClick={() => void validate()}>校验</PermButton>
        <PermButton type="primary" icon={<CloudUpload className="size-3.5" aria-hidden />} loading={busy} perm={PERM.definitionPublish} disabled={!result?.valid} onClick={() => void publish()}>{viewingVersion ? '以此内容发布新版本' : '发布'}</PermButton>
      </div>}>
      {mode === 'json' ? <textarea
        className="smw-definition-editor"
        spellCheck={false}
        value={text}
        readOnly={!!viewingVersion}
        onChange={(event) => { setText(event.target.value); setResult(undefined); setDraftDirty(true); }}
      /> : <ProcessDesigner
        ref={designerRef}
        value={definition as ProcessDefinition}
        validationIssues={result?.errors}
        readOnly={!!viewingVersion}
        onChange={(next) => applyDefinition(next)}
      />}
    </Panel>
    {error && <Hint tone="danger"><p className="font-medium">请求或 JSON 解析失败</p><p className="mt-0.5 text-[11.5px] leading-5">{error}</p></Hint>}
    {result && <Hint tone="info"><p className="font-medium">{result.valid ? '定义校验通过' : `发现 ${result.errors.length} 个错误`}</p><p className="mt-0.5 text-[11.5px] leading-5">{result.digest ? `规范化摘要：${result.digest}` : undefined}</p></Hint>}
    {issues.length > 0 && <Panel title="校验问题">
      <SpecTable<ValidationIssue>
        pageKey="smw-definition-issues"
        rowKey={(issue) => `${issue.code}-${issue.path}-${issue.message}`}
        dataSource={issues}
        pagination={false}
        minWidth={760}
        columns={[
          { key: 'severity', title: '级别', dataIndex: 'severity', width: 90, render: (severity: string) => <Badge tone="neutral">{severity}</Badge> },
          { key: 'code', title: '错误码', dataIndex: 'code', width: 210 },
          { key: 'path', title: '路径', dataIndex: 'path', width: 260, ellipsis: true },
          { key: 'message', title: '说明', dataIndex: 'message' },
          {
            key: 'locate', title: '定位', width: 80, render: (_, issue: ValidationIssue) => <Button variant="ghost" size="sm" onClick={() => {
              setMode('visual');
              globalThis.setTimeout(() => {
                if (!designerRef.current?.selectIssue(issue)) toast.info('该问题没有可定位节点，请按 JSON 路径检查');
              }, 0);
            }} className="text-accent">定位</Button>,
          },
        ]}
      />
    </Panel>}
    <Panel title="定义试跑" actions={<span className="text-muted">内核求值 · 不保存、不发布、无真实副作用</span>}>
      <DefinitionTrialPanel buildDefinition={parse} readOnly={!!viewingVersion} />
    </Panel>
    {published && <Hint tone="success"><p className="font-medium">{`已发布：${published}`}</p></Hint>}
    {selectedDefinition && versions.length > 1 && <DefinitionVersionDiff
      appCode={selectedDefinition.app_code}
      definitionId={selectedDefinition.id}
      versions={versions}
    />}
    <PermRegion perm={PERM.endpointPage}>
      <EndpointSettings appCode={appCode} />
    </PermRegion>
    </div>
    <Modal
      open={!!deleteTarget}
      title={`删除 ${deleteTarget?.process_key ?? ''}？`}
      onClose={cancelRemove}
      width="max-w-[560px]"
      footer={<>
        <Button variant="secondary" onClick={cancelRemove} disabled={deleting}>取消</Button>
        <Button variant="danger" loading={deleting} onClick={() => void confirmRemove()}>确认删除</Button>
      </>}
    >
      <div className="flex flex-col gap-2" style={ { width: '100%' } }>
        <span className="text-warn">有实例或子流程引用时服务会拒绝删除；建议停用。</span>
        <Textarea rows={3} value={deleteReason} placeholder="删除原因（必填）" onChange={(event) => { setDeleteReason(event.target.value); setDeleteError(undefined); }}/>
        <AuditPasswordInput
          value={deletePassword}
          onChange={(value) => { setDeletePassword(value); setDeleteError(undefined); }}
          disabled={deleting}
        />
        {deleteError && <Hint tone="danger"><p className="font-medium">{deleteError}</p></Hint>}
      </div>
    </Modal>
  </>;
}
