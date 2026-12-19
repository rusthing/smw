import { describe, expect, it } from 'vitest';
import expenseRequestExample from '../examples/expense-request.json';
import purchaseRequestExample from '../examples/purchase-request.json';

describe('办公单据示例', () => {
  it('报销单：金额分档路由，财务复核表单要求核定金额与发票张数', () => {
    expect(expenseRequestExample.process_key).toBe('expense-claim');
    expect(expenseRequestExample.input_schema.required).toEqual(
      expect.arrayContaining(['employee_id', 'expense_type', 'total_amount', 'invoice_date', 'lines']),
    );
    expect(expenseRequestExample.transitions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'submit_large', target: 'cfo_approval' }),
      expect.objectContaining({ id: 'submit_small', target: 'manager_approval' }),
      expect.objectContaining({ id: 'finance_approve', target: 'paid' }),
    ]));
    const finance = expenseRequestExample.tasks.find((task) => task.id === 'finance_review_task');
    expect(finance?.form_schema?.required).toEqual(
      ['decision', 'approved_amount', 'invoice_count'],
    );
    expect(finance?.form_schema?.properties?.approved_amount).toMatchObject({ type: 'number' });
  });

  it('采购单：主管审批后采购询价，办理表单要求供应商与到货日期', () => {
    expect(purchaseRequestExample.process_key).toBe('purchase-request');
    expect(purchaseRequestExample.input_schema.required).toEqual(
      expect.arrayContaining(['applicant_id', 'item_name', 'quantity', 'budget_amount', 'needed_by']),
    );
    expect(purchaseRequestExample.transitions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'manager_approve', target: 'procurement_review' }),
      expect.objectContaining({ id: 'procurement_approve', target: 'approved' }),
      expect.objectContaining({ id: 'procurement_reject', target: 'rejected' }),
    ]));
    const review = purchaseRequestExample.tasks.find((task) => task.id === 'procurement_review_task');
    expect(review?.form_schema?.required).toEqual(
      ['decision', 'supplier', 'quote_amount', 'expected_date'],
    );
    expect(review?.form_schema?.properties?.expected_date).toMatchObject({ format: 'date' });
  });

  it('每张单据的审批节点都带办理表单，发起表单禁止额外字段', () => {
    for (const example of [expenseRequestExample, purchaseRequestExample]) {
      expect(example.input_schema.additionalProperties).toBe(false);
      for (const task of example.tasks) {
        expect(task.form_schema?.type).toBe('object');
        expect(task.form_schema?.required?.length).toBeGreaterThan(0);
        expect(task.form_schema?.additionalProperties).toBe(false);
      }
    }
  });
});
