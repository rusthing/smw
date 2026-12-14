//! 计时器真实 PostgreSQL 恢复测试。
//!
//! 设置 SMW_TEST_DATABASE_URL 后运行；应指向专用测试库。测试数据使用唯一
//! app_code/command_id，不清理或修改其它测试数据。

use std::time::Duration;

use sea_orm::{ColumnTrait, Database, EntityTrait, QueryFilter, QueryOrder, TransactionTrait};
use serde_json::json;
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::runtime::{SendEventCommand, StartCommand, WorkflowRuntime};
use smw_runtime::store::{self, NewDefinitionVersion};
use smw_runtime::timer_worker::{TimerWorkerConfig, scan_once};
use smw_runtime::timers;

fn database_url() -> Option<String> {
    std::env::var("SMW_TEST_DATABASE_URL")
        .ok()
        .filter(|url| !url.is_empty())
}

async fn connect() -> Option<sea_orm::DatabaseConnection> {
    let url = database_url()?;
    Some(
        Database::connect(url)
            .await
            .expect("连接 SMW_TEST_DATABASE_URL 失败"),
    )
}

fn unique(prefix: &str) -> String {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    format!("{prefix}_{}_{seq}", std::process::id())
}

fn delayed_definition(app_code: &str, process_key: &str) -> smw_core::model::ProcessDefinition {
    serde_json::from_value(json!({
        "schema_version": 1,
        "app_code": app_code,
        "process_key": process_key,
        "name": "计时器数据库测试",
        "states": [
            {"id":"__start","name":"开始","kind":"initial"},
            {"id":"waiting","name":"等待","kind":"simple"},
            {"id":"done","name":"完成","kind":"final"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
            {"id":"timeout","source":"waiting","target":"done","trigger":{"kind":"delayed","delay_ms":10}}
        ]
    }))
    .unwrap()
}

fn event_definition(app_code: &str, process_key: &str) -> smw_core::model::ProcessDefinition {
    serde_json::from_value(json!({
        "schema_version": 1,
        "app_code": app_code,
        "process_key": process_key,
        "name": "状态超时数据库测试",
        "states": [
            {"id":"__start","name":"开始","kind":"initial"},
            {"id":"waiting","name":"等待","kind":"simple"},
            {"id":"done","name":"完成","kind":"final"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
            {"id":"timeout","source":"waiting","target":"done","trigger":{"kind":"event","event":"timeout"}}
        ],
        "timers": [
            {"id":"waiting_timeout","state_id":"waiting","kind":"state_timeout","delay_ms":10,"event":"timeout","max_attempts":2}
        ]
    }))
    .unwrap()
}

async fn publish_and_start(
    db: &sea_orm::DatabaseConnection,
    definition: &smw_core::model::ProcessDefinition,
    app_code: &str,
    process_key: &str,
    unique: &str,
    now: i64,
) -> (i64, WorkflowRuntime<FixedClock, SequentialIdGenerator>) {
    let tx = db.begin().await.unwrap();
    let ids = runtime_ids();
    let definition_id = ids;
    let version_id = ids + 1;
    let runtime = WorkflowRuntime::new(
        FixedClock::new(now),
        SequentialIdGenerator::new(id_u64(ids + 100)),
    );
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code,
            process_key,
            name: &definition.name,
            definition,
            version_no: 1,
            published: true,
            operator_id: 0,
            now_ms: now,
            id: version_id,
            definition_id,
        },
    )
    .await
    .unwrap();
    let started = runtime
        .start(
            &tx,
            StartCommand {
                app_code: app_code.into(),
                process_key: process_key.into(),
                definition_version: Some(1),
                command_id: format!("start-{unique}"),
                business_key: None,
                input: json!({}),
                variables: json!({}),
                depth: Some(0),
            },
            &ActorContext::user(0),
        )
        .await
        .unwrap();
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    tx.commit().await.unwrap();
    (instance_id, runtime)
}

fn worker_config(owner: &str) -> TimerWorkerConfig {
    TimerWorkerConfig {
        scan_interval: Duration::from_millis(10),
        batch_size: 20,
        lease_duration: Duration::from_secs(30),
        retry_initial_backoff: Duration::from_millis(1),
        retry_max_backoff: Duration::from_millis(5),
        recovery_batch_size: 50,
        worker_id: owner.into(),
    }
}

