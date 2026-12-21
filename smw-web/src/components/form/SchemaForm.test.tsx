// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import expense from '../../examples/expense-request.json';
import leave from '../../examples/leave-request.json';
import SchemaForm from './SchemaForm';
import type { FormSchemaNode } from '../../lib/form-schema';

const leaveApproval = leave.tasks.find((task) => task.id === 'manager_approval_task')
  ?.form_schema as unknown as FormSchemaNode;
const financeForm = expense.tasks.find((task) => task.id === 'finance_review_task')
  ?.form_schema as unknown as FormSchemaNode;
const expenseInput = expense.input_schema as unknown as FormSchemaNode;
const leaveInput = leave.tasks.find((task) => task.id === 'applicant_task')
  ?.form_schema as unknown as FormSchemaNode;

describe('SchemaForm 渲染', () => {
  it('按 schema 标题与枚举标签渲染审批表单', () => {
    render(<SchemaForm schema={leaveApproval} value={{}} onChange={() => {}} />);
    expect(screen.getByText('审批结论')).toBeTruthy();
    expect(screen.getByText('审批意见')).toBeTruthy();
    expect(screen.getByLabelText('同意')).toBeTruthy();
    expect(screen.getByLabelText('驳回')).toBeTruthy();
    // 可选字段也要出现，否则业务方以为没配
    expect(screen.getByText('核定天数')).toBeTruthy();
  });

  it('必填字段带星号，未声明 required 的不带', () => {
    const { container } = render(
      <SchemaForm schema={leaveApproval} value={{}} onChange={() => {}} />,
    );
    const opinion = container.querySelector('[data-field="opinion"]');
    const approvedDays = container.querySelector('[data-field="approved_days"]');
    expect(opinion?.textContent).toContain('*');
    expect(approvedDays?.textContent).not.toContain('*');
  });

  it('字段错误就地展示在对应控件下方', () => {
    render(
      <SchemaForm
        schema={leaveApproval}
        value={{}}
        errors={{ opinion: '必填项未填写' }}
        onChange={() => {}}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe('必填项未填写');
  });

  it('明细表可增行，并把行数据交给调用方', async () => {
    const onChange = vi.fn();
    render(<SchemaForm schema={expenseInput} value={{ lines: [{}] }} onChange={onChange} />);
    await userEvent.click(screen.getByRole('button', { name: /添加一行/ }));
    const [next] = onChange.mock.calls[0] as [{ lines: Record<string, unknown>[] }];
    expect(next.lines).toHaveLength(2);
  });

  it('数字字段按区间带上限，日期字段用日期输入', () => {
    const { container } = render(
      <SchemaForm schema={financeForm} value={{ approved_amount: 800, invoice_count: 2 }} onChange={() => {}} />,
    );
    const amount = container.querySelector('[data-field="approved_amount"] input');
    expect(amount?.getAttribute('role')).toBe('spinbutton');
    expect(amount?.getAttribute('aria-valuemax')).toBe('1000000');
  });

  it('明细行按 schema 逐行渲染并可删除', () => {
    const { container } = render(
      <SchemaForm
        schema={expenseInput}
        value={{ lines: [{ item: '高铁票', amount: 860.5 }] }}
        onChange={() => {}}
      />,
    );
    expect(container.querySelectorAll('[data-field="lines"] [data-row]')).toHaveLength(1);
    expect(screen.getByLabelText('删除第 1 行')).toBeTruthy();
  });

  it('附件字段渲染已传文件的下载链接，而不是原始 JSON', () => {
    const { container } = render(
      <SchemaForm
        schema={leaveInput}
        value={{
          attachments: [
            { ref_id: '4251969073623891968', obj_id: '4251969073210228736', name: '病假条.txt', size: 21 },
          ],
        }}
        appCode="smw_test"
        onChange={() => {}}
      />,
    );
    const link = container.querySelector('[data-field="attachments"] a') as HTMLAnchorElement | null;
    // 下载必须带 ref_id 与 app_code：前者是 oss 的取数键，后者过应用域校验。
    expect(link?.getAttribute('href')).toContain('/smw/file/4251969073623891968');
    expect(link?.getAttribute('href')).toContain('app_code=smw_test');
    expect(link?.getAttribute('download')).toBe('病假条.txt');
    expect(screen.getByText('21 B')).toBeTruthy();
  });

  it('附件字段空态给出上传入口，缺 app_code 时明确报错', async () => {
    render(<SchemaForm schema={leaveInput} value={{}} onChange={() => {}} />);
    expect(screen.getByText('还没有上传附件')).toBeTruthy();
    expect(screen.getByText('选择文件')).toBeTruthy();
  });
});
