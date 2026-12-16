// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntdApp, ConfigProvider } from 'antd';
import DefinitionsPage from './DefinitionsPage';
import { PermissionProvider } from '../auth/PermissionContext';

const mocks = vi.hoisted(() => ({ definitions: vi.fn(), saveDraft: vi.fn(), versions: vi.fn() }));

vi.mock('../api/workflow', () => ({
  workflowApi: {
    definitions: mocks.definitions,
    saveDraft: mocks.saveDraft,
    versions: mocks.versions,
  },
}));
vi.mock('../designer', () => ({ ProcessDesigner: () => <div>designer-preview</div> }));
vi.mock('./EndpointSettings', () => ({ default: () => null }));
vi.mock('./DefinitionVersionDiff', () => ({ default: () => null }));
vi.mock('./DefinitionTrialPanel', () => ({ default: () => null }));
vi.mock('../auth/AuditPasswordInput', () => ({ AuditPasswordInput: () => null }));

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => { resolve = nextResolve; });
  return { promise, resolve };
}

function renderPage() {
  return render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <AntdApp>
        <PermissionProvider initialPermUrns={['POST:/smw/definition/draft', 'POST:/smw/definition/publish']}>
          <DefinitionsPage />
        </PermissionProvider>
      </AntdApp>
    </ConfigProvider>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  mocks.definitions.mockReset();
  mocks.saveDraft.mockReset();
  mocks.versions.mockReset();
});

describe('DefinitionsPage 查询竞态', () => {
  it('清空 app_code 后使旧请求失效，不回填上一应用域的定义', async () => {
    const oldRequest = deferred<{ items: Array<Record<string, unknown>>; total: number }>();
    mocks.definitions.mockReturnValueOnce(oldRequest.promise);
    renderPage();

    const appCodeInput = await screen.findByLabelText('定义查询应用域 app_code');
    await waitFor(() => expect(mocks.definitions).toHaveBeenCalledTimes(1));

    fireEvent.change(appCodeInput, { target: { value: '' } });
    await waitFor(() => expect((screen.getByLabelText('定义查询应用域 app_code') as HTMLInputElement).value).toBe(''), { timeout: 15_000 });

    await act(async () => {
      oldRequest.resolve({
        items: [{
          id: '9007199254740993', app_code: 'old_app', process_key: 'old-flow',
          name: '旧应用流程', enabled: true, update_ms: 1,
        }],
        total: 1,
      });
      await oldRequest.promise;
    });

    expect(screen.queryByText('old-flow')).toBeNull();
    expect(screen.queryByText('旧应用流程')).toBeNull();
    expect(screen.getByText('当前条件下暂无流程定义')).toBeTruthy();
    expect(mocks.definitions).toHaveBeenCalledTimes(1);
  });

  it('保存草稿期间切换应用域，旧响应不再刷新旧列表或版本', async () => {
    const saveRequest = deferred<{ definition_id: string; version_id: string; version_no: number; normalized_hash: string }>();
    mocks.definitions.mockResolvedValue({ items: [], total: 0 });
    mocks.saveDraft.mockReturnValueOnce(saveRequest.promise);
    renderPage();

    const appCodeInput = await screen.findByLabelText('定义查询应用域 app_code');
    await waitFor(() => expect(mocks.definitions).toHaveBeenCalledTimes(1));
    const saveButton = await screen.findByRole('button', { name: '保存草稿' });
    fireEvent.click(saveButton);
    await waitFor(() => expect(mocks.saveDraft).toHaveBeenCalledTimes(1));

    fireEvent.change(appCodeInput, { target: { value: 'new_app' } });
    await waitFor(() => expect((screen.getByLabelText('定义查询应用域 app_code') as HTMLInputElement).value).toBe('new_app'), { timeout: 15_000 });
    await waitFor(() => expect(mocks.definitions).toHaveBeenCalledTimes(2));

    await act(async () => {
      saveRequest.resolve({ definition_id: '9007199254740993', version_id: 'v1', version_no: 1, normalized_hash: 'h' });
      await saveRequest.promise;
    });
    await new Promise(resolve => setTimeout(resolve, 100));

    expect(mocks.definitions).toHaveBeenCalledTimes(2);
    expect(mocks.definitions.mock.calls.map(call => call[0].app_code)).toEqual(['demo', 'new_app']);
    expect(mocks.versions).not.toHaveBeenCalled();
  });
});
