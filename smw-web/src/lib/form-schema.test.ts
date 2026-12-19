import { describe, expect, it } from 'vitest';
import expense from '../examples/expense-request.json';
import leave from '../examples/leave-request.json';
import {
  compactForm, errorFor, initialFormValue, isFormSchema, isPlainDate,
  parseViolations, toErrorMap, validateForm,
} from './form-schema';
import type { FormSchemaNode } from './form-schema';

const expenseSchema = expense.input_schema as unknown as FormSchemaNode;
const financeForm = expense.tasks.find((task) => task.id === 'finance_review_task')
  ?.form_schema as unknown as FormSchemaNode;
const leaveApproval = leave.tasks.find((task) => task.id === 'manager_approval_task')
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
