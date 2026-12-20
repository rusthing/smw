import { describe, expect, it } from 'vitest';
import expense from '../examples/expense-request.json';
import leave from '../examples/leave-request.json';
import {
  applyFormPrefill, compactForm, errorFor, initialFormValue, isFormSchema, isPlainDate,
  parseViolations, toErrorMap, validateForm,
} from './form-schema';
import type { FormSchemaNode } from './form-schema';

const expenseSchema = expense.input_schema as unknown as FormSchemaNode;
const financeForm = expense.tasks.find((task) => task.id === 'finance_review_task')
  ?.form_schema as unknown as FormSchemaNode;
const leaveApproval = leave.tasks.find((task) => task.id === 'manager_approval_task')
  ?.form_schema as unknown as FormSchemaNode;
/** 申请人环节：退回发起人重填时真正会预填的那张表。 */
const leaveApplicant = leave.tasks.find((task) => task.id === 'applicant_task')
  ?.form_schema as unknown as FormSchemaNode;

describe('表单 schema 契约', () => {
  it('识别真实单据的表单定义，拒绝空 schema', () => {
    expect(isFormSchema(financeForm)).toBe(true);
    expect(isFormSchema({ type: 'object', properties: {} })).toBe(false);
    expect(isFormSchema(undefined)).toBe(false);
    expect(isFormSchema([])).toBe(false);
  });

  it('开关与明细表有可用初始值，其余留空', () => {
    expect(initialFormValue(leaveApproval)).toEqual({ handover_done: false });
    expect(initialFormValue(expenseSchema)).toEqual({ lines: [] });
  });

  it('重填预填整表：历史值原样带回，schema 已删的字段丢弃，缺的退回默认', () => {
    const value = applyFormPrefill(leaveApplicant, {
      employee_id: 'e1',
      days: 2,
      reason: '家里有事',
      handover_done: true,
      legacy_field: '已下线字段',
    });
    expect(value.employee_id).toBe('e1');
    expect(value.days).toBe(2);
    // 不在申请人表单里的字段（审批环节的开关、已下线字段）都不带进来。
    expect(value).not.toHaveProperty('handover_done');
    expect(value).not.toHaveProperty('legacy_field');
    // 明细表逐行按 schema 合并，行内多余字段也不带上。
    const expense = applyFormPrefill(expenseSchema, {
      lines: [{ amount: 12, note: '打车', stale: 1 }],
    });
    expect(expense.lines).toEqual([{ amount: 12, note: '打车' }]);
    // 没有预填时退回默认初值，行为与改动前一致。
    expect(applyFormPrefill(leaveApplicant, null)).toEqual(initialFormValue(leaveApplicant));
  });

  it('必填未填、明细合计为空都会被拦下', () => {
    const violations = validateForm(expenseSchema, { employee_id: 'e1', lines: [] });
    const paths = violations.map((item) => item.path);
    expect(paths).toEqual(expect.arrayContaining(['expense_type', 'total_amount', 'invoice_date', 'lines']));
  });

  it('明细逐行校验，路径带下标', () => {
    const violations = validateForm(expenseSchema, {
      employee_id: 'e1',
      expense_type: 'travel',
      total_amount: 860.5,
      invoice_date: '2026-12-01',
      lines: [{ item: '高铁票', amount: 0 }],
    });
    expect(violations.map((item) => item.path)).toContain('lines[0].amount');
    expect(errorFor(toErrorMap(violations), 'lines')).toContain('不能小于');
  });

  it('枚举与日期格式在前端先挡一层', () => {
    expect(validateForm(expenseSchema, {
      employee_id: 'e1',
      expense_type: 'crypto',
      total_amount: 860.5,
      invoice_date: '2026-02-30',
      lines: [{ item: '高铁票', amount: 860.5 }],
    }).map((item) => item.path)).toEqual(
      expect.arrayContaining(['expense_type', 'invoice_date']),
    );
  });

  it('审批表单要求结论与意见，意见空白不算填', () => {
    expect(validateForm(leaveApproval, { decision: 'approve', opinion: '   ' })
      .map((item) => item.path)).toContain('opinion');
    expect(validateForm(leaveApproval, { decision: 'approve', opinion: '同意', approved_days: 2 }))
      .toEqual([]);
  });

  it('提交前清掉空的可选字段并修剪首尾空格', () => {
    expect(compactForm(leaveApproval, {
      decision: 'approve',
      opinion: '  同意  ',
      approved_days: undefined,
      handover_done: true,
    })).toEqual({ decision: 'approve', opinion: '同意', handover_done: true });
  });

  it('明细行里的空字段不会以空串提交', () => {
    expect(compactForm(expenseSchema, {
      employee_id: 'e1',
      expense_type: 'travel',
      total_amount: 860.5,
      invoice_date: '2026-12-01',
      remark: '   ',
      lines: [{ item: '高铁票', amount: 860.5, note: '' }],
    })).toEqual({
      employee_id: 'e1',
      expense_type: 'travel',
      total_amount: 860.5,
      invoice_date: '2026-12-01',
      lines: [{ item: '高铁票', amount: 860.5 }],
    });
  });

  it('后端 SMW_FORM_INVALID 消息能落回具体字段', () => {
    const violations = parseViolations('表单校验失败: $.opinion: 必填项未填写; $.lines[0].amount: 不能小于 0.01');
    expect(violations).toEqual([
      { path: 'opinion', message: '必填项未填写' },
      { path: 'lines[0].amount', message: '不能小于 0.01' },
    ]);
    expect(parseViolations('整单被拒')[0]).toEqual({ path: '', message: '整单被拒' });
  });

  it('日期校验按真实月份天数判断', () => {
    expect(isPlainDate('2024-02-29')).toBe(true);
    expect(isPlainDate('2026-02-29')).toBe(false);
    expect(isPlainDate('2026-13-01')).toBe(false);
    expect(isPlainDate('2026-4-1')).toBe(false);
  });
});
