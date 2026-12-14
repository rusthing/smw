-- SMW Task23 capacity fixture. Run only against smw_capacity_test.
-- The runner splits this file on "-- section:" and times each section.
-- IDs intentionally use the isolated 8.0e18..8.1e18 high range.

-- section: reset
DO $$
DECLARE names text;
BEGIN
  SELECT string_agg(format('%I', tablename), ', ') INTO names
  FROM pg_tables
  WHERE schemaname = 'public' AND tablename LIKE 'smw\_%';
  IF names IS NOT NULL THEN
    EXECUTE 'TRUNCATE TABLE ' || names || ' CASCADE';
  END IF;
END $$;

-- section: definition
INSERT INTO smw_definition (
  id, app_code, process_key, name, enabled, business_key_required,
  allow_multiple_active, creater_id, create_ms, updater_id, update_ms
) VALUES (
  8000000000000000001, 'cap_app', 'cap_process', '容量测试流程', true, false,
  true, 0, 1767225600000, 0, 1767225600000
);
INSERT INTO smw_definition_version (
  id, definition_id, version_no, version_status, schema_version,
  definition_json, normalized_hash, validation_ms, published_ms,
  creater_id, create_ms, updater_id, update_ms
) VALUES (
  8000000000000000002, 8000000000000000001, 1, 1, 1,
  '{"schema_version":1,"app_code":"cap_app","process_key":"cap_process","name":"容量测试流程","states":[{"id":"__start","kind":"initial","name":"开始"},{"id":"waiting","kind":"simple","name":"等待"},{"id":"done","kind":"final","name":"完成"}],"transitions":[{"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},{"id":"finish","source":"waiting","target":"done","trigger":{"kind":"event","event":"finish"}}]}'::jsonb,
  repeat('a', 64), 1767225600000, 1767225600000,
  0, 1767225600000, 0, 1767225600000
);
UPDATE smw_definition
SET current_published_version_id = 8000000000000000002
WHERE id = 8000000000000000001;

-- section: instances_100k
INSERT INTO smw_instance (
  id, app_code, process_key, definition_id, definition_version_id, version_no,
  business_key, active_business_key, instance_status, variables_json, context_json,
  current_state_json, revision, depth, started_ms, ended_ms, last_transition_ms,
  creater_id, create_ms, updater_id, update_ms
)
SELECT
  8000000000010000000 + i,
  'cap_app',
  'cap_process',
  8000000000000000001,
  8000000000000000002,
  1,
  CASE WHEN i <= 1000 THEN 'bk-' || i::text ELSE 'biz-' || (i % 10000)::text END,
  NULL,
  CASE WHEN i <= 95000 THEN 1 WHEN i <= 97500 THEN 3 WHEN i <= 99000 THEN 5 ELSE 6 END,
  jsonb_build_object('order_id', i),
  '{"input":{}}'::jsonb,
  '{"active":["waiting"],"history":{},"completed_regions":[]}'::jsonb,
  10, 0,
  1767225600000 - ((i::int8 % 100000) * 60000),
  CASE WHEN i > 95000 THEN 1767229200000 - (i::int8 * 1000) ELSE NULL END,
  1767229200000 - ((i::int8 * 37) % 86400000),
  0,
  1767225600000 - ((i::int8 % 100000) * 60000),
  0,
  1767229200000 - ((i::int8 * 37) % 86400000)
FROM generate_series(1, 100000) AS i;

-- section: transitions_1m
INSERT INTO smw_transition (
  id, instance_id, definition_version_id, command_record_id, command_id,
  app_code, process_key, business_key, transition_id, event_name,
  before_state_json, after_state_json, revision_before, revision_after,
  transition_status, operator_id, source, occurred_ms,
  creater_id, create_ms, updater_id, update_ms
)
SELECT
  8000000000020000000 + (i - 1) * 10 + h,
  8000000000010000000 + i,
  8000000000000000002,
  NULL,
  'cap-cmd-' || i::text || '-' || h::text,
  'cap_app', 'cap_process',
  CASE WHEN i <= 1000 THEN 'bk-' || i::text ELSE 'biz-' || (i % 10000)::text END,
  CASE WHEN h = 0 THEN 'start' ELSE 'finish' END,
  CASE WHEN h = 0 THEN NULL ELSE 'finish' END,
  '{"active":["waiting"],"history":{},"completed_regions":[]}'::jsonb,
  '{"active":["waiting"],"history":{},"completed_regions":[]}'::jsonb,
  h, h + 1, 1, 0, 'api',
  1767225600000 - ((i::int8 % 100000) * 60000) + h * 60000,
  0,
  1767225600000 - ((i::int8 % 100000) * 60000) + h * 60000,
  0,
  1767225600000 - ((i::int8 % 100000) * 60000) + h * 60000
