import { describe, expect, it } from 'vitest';
import type { AdmMenuContract } from '@/lib/adm-contract';
import { titleOfPath } from './title';

function menu(path: string, name: string, overrides: Partial<AdmMenuContract> = {}): AdmMenuContract {
  return { id: path, path, name, linkType: 1, ...overrides } as AdmMenuContract;
}

describe('titleOfPath', () => {
  it('静态路径优先', () => {
    expect(titleOfPath('/', [])).toBe('状态机工作流');
    expect(titleOfPath('/profile', [])).toBe('个人中心');
    expect(titleOfPath('/login', [])).toBe('登录');
  });

  it('取最长匹配前缀，避免短前缀盖掉子页面', () => {
    const menus = [menu('/instances', '流程实例'), menu('/instances/detail', '实例详情')];
    expect(titleOfPath('/instances/detail/42', menus)).toBe('实例详情');
    expect(titleOfPath('/instances', menus)).toBe('流程实例');
  });

  it('忽略非路由菜单与已禁用菜单，匹配不到时用应用名兜底', () => {
    const menus = [menu('/ops', '运维中心', { enabled: false }), menu('/tasks', '待办中心', { linkType: 2 })];
    expect(titleOfPath('/ops', menus)).toBe('状态机工作流');
    expect(titleOfPath('/unknown', menus)).toBe('状态机工作流');
  });
});