#[tokio::test]
async fn due_timer_fires_once_and_duplicate_scan_does_not_repeat_transition() {
    let Some(db) = connect().await else {
        return;
    };
    let unique = unique("timer-once");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition = delayed_definition(&app_code, &process_key);
    let now = 1_760_000_000_000_i64;
    let (instance_id, runtime) =
        publish_and_start(&db, &definition, &app_code, &process_key, &unique, now).await;

    let pending = smw_api::mo::smw_timer::Entity::find()
        .filter(smw_api::mo::smw_timer::Column::InstanceId.eq(instance_id))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(pending.timer_status, timers::TIMER_PENDING);
    assert_eq!(pending.timer_definition_id, "__delayed_timeout");
    assert_eq!(pending.generation_no, 1);

    runtime.now_ms_for_worker();
    let clock = FixedClock::new(now + 11);
    let runtime = WorkflowRuntime::new(
        clock,
        SequentialIdGenerator::new(id_u64(runtime_ids() + 10_000)),
    );
    let config = worker_config("worker-a");
    let report = scan_once(&db, &runtime, &config).await.unwrap();
    assert_eq!(report.fired, 1, "到期计时器应成功推进: {report:?}");
    let report_again = scan_once(&db, &runtime, &config).await.unwrap();
    assert_eq!(report_again.claimed, 0, "已触发计时器不能再次领取");

    let instance = store::lock_instance(&db, instance_id).await.unwrap();
    assert_eq!(instance.instance_status, 3);
    assert_eq!(instance.revision, 3);
    let history = smw_api::mo::smw_transition::Entity::find()
        .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_transition::Column::TransitionId.eq("timeout"))
        .all(&db)
        .await
        .unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].source, "timer");
    let fired = smw_api::mo::smw_timer::Entity::find_by_id(pending.id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(fired.timer_status, timers::TIMER_FIRED);
    assert_eq!(
        fired.fired_command_id.as_deref(),
        Some(format!("timer:{}:1", pending.id).as_str())
    );
}

#[tokio::test]
async fn concurrent_workers_claim_only_one_lease_and_write_one_transition() {
    let Some(db) = connect().await else {
        return;
    };
    let unique = unique("timer-race");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition = event_definition(&app_code, &process_key);
    let now = 1_760_000_100_000_i64;
    let (instance_id, _) =
        publish_and_start(&db, &definition, &app_code, &process_key, &unique, now).await;
    let timer = smw_api::mo::smw_timer::Entity::find()
        .filter(smw_api::mo::smw_timer::Column::InstanceId.eq(instance_id))
        .one(&db)
        .await
        .unwrap()
        .unwrap();

    let db_a = db.clone();
    let db_b = db.clone();
    let runtime_a = WorkflowRuntime::new(
        FixedClock::new(now + 20),
        SequentialIdGenerator::new(id_u64(runtime_ids())),
    );
    let runtime_b = WorkflowRuntime::new(
        FixedClock::new(now + 20),
        SequentialIdGenerator::new(id_u64(runtime_ids())),
    );
    let config_a = worker_config("race-a");
    let config_b = worker_config("race-b");
    let (a, b) = tokio::join!(
        scan_once(&db_a, &runtime_a, &config_a),
        scan_once(&db_b, &runtime_b, &config_b),
    );
    let a = a.unwrap();
    let b = b.unwrap();
    assert_eq!(a.fired + b.fired, 1, "只能有一个 worker 成功: {a:?} {b:?}");
    assert_eq!(a.claimed + b.claimed, 1, "条件更新只能让一个副本领取");

    let history = smw_api::mo::smw_transition::Entity::find()
        .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_transition::Column::TransitionId.eq("timeout"))
        .all(&db)
        .await
        .unwrap();
    assert_eq!(history.len(), 1);
    let commands = store::find_command(
        &db,
        &app_code,
        &format!("timer:{}:{}", timer.id, timer.generation_no),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(commands.command_status, 1);
    assert_eq!(commands.source, "timer");
}