FROM generate_series(1, 100000) AS i
CROSS JOIN generate_series(0, 9) AS h;

-- section: tasks_100k_and_subjects_100k
INSERT INTO smw_task (
  id, instance_id, definition_version_id, app_code, process_key, business_key,
  task_definition_id, state_id, task_name, task_mode, task_status, round_no,
  task_seq, assignee_id, due_ms, revision, creater_id, create_ms, updater_id, update_ms
)
SELECT
  8000000000040000000 + i,
  8000000000010000000 + i,
  8000000000000000002,
  'cap_app', 'cap_process',
  CASE WHEN i <= 1000 THEN 'bk-' || i::text ELSE 'biz-' || (i % 10000)::text END,
  'approve', 'waiting', '审批', 1,
  CASE WHEN i <= 95000 THEN CASE WHEN i % 5 = 0 THEN 2 ELSE 1 END
       WHEN i <= 97500 THEN 3 ELSE 5 END,
  1, 0,
  CASE WHEN i % 100 = 0 THEN 42 ELSE NULL END,
  1767232800000 - (i % 5000) * 1000,
  0, 0,
  1767225600000 - (i % 100000) * 1000,
  0,
  1767232800000 - (i % 5000) * 1000
FROM generate_series(1, 100000) AS i;

INSERT INTO smw_task_subject (
  id, task_id, subject_kind, subject_id, round_no, subject_status,
  is_current, resolution_source, creater_id, create_ms, updater_id, update_ms
)
SELECT
  8000000000050000000 + i,
  8000000000040000000 + i,
  1,
  CASE WHEN i % 997 = 0 THEN '42' ELSE (1000 + i)::text END,
  1, 1, true, 1, 0,
  1767225600000, 0, 1767225600000
FROM generate_series(1, 100000) AS i;

-- section: timers_100k
INSERT INTO smw_timer (
  id, instance_id, definition_version_id, timer_definition_id, timer_kind,
  state_id, timer_status, due_ms, generation_no, attempt_count, max_attempts,
  creater_id, create_ms, updater_id, update_ms
)
SELECT
  8000000000060000000 + i,
  8000000000010000000 + i,
  8000000000000000002,
  'state_timeout', 1, 'waiting',
  CASE WHEN i <= 90000 THEN 1 WHEN i <= 95000 THEN 5 ELSE 4 END,
  CASE WHEN i <= 50000 THEN 1767232800000 - i * 1000
       ELSE 1767232800000 + i * 1000 END,
  1, 0, 8, 0,
  1767225600000, 0, 1767225600000
FROM generate_series(1, 100000) AS i;

-- section: jobs_100k
INSERT INTO smw_job (
  id, app_code, instance_id, definition_version_id, job_kind, job_status,
  action_id, action_epoch, idempotency_key, handler_code, attempt_count,
  max_attempts, backoff_ms, next_attempt_ms, timeout_ms, wait_for_result,
  failure_policy, creater_id, create_ms, updater_id, update_ms
)
SELECT
  8000000000070000000 + i,
  'cap_app',
  8000000000010000000 + i,
  8000000000000000002,
  3,
  CASE WHEN i <= 20000 THEN 1 WHEN i <= 25000 THEN 4 WHEN i <= 90000 THEN 3 ELSE 5 END,
  'rust_action', 0, 'cap-idem-' || i::text, 'capacity_handler', 0, 8, 1000,
  CASE WHEN i <= 25000 THEN 1767232800000 - i * 1000 ELSE NULL END,
  10000, false, 1, 0,
  1767225600000 - (i % 100000) * 1000,
  0,
  1767232800000 - (i % 5000) * 1000
FROM generate_series(1, 100000) AS i;

-- section: analyze
ANALYZE smw_definition;
ANALYZE smw_definition_version;
ANALYZE smw_instance;
ANALYZE smw_transition;
ANALYZE smw_task;
ANALYZE smw_task_subject;
ANALYZE smw_timer;
ANALYZE smw_job;
