/*==============================================================*/
/* Task23 capacity query indexes                                 */
/* 仅新增索引；不修改历史迁移，不重写业务数据。                  */
/*==============================================================*/

-- instance_page 仅按 app_code 筛选并按 update_ms 倒序；原索引前导
-- process_key/status 在这两个条件缺省时无法消除全表扫描和排序。
create index idx_smw_instance_app_update
   on smw_instance (app_code, update_ms desc);

-- claim_due_jobs 同时扫描待执行(1)/等待重试(4)，并按 next_attempt_ms,id
-- 排序。部分索引只包含可领取行，避免在大量成功/死信作业中做 Bitmap+Sort。
create index idx_smw_job_due_pending
   on smw_job (next_attempt_ms, id)
   where job_status in (1, 4);

-- 待办的“直接指派给我”分支固定 app_code + assignee_id + 状态，并按
-- due_ms/create_ms 排序；原 assignee 索引缺少前导 app_code。
create index idx_smw_task_app_assignee_todo
   on smw_task (app_code, assignee_id, task_status, due_ms, create_ms desc);
