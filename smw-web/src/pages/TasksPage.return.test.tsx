// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App as AntdApp, ConfigProvider } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import TasksPage from './TasksPage';
import { PermissionProvider } from '../auth/PermissionContext';
import { PERM } from '../auth/permissions';
import type { TaskDetail, TaskPage, TaskSummary } from '../api/types';

const mocks = vi.hoisted(() => ({
  page: vi.fn(),
  detail: vi.fn(),
  returnTargets: vi.fn(),
  returnTask: vi.fn(),
  complete: vi.fn(),
  operate: vi.fn(),
}));

vi.mock('../api/tasks', () => ({
  taskApi: {
    page: mocks.page,
    detail: mocks.detail,
    returnTargets: mocks.returnTargets,
    returnTask: mocks.returnTask,
    complete: mocks.complete,
    operate: mocks.operate,
  },
  createCommandId: () => 'cmd-return-test',
}));
vi.mock('./DelegateRulesPanel', () => ({ default: () => null }));

vi.setConfig({ testTimeout: 60_000 });

const APP_CODE = 'smw_test';
const TASK_ID = '910000000000000001';
const INSTANCE_ID = '920000000000000001';

const task: TaskSummary = {
  id: TASK_ID,
  instance_id: INSTANCE_ID,
  process_key: 'leave-request',
  business_key: 'LEAVE-1',
  task_definition_id: 'manager_approval_task',
  state_id: 'manager_approval',
  task_name: '经理审批',
  task_mode: 'single',
  status: 2,
  round_no: 1,
  assignee_id: '50',
  revision: 7,
};

const page: TaskPage = { items: [task], limit: 20, offset: 0 };

const detail: TaskDetail = {
  task: { ...task },
  subjects: [],
  audits: [],
};

function renderPage(permUrns: string[]) {
  return render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <AntdApp>
        <MemoryRouter initialEntries={[`/tasks?app=${APP_CODE}`]}>
          <PermissionProvider initialPermUrns={permUrns}>
            <TasksPage />
          </PermissionProvider>
        </MemoryRouter>
      </AntdApp>
    </ConfigProvider>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  vi.clearAllMocks();
  mocks.page.mockResolvedValue(page);
  mocks.detail.mockResolvedValue(detail);
  mocks.returnTargets.mockResolvedValue({
    current_state: 'manager_approval',
    targets: [
      {
        state_id: 'general_manager_approval',
        state_name: '总经理审批',
        task_definition_id: 'general_manager_approval_task',
        task_name: '总经理审批',
        handled_ms: 1_700_000_000_000,
      },
    ],
  });
  mocks.returnTask.mockResolvedValue({ command_id: 'cmd-return-test' });
});

describe('TasksPage 退回', () => {
  it('没有 taskReturn 权限时退回入口禁用且不发起任何请求', async () => {
    renderPage([PERM.taskComplete]);
    const row = await screen.findByRole('row', { name: new RegExp(TASK_ID) });
    const blocked = within(row).getAllByRole('button', { name: /退回/ })[0] as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
    expect(blocked.getAttribute('title')).toContain('缺少该操作权限');
    fireEvent.click(blocked);
    expect(mocks.returnTargets).not.toHaveBeenCalled();
  });

  it('打开退回弹窗即读取可退回环节，原因必填，填好后按选定环节提交', async () => {
    const user = userEvent.setup();
    renderPage([PERM.taskReturn]);

    const row = await screen.findByRole('row', { name: new RegExp(TASK_ID) });
    // 固定列会渲染两份单元格，按钮取第一个即可。
    fireEvent.click(within(row).getAllByRole('button', { name: /退回/ })[0]);

    await waitFor(() => expect(mocks.returnTargets).toHaveBeenCalledWith(INSTANCE_ID, TASK_ID, APP_CODE));
    // 只有一个候选环节时自动选中，省一次点击。
    expect(await screen.findByText(/总经理审批（总经理审批）/)).toBeTruthy();

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '确认退回' }));
    expect(await screen.findByText('退回必须填写原因')).toBeTruthy();
    expect(mocks.returnTask).not.toHaveBeenCalled();

    await user.type(within(dialog).getByPlaceholderText('例如：金额超出部门预算，请重新核定'), '  预算超标，请重新核定  ');
    fireEvent.click(within(dialog).getByRole('button', { name: '确认退回' }));

    await waitFor(() => expect(mocks.returnTask).toHaveBeenCalledTimes(1));
    expect(mocks.returnTask).toHaveBeenCalledWith(INSTANCE_ID, TASK_ID, {
      app_code: APP_CODE,
      command_id: 'cmd-return-test',
      expected_revision: 7,
      return_to: 'general_manager_approval',
      reason: '预算超标，请重新核定',
    });
  });
});
