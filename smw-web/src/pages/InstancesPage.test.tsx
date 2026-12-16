// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App as AntdApp, ConfigProvider } from 'antd';
import InstancesPage from './InstancesPage';
import { PermissionProvider } from '../auth/PermissionContext';
import { PERM } from '../auth/permissions';
import { SmwApiError } from '../api/client';
import type { CompensationCreateResult, InstanceDetail, InstanceSummary } from '../api/types';

const confirmEvents = vi.hoisted(() => ({
  afterOpenChange: undefined as ((open: boolean) => void) | undefined,
}));

const mocks = vi.hoisted(() => ({
  api: {
    instances: vi.fn(),
    instance: vi.fn(),
    compensations: vi.fn(),
    instanceLinks: vi.fn(),
    createCompensations: vi.fn(),
  },
}));

vi.mock('../api/workflow', () => ({ workflowApi: mocks.api }));
vi.mock('./InstanceMigration', () => ({ default: () => <div>migration-panel</div> }));
vi.mock('./InstanceAdminActions', () => ({ default: () => <div>admin-actions</div> }));
vi.mock('./CompensationJobModal', () => ({ default: () => null }));
vi.mock('./CommandHistoryPanel', () => ({
  default: ({ refreshToken }: { refreshToken?: number }) => (
    <div data-testid="command-refresh-token">{refreshToken ?? 0}</div>
  ),
}));
vi.mock('./InstanceRuntimePanel', () => ({
  default: ({ historyRefreshToken }: { historyRefreshToken?: number }) => (
    <div data-testid="history-refresh-token">{historyRefreshToken ?? 0}</div>
  ),
}));

vi.setConfig({ testTimeout: 60_000 });

const INSTANCE_ID = '9007199254740993';
const APP_CODE = 'app_page_test';

const summary: InstanceSummary = {
  id: INSTANCE_ID,
  app_code: APP_CODE,
  process_key: 'page_test',
  version_no: 1,
  status: 3,
  revision: 4,
  started_ms: 1_700_000_000_000,
  update_ms: 1_700_000_000_000,
};

const detail: InstanceDetail = {
  ...summary,
  app_code: APP_CODE,
  definition_version: 1,
  variables: {},
  active_states: [],
  history_states: {},
  completed_regions: [],
  accepted_events: [],
  depth: 0,
};

function createdResult(overrides: Partial<CompensationCreateResult> = {}): CompensationCreateResult {
  return {
    job_ids: ['4250138501381091328'],
    created_count: 1,
    existing_job_ids: [],
    existing_count: 0,
    ...overrides,
  };
}

/** 只观测真实 confirm 的开关生命周期，并消费 AntD 的关闭 Promise；不替换 onOk 或 Modal。 */
function ConfirmLifecycleBridge() {
  const { modal } = AntdApp.useApp();
  const originalConfirm = modal.confirm;
  useLayoutEffect(() => {
    modal.confirm = (config) => {
      const instance = originalConfirm({
        ...config,
        afterOpenChange: (open) => {
          config.afterOpenChange?.(open);
          confirmEvents.afterOpenChange?.(open);
        },
      });
      // antd useModal 只有 then 被访问后才把 onOk 的 rejection 留给调用方处理。
      void instance.then(() => undefined, () => undefined);
      return instance;
    };
    return () => { modal.confirm = originalConfirm; };
  }, [modal, originalConfirm]);
  return null;
}

function renderPage(permUrns: string[] = [PERM.compensationCreate]) {
  return render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <AntdApp>
        <ConfirmLifecycleBridge />
        <PermissionProvider initialPermUrns={permUrns}>
          <InstancesPage />
        </PermissionProvider>
      </AntdApp>
    </ConfigProvider>,
  );
}

async function openCompensationDialog(user: ReturnType<typeof userEvent.setup>) {
  const appInput = document.querySelector('#app_code') as HTMLInputElement;
  await user.clear(appInput);
  await user.type(appInput, APP_CODE);
  fireEvent.click(screen.getByRole('button', { name: /查\s*询/ }));
  await waitFor(() => expect(mocks.api.instances).toHaveBeenLastCalledWith(
    expect.objectContaining({ app_code: APP_CODE }),
  ));
  const row = await screen.findByRole('row', { name: new RegExp(INSTANCE_ID) });
  expect(screen.getByPlaceholderText('输入完整业务键')).toBeTruthy();
  expect(screen.getByText('业务键（精确匹配）')).toBeTruthy();
  await waitFor(() => {
    expect(window.localStorage.getItem('smw.tasks.appCode')).toBe(APP_CODE);
  });
  fireEvent.click(row);

  // 详情返回后 Drawer 会插入管控、命令和历史面板；首轮补偿/关联请求也会结束。
  // 等待这些渲染稳定后再查询按钮，不能复用加载前的按钮或 Drawer 节点。
  await screen.findByText('实例管控');
  await screen.findByText('暂无补偿作业');
  await screen.findByText('暂无子流程关联');
  await waitFor(() => expect(mocks.api.instance).toHaveBeenCalledWith(APP_CODE, INSTANCE_ID));

  let notifyOpened: (() => void) | undefined;
  const opened = new Promise<void>((resolve) => { notifyOpened = resolve; });
  confirmEvents.afterOpenChange = (open) => { if (open) notifyOpened?.(); };
  fireEvent.click(await screen.findByTestId('compensation-create'));
  await opened;
  confirmEvents.afterOpenChange = undefined;

  const title = await screen.findByText('生成补偿计划？', { selector: '.ant-modal-title' });
  const dialog = title.closest('[role="dialog"]') as HTMLElement;
  expect(dialog).toBeTruthy();
  const reason = within(dialog).getByPlaceholderText(/原因将写入审计日志/);
  const getConfirm = () => within(dialog).getByRole('button', { name: /确认生成/ });
  return { dialog, reason, getConfirm };
}

