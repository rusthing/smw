import { describe, expect, it } from 'vitest';
import {
  appCodeError, crossAppError, nextOffsetCanLoadMore,
  processKeyError, reasonError, subjectError,
} from './authzModel';

describe('授权表单校验', () => {
  it('接受后端支持的可信主体语法并拒绝空 ID 或未知类型', () => {
    expect(subjectError(' user:0 ')).toBeUndefined();
    expect(subjectError('role:order-approver')).toBeUndefined();
    expect(subjectError('org:42')).toBeUndefined();
    expect(subjectError('delegation:9')).toBeUndefined();
    expect(subjectError('service:order-worker')).toBeUndefined();
    expect(subjectError('user:')).toMatch(/主体格式/);
    expect(subjectError('admin:1')).toMatch(/主体格式/);
    expect(subjectError('')).toMatch(/请填写/);
  });

  it('校验 app_code、process_key 与必填原因', () => {
    expect(appCodeError(' demo ')).toBeUndefined();
    expect(appCodeError(' ')).toMatch(/app_code/);
    expect(processKeyError('*')).toBeUndefined();
    expect(processKeyError('order.*')).toMatch(/部分通配符/);
    expect(processKeyError('')).toMatch(/process_key/);
    expect(reasonError(' 工单 123 ')).toBeUndefined();
    expect(reasonError('   ')).toMatch(/原因/);
  });

  it('按 UTF-8 字节而不是字符数执行后端长度限制', () => {
    expect(reasonError('原'.repeat(166))).toBeUndefined();
    expect(reasonError('原'.repeat(167))).toMatch(/500 字节/);
  });

  it('拒绝同应用跨应用授权，允许不同应用', () => {
    expect(crossAppError('demo', 'demo')).toMatch(/同应用/);
    expect(crossAppError('demo', 'other')).toBeUndefined();
  });
});

describe('无 total 时的分页判断', () => {
  it('有 total 时按精确总数判断', () => {
    expect(nextOffsetCanLoadMore(45, 40, 20, 5)).toBe(false);
    expect(nextOffsetCanLoadMore(46, 40, 20, 5)).toBe(true);
  });

  it('没有 total 时仅在本页取满时允许尝试下一页，不伪造总数', () => {
    expect(nextOffsetCanLoadMore(undefined, 0, 20, 20)).toBe(true);
    expect(nextOffsetCanLoadMore(undefined, 0, 20, 19)).toBe(false);
    expect(nextOffsetCanLoadMore(undefined, 0, 20, 0)).toBe(false);
  });
});
