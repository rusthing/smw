import { describe, expect, it } from 'vitest';
import leaveRequestExample from '../examples/leave-request.json';

describe('请假流程示例', () => {
  it('保留申请输入、两级审批和驳回路径', () => {
    expect(leaveRequestExample.process_key).toBe('leave-request');
    expect(leaveRequestExample.input_schema.required).toEqual(
      expect.arrayContaining(['employee_id', 'start_date', 'end_date', 'days', 'reason']),
    );
    expect(leaveRequestExample.tasks.map((task) => task.id)).toEqual([
      'manager_approval_task',
      'general_manager_approval_task',
    ]);
    expect(leaveRequestExample.transitions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'submit_short', target: 'manager_approval' }),
      expect.objectContaining({ id: 'submit_long', target: 'general_manager_approval' }),
      expect.objectContaining({ id: 'general_manager_approve', target: 'manager_approval' }),
      expect.objectContaining({ id: 'manager_approve', target: 'approved' }),
      expect.objectContaining({ id: 'manager_reject', target: 'rejected' }),
      expect.objectContaining({ id: 'general_manager_reject', target: 'rejected' }),
    ]));
    expect(leaveRequestExample.business_key).toMatchObject({
      required: true,
      allow_multiple_active: false,
    });
  });
});
