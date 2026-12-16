// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntdApp, ConfigProvider } from 'antd';
import DefinitionsPage from './DefinitionsPage';
import { PermissionProvider } from '../auth/PermissionContext';

const mocks = vi.hoisted(() => ({ definitions: vi.fn() }));

vi.mock('../api/workflow', () => ({
  workflowApi: { definitions: mocks.definitions, versions: vi.fn() },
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
        <PermissionProvider initialPermUrns={[]}>
          <DefinitionsPage />
        </PermissionProvider>
      </AntdApp>
    </ConfigProvider>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  mocks.definitions.mockReset();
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
});
