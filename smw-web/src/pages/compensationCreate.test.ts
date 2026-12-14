import { afterEach, describe, expect, it, vi } from 'vitest';
import reasonVectors from './compensationReasonVectors.json';
import { workflowApi } from '../api/workflow';
import { SmwApiError } from '../api/client';
import type { CompensationCreateResult } from '../api/types';
import {
  COMPENSATION_CREATE_BUSY_KEY, COMPENSATION_CREATE_REASON_REQUIRED,
  COMPENSATION_CREATE_REASON_TOO_LONG, compensationCreateDisabled,
  compensationCreateFailureText, compensationCreateSuccessText,
  executeCompensationCreate, normalizeCompensationReason, validateCompensationReason,
} from './compensationCreate';

function createdResult(overrides: Partial<CompensationCreateResult> = {}): CompensationCreateResult {
  return {
    job_ids: ['9007199254740993', '9007199254740995'],
    created_count: 2,
    existing_job_ids: ['9007199254740997'],
    existing_count: 1,
    ...overrides,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('validateCompensationReason', () => {
  it('拒绝缺失、空白和非字符串原因', () => {
    for (const value of [undefined, null, '', '   ', '\n\t']) {
      expect(validateCompensationReason(value)).toEqual({
        ok: false, message: COMPENSATION_CREATE_REASON_REQUIRED,
      });
    }
    expect(validateCompensationReason(42).ok).toBe(false);
  });

  it('trim 后按 Unicode 码点执行 500 字上限，emoji 不按 UTF-16 单元误判', () => {
    expect(validateCompensationReason('  已确认正向动作成功，执行补偿  \n')).toEqual({
      ok: true, reason: '已确认正向动作成功，执行补偿',
    });
    expect(validateCompensationReason('原 因'.padEnd(499, 'x')).ok).toBe(true);
    expect(validateCompensationReason('x'.repeat(500))).toEqual({ ok: true, reason: 'x'.repeat(500) });
    expect(validateCompensationReason(`  ${'x'.repeat(500)}  `)).toEqual({
      ok: true, reason: 'x'.repeat(500),
    });
    expect(validateCompensationReason('x'.repeat(501))).toEqual({
      ok: false, message: COMPENSATION_CREATE_REASON_TOO_LONG,
    });
    const emoji300 = '😀'.repeat(300);
    expect(emoji300.length).toBe(600);
    expect(validateCompensationReason(`  ${emoji300}  `)).toEqual({ ok: true, reason: emoji300 });
    expect(validateCompensationReason('😀'.repeat(501))).toEqual({
      ok: false, message: COMPENSATION_CREATE_REASON_TOO_LONG,
    });
  });
  it('与 Rust 共享显式 Unicode White_Space 向量，不使用原生 trim 集合', () => {
    const cps = [...reasonVectors.whiteSpaceCodePoints, ...reasonVectors.notWhiteSpaceCodePoints];
    for (const cp of cps) {
      const ch = String.fromCodePoint(cp);
      const expected = reasonVectors.whiteSpaceCodePoints.includes(cp) ? '' : ch;
      expect(normalizeCompensationReason(`${ch}原因${ch}`), `U+${cp.toString(16)}`).toBe(
        expected === '' ? '原因' : `${ch}原因${ch}`,
      );
      expect(normalizeCompensationReason(ch.repeat(2)), `strip U+${cp.toString(16)}`).toBe(expected.repeat(2));
    }
    for (const sample of reasonVectors.samples) {
      expect(normalizeCompensationReason(sample.raw), sample.name).toBe(sample.normalized);
      expect(Array.from(sample.normalized).length, sample.name).toBe(sample.length);
    }
    const n85Boundary = `  \u0085${'x'.repeat(500)}\u0085  `;
    expect(validateCompensationReason(n85Boundary)).toEqual({ ok: true, reason: 'x'.repeat(500) });
    const bomAround500 = `\uFEFF${'x'.repeat(500)}\uFEFF`;
    expect(validateCompensationReason(bomAround500)).toEqual({
      ok: false, message: COMPENSATION_CREATE_REASON_TOO_LONG,
    });
    const bomOnly = validateCompensationReason('\uFEFF');
    expect(bomOnly.ok).toBe(true);
    if (bomOnly.ok) expect(bomOnly.reason).toBe('\uFEFF');
  });
});

describe('compensation create availability and feedback', () => {
  it('缺少实例或已有任意运维操作时禁用创建，提交 key 固定', () => {
    expect(compensationCreateDisabled(undefined, '9007199254740993')).toBe(false);
    expect(compensationCreateDisabled(undefined, undefined)).toBe(true);
    expect(compensationCreateDisabled(COMPENSATION_CREATE_BUSY_KEY, '9007199254740993')).toBe(true);
    expect(compensationCreateDisabled('job-1:pause', '9007199254740993')).toBe(true);
  });

  it('区分新增、全部已存在和没有可补偿动作', () => {
    expect(compensationCreateSuccessText(createdResult())).toBe('补偿计划已生成：新增 2 条，已有 1 条补偿作业');
    expect(compensationCreateSuccessText(createdResult({
      job_ids: [], created_count: 0, existing_count: 3,
    }))).toBe('没有新增，已有 3 条补偿计划');
    expect(compensationCreateSuccessText(createdResult({
      job_ids: [], created_count: 0, existing_job_ids: [], existing_count: 0,
    }))).toContain('没有新增，已有 0 条补偿计划');
  });

  it('失败文案保留后端错误码与详情', () => {
    const cause = new SmwApiError('实例状态不允许', 'SMW_INSTANCE_STATUS_INVALID', 409);
    expect(compensationCreateFailureText(cause)).toBe('SMW_INSTANCE_STATUS_INVALID: 实例状态不允许');
    expect(compensationCreateFailureText(new Error('网络中断'))).toBe('网络中断');
  });
});

describe('executeCompensationCreate', () => {
  it('使用当前字符串实例和应用域提交，成功后先刷新审计历史并等待补偿列表', async () => {
    const result = createdResult();
    const create = vi.fn(async () => result);
    const refreshCompensations = vi.fn(async () => undefined);
    const refreshAuditAndHistory = vi.fn();

    const returned = await executeCompensationCreate({
      instanceId: '9007199254740993', appCode: 'demo', reason: '已排障',
    }, { create, refreshCompensations, refreshAuditAndHistory });

    expect(returned).toBe(result);
    expect(create).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledWith('9007199254740993', {
      app_code: 'demo', reason: '已排障',
    });
    expect(refreshAuditAndHistory).toHaveBeenCalledWith(result);
    expect(refreshCompensations).toHaveBeenCalledWith('9007199254740993');
    expect(refreshAuditAndHistory.mock.invocationCallOrder[0])
      .toBeLessThan(refreshCompensations.mock.invocationCallOrder[0]);
  });

  it('created_count=0 的成功响应仍刷新，因为后端同事务写审计', async () => {
    const result = createdResult({ job_ids: [], created_count: 0 });
    const refreshCompensations = vi.fn(async () => undefined);
    const refreshAuditAndHistory = vi.fn();

    await executeCompensationCreate({
      instanceId: '9007199254740993', appCode: 'demo', reason: '再次扫描',
    }, {
      create: async () => result, refreshCompensations, refreshAuditAndHistory,
    });

    expect(refreshAuditAndHistory).toHaveBeenCalledOnce();
    expect(refreshCompensations).toHaveBeenCalledOnce();
  });

  it('创建失败时不触发成功刷新，并把原错误交给页面保持弹窗', async () => {
    const cause = new SmwApiError('生成冲突', 'SMW_COMPENSATION_CREATE_CONFLICT', 409);
    const refreshCompensations = vi.fn(async () => undefined);
    const refreshAuditAndHistory = vi.fn();

    await expect(executeCompensationCreate({
      instanceId: '9007199254740993', appCode: 'demo', reason: '已排障',
    }, {
      create: async () => { throw cause; }, refreshCompensations, refreshAuditAndHistory,
    })).rejects.toBe(cause);
    expect(refreshCompensations).not.toHaveBeenCalled();
    expect(refreshAuditAndHistory).not.toHaveBeenCalled();
  });
});

describe('workflowApi.createCompensations', () => {
  it('调用 compensate 路径并保留全部字符串 ID 与计数', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(
      JSON.stringify({
        result: 1,
        extra: {
          job_ids: ['4250138501381091328'],
          created_count: 1,
          existing_job_ids: ['9007199254740993', '9007199254740995'],
          existing_count: 2,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const result = await workflowApi.createCompensations('9007199254740993', {
      app_code: 'demo', reason: '业务回滚',
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/smw/instance/9007199254740993/compensate');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ app_code: 'demo', reason: '业务回滚' });
    expect(result).toEqual({
      job_ids: ['4250138501381091328'],
      created_count: 1,
      existing_job_ids: ['9007199254740993', '9007199254740995'],
      existing_count: 2,
    } satisfies CompensationCreateResult);
    expect(typeof result.job_ids[0]).toBe('string');
    expect(typeof result.existing_job_ids[0]).toBe('string');
  });
});
