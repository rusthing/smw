// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntdApp, ConfigProvider } from 'antd';
import DefinitionsPage from './DefinitionsPage';
import { PermissionProvider } from '../auth/PermissionContext';

const mocks = vi.hoisted(() => ({
  definitions: vi.fn(),
}));

vi.mock('../api/workflow', () => ({
  workflowApi: {
    definitions: mocks.definitions,
    versions: vi.fn(),
  },
}));
vi.mock('../designer', () => ({
  ProcessDesigner: () => <div>designer-preview</div>,
}));
vi.mock('./EndpointSettings', () => ({ default: () => null }));
vi.mock('./DefinitionVersionDiff', () => ({ default: () => null }));
vi.mock('./DefinitionTrialPanel', () => ({ default: () => null }));
vi.mock('../auth/AuditPasswordInput', () => ({ AuditPasswordInput: () => null }));

beforeEach(() => {
  window.localStorage.clear();
  mocks.definitions.mockResolvedValue({ items: [], total: 0 });
});

describe('DefinitionsPage 请假示例入口', () => {
  it('点击后载入同一份可编辑 JSON', async () => {
    render(
      <ConfigProvider theme={{ token: { motion: false } }}>
        <AntdApp>
          <PermissionProvider initialPermUrns={[]}>
            <DefinitionsPage />
          </PermissionProvider>
        </AntdApp>
      </ConfigProvider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: '请假示例' }));
    fireEvent.click(screen.getByRole('radio', { name: 'JSON' }));

    const editor = document.querySelector('textarea.smw-definition-editor');
    expect(editor).toBeInstanceOf(HTMLTextAreaElement);
    await waitFor(() => {
      expect((editor as HTMLTextAreaElement).value).toContain('"process_key": "leave-request"');
      expect((editor as HTMLTextAreaElement).value).toContain('general_manager_approval_task');
      expect((editor as HTMLTextAreaElement).value).toContain('"days"');
    });
  });
});