#[tokio::test]
async fn expired_lease_is_recovered_and_exhausted_attempt_becomes_dead_letter() {
    let Some(db) = connect().await else {
        return;
    };
    let unique = unique("timer-lease");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition = event_definition(&app_code, &process_key);
    let now = 1_760_000_200_000_i64;
    let (instance_id, _runtime) =
        publish_and_start(&db, &definition, &app_code, &process_key, &unique, now).await;
    let timer = smw_api::mo::smw_timer::Entity::find()
        .filter(smw_api::mo::smw_timer::Column::InstanceId.eq(instance_id))
        .one(&db)
        .await
        .unwrap()
        .unwrap();

    // 模拟 worker 在第一次尝试后崩溃：租约已领取且已过期。
    let tx = db.begin().await.unwrap();
    let claimed = timers::claim_due_timers(&tx, now + 11, now + 20, "crashed-worker", 10)
        .await
        .unwrap();
    assert_eq!(claimed.len(), 1);
    tx.commit().await.unwrap();
    let recovered = timers::reclaim_expired_leases(&db, now + 21, 10)
        .await
        .unwrap();
    assert_eq!(recovered, 1);
    let model = smw_api::mo::smw_timer::Entity::find_by_id(timer.id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(model.timer_status, timers::TIMER_RETRY);
    assert_eq!(model.lease_owner, None);

    // max_attempts=2；第二次领取后将 attempt_count 推到上限，再模拟崩溃。
    let tx = db.begin().await.unwrap();
    let second = timers::claim_due_timers(&tx, now + 22, now + 30, "crashed-worker-2", 10)
        .await
        .unwrap();
    assert_eq!(second.len(), 1);
    assert_eq!(second[0].attempt_count, 2);
    tx.commit().await.unwrap();
    let dead = timers::reclaim_expired_leases(&db, now + 31, 10)
        .await
        .unwrap();
    assert_eq!(dead, 1);
    let model = smw_api::mo::smw_timer::Entity::find_by_id(timer.id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(model.timer_status, timers::TIMER_DEAD_LETTER);
    assert_eq!(model.attempt_count, 2);

    // 死信不能被普通扫描重新领取，实例仍停留在 waiting。
    let runtime = WorkflowRuntime::new(
        FixedClock::new(now + 100),
        SequentialIdGenerator::new(id_u64(runtime_ids())),
    );
    let report = scan_once(&db, &runtime, &worker_config("later"))
        .await
        .unwrap();
    assert_eq!(report.claimed, 0);
    let instance = store::lock_instance(&db, instance_id).await.unwrap();
    assert_eq!(instance.instance_status, 1);
    assert_eq!(instance.revision, 2);

    // 保留 runtime 变量供测试辅助器的时钟类型检查；不触发任何额外命令。
    let _ = runtime.now_ms_for_worker();
}

#[tokio::test]
async fn cancelled_timer_cannot_fire_after_state_exit() {
    let Some(db) = connect().await else {
        return;
    };
    let unique = unique("timer-cancel");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition = serde_json::from_value(json!({
        "schema_version": 1,
        "app_code": app_code,
        "process_key": process_key,
        "name": "计时器取消测试",
        "states": [
            {"id":"__start","name":"开始","kind":"initial"},
            {"id":"waiting","name":"等待","kind":"simple"},
            {"id":"left","name":"已离开","kind":"simple"},
            {"id":"done","name":"完成","kind":"final"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
            {"id":"leave","source":"waiting","target":"left","trigger":{"kind":"event","event":"leave"}},
            {"id":"finish","source":"left","target":"done","trigger":{"kind":"event","event":"finish"}},
            {"id":"timeout","source":"waiting","target":"done","trigger":{"kind":"event","event":"timeout"}}
        ],
        "timers": [
            {"id":"waiting_timeout","state_id":"waiting","kind":"state_timeout","delay_ms":10,"event":"timeout"}
        ]
    })).unwrap();
    let now = 1_760_000_300_000_i64;
    let (instance_id, runtime) =
        publish_and_start(&db, &definition, &app_code, &process_key, &unique, now).await;
    let timer = smw_api::mo::smw_timer::Entity::find()
        .filter(smw_api::mo::smw_timer::Column::InstanceId.eq(instance_id))
        .one(&db)
        .await
        .unwrap()
        .unwrap();

    let tx = db.begin().await.unwrap();
    runtime
        .send_event(
            &tx,
            &app_code,
            instance_id,
            SendEventCommand {
                command_id: format!("leave-{unique}"),
                event: "leave".into(),
                event_payload: json!({}),
                command_payload: json!({}),
                expected_revision: Some(2),
            },
            &ActorContext::user(0),
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let cancelled = smw_api::mo::smw_timer::Entity::find_by_id(timer.id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cancelled.timer_status, timers::TIMER_CANCELLED);

    let runtime = WorkflowRuntime::new(
        FixedClock::new(now + 100),
        SequentialIdGenerator::new(id_u64(runtime_ids())),
    );
    let report = scan_once(&db, &runtime, &worker_config("cancel-check"))
        .await
        .unwrap();
    assert_eq!(report.claimed, 0);
    let history = smw_api::mo::smw_transition::Entity::find()
        .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_transition::Column::TransitionId.eq("timeout"))
        .all(&db)
        .await
        .unwrap();
    assert!(history.is_empty(), "取消的计时器不能推进状态");
}

#[tokio::test]
async fn reentered_state_gets_new_generation_and_old_timer_stays_cancelled() {
    let Some(db) = connect().await else {
        return;
    };
    let unique = unique("timer-generation");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition = serde_json::from_value(json!({
        "schema_version": 1,
        "app_code": app_code,
        "process_key": process_key,
        "name": "计时器重入测试",
        "states": [
            {"id":"__start","name":"开始","kind":"initial"},
            {"id":"waiting","name":"等待","kind":"simple"},
            {"id":"left","name":"离开","kind":"simple"},
            {"id":"done","name":"完成","kind":"final"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
            {"id":"leave","source":"waiting","target":"left","trigger":{"kind":"event","event":"leave"}},
            {"id":"back","source":"left","target":"waiting","trigger":{"kind":"event","event":"back"}},
            {"id":"timeout","source":"waiting","target":"done","trigger":{"kind":"event","event":"timeout"}}
        ],
        "timers": [
            {"id":"waiting_timeout","state_id":"waiting","kind":"state_timeout","delay_ms":10,"event":"timeout"}
        ]
    })).unwrap();
    let now = 1_760_000_400_000_i64;
    let (instance_id, runtime) =
        publish_and_start(&db, &definition, &app_code, &process_key, &unique, now).await;
    let first = smw_api::mo::smw_timer::Entity::find()
        .filter(smw_api::mo::smw_timer::Column::InstanceId.eq(instance_id))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    for (event, command, revision) in [("leave", "leave", 2), ("back", "back", 3)] {
        let tx = db.begin().await.unwrap();
        runtime
            .send_event(
                &tx,
                &app_code,
                instance_id,
                SendEventCommand {
                    command_id: format!("{command}-{unique}"),
                    event: event.into(),
                    event_payload: json!({}),
                    command_payload: json!({}),
                    expected_revision: Some(revision),
                },
                &ActorContext::user(0),
            )
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }
    let timers = smw_api::mo::smw_timer::Entity::find()
        .filter(smw_api::mo::smw_timer::Column::InstanceId.eq(instance_id))
        .order_by_asc(smw_api::mo::smw_timer::Column::GenerationNo)
        .all(&db)
        .await
        .unwrap();
    assert_eq!(timers.len(), 2);
    assert_eq!(timers[0].id, first.id);
    assert_eq!(timers[0].timer_status, timers::TIMER_CANCELLED);
    assert_eq!(timers[0].generation_no, 1);
    assert_eq!(timers[1].generation_no, 2);
    assert_eq!(timers[1].timer_status, timers::TIMER_PENDING);

    let runtime = WorkflowRuntime::new(
        FixedClock::new(now + 100),
        SequentialIdGenerator::new(id_u64(runtime_ids())),
    );
    let report = scan_once(&db, &runtime, &worker_config("generation"))
        .await
        .unwrap();
    assert_eq!(report.fired, 1);
    let instance = store::lock_instance(&db, instance_id).await.unwrap();
    assert_eq!(instance.instance_status, 3, "新一代计时器应完成实例");
}

#[tokio::test]
async fn failed_event_rolls_back_command_and_retries_same_timer_command() {
    let Some(db) = connect().await else {
        return;
    };
    let unique = unique("timer-failure");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let mut definition = event_definition(&app_code, &process_key);
    definition.timers[0].event = Some("not_defined".into());
    definition.timers[0].max_attempts = Some(3);
    let now = 1_760_000_500_000_i64;
    let (instance_id, _runtime) =
        publish_and_start(&db, &definition, &app_code, &process_key, &unique, now).await;
    let timer = smw_api::mo::smw_timer::Entity::find()
        .filter(smw_api::mo::smw_timer::Column::InstanceId.eq(instance_id))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    let command_id = format!("timer:{}:1", timer.id);

    for attempt in 1..=3 {
        let clock = FixedClock::new(now + 100 + attempt * 100);
        let runtime =
            WorkflowRuntime::new(clock, SequentialIdGenerator::new(id_u64(runtime_ids())));
        let report = scan_once(&db, &runtime, &worker_config("failing"))
            .await
            .unwrap();
        assert_eq!(report.failed, 1, "第 {attempt} 次应失败");
        let command = store::find_command(&db, &app_code, &command_id)
            .await
            .unwrap();
        assert!(command.is_none(), "失败事务中的命令记录必须回滚");
        let history = smw_api::mo::smw_transition::Entity::find()
            .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
            .filter(smw_api::mo::smw_transition::Column::CommandId.eq(&command_id))
            .all(&db)
            .await
            .unwrap();
        assert!(history.is_empty(), "失败事务不能留下转移历史");
        let current = smw_api::mo::smw_timer::Entity::find_by_id(timer.id)
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(current.attempt_count, attempt as i32);
        if attempt < 3 {
            assert_eq!(current.timer_status, timers::TIMER_RETRY);
            // 测试时钟快进覆盖指数退避，下一轮仍可领取同一 command_id。
            let mut due = <smw_api::mo::smw_timer::ActiveModel as Default>::default();
            use sea_orm::ActiveModelTrait;
            due.id = sea_orm::ActiveValue::Set(timer.id);
            due.due_ms = sea_orm::ActiveValue::Set(now);
            due.update(&db).await.unwrap();
        } else {
            assert_eq!(current.timer_status, timers::TIMER_DEAD_LETTER);
        }
    }
}

#[tokio::test]
async fn task_due_timer_escalates_to_manager_and_cancels_original_task() {
    let Some(db) = connect().await else {
        return;
    };
    let unique = unique("task-due-escalation");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version": 1,
        "app_code": app_code,
        "process_key": process_key,
        "name": "任务到期升级测试",
        "states": [
            {"id":"__start","name":"开始","kind":"initial"},
            {"id":"approval","name":"主管审批","kind":"simple"},
            {"id":"escalated","name":"经理处理","kind":"simple"},
            {"id":"done","name":"完成","kind":"final"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"approval","trigger":{"kind":"automatic"}},
            {"id":"overdue","source":"approval","target":"escalated","trigger":{"kind":"event","event":"approval_overdue"}},
            {"id":"manager_done","source":"escalated","target":"done","trigger":{"kind":"event","event":"manager_approved"}}
        ],
        "tasks": [
            {"id":"approval_task","state_id":"approval","name":"主管审批","mode":"single",
             "subjects":[{"kind":"user","value":"1"}],"due_ms":10,"complete_event":"approved"},
            {"id":"manager_task","state_id":"escalated","name":"经理升级处理","mode":"single",
             "subjects":[{"kind":"user","value":"2"}],"complete_event":"manager_approved"}
        ],
        "timers": [
            {"id":"approval_due","kind":"task_due","task_id":"approval_task","state_id":"approval",
             "delay_ms":10,"event":"approval_overdue","max_attempts":2}
        ]
    })).unwrap();
    let now = 1_760_000_550_000_i64;
    let (instance_id, _runtime) =
        publish_and_start(&db, &definition, &app_code, &process_key, &unique, now).await;
    let runtime = WorkflowRuntime::new(
        FixedClock::new(now + 100),
        SequentialIdGenerator::new(id_u64(runtime_ids())),
    );
    let report = scan_once(&db, &runtime, &worker_config("task-due"))
        .await
        .unwrap();
    assert_eq!(report.fired, 1);
    let instance = store::lock_instance(&db, instance_id).await.unwrap();
    assert_eq!(instance.current_state_json["active"], json!(["escalated"]));
    let tasks = smw_api::mo::smw_task::Entity::find()
        .filter(smw_api::mo::smw_task::Column::InstanceId.eq(instance_id))
        .order_by_asc(smw_api::mo::smw_task::Column::Id)
        .all(&db)
        .await
        .unwrap();
    assert_eq!(tasks.len(), 2);
    let original = tasks
        .iter()
        .find(|task| task.task_definition_id == "approval_task")
        .unwrap();
    let manager = tasks
        .iter()
        .find(|task| task.task_definition_id == "manager_task")
        .unwrap();
    assert_eq!(original.task_status, 5, "退出审批状态应取消原任务");
    assert_eq!(manager.task_status, 1, "升级状态应创建经理任务");
    let timer = smw_api::mo::smw_timer::Entity::find()
        .filter(smw_api::mo::smw_timer::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_timer::Column::TimerDefinitionId.eq("approval_due"))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(timer.timer_status, timers::TIMER_FIRED);
    assert_eq!(timer.task_record_id, Some(original.id));
}

#[tokio::test]
async fn inspection_excludes_fresh_heartbeat_and_reports_stale_command() {
    let Some(db) = connect().await else {
        return;
    };
    let unique = unique("inspection");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition = event_definition(&app_code, &process_key);
    let now = 1_760_000_600_000_i64;
    let (instance_id, _runtime) =
        publish_and_start(&db, &definition, &app_code, &process_key, &unique, now).await;
    let command_id = format!("fresh-command-{unique}");
    let command = store::insert_command(
        &db,
        store::NewCommand {
            id: runtime_ids(),
            app_code: &app_code,
            command_id: &command_id,
            command_type: 2,
            expected_revision: None,
            payload_hash: &"a".repeat(64),
            request_json: json!({}),
            operator_id: 0,
            actor_subjects: &["user:0".to_string()],
            source: "test",
            now_ms: now,
        },
    )
    .await
    .unwrap()
    .unwrap();

    let fresh =
        smw_runtime::query::inspection_page(&db, &app_code, now + 1_000, now - 1, now - 1, 20)
            .await
            .unwrap();
    assert!(fresh["stale_commands"].as_array().unwrap().is_empty());
    assert!(fresh["stuck_instances"].as_array().unwrap().is_empty());

    smw_api::mo::smw_command::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_command::Column::HeartbeatMs,
            sea_orm::sea_query::Expr::value(now - 10),
        )
        .filter(smw_api::mo::smw_command::Column::Id.eq(command.id))
        .exec(&db)
        .await
        .unwrap();
    let stale = smw_runtime::query::inspection_page(
        &db,
        &app_code,
        now + 1_000,
        now + 500,
        now + 10 * 60_000,
        20,
    )
    .await
    .unwrap();
    let commands = stale["stale_commands"].as_array().unwrap();
    assert_eq!(commands.len(), 1);
    assert_eq!(commands[0]["command_id"], command_id);
    assert_eq!(stale["stuck_instances"].as_array().unwrap().len(), 1);
    assert_eq!(stale["stuck_instances"][0]["id"], instance_id.to_string());

    let other_app = smw_runtime::query::inspection_page(
        &db,
        &format!("other_{unique}"),
        now + 1_000,
        now + 500,
        now + 10 * 60_000,
        20,
    )
    .await
    .unwrap();
    assert!(other_app["stale_commands"].as_array().unwrap().is_empty());
    assert!(other_app["stuck_instances"].as_array().unwrap().is_empty());
}

fn id_u64(value: i64) -> u64 {
    value as u64
}

fn runtime_ids() -> i64 {
    use std::sync::atomic::{AtomicI64, Ordering};
    static ID: AtomicI64 = AtomicI64::new(0);
    if ID.load(Ordering::SeqCst) == 0 {
        let millis = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        ID.store(millis.saturating_mul(1_000), Ordering::SeqCst);
    }
    ID.fetch_add(100_000, Ordering::SeqCst)
}
