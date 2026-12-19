import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Alert, App, Button, Card, Input, Modal, Segmented, Select, Space, Table, Tag, Typography,
} from 'antd';
import {
  CheckCircleOutlined, CloudUploadOutlined, CopyOutlined, DeleteOutlined, DownloadOutlined,
  PlayCircleOutlined, PlusOutlined, ReloadOutlined, SafetyCertificateOutlined, StopOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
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
import { inferColumnMeta, useSmwTablePrefs } from '../components/table/useSmwTablePrefs';
import { SmwTableTools } from '../components/table/SmwTableTools';
import expenseRequestExample from '../examples/expense-request.json';
import leaveRequestExample from '../examples/leave-request.json';
import purchaseRequestExample from '../examples/purchase-request.json';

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
  const { message, modal } = App.useApp();
  const [appCode, setAppCodeState] = useState(() => readAppCode(APP_CODE_KEY));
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
  const [processKeyFilter, setProcessKeyFilter] = useState('');
  const [enabledFilter, setEnabledFilter] = useState<boolean>();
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
  const definitionsQueryRef = useRef({ page, pageSize, processKeyFilter, enabledFilter });
  definitionsQueryRef.current = { page, pageSize, processKeyFilter, enabledFilter };

  const refreshDefinitions = async () => {
    // 即使 appCode 为空也必须先作废在途请求，否则旧应用域响应仍会回填。
    const requestId = ++definitionsRequest.current;
    setDefinitionsError(undefined);
    const requestAppCode = appCodeRef.current.trim();
    const { page: requestPage, pageSize: requestPageSize, processKeyFilter: requestProcessKey, enabledFilter: requestEnabled } = definitionsQueryRef.current;
    const currentAppCode = () => appCodeRef.current.trim();
    const isCurrentRequest = () => {
      const current = definitionsQueryRef.current;
      return requestId === definitionsRequest.current
        && currentAppCode() === requestAppCode
        && current.page === requestPage
        && current.pageSize === requestPageSize
        && current.processKeyFilter === requestProcessKey
        && current.enabledFilter === requestEnabled;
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
        app_code: requestAppCode,
        process_key: requestProcessKey.trim() || undefined,
        enabled: requestEnabled,
        limit: requestPageSize,
        offset: (requestPage - 1) * requestPageSize,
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
  useLayoutEffect(() => { void refreshDefinitions(); }, [appCode, page, pageSize, processKeyFilter, enabledFilter]);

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
      message.warning('请先校验通过再发布');
      return;
    }
    if (viewingVersion) {
      modal.confirm({
        title: `以 v${viewingVersion.version_no} 的内容发布新版本？`,
        content: '历史版本不会被修改；本次操作会生成一个新的已发布版本。',
        onOk: () => doPublish(value),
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
      message.success('发布成功');
      await refreshDefinitions();
      if (appCodeRef.current.trim() !== publishAppCode) return;
      if (selectedDefinition?.id === response.definition_id && selectedDefinition.app_code === publishAppCode) {
        await refreshVersions(selectedDefinition, 1);
      }
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : String(cause));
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
      message.success(`草稿已保存为 v${response.version_no}；不会影响已发布版本`);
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
      message.error(cause instanceof Error ? cause.message : String(cause));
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
      message.info(`已载入 ${row.process_key} 的 v${latest?.version_no ?? '-'}；修改后可另存草稿或发布新版本`);
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const openVersion = async (version: DefinitionVersion) => {
    if (!selectedDefinition) return;
    try {
      const detail = await workflowApi.versionDetail(selectedDefinition.app_code, version.id);
      if (appCodeRef.current.trim() !== selectedDefinition.app_code) return;
      showVersion(detail.definition, version);
      message.success(`正在查看 v${version.version_no}；画布与属性只读，可复制后编辑或以该内容发布新版本`);
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const toggleEnabled = (row: DefinitionSummary) => {
    let reason = '';
    modal.confirm({
      title: row.enabled ? `停用 ${row.process_key}？` : `启用 ${row.process_key}？`,
      content: <Input.TextArea rows={3} placeholder="请填写操作原因（必填）"
        onChange={(event) => { reason = event.target.value; }} />,
      onOk: async () => {
        if (!reason.trim()) { message.warning('必须填写原因'); throw new Error('reason required'); }
        await workflowApi.setDefinitionEnabled(row.app_code, row.id, !row.enabled, reason.trim());
        message.success('操作已记录审计');
        await refreshDefinitions();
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
      message.success('定义已删除');
      setDeleteTarget(undefined);
      setDeletePassword('');
      setDeleting(false);
      await refreshDefinitions();
    } catch (cause) {
      const text = cause instanceof Error ? cause.message : String(cause);
      if (!verified) setDeleteError(text);
      else message.error(text);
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
    message.info('已复制为新的工作草稿；保存草稿或校验发布均不会修改历史版本');
  };

  const copyDefinition = () => {
    const next = JSON.parse(JSON.stringify(definition ?? EXAMPLE)) as ProcessDefinition;
    next.process_key = `${next.process_key || 'process'}_copy`;
    next.name = `${next.name || '流程'} 副本`;
    next.app_code = appCode || next.app_code;
    applyDefinition(next);
    setMode('visual');
    message.info('已复制为新 process_key；校验发布后生成独立流程');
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
      message.success(`已导入 ${file.name}，请先校验`);
    } catch (cause) {
      message.error(`导入失败：${cause instanceof Error ? cause.message : String(cause)}`);
    }
  };

  const definitionColumns: ColumnsType<DefinitionSummary> = [
    { key: 'name', title: '流程', dataIndex: 'name', render: (name: string, row) => <Button type="link" size="small" onClick={() => void openDefinition(row)}>{name}</Button> },
    { key: 'processKey', title: 'process_key', dataIndex: 'process_key', ellipsis: true },
    { key: 'category', title: '分类', dataIndex: 'category', width: 110 },
    { key: 'enabled', title: '状态', dataIndex: 'enabled', width: 80, render: (enabled: boolean) => <Tag color={enabled ? 'green' : 'default'}>{enabled ? '启用' : '停用'}</Tag> },
    { key: 'actions', title: '操作', width: 190, fixed: 'right', render: (_, row) => <Space size={2}>
      <Button size="small" type="link" onClick={() => void openDefinition(row)}>版本</Button>
      <PermButton
        size="small" type="text" perm={PERM.definitionEnabled}
        icon={row.enabled ? <StopOutlined /> : <PlayCircleOutlined />}
        aria-label={row.enabled ? '停用流程定义' : '启用流程定义'}
        title={row.enabled ? '停用流程定义' : '启用流程定义'}
        onClick={() => toggleEnabled(row)}
      />
      <PermButton
        size="small" type="text" danger perm={PERM.definitionDelete}
        icon={<DeleteOutlined />} aria-label="删除流程定义" title="删除流程定义"
        onClick={() => remove(row)}
      />
    </Space> },
  ];
  const tablePrefs = useSmwTablePrefs<DefinitionSummary>(
    'smw.definitions', definitionColumns, inferColumnMeta(definitionColumns),
  );

  const issues: ValidationIssue[] = [...(result?.errors ?? []), ...(result?.warnings ?? [])];

  return <>
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
    {definitionsError && <Alert
      type="error" showIcon message="流程定义查询失败" description={definitionsError}
      action={<Button size="small" onClick={() => void refreshDefinitions()}>重试</Button>}
    />}
    <Card size="small" className={tablePrefs.tableClassName} title="流程定义" extra={<Space wrap>
      <Input size="small" value={appCode} aria-label="定义查询应用域 app_code" addonBefore="app_code" style={{ width: 230 }} onChange={(e) => { setAppCode(e.target.value); setPage(1); }} />
      <Input.Search size="small" allowClear placeholder="process_key" style={{ width: 180 }} onSearch={(value) => { setProcessKeyFilter(value); setPage(1); }} />
      <Select size="small" allowClear placeholder="全部状态" style={{ width: 110 }} value={enabledFilter}
        options={[{ value: true, label: '启用' }, { value: false, label: '停用' }]}
        onChange={(value) => { setEnabledFilter(value); setPage(1); }} />
      <Button
        size="small" icon={<ReloadOutlined />}
        aria-label="刷新流程定义" title="刷新流程定义"
        onClick={() => void refreshDefinitions()}
      />
      <Button size="small" icon={<PlusOutlined />} onClick={() => applyDefinition(EXAMPLE)}>新建示例</Button>
      <Button size="small" onClick={() => applyDefinition(leaveRequestExample)}>请假示例</Button>
      <Button size="small" onClick={() => applyDefinition(expenseRequestExample)}>报销示例</Button>
      <Button size="small" onClick={() => applyDefinition(purchaseRequestExample)}>采购示例</Button>
      <SmwTableTools
        columns={tablePrefs.toolColumns}
        prefs={tablePrefs.prefs}
        onChange={tablePrefs.changePrefs}
        onDensity={tablePrefs.changeDensity}
        onReset={tablePrefs.resetColumns}
        onRefresh={() => void refreshDefinitions()}
        refreshing={definitionsLoading}
        fullscreen={tablePrefs.fullscreen}
        onFullscreen={tablePrefs.setFullscreen}
      />
    </Space>}>
      <Table
        rowKey="id"
        size={tablePrefs.prefs.density === 'compact' ? 'small' : tablePrefs.prefs.density === 'middle' ? 'middle' : 'large'}
        dataSource={definitions}
        columns={tablePrefs.visibleColumns}
        loading={definitionsLoading}
        locale={{ emptyText: definitionsError ? '查询失败，请重试' : '当前条件下暂无流程定义' }}
        pagination={{
          current: page, pageSize, total: definitionTotal, showSizeChanger: true,
          pageSizeOptions: [8, 20, 50], showTotal: (total) => `共 ${total} 个流程`,
          onChange: (nextPage, nextSize) => {
            if (nextSize !== pageSize) { setPageSize(nextSize); setPage(1); } else setPage(nextPage);
          },
        }}
      />
      {versions.length > 0 && <div style={{ marginTop: 10 }}>
        <Space wrap>
          <Typography.Text strong>{selectedDefinition?.process_key} 版本（共 {versionTotal}）：</Typography.Text>
          {versions.map((version) => <Button key={version.id} size="small" type={viewingVersion?.id === version.id ? 'primary' : 'default'}
            onClick={() => void openVersion(version)}>v{version.version_no} · {version.version_status === 1 ? '已发布' : '草稿'}</Button>)}
        </Space>
        {versionTotal > 20 && <Space style={{ marginTop: 8 }}>
          <Button size="small" disabled={versionPage <= 1} onClick={() => selectedDefinition && void refreshVersions(selectedDefinition, versionPage - 1)}>上一页版本</Button>
          <Typography.Text type="secondary">第 {versionPage} 页</Typography.Text>
          <Button size="small" disabled={versionPage * 20 >= versionTotal} onClick={() => selectedDefinition && void refreshVersions(selectedDefinition, versionPage + 1)}>下一页版本</Button>
        </Space>}
      </div>}
    </Card>

    <Card
      title={<Space>流程定义编辑器{viewingVersion && <Tag color="orange">正在只读查看 v{viewingVersion.version_no}{viewingVersion.version_status === 0 ? '（草稿）' : ''}</Tag>}{draftDirty && <Tag color="blue">有未保存修改</Tag>}{!draftDirty && savedDraftVersionNo && <Tag color="green">草稿 v{savedDraftVersionNo} 已保存</Tag>}</Space>}
      extra={<Space wrap>
        <Segmented value={mode} onChange={(value) => switchMode(value as 'visual' | 'json')} options={[{ value: 'visual', label: '可视化' }, { value: 'json', label: 'JSON' }]} />
        {viewingVersion && <Button size="small" type="dashed" onClick={editAsNewVersion}>基于此版本编辑</Button>}
        <Button size="small" icon={<CopyOutlined />} onClick={copyDefinition}>复制</Button>
        <Button size="small" icon={<DownloadOutlined />} onClick={exportDefinition}>导出</Button>
        <Button size="small" icon={<UploadOutlined />} onClick={() => fileRef.current?.click()}>导入</Button>
        <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void importDefinition(file);
          e.target.value = '';
        }} />
        <PermButton loading={busy} perm={PERM.definitionDraft} disabled={!!viewingVersion}
          title={viewingVersion ? '历史版本只读；请先点击“基于此版本编辑”' : undefined}
          onClick={() => void saveDraft()}>保存草稿</PermButton>
        <PermButton icon={<SafetyCertificateOutlined />} loading={busy} perm={PERM.definitionValidate} onClick={() => void validate()}>校验</PermButton>
        <PermButton type="primary" icon={<CloudUploadOutlined />} loading={busy} perm={PERM.definitionPublish} disabled={!result?.valid} onClick={() => void publish()}>{viewingVersion ? '以此内容发布新版本' : '发布'}</PermButton>
      </Space>}
    >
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
    </Card>
    {error && <Alert type="error" showIcon message="请求或 JSON 解析失败" description={error} />}
    {result && <Alert
      type={result.valid ? 'success' : 'error'}
      showIcon
      icon={result.valid ? <CheckCircleOutlined /> : undefined}
      message={result.valid ? '定义校验通过' : `发现 ${result.errors.length} 个错误`}
      description={result.digest ? `规范化摘要：${result.digest}` : undefined}
    />}
    {issues.length > 0 && <Card title="校验问题" size="small">
      <Table
        rowKey={(issue) => `${issue.code}-${issue.path}-${issue.message}`}
        dataSource={issues}
        pagination={false}
        size="small"
        columns={[
          { title: '级别', dataIndex: 'severity', width: 90, render: (severity: string) => <Tag color={severity === 'error' ? 'error' : 'warning'}>{severity}</Tag> },
          { title: '错误码', dataIndex: 'code', width: 210 },
          { title: '路径', dataIndex: 'path', width: 260, ellipsis: true },
          { title: '说明', dataIndex: 'message' },
          {
            title: '定位', width: 80, render: (_, issue: ValidationIssue) => <Button size="small" type="link" onClick={() => {
              setMode('visual');
              globalThis.setTimeout(() => {
                if (!designerRef.current?.selectIssue(issue)) message.info('该问题没有可定位节点，请按 JSON 路径检查');
              }, 0);
            }}>定位</Button>,
          },
        ]}
      />
    </Card>}
    <Card size="small" title="定义试跑" extra={<Typography.Text type="secondary">内核求值 · 不保存、不发布、无真实副作用</Typography.Text>}>
      <DefinitionTrialPanel buildDefinition={parse} readOnly={!!viewingVersion} />
    </Card>
    {published && <Alert type="success" showIcon message={`已发布：${published}`} />}
    {selectedDefinition && versions.length > 1 && <DefinitionVersionDiff
      appCode={selectedDefinition.app_code}
      definitionId={selectedDefinition.id}
      versions={versions}
    />}
    <PermRegion perm={PERM.endpointPage}>
      <EndpointSettings appCode={appCode} />
    </PermRegion>
    </Space>
    <Modal
      open={!!deleteTarget}
      title={`删除 ${deleteTarget?.process_key ?? ''}？`}
      okText="确认删除"
      cancelText="取消"
      okButtonProps={{ danger: true }}
      confirmLoading={deleting}
      cancelButtonProps={{ disabled: deleting }}
      closable={!deleting}
      mask={{ closable: !deleting }}
      keyboard={!deleting}
      onOk={() => void confirmRemove()}
      onCancel={cancelRemove}
      destroyOnHidden
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Typography.Text type="warning">有实例或子流程引用时服务会拒绝删除；建议停用。</Typography.Text>
        <Input.TextArea
          rows={3}
          value={deleteReason}
          placeholder="删除原因（必填）"
          onChange={(event) => { setDeleteReason(event.target.value); setDeleteError(undefined); }}
        />
        <AuditPasswordInput
          value={deletePassword}
          onChange={(value) => { setDeletePassword(value); setDeleteError(undefined); }}
          disabled={deleting}
        />
        {deleteError && <Alert type="error" showIcon message={deleteError} />}
      </Space>
    </Modal>
  </>;
}