beforeEach(() => {
  window.localStorage.clear();
  confirmEvents.afterOpenChange = undefined;
  mocks.api.instances.mockResolvedValue({ items: [summary], total: 1, limit: 20, offset: 0 });
  mocks.api.instance.mockResolvedValue(detail);
  mocks.api.compensations.mockResolvedValue({ items: [] });
  mocks.api.instanceLinks.mockResolvedValue({ items: [] });
  mocks.api.createCompensations.mockResolvedValue(createdResult());
});

describe('InstancesPage compensation create', () => {
  it('无 compensationCreate 权限时真实按钮禁用且带权限说明', async () => {
    renderPage([]);
    const row = await screen.findByRole('row', { name: new RegExp(INSTANCE_ID) });
    fireEvent.click(row);
    const button = await screen.findByTestId('compensation-create') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.getAttribute('title')).toContain('缺少该操作权限');
  });

  it('空白原因不调用 API；有效原因使用当前 app 和字符串实例 ID 提交', async () => {
    const user = userEvent.setup();
    renderPage();
    const { reason, getConfirm } = await openCompensationDialog(user);

    fireEvent.click(getConfirm());
    expect(await screen.findByText('请填写生成补偿的原因')).toBeTruthy();
    expect(mocks.api.createCompensations).not.toHaveBeenCalled();

    await user.type(reason, '  页面确认的补偿依据  ');
    fireEvent.click(getConfirm());
    await waitFor(() => expect(mocks.api.createCompensations).toHaveBeenCalledTimes(1));
    expect(mocks.api.createCompensations).toHaveBeenCalledWith(INSTANCE_ID, {
      app_code: APP_CODE,
      reason: '页面确认的补偿依据',
    });
    expect(await screen.findByText(/新增 1 条/)).toBeTruthy();
  });

  it('创建进行中重复确认只提交一次，成功后刷新补偿、命令、历史和详情', async () => {
    const user = userEvent.setup();
    let resolveCreate: (value: CompensationCreateResult) => void = () => undefined;
    mocks.api.createCompensations.mockReturnValue(new Promise<CompensationCreateResult>((resolve) => {
      resolveCreate = resolve;
    }));
    renderPage();
    const { reason, getConfirm } = await openCompensationDialog(user);
    await user.type(reason, '并发提交测试');

    fireEvent.click(getConfirm());
    await waitFor(() => expect(mocks.api.createCompensations).toHaveBeenCalledTimes(1));
    fireEvent.click(getConfirm());
    fireEvent.click(getConfirm());
    expect(mocks.api.createCompensations).toHaveBeenCalledTimes(1);

    resolveCreate(createdResult());
    await screen.findByText(/新增 1 条/);
    await waitFor(() => {
      expect(mocks.api.compensations).toHaveBeenCalledTimes(2);
      expect(mocks.api.instance).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByTestId('command-refresh-token').textContent).toBe('1');
    expect(screen.getByTestId('history-refresh-token').textContent).toBe('1');
  });

  it('created_count=0 的成功响应仍刷新补偿、命令、历史和详情', async () => {
    const user = userEvent.setup();
    mocks.api.createCompensations.mockResolvedValue(createdResult({
      job_ids: [],
      created_count: 0,
      existing_job_ids: ['4250138501381091328', '4250138501381091329'],
      existing_count: 2,
    }));
    renderPage();
    const { reason, getConfirm } = await openCompensationDialog(user);
    await user.type(reason, '重复扫描也要留痕');
    fireEvent.click(getConfirm());

    expect(await screen.findByText('没有新增，已有 2 条补偿计划')).toBeTruthy();
    await waitFor(() => {
      expect(mocks.api.compensations).toHaveBeenCalledTimes(2);
      expect(mocks.api.instance).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByTestId('command-refresh-token').textContent).toBe('1');
    expect(screen.getByTestId('history-refresh-token').textContent).toBe('1');
  });

  it('失败展示后端错误、保留弹窗且不执行成功刷新', async () => {
    const user = userEvent.setup();
    mocks.api.createCompensations.mockRejectedValue(
      new SmwApiError('生成冲突', 'SMW_COMPENSATION_CREATE_CONFLICT', 409),
    );
    renderPage();
    const { reason, getConfirm, dialog } = await openCompensationDialog(user);
    await user.type(reason, '预期失败');
    fireEvent.click(getConfirm());

    expect(await screen.findByText('SMW_COMPENSATION_CREATE_CONFLICT: 生成冲突')).toBeTruthy();
    await waitFor(() => expect(getConfirm().className).not.toContain('ant-btn-loading'));
    expect(mocks.api.createCompensations).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole('dialog')).toContain(dialog);
    expect(within(dialog).getByPlaceholderText(/原因将写入审计日志/)).toBe(reason);
    expect(mocks.api.compensations).toHaveBeenCalledTimes(1);
    expect(mocks.api.instance).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('command-refresh-token').textContent).toBe('0');
    expect(screen.getByTestId('history-refresh-token').textContent).toBe('0');
  });
});
