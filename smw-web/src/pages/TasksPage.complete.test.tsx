// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { App as AntdApp, ConfigProvider } from 'antd';
import TasksPage from './TasksPage';
import { PermissionProvider } from '../auth/PermissionContext';
import { PERM } from '../auth/permissions';
import { SmwApiError } from '../api/client';
import leave from '../examples/leave-request.json';
import type { TaskDetail, TaskPage, TaskSummary } from '../api/types';

const mocks = vi.hoisted(() => ({
  api: {
    page: vi.fn(),
    detail: vi.fn(),
    complete: vi.fn(),
    operate: vi.fn(),
  },
}));

vi.mock('../api/tasks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/tasks')>();
  return { ...actual, taskApi: mocks.api };
});

vi.setConfig({ testTimeout: 60_000 });

const APP_CODE = 'smw_test';
const TASK_ID = '31';
const INSTANCE_ID = '77';

const approvalForm = leave.tasks.find((task) => task.id === 'manager_approval_task')
  ?.form_schema;

const task: TaskSummary = {
  id: TASK_ID,
  instance_id: INSTANCE_ID,
  process_key: 'leave-request',
  business_key: 'leave-2026-0001',
  task_definition_id: 'manager_approval_task',
  state_id: 'manager_approval',
  task_name: '主管审批',
  task_mode: 'single',
  status: 2,
  round_no: 1,
  assignee_id: '101',
  revision: 3,
};

const detail: TaskDetail = {
  task: {
    ...task,
    name: '主管审批',
    mode: 'single',
    form_schema: approvalForm as unknown as TaskDetail['task']['form_schema'],
  },
  subjects: [],
  audits: [],
};

function page(items: TaskSummary[]): TaskPage {
  return { items, total: items.length, limit: 20, offset: 0 } as TaskPage;
}

function renderPage() {
  return render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <AntdApp>
        <PermissionProvider initialPermUrns={Object.values(PERM)}>
          <MemoryRouter>
            <TasksPage />
          </MemoryRouter>
        </PermissionProvider>
      </AntdApp>
    </ConfigProvider>,
  );
}

async function openCompleteModal() {
  const row = await screen.findByRole('row', { name: /主管审批/ });
  fireEvent.click(within(row).getByRole('button', { name: /办\s*理/ }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('审批结论');
  return dialog;
}

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem('smw.tasks.appCode', APP_CODE);
  mocks.api.page.mockResolvedValue(page([task]));
  mocks.api.detail.mockResolvedValue(detail);
  mocks.api.complete.mockReset();
  mocks.api.operate.mockReset();
});

describe('任务办理表单', () => {
  it('按任务详情里的 form_schema 渲染办理表单，而不是 JSON 输入框', async () => {
    renderPage();
    const dialog = await openCompleteModal();
    expect(within(dialog).getByText('审批意见')).toBeTruthy();
    expect(within(dialog).getByLabelText('同意')).toBeTruthy();
    expect(within(dialog).queryByText('表单数据 JSON')).toBeNull();
    // 引擎侧的重复控件不再出现，填单人只面对一套表单
    expect(within(dialog).queryByPlaceholderText('请输入审批意见（可选）')).toBeNull();
  });

  it('必填未填时本地拦下，不发请求', async () => {
    renderPage();
    const dialog = await openCompleteModal();
    fireEvent.click(within(dialog).getByRole('button', { name: '提交办理' }));
    await waitFor(() => expect(mocks.api.complete).not.toHaveBeenCalled());
    expect(within(dialog).getAllByText('必填项未填写').length).toBeGreaterThan(0);
  });

  it('填完表单后按字段提交 form_data', async () => {
    mocks.api.complete.mockResolvedValue({ command_id: 'cmd-1' });
    renderPage();
    const dialog = await openCompleteModal();
    fireEvent.click(within(dialog).getByLabelText('同意'));
    const opinion = dialog.querySelector('[data-field="opinion"] textarea') as HTMLTextAreaElement;
    fireEvent.change(opinion, { target: { value: '同意，注意工作交接' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '提交办理' }));

    await waitFor(() => expect(mocks.api.complete).toHaveBeenCalledTimes(1));
    const [, , body] = mocks.api.complete.mock.calls[0] as [string, string, Record<string, unknown>];
    expect(mocks.api.complete.mock.calls[0][0]).toBe(INSTANCE_ID);
    expect(mocks.api.complete.mock.calls[0][1]).toBe(TASK_ID);
    expect(body.vote).toBe('approve');
    // 开关只有开/关两态，未改动也会带明确的 false 提交
    expect(body.form_data).toEqual({
      decision: 'approve',
      opinion: '同意，注意工作交接',
      handover_done: false,
    });
  });

  it('后端返回 SMW_FORM_INVALID 时把错误落回具体字段', async () => {
    mocks.api.complete.mockRejectedValue(
      new SmwApiError('表单校验失败: $.opinion: 至少 2 个字符', 'SMW_FORM_INVALID', 400),
    );
    renderPage();
    const dialog = await openCompleteModal();
    fireEvent.click(within(dialog).getByLabelText('同意'));
    const opinion = dialog.querySelector('[data-field="opinion"] textarea') as HTMLTextAreaElement;
    fireEvent.change(opinion, { target: { value: '同意' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '提交办理' }));

    await waitFor(() => expect(mocks.api.complete).toHaveBeenCalled());
    const field = dialog.querySelector('[data-field="opinion"]');
    await waitFor(() => expect(field?.textContent).toContain('至少 2 个字符'));
  });

  it('从桌面待办深链进来时直接打开该任务的详情，不用等列表命中', async () => {
    render(
      <ConfigProvider theme={{ token: { motion: false } }}>
        <AntdApp>
          <PermissionProvider initialPermUrns={Object.values(PERM)}>
            <MemoryRouter initialEntries={[`/tasks?app=${APP_CODE}&task=${TASK_ID}`]}>
              <TasksPage />
            </MemoryRouter>
          </PermissionProvider>
        </AntdApp>
      </ConfigProvider>,
    );
    await waitFor(() => expect(mocks.api.detail).toHaveBeenCalledWith(APP_CODE, TASK_ID));
    // 列表也切到了深链指定的应用域，不需要用户再手输一次
    await waitFor(() => expect(mocks.api.page).toHaveBeenCalledWith(
      expect.objectContaining({ app_code: APP_CODE, status: 'all' }),
    ));
    expect(await screen.findByText(`任务 · 主管审批`)).toBeTruthy();
  });
});
