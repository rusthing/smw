//! 动作 outbox/worker 真实 PostgreSQL 测试。设置 SMW_TEST_DATABASE_URL 后运行。

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{Mutex as AsyncMutex, oneshot};

use async_trait::async_trait;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, Database, DatabaseBackend, EntityTrait,
    PaginatorTrait, QueryFilter, QueryOrder, Statement, TransactionTrait,
};
use serde_json::{Value, json};
use smw_runtime::action_worker::{
    ActionExecution, ActionFailure, ActionRegistry, ActionRequest, ActionWorkerConfig,
    JOB_DEAD_LETTER, JOB_PENDING, JOB_RESULT_EVENT_PENDING, JOB_RETRY, JOB_RUNNING, JOB_SKIPPED,
    JOB_SUCCEEDED, RustActionHandler, claim_due_jobs, dispatch_result_event_for_test,
    reclaim_expired_jobs, reclaim_expired_jobs_with_runtime, retry_job, scan_once, skip_job,
};
use smw_runtime::actor::ActorContext;
use smw_runtime::admin::{InstanceAdminAction, InstanceAdminCommand, execute_instance_admin};
use smw_runtime::clock::{Clock, FixedClock, SequentialIdGenerator};
use smw_runtime::http_security::HttpTargetPolicy;
use smw_runtime::runtime::{StartCommand, WorkflowRuntime};
use smw_runtime::store::{self, NewDefinitionVersion};

const NOW: i64 = 1_760_002_000_000;

fn database_url() -> Option<String> {
    std::env::var("SMW_TEST_DATABASE_URL")
        .ok()
        .filter(|url| !url.is_empty())
}

fn unique(prefix: &str) -> String {
    static SEQ: AtomicU32 = AtomicU32::new(1);
    format!(
        "{prefix}_{}_{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::SeqCst)
    )
}

fn definition(app: &str, key: &str, action: Value) -> smw_core::model::ProcessDefinition {
    serde_json::from_value(json!({
        "schema_version": 1, "app_code": app, "process_key": key, "name": "动作测试",
        "states": [
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待","entry_actions":["test_action"]},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
            {"id":"finish","source":"waiting","target":"done","trigger":{"kind":"event","event":"finish"}}
        ],
        "actions": [action]
    })).unwrap()
}

type TestRuntime = WorkflowRuntime<FixedClock, SequentialIdGenerator>;
type Fixture = (sea_orm::DatabaseConnection, String, i64, i64, TestRuntime);

struct SetupOptions {
    action: Value,
    business_key: Option<String>,
    allow_multiple_active: bool,
    unhandled_event_ignore: bool,
    compensations: Vec<smw_core::model::CompensationDefinition>,
    extra_actions: Vec<Value>,
    entry_actions: Option<Vec<String>>,
    failure_to_done: bool,
    result_step_limit_loop: bool,
}

impl SetupOptions {
    fn new(action: Value) -> Self {
        Self {
            action,
            business_key: Some("business-42".into()),
            allow_multiple_active: true,
            unhandled_event_ignore: false,
            compensations: vec![],
            extra_actions: vec![],
            entry_actions: None,
            failure_to_done: false,
            result_step_limit_loop: false,
        }
    }
}

async fn setup(action: Value) -> Option<Fixture> {
    setup_with(SetupOptions::new(action)).await
}

/// 独立 fixture 选项只由失败策略测试使用；默认值保持原有测试的业务键与定义行为。
async fn setup_with(options: SetupOptions) -> Option<Fixture> {
    let url = database_url()?;
    let db = Database::connect(url).await.unwrap();
    let unique = unique("action");
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let mut action = options.action;
    if let Some(object) = action.as_object_mut() {
        object.insert("id".into(), json!("test_action"));
    }
    let mut definition = definition(&app, &key, action);
    definition.business_key.allow_multiple_active = options.allow_multiple_active;
    definition.unhandled_event = if options.unhandled_event_ignore {
        smw_core::model::UnhandledEventPolicy::Ignore
    } else {
        smw_core::model::UnhandledEventPolicy::Reject
    };
    definition.compensations = options.compensations;
    definition.actions.extend(
        options
            .extra_actions
            .into_iter()
            .map(|value| serde_json::from_value(value).unwrap()),
    );
    if let Some(entry_actions) = options.entry_actions {
        definition
            .states
            .iter_mut()
            .find(|state| state.id == "waiting")
            .unwrap()
            .entry_actions = entry_actions;
    }
    if options.failure_to_done {
        definition.transitions.push(
            serde_json::from_value(json!({
                "id":"failure_finish", "source":"waiting", "target":"done",
                "trigger":{"kind":"event","event":"action_failed"}
            }))
            .unwrap(),
        );
    }
    if options.result_step_limit_loop {
        definition.max_steps_per_command = 5;
        definition.states.extend(
            serde_json::from_value::<Vec<smw_core::model::StateNode>>(json!([
                {"id":"loop_a","kind":"simple","name":"环 A"},
                {"id":"loop_b","kind":"simple","name":"环 B"}
            ]))
            .unwrap(),
        );
        definition.transitions.extend(
            serde_json::from_value::<Vec<smw_core::model::Transition>>(json!([
                {"id":"result_enter_loop_waiting","source":"waiting","target":"loop_a",
                 "trigger":{"kind":"event","event":"result_loop"}},
                {"id":"result_enter_loop_a","source":"loop_a","target":"loop_b",
                 "trigger":{"kind":"event","event":"result_loop"}},
                {"id":"result_enter_loop_b","source":"loop_b","target":"loop_a",
                 "trigger":{"kind":"event","event":"result_loop"}},
                {"id":"loop_ab","source":"loop_a","target":"loop_b","trigger":{"kind":"automatic"}},
                {"id":"loop_ba","source":"loop_b","target":"loop_a","trigger":{"kind":"automatic"}}
            ]))
            .unwrap(),
        );
    }
    let ids = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &key,
            name: &definition.name,
            definition: &definition,
            version_no: 1,
            published: true,
            operator_id: 0,
            now_ms: NOW,
            id: ids + 1,
            definition_id: ids,
        },
    )
    .await
    .unwrap();
    let started = runtime
        .start(
            &tx,
            StartCommand {
                app_code: app.clone(),
                process_key: key,
                definition_version: Some(1),
                command_id: format!("start-{unique}"),
                business_key: options.business_key,
                input: json!({"order_id":"o-42"}),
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
        .parse()
        .unwrap();
    tx.commit().await.unwrap();
    let job = smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_job::Column::ActionId.eq("test_action"))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    Some((db, app, instance_id, job.id, runtime))
}

fn start_command(
    app: &str,
    process_key: &str,
    command_id: String,
    business_key: Option<String>,
) -> StartCommand {
    StartCommand {
        app_code: app.into(),
        process_key: process_key.into(),
        definition_version: Some(1),
        command_id,
        business_key,
        input: json!({"order_id":"o-42"}),
        variables: json!({}),
        depth: Some(0),
    }
}

async fn instance_row(
    db: &sea_orm::DatabaseConnection,
    instance_id: i64,
) -> smw_api::mo::smw_instance::Model {
    smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
        .one(db)
        .await
        .unwrap()
        .unwrap()
}

async fn job_row(db: &sea_orm::DatabaseConnection, job_id: i64) -> smw_api::mo::smw_job::Model {
    smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(db)
        .await
        .unwrap()
        .unwrap()
}

async fn failure_audits(
    db: &sea_orm::DatabaseConnection,
    instance_id: i64,
) -> Vec<smw_api::mo::smw_audit_log::Model> {
    smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_audit_log::Column::Source.eq("failure_policy"))
        .order_by_asc(smw_api::mo::smw_audit_log::Column::Id)
        .all(db)
        .await
        .unwrap()
}

fn worker_ids() -> SequentialIdGenerator {
    SequentialIdGenerator::new(runtime_ids() as u64)
}

fn failure_action(policy: &str) -> Value {
    json!({
        "id":"test_action", "name":"失败策略动作", "kind":"rust", "handler_code":"fail",
        "failure_policy":policy,
        "retry":{"max_attempts":3,"initial_backoff_ms":1_000,"max_backoff_ms":1_000,"jitter":false}
    })
}

async fn failure_commands(
    db: &sea_orm::DatabaseConnection,
    job_id: i64,
) -> Vec<smw_api::mo::smw_command::Model> {
    smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(format!("job:{job_id}:failure")))
        .all(db)
        .await
        .unwrap()
}

async fn compensation_jobs(
    db: &sea_orm::DatabaseConnection,
    instance_id: i64,
) -> Vec<smw_api::mo::smw_job::Model> {
    smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_job::Column::JobKind.eq(4))
        .all(db)
        .await
        .unwrap()
}

fn compensate_after_success_options(failure_event: Option<&str>) -> SetupOptions {
    let mut action = failure_action("compensate");
    if let Some(event) = failure_event {
        action
            .as_object_mut()
            .unwrap()
            .insert("failure_event".into(), json!(event));
    }
    let mut options = SetupOptions::new(action);
    options.entry_actions = Some(vec!["ok_action".into(), "test_action".into()]);
    options.extra_actions = vec![
        json!({"id":"ok_action","name":"先成功","kind":"rust","handler_code":"ok"}),
        json!({"id":"c1","name":"补偿","kind":"rust","handler_code":"c1",
               "retry":{"max_attempts":2,"jitter":false}}),
    ];
    options.compensations = serde_json::from_value(json!([
        {"id":"k1","action_id":"ok_action","compensation_action_id":"c1"}
    ]))
    .unwrap();
    options
}

async fn run_ok_then_permanent_failure(
    db: &sea_orm::DatabaseConnection,
    app: &str,
    job_id: i64,
) -> i64 {
    let ok_job = smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(job_row(db, job_id).await.instance_id))
        .filter(smw_api::mo::smw_job::Column::ActionId.eq("ok_action"))
        .one(db)
        .await
        .unwrap()
        .unwrap();
    smw_api::mo::smw_job::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_job::Column::NextAttemptMs,
            sea_orm::sea_query::Expr::value(NOW + 60_000),
        )
        .filter(smw_api::mo::smw_job::Column::Id.eq(job_id))
        .exec(db)
        .await
        .unwrap();
    let registry = ActionRegistry {
        rust_handler: Some(Arc::new(CountingHandler {
            fail_action_id: Some("test_action".into()),
            ..Default::default()
        })),
        ..Default::default()
    };
    let clock = FixedClock::new(NOW + 60);
    let ids = worker_ids();
    let first = scan_once(db, &clock, &ids, &registry, &config(app))
        .await
        .unwrap();
    assert_eq!(first.succeeded, 1);
    assert_eq!(job_row(db, ok_job.id).await.job_status, 3);
    smw_api::mo::smw_job::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_job::Column::NextAttemptMs,
            sea_orm::sea_query::Expr::value(NOW),
        )
        .filter(smw_api::mo::smw_job::Column::Id.eq(job_id))
        .exec(db)
        .await
        .unwrap();
    let failed = scan_once(db, &clock, &ids, &registry, &config(app))
        .await
        .unwrap();
    assert_eq!(failed.dead_letter, 1);
    ok_job.id
}

async fn repeat_failure_callback(
    db: &sea_orm::DatabaseConnection,
    runtime: &TestRuntime,
    job_id: i64,
) -> smw_runtime::failure::FailureDisposition {
    let job = job_row(db, job_id).await;
    let tx = db.begin().await.unwrap();
    let disposition = smw_runtime::failure::handle_action_failure(
        &tx,
        runtime,
        &job,
        &ActionFailure::permanent("PERMANENT", "重复失败回调"),
        NOW + 50_000,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    disposition
}

fn config(app_code: &str) -> ActionWorkerConfig {
    ActionWorkerConfig {
        worker_id: "test-action-worker".into(),
        batch_size: 20,
        http_policy: HttpTargetPolicy {
            allow_private_network: true,
            ..Default::default()
        },
        app_code: Some(app_code.into()),
        ..Default::default()
    }
}

#[tokio::test]
async fn rust_handler_success_writes_one_attempt_and_keeps_idempotency_key() {
    let Some((db, app, instance_id, job_id, _runtime)) = setup(json!({
        "id":"rust_action", "name":"Rust 动作", "kind":"rust",
        "handler_code":"test_counter", "handler_version":"1",
        "payload_template":{"order_id":"o-1"}, "retry":{"max_attempts":3,"jitter":false}
    }))
    .await
    else {
        return;
    };
    let handler = Arc::new(CountingHandler::default());
    let registry = ActionRegistry {
        rust_handler: Some(handler.clone()),
        ..Default::default()
    };
    let ids = SequentialIdGenerator::new(runtime_ids() as u64);
    let clock = FixedClock::new(NOW + 10);
    let report = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(handler.calls.load(Ordering::SeqCst), 1);
    let first_key = handler.keys.lock().unwrap()[0].clone();
    assert!(first_key.contains("test_action"));

    let report = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(report.claimed, 0);
    assert_eq!(
        handler.calls.load(Ordering::SeqCst),
        1,
        "成功作业不能再次执行"
    );
    let job = smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(job.job_status, 3);
    assert_eq!(job.attempt_count, 1);
    assert_eq!(job.idempotency_key, first_key);
    let attempts = smw_api::mo::smw_job_attempt::Entity::find()
        .filter(smw_api::mo::smw_job_attempt::Column::JobId.eq(job_id))
        .all(&db)
        .await
        .unwrap();
    assert_eq!(attempts.len(), 1);
    assert_eq!(attempts[0].attempt_status, 1);
    assert_eq!(attempts[0].attempt_no, 1);
    assert_eq!(attempts[0].request_json, Some(json!({"order_id":"o-1"})));
    assert!(instance_id > 0);
}

#[tokio::test]
async fn retryable_failure_backs_off_then_succeeds_with_same_key() {
    let Some((db, app, _instance_id, job_id, _runtime)) = setup(json!({
        "id":"flaky", "name":"不稳定动作", "kind":"rust", "handler_code":"flaky",
        "retry":{"max_attempts":3,"initial_backoff_ms":100,"max_backoff_ms":1000,"jitter":false}
    }))
    .await
    else {
        return;
    };
    let handler = Arc::new(CountingHandler {
        fail_first: 1,
        ..Default::default()
    });
    let registry = ActionRegistry {
        rust_handler: Some(handler.clone()),
        ..Default::default()
    };
    let ids = SequentialIdGenerator::new(runtime_ids() as u64);
    let clock = FixedClock::new(NOW + 10);
    let report = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(report.retry, 1);
    let after_failure = smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after_failure.job_status, 4);
    let key = after_failure.idempotency_key.clone();
    clock.advance(1_100);
    let report = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(handler.calls.load(Ordering::SeqCst), 2);
    assert_eq!(handler.keys.lock().unwrap()[1], key);
    let attempts = smw_api::mo::smw_job_attempt::Entity::find()
        .filter(smw_api::mo::smw_job_attempt::Column::JobId.eq(job_id))
        .order_by_asc(smw_api::mo::smw_job_attempt::Column::AttemptNo)
        .all(&db)
        .await
        .unwrap();
    assert_eq!(attempts.len(), 2);
    assert_eq!(attempts[0].attempt_status, 2);
    assert_eq!(attempts[1].attempt_status, 1);
}

#[tokio::test]
async fn permanent_failure_moves_to_dead_letter_without_retry() {
    let Some((db, app, _instance_id, job_id, _runtime)) = setup(json!({
        "id":"bad_handler", "name":"永久失败", "kind":"rust", "handler_code":"missing",
        "retry":{"max_attempts":8,"jitter":false}
    }))
    .await
    else {
        return;
    };
    let handler = Arc::new(CountingHandler {
        permanent: true,
        ..Default::default()
    });
    let registry = ActionRegistry {
        rust_handler: Some(handler.clone()),
        ..Default::default()
    };
    let ids = SequentialIdGenerator::new(runtime_ids() as u64);
    let clock = FixedClock::new(NOW + 10);
    let report = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(report.dead_letter, 1);
    assert_eq!(handler.calls.load(Ordering::SeqCst), 1);
    let job = smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(job.job_status, 5);
    assert_eq!(job.error_class.as_deref(), Some("PERMANENT"));
    clock.advance(100_000);
    let report = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(report.claimed, 0);
}

#[tokio::test]
async fn permanent_failure_releases_business_key_and_allows_same_key_restart() {
    let business_key = "business-once".to_string();
    let mut options = SetupOptions::new(failure_action("fail_state"));
    options.business_key = Some(business_key.clone());
    options.allow_multiple_active = false;
    let Some((db, app, instance_id, job_id, runtime)) = setup_with(options).await else {
        return;
    };
    let handler = Arc::new(CountingHandler {
        permanent: true,
        ..Default::default()
    });
    let registry = ActionRegistry {
        rust_handler: Some(handler),
        ..Default::default()
    };
    let clock = FixedClock::new(NOW + 10);
    let ids = worker_ids();
    let report = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(report.dead_letter, 1);

    let job = job_row(&db, job_id).await;
    assert_eq!(job.job_status, JOB_DEAD_LETTER);
    assert_eq!(job.finished_ms, Some(NOW + 10));
    assert_eq!(job.attempt_count, 1);
    let instance = instance_row(&db, instance_id).await;
    assert_eq!(instance.instance_status, 4);
    assert_eq!(instance.active_business_key, None);
    assert_eq!(
        instance.business_key.as_deref(),
        Some(business_key.as_str())
    );
    assert_eq!(instance.ended_ms, Some(NOW + 10));
    assert!(
        instance
            .end_reason
            .as_deref()
            .is_some_and(|reason| reason.contains("PERMANENT"))
    );
    let result = instance.result_json.clone().expect("失败终态必须保留结果");
    assert_eq!(result["failed"], true);
    assert_eq!(result["source"], "action");
    assert_eq!(result["error_code"], "PERMANENT");
    assert_eq!(result["job_id"], json!(job_id.to_string()));
    assert_eq!(result["attempt_count"], 1);

    let audits = failure_audits(&db, instance_id).await;
    assert_eq!(audits.len(), 1);
    assert_eq!(audits[0].audit_action, "INSTANCE_FAILED");
    assert_eq!(audits[0].job_id, Some(job_id));
    assert_eq!(audits[0].command_record_id, job.command_record_id);
    assert_eq!(audits[0].detail_json, instance.result_json);
    assert!(
        audits[0]
            .reason
            .as_deref()
            .is_some_and(|reason| reason.contains("PERMANENT"))
    );

    let process_key = instance.process_key.clone();
    let restart_command = format!("restart-after-failure-{job_id}");
    let tx = db.begin().await.unwrap();
    let started = runtime
        .start(
            &tx,
            start_command(
                &app,
                &process_key,
                restart_command,
                Some(business_key.clone()),
            ),
            &ActorContext::user(0),
        )
        .await
        .unwrap();
    let new_instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    tx.commit().await.unwrap();
    let new_instance = instance_row(&db, new_instance_id).await;
    assert_ne!(new_instance_id, instance_id);
    assert_eq!(new_instance.instance_status, 1);
    assert_eq!(
        new_instance.active_business_key.as_deref(),
        Some(business_key.as_str())
    );
    assert_eq!(
        new_instance.business_key.as_deref(),
        Some(business_key.as_str())
    );
}

#[tokio::test]
async fn failure_event_advances_instance_without_forcing_failed_status() {
    let mut action = failure_action("fail_state");
    action
        .as_object_mut()
        .unwrap()
        .insert("failure_event".into(), json!("action_failed"));
    let mut options = SetupOptions::new(action);
    options.allow_multiple_active = false;
    options.business_key = Some("event-business".into());
    options.failure_to_done = true;
    let Some((db, app, instance_id, job_id, _runtime)) = setup_with(options).await else {
        return;
    };
    let registry = ActionRegistry {
        rust_handler: Some(Arc::new(CountingHandler {
            permanent: true,
            ..Default::default()
        })),
        ..Default::default()
    };
    let clock = FixedClock::new(NOW + 20);
    let ids = worker_ids();
    let report = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(report.dead_letter, 1);

    let instance = instance_row(&db, instance_id).await;
    assert_eq!(
        instance.instance_status, 3,
        "定义事件进入 done，不能额外强制 status=4"
    );
    assert_eq!(instance.active_business_key, None);
    assert_eq!(instance.ended_ms, Some(NOW + 20));
    assert_eq!(instance.result_json, Some(json!({"finished": true})));
    let commands = failure_commands(&db, job_id).await;
    assert_eq!(commands.len(), 1);
    assert_eq!(commands[0].command_status, 1);
    assert_eq!(commands[0].source, "action_failure");
    assert_eq!(commands[0].result_json.as_ref().unwrap()["ignored"], false);
    assert!(failure_audits(&db, instance_id).await.is_empty());

    let again = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(again.claimed, 0);
    assert_eq!(failure_commands(&db, job_id).await.len(), 1);
}

#[tokio::test]
async fn rejected_failure_event_falls_back_to_fail_state_and_finishes_command() {
    let mut action = failure_action("fail_state");
    action
        .as_object_mut()
        .unwrap()
        .insert("failure_event".into(), json!("missing_event"));
    let Some((db, app, instance_id, job_id, _runtime)) = setup(action).await else {
        return;
    };
    let registry = ActionRegistry {
        rust_handler: Some(Arc::new(CountingHandler {
            permanent: true,
            ..Default::default()
        })),
        ..Default::default()
    };
    let clock = FixedClock::new(NOW + 30);
    let ids = worker_ids();
    scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();

    let instance = instance_row(&db, instance_id).await;
    assert_eq!(instance.instance_status, 4);
    assert_eq!(instance.active_business_key, None);
    let commands = failure_commands(&db, job_id).await;
    assert_eq!(commands.len(), 1);
    assert_eq!(
        commands[0].command_status, 2,
        "不可接收事件不能永久停留在处理中"
    );
    assert_eq!(
        commands[0].error_code.as_deref(),
        Some("SMW_EVENT_UNHANDLED")
    );
    assert!(commands[0].finished_ms.is_some());
    assert_eq!(failure_audits(&db, instance_id).await.len(), 1);
    assert_eq!(job_row(&db, job_id).await.job_status, JOB_DEAD_LETTER);

    let again = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(again.claimed, 0, "失败命令已终结，死信不能被反复扫描");
}

#[tokio::test]
async fn ignored_failure_event_still_uses_fail_state_fallback() {
    let mut action = failure_action("fail_state");
    action
        .as_object_mut()
        .unwrap()
        .insert("failure_event".into(), json!("missing_event"));
    let mut options = SetupOptions::new(action);
    options.unhandled_event_ignore = true;
    let Some((db, app, instance_id, job_id, _runtime)) = setup_with(options).await else {
        return;
    };
    let registry = ActionRegistry {
        rust_handler: Some(Arc::new(CountingHandler {
            permanent: true,
            ..Default::default()
        })),
        ..Default::default()
    };
    let clock = FixedClock::new(NOW + 35);
    let report = scan_once(&db, &clock, &worker_ids(), &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(report.dead_letter, 1);

    let instance = instance_row(&db, instance_id).await;
    assert_eq!(
        instance.instance_status, 4,
        "ignored=true 不等于定义已处理失败"
    );
    assert_eq!(instance.active_business_key, None);
    let commands = failure_commands(&db, job_id).await;
    assert_eq!(commands.len(), 1);
    assert_eq!(commands[0].command_status, 1);
    assert_eq!(commands[0].result_json.as_ref().unwrap()["ignored"], true);
    assert_eq!(failure_audits(&db, instance_id).await.len(), 1);
}

#[tokio::test]
async fn rejected_failure_event_uses_suspend_policy_fallback() {
    let mut action = failure_action("suspend");
    action
        .as_object_mut()
        .unwrap()
        .insert("failure_event".into(), json!("not_accepted"));
    let Some((db, app, instance_id, job_id, _runtime)) = setup(action).await else {
        return;
    };
    let registry = ActionRegistry {
        rust_handler: Some(Arc::new(CountingHandler {
            permanent: true,
            ..Default::default()
        })),
        ..Default::default()
    };
    let clock = FixedClock::new(NOW + 40);
    scan_once(&db, &clock, &worker_ids(), &registry, &config(&app))
        .await
        .unwrap();
    let instance = instance_row(&db, instance_id).await;
    assert_eq!(instance.instance_status, 2);
    assert!(instance.suspend_reason.is_some());
    assert_eq!(instance.ended_ms, None);
    assert_eq!(instance.end_reason, None);
    let commands = failure_commands(&db, job_id).await;
    assert_eq!(commands[0].command_status, 2);
    assert_eq!(
        failure_audits(&db, instance_id).await[0].audit_action,
        "INSTANCE_SUSPENDED_FOR_FAILURE"
    );
}

#[tokio::test]
async fn suspend_failure_keeps_active_business_key_and_repeats_audit_only_once() {
    let mut options = SetupOptions::new(failure_action("suspend"));
    options.business_key = Some("suspended-business".into());
    options.allow_multiple_active = false;
    let Some((db, app, instance_id, job_id, runtime)) = setup_with(options).await else {
        return;
    };
    let registry = ActionRegistry {
        rust_handler: Some(Arc::new(CountingHandler {
            permanent: true,
            ..Default::default()
        })),
        ..Default::default()
    };
    let clock = FixedClock::new(NOW + 50);
    let ids = worker_ids();
    scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    let instance = instance_row(&db, instance_id).await;
    assert_eq!(instance.instance_status, 2);
    assert_eq!(
        instance.active_business_key.as_deref(),
        Some("suspended-business")
    );
    assert_eq!(instance.business_key.as_deref(), Some("suspended-business"));
    assert_eq!(instance.ended_ms, None);
    assert!(
        instance
            .suspend_reason
            .as_deref()
            .is_some_and(|reason| reason.contains("PERMANENT"))
    );
    let audits = failure_audits(&db, instance_id).await;
    assert_eq!(audits.len(), 1);
    assert_eq!(audits[0].audit_action, "INSTANCE_SUSPENDED_FOR_FAILURE");
    assert_eq!(audits[0].job_id, Some(job_id));

    let disposition = repeat_failure_callback(&db, &runtime, job_id).await;
    assert_eq!(
        disposition,
        smw_runtime::failure::FailureDisposition::NotApplicable
    );
    let again = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(again.claimed, 0);
    assert_eq!(failure_audits(&db, instance_id).await.len(), 1);
    assert_eq!(
        instance_row(&db, instance_id).await.revision,
        instance.revision
    );
}

#[tokio::test]
async fn compensate_failure_plans_and_executes_only_one_compensation() {
    let mut options = SetupOptions::new(failure_action("compensate"));
    options.entry_actions = Some(vec!["ok_action".into(), "test_action".into()]);
    options.extra_actions = vec![
        json!({"id":"ok_action","name":"先成功","kind":"rust","handler_code":"ok"}),
        json!({"id":"c1","name":"补偿","kind":"rust","handler_code":"c1",
               "retry":{"max_attempts":2,"jitter":false}}),
    ];
    options.compensations = serde_json::from_value(json!([
        {"id":"k1","action_id":"ok_action","compensation_action_id":"c1"}
    ]))
    .unwrap();
    let Some((db, app, instance_id, job_id, runtime)) = setup_with(options).await else {
        return;
    };
    let ok_job = smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_job::Column::ActionId.eq("ok_action"))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    // 先只放行 ok_action，确保补偿计划基于真实成功的正向作业。
    smw_api::mo::smw_job::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_job::Column::NextAttemptMs,
            sea_orm::sea_query::Expr::value(NOW + 60_000),
        )
        .filter(smw_api::mo::smw_job::Column::Id.eq(job_id))
        .exec(&db)
        .await
        .unwrap();
    let handler = Arc::new(CountingHandler {
        fail_action_id: Some("test_action".into()),
        ..Default::default()
    });
    let registry = ActionRegistry {
        rust_handler: Some(handler.clone()),
        ..Default::default()
    };
    let clock = FixedClock::new(NOW + 60);
    let ids = worker_ids();
    let first = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(first.succeeded, 1);
    assert_eq!(job_row(&db, ok_job.id).await.job_status, 3);
    smw_api::mo::smw_job::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_job::Column::NextAttemptMs,
            sea_orm::sea_query::Expr::value(NOW),
        )
        .filter(smw_api::mo::smw_job::Column::Id.eq(job_id))
        .exec(&db)
        .await
        .unwrap();

    let failed = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(failed.dead_letter, 1);
    let instance = instance_row(&db, instance_id).await;
    assert_eq!(instance.instance_status, 2);
    let compensations = compensation_jobs(&db, instance_id).await;
    assert_eq!(compensations.len(), 1);
    assert_eq!(compensations[0].action_id.as_deref(), Some("c1"));
    assert_eq!(compensations[0].compensation_for_job_id, Some(ok_job.id));
    assert_eq!(
        compensations[0].idempotency_key,
        format!("compensate:{}", ok_job.id)
    );
    let audits = failure_audits(&db, instance_id).await;
    assert_eq!(audits.len(), 1);
    let planned = audits[0].detail_json.as_ref().unwrap()["compensation_job_ids"]
        .as_array()
        .unwrap();
    assert_eq!(planned, &vec![json!(compensations[0].id.to_string())]);
    let calls_after_failure = handler.calls.load(Ordering::SeqCst);

    let disposition = repeat_failure_callback(&db, &runtime, job_id).await;
    assert_eq!(
        disposition,
        smw_runtime::failure::FailureDisposition::NotApplicable
    );
    let compensation_scan = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(compensation_scan.claimed, 1);
    assert_eq!(compensation_scan.succeeded, 1);
    assert_eq!(
        handler.calls.load(Ordering::SeqCst),
        calls_after_failure + 1
    );
    let repeated = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(repeated.claimed, 0);
    assert_eq!(
        handler.calls.load(Ordering::SeqCst),
        calls_after_failure + 1
    );
    let compensations = compensation_jobs(&db, instance_id).await;
    assert_eq!(compensations.len(), 1, "重复扫描/回调不能生成第二条补偿");
    assert_eq!(compensations[0].job_status, 3);
    assert_eq!(
        smw_api::mo::smw_job_attempt::Entity::find()
            .filter(smw_api::mo::smw_job_attempt::Column::JobId.eq(compensations[0].id))
            .count(&db)
            .await
            .unwrap(),
        1
    );
}

#[tokio::test]
async fn accepted_compensate_failure_event_does_not_plan_compensation() {
    let mut options = compensate_after_success_options(Some("action_failed"));
    options.failure_to_done = true;
    let Some((db, app, instance_id, job_id, _runtime)) = setup_with(options).await else {
        return;
    };
    run_ok_then_permanent_failure(&db, &app, job_id).await;

    let instance = instance_row(&db, instance_id).await;
    assert_eq!(instance.instance_status, 3, "失败事件已接收并推进到 done");
    assert_eq!(
        compensation_jobs(&db, instance_id).await.len(),
        0,
        "不能在尝试 failure_event 前提前创建多余补偿"
    );
    assert!(failure_audits(&db, instance_id).await.is_empty());
    let commands = failure_commands(&db, job_id).await;
    assert_eq!(commands.len(), 1);
    assert_eq!(commands[0].command_status, 1);
    assert_eq!(commands[0].result_json.as_ref().unwrap()["ignored"], false);
}

#[tokio::test]
async fn rejected_compensate_failure_event_plans_one_compensation() {
    let Some((db, app, instance_id, job_id, _runtime)) =
        setup_with(compensate_after_success_options(Some("missing_event"))).await
    else {
        return;
    };
    let ok_job_id = run_ok_then_permanent_failure(&db, &app, job_id).await;

    assert_eq!(instance_row(&db, instance_id).await.instance_status, 2);
    let compensations = compensation_jobs(&db, instance_id).await;
    assert_eq!(compensations.len(), 1);
    assert_eq!(compensations[0].compensation_for_job_id, Some(ok_job_id));
    let commands = failure_commands(&db, job_id).await;
    assert_eq!(commands[0].command_status, 2);
    assert_eq!(
        commands[0].error_code.as_deref(),
        Some("SMW_EVENT_UNHANDLED")
    );
}

#[tokio::test]
async fn ignored_compensate_failure_event_plans_one_compensation() {
    let mut options = compensate_after_success_options(Some("missing_event"));
    options.unhandled_event_ignore = true;
    let Some((db, app, instance_id, job_id, _runtime)) = setup_with(options).await else {
        return;
    };
    let ok_job_id = run_ok_then_permanent_failure(&db, &app, job_id).await;

    assert_eq!(instance_row(&db, instance_id).await.instance_status, 2);
    let compensations = compensation_jobs(&db, instance_id).await;
    assert_eq!(compensations.len(), 1);
    assert_eq!(compensations[0].compensation_for_job_id, Some(ok_job_id));
    let commands = failure_commands(&db, job_id).await;
    assert_eq!(commands[0].command_status, 1);
    assert_eq!(commands[0].result_json.as_ref().unwrap()["ignored"], true);
}

#[tokio::test]
async fn suspend_fallback_never_creates_compensation_for_prior_success() {
    let mut options = compensate_after_success_options(None);
    options
        .action
        .as_object_mut()
        .unwrap()
        .insert("failure_policy".into(), json!("suspend"));
    let Some((db, app, instance_id, job_id, _runtime)) = setup_with(options).await else {
        return;
    };
    run_ok_then_permanent_failure(&db, &app, job_id).await;

    assert_eq!(instance_row(&db, instance_id).await.instance_status, 2);
    assert!(compensation_jobs(&db, instance_id).await.is_empty());
}

#[tokio::test]
async fn failure_event_step_limit_does_not_plan_compensation_and_keeps_instance_stuck() {
    let mut options = compensate_after_success_options(Some("result_loop"));
    options.result_step_limit_loop = true;
    let Some((db, app, instance_id, job_id, _runtime)) = setup_with(options).await else {
        return;
    };
    run_ok_then_permanent_failure(&db, &app, job_id).await;

    let instance = instance_row(&db, instance_id).await;
    assert_eq!(
        instance.instance_status, 7,
        "StepLimit 保持 stuck，等待恢复后人工决策"
    );
    assert!(instance.stuck_since_ms.is_some());
    assert!(
        compensation_jobs(&db, instance_id).await.is_empty(),
        "StepLimit 不是 compensate 兜底，不能提前创建补偿"
    );
    assert!(failure_audits(&db, instance_id).await.is_empty());
}

#[tokio::test]
async fn ignore_failure_keeps_instance_running_without_terminal_fields() {
    let Some((db, app, instance_id, job_id, _runtime)) = setup(failure_action("ignore")).await
    else {
        return;
    };
    let registry = ActionRegistry {
        rust_handler: Some(Arc::new(CountingHandler {
            permanent: true,
            ..Default::default()
        })),
        ..Default::default()
    };
    let clock = FixedClock::new(NOW + 70);
    let report = scan_once(&db, &clock, &worker_ids(), &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(report.dead_letter, 1);
    assert_eq!(job_row(&db, job_id).await.job_status, 5);
    let instance = instance_row(&db, instance_id).await;
    assert_eq!(instance.instance_status, 1);
    assert_eq!(instance.ended_ms, None);
    assert_eq!(instance.end_reason, None);
    assert_eq!(instance.suspend_reason, None);
    assert_eq!(instance.result_json, None);
    assert!(failure_audits(&db, instance_id).await.is_empty());

    let again = scan_once(&db, &clock, &worker_ids(), &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(again.claimed, 0);
    assert_eq!(
        instance_row(&db, instance_id).await.revision,
        instance.revision
    );
}

async fn run_retry_exhaustion(app: &str, db: &sea_orm::DatabaseConnection) {
    let registry = ActionRegistry {
        rust_handler: Some(Arc::new(AlwaysRetryableHandler)),
        ..Default::default()
    };
    let clock = FixedClock::new(NOW + 80);
    let ids = worker_ids();
    let first = scan_once(db, &clock, &ids, &registry, &config(app))
        .await
        .unwrap();
    assert_eq!(first.retry, 1);
    clock.advance(2_000);
    let final_scan = scan_once(db, &clock, &ids, &registry, &config(app))
        .await
        .unwrap();
    assert_eq!(final_scan.dead_letter, 1);
}

#[tokio::test]
async fn retry_exhaustion_fail_state_uses_same_convergence_path() {
    let mut action = failure_action("fail_state");
    action.as_object_mut().unwrap()["retry"] = json!({
        "max_attempts":2, "initial_backoff_ms":1_000, "max_backoff_ms":1_000, "jitter":false
    });
    let Some((db, app, instance_id, job_id, _runtime)) = setup(action).await else {
        return;
    };
    run_retry_exhaustion(&app, &db).await;
    let job = job_row(&db, job_id).await;
    assert_eq!(job.job_status, 5);
    assert_eq!(job.attempt_count, 2);
    let instance = instance_row(&db, instance_id).await;
    assert_eq!(instance.instance_status, 4);
    assert_eq!(instance.active_business_key, None);
    assert_eq!(instance.ended_ms, Some(NOW + 2_080));
    assert_eq!(instance.result_json.as_ref().unwrap()["attempt_count"], 2);
    assert_eq!(failure_audits(&db, instance_id).await.len(), 1);
    assert_eq!(
        smw_api::mo::smw_job_attempt::Entity::find()
            .filter(smw_api::mo::smw_job_attempt::Column::JobId.eq(job_id))
            .count(&db)
            .await
            .unwrap(),
        2
    );
}

#[tokio::test]
async fn retry_exhaustion_suspend_uses_same_convergence_path() {
    let mut action = failure_action("suspend");
    action.as_object_mut().unwrap()["retry"] = json!({
        "max_attempts":2, "initial_backoff_ms":1_000, "max_backoff_ms":1_000, "jitter":false
    });
    let Some((db, app, instance_id, job_id, _runtime)) = setup(action).await else {
        return;
    };
    run_retry_exhaustion(&app, &db).await;
    assert_eq!(job_row(&db, job_id).await.attempt_count, 2);
    let instance = instance_row(&db, instance_id).await;
    assert_eq!(instance.instance_status, 2);
    assert!(instance.suspend_reason.is_some());
    assert_eq!(instance.ended_ms, None);
    assert_eq!(failure_audits(&db, instance_id).await.len(), 1);
}

#[tokio::test]
async fn retry_exhaustion_failure_event_uses_same_convergence_path() {
    let mut action = failure_action("fail_state");
    let object = action.as_object_mut().unwrap();
    object.insert("failure_event".into(), json!("action_failed"));
    object["retry"] = json!({
        "max_attempts":2, "initial_backoff_ms":1_000, "max_backoff_ms":1_000, "jitter":false
    });
    let mut options = SetupOptions::new(action);
    options.failure_to_done = true;
    let Some((db, app, instance_id, job_id, _runtime)) = setup_with(options).await else {
        return;
    };
    run_retry_exhaustion(&app, &db).await;
    let instance = instance_row(&db, instance_id).await;
    assert_eq!(instance.instance_status, 3);
    assert_eq!(instance.ended_ms, Some(NOW + 2_080));
    let commands = failure_commands(&db, job_id).await;
    assert_eq!(commands.len(), 1);
    assert_eq!(commands[0].command_status, 1);
    assert_eq!(failure_audits(&db, instance_id).await.len(), 0);
}

#[tokio::test]
async fn retry_exhaustion_ignore_leaves_instance_running() {
    let mut action = failure_action("ignore");
    action.as_object_mut().unwrap()["retry"] = json!({
        "max_attempts":2, "initial_backoff_ms":1_000, "max_backoff_ms":1_000, "jitter":false
    });
    let Some((db, app, instance_id, job_id, _runtime)) = setup(action).await else {
        return;
    };
    run_retry_exhaustion(&app, &db).await;
    assert_eq!(job_row(&db, job_id).await.job_status, 5);
    assert_eq!(instance_row(&db, instance_id).await.instance_status, 1);
    assert!(failure_audits(&db, instance_id).await.is_empty());
}

#[tokio::test]
async fn permanent_retry_policy_still_converges_to_failed_instance() {
    let Some((db, app, instance_id, job_id, _runtime)) = setup(failure_action("retry")).await
    else {
        return;
    };
    let registry = ActionRegistry {
        rust_handler: Some(Arc::new(CountingHandler {
            permanent: true,
            ..Default::default()
        })),
        ..Default::default()
    };
    let clock = FixedClock::new(NOW + 90);
    scan_once(&db, &clock, &worker_ids(), &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(job_row(&db, job_id).await.job_status, 5);
    assert_eq!(instance_row(&db, instance_id).await.instance_status, 4);
    assert_eq!(failure_audits(&db, instance_id).await.len(), 1);
}

#[tokio::test]
async fn repeated_callback_after_terminal_failure_event_does_not_duplicate_command() {
    let mut action = failure_action("fail_state");
    action
        .as_object_mut()
        .unwrap()
        .insert("failure_event".into(), json!("action_failed"));
    let mut options = SetupOptions::new(action);
    options.failure_to_done = true;
    let Some((db, app, instance_id, job_id, runtime)) = setup_with(options).await else {
        return;
    };
    let registry = ActionRegistry {
        rust_handler: Some(Arc::new(CountingHandler {
            permanent: true,
            ..Default::default()
        })),
        ..Default::default()
    };
    let clock = FixedClock::new(NOW + 100);
    scan_once(&db, &clock, &worker_ids(), &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(instance_row(&db, instance_id).await.instance_status, 3);
    let disposition = repeat_failure_callback(&db, &runtime, job_id).await;
    assert_eq!(
        disposition,
        smw_runtime::failure::FailureDisposition::NotApplicable
    );
    assert_eq!(failure_commands(&db, job_id).await.len(), 1);
    assert!(failure_audits(&db, instance_id).await.is_empty());
}

#[tokio::test]
async fn manual_retry_of_terminal_instance_is_rejected_without_changing_dead_letter() {
    let mut action = failure_action("fail_state");
    action
        .as_object_mut()
        .unwrap()
        .insert("failure_event".into(), json!("unaccepted"));
    let Some((db, app, instance_id, job_id, _runtime)) = setup(action).await else {
        return;
    };
    let registry = ActionRegistry {
        rust_handler: Some(Arc::new(CountingHandler {
            permanent: true,
            ..Default::default()
        })),
        ..Default::default()
    };
    let clock = FixedClock::new(NOW + 110);
    scan_once(&db, &clock, &worker_ids(), &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(instance_row(&db, instance_id).await.instance_status, 4);
    let before = job_row(&db, job_id).await;
    assert_eq!(before.job_status, JOB_DEAD_LETTER);
    let commands_before = failure_commands(&db, job_id).await.len();
    let audits_before = failure_audits(&db, instance_id).await.len();

    for terminal_status in [3_i16, 4, 5, 6] {
        smw_api::mo::smw_instance::Entity::update_many()
            .col_expr(
                smw_api::mo::smw_instance::Column::InstanceStatus,
                sea_orm::sea_query::Expr::value(terminal_status),
            )
            .filter(smw_api::mo::smw_instance::Column::Id.eq(instance_id))
            .exec(&db)
            .await
            .unwrap();
        let error = retry_job(&db, &app, job_id, NOW + 111).await.unwrap_err();
        assert_eq!(error.code(), "SMW_INVALID_INSTANCE_STATE");
        assert!(
            error.to_string().contains("终态实例"),
            "status={terminal_status} 必须说明终态不可重试：{error}"
        );
        let after = job_row(&db, job_id).await;
        assert_eq!(after.job_status, JOB_DEAD_LETTER);
        assert_eq!(after.finished_ms, before.finished_ms);
        assert_eq!(after.next_attempt_ms, before.next_attempt_ms);
        assert_eq!(after.error_class, before.error_class);
        assert_eq!(after.error_detail, before.error_detail);
        assert_eq!(after.attempt_count, before.attempt_count);
        assert_eq!(failure_commands(&db, job_id).await.len(), commands_before);
        assert_eq!(failure_audits(&db, instance_id).await.len(), audits_before);
    }
}

#[tokio::test]
async fn manual_skip_of_terminal_instance_is_rejected_without_changing_dead_letter() {
    let mut action = failure_action("fail_state");
    action
        .as_object_mut()
        .unwrap()
        .insert("failure_event".into(), json!("unaccepted"));
    let Some((db, app, instance_id, job_id, _runtime)) = setup(action).await else {
        return;
    };
    let registry = ActionRegistry {
        rust_handler: Some(Arc::new(CountingHandler {
            permanent: true,
            ..Default::default()
        })),
        ..Default::default()
    };
    let clock = FixedClock::new(NOW + 120);
    scan_once(&db, &clock, &worker_ids(), &registry, &config(&app))
        .await
        .unwrap();
    let before = job_row(&db, job_id).await;
    assert_eq!(before.job_status, JOB_DEAD_LETTER);
    let commands_before = failure_commands(&db, job_id).await.len();
    let audits_before = failure_audits(&db, instance_id).await.len();

    for terminal_status in [3_i16, 4, 5, 6] {
        smw_api::mo::smw_instance::Entity::update_many()
            .col_expr(
                smw_api::mo::smw_instance::Column::InstanceStatus,
                sea_orm::sea_query::Expr::value(terminal_status),
            )
            .filter(smw_api::mo::smw_instance::Column::Id.eq(instance_id))
            .exec(&db)
            .await
            .unwrap();
        let error = skip_job(&db, &app, job_id, NOW + 121).await.unwrap_err();
        assert_eq!(error.code(), "SMW_INVALID_INSTANCE_STATE");
        assert!(
            error.to_string().contains("终态实例"),
            "status={terminal_status} 必须说明终态不可跳过：{error}"
        );
        let after = job_row(&db, job_id).await;
        assert_eq!(after.job_status, JOB_DEAD_LETTER);
        assert_ne!(after.job_status, JOB_SKIPPED);
        assert_eq!(after.finished_ms, before.finished_ms);
        assert_eq!(after.error_class, before.error_class);
        assert_eq!(after.error_detail, before.error_detail);
        assert_eq!(failure_commands(&db, job_id).await.len(), commands_before);
        assert_eq!(failure_audits(&db, instance_id).await.len(), audits_before);
    }
}

#[tokio::test]
async fn manual_job_operations_remain_allowed_for_nonterminal_instances() {
    let Some((db, app, instance_id, job_id, _runtime)) = setup(failure_action("suspend")).await
    else {
        return;
    };
    let registry = ActionRegistry {
        rust_handler: Some(Arc::new(CountingHandler {
            permanent: true,
            ..Default::default()
        })),
        ..Default::default()
    };
    scan_once(
        &db,
        &FixedClock::new(NOW + 125),
        &worker_ids(),
        &registry,
        &config(&app),
    )
    .await
    .unwrap();
    assert_eq!(instance_row(&db, instance_id).await.instance_status, 2);

    for instance_status in [1_i16, 2, 7] {
        smw_api::mo::smw_instance::Entity::update_many()
            .col_expr(
                smw_api::mo::smw_instance::Column::InstanceStatus,
                sea_orm::sea_query::Expr::value(instance_status),
            )
            .filter(smw_api::mo::smw_instance::Column::Id.eq(instance_id))
            .exec(&db)
            .await
            .unwrap();
        smw_api::mo::smw_job::Entity::update_many()
            .col_expr(
                smw_api::mo::smw_job::Column::JobStatus,
                sea_orm::sea_query::Expr::value(JOB_DEAD_LETTER),
            )
            .col_expr(
                smw_api::mo::smw_job::Column::FinishedMs,
                sea_orm::sea_query::Expr::value(Some(NOW + 124)),
            )
            .filter(smw_api::mo::smw_job::Column::Id.eq(job_id))
            .exec(&db)
            .await
            .unwrap();
        let finished_before_retry = job_row(&db, job_id).await.finished_ms;
        assert!(
            finished_before_retry.is_some(),
            "重试前应保留上一次失败/跳过的完成时间"
        );
        let retried = retry_job(&db, &app, job_id, NOW + 126).await.unwrap();
        assert_eq!(
            retried.job_status, JOB_PENDING,
            "status={instance_status} 应保留人工重试"
        );
        assert_eq!(
            retried.finished_ms, None,
            "普通动作重试仍须清空 finished_ms，只有结果事件恢复保留"
        );
        assert_eq!(retried.update_ms, NOW + 126);
        assert_eq!(retried.lease_owner, None);
        assert_eq!(retried.lease_until_ms, None);

        smw_api::mo::smw_job::Entity::update_many()
            .col_expr(
                smw_api::mo::smw_job::Column::JobStatus,
                sea_orm::sea_query::Expr::value(JOB_DEAD_LETTER),
            )
            .filter(smw_api::mo::smw_job::Column::Id.eq(job_id))
            .exec(&db)
            .await
            .unwrap();
        skip_job(&db, &app, job_id, NOW + 127).await.unwrap();
        assert_eq!(
            job_row(&db, job_id).await.job_status,
            JOB_SKIPPED,
            "status={instance_status} 应保留人工跳过"
        );
    }
}

async fn backend_pid<C: ConnectionTrait>(db: &C) -> i32 {
    let row = db
        .query_one_raw(Statement::from_string(
            DatabaseBackend::Postgres,
            "SELECT pg_backend_pid() AS pid",
        ))
        .await
        .unwrap()
        .expect("pg_backend_pid 应返回一行");
    row.try_get::<i32>("", "pid").unwrap()
}

async fn wait_for_job_row_lock_waiter<C: ConnectionTrait>(
    db: &C,
    waiter_pid: i32,
    blocker_pid: i32,
) {
    let statement = Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        r#"SELECT count(*)::int8 AS n
           FROM pg_stat_activity
           WHERE pid = $1
             AND wait_event_type = 'Lock'
             AND $2 = ANY(pg_blocking_pids(pid))
             AND query ILIKE '%smw_job%FOR UPDATE%'"#,
        [waiter_pid.into(), blocker_pid.into()],
    );
    for _ in 0..400 {
        let row = db.query_one_raw(statement.clone()).await.unwrap().unwrap();
        let count: i64 = row.try_get("", "n").unwrap();
        if count == 1 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let rows = db
        .query_all_raw(Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            r#"SELECT pid, state, wait_event_type, wait_event,
                  pg_blocking_pids(pid)::text AS blockers, left(query, 200) AS query
           FROM pg_stat_activity WHERE pid = $1 OR pid = $2"#,
            [waiter_pid.into(), blocker_pid.into()],
        ))
        .await
        .unwrap();
    let details = rows
        .into_iter()
        .map(|row| {
            format!(
                "pid={:?} state={:?} wait={:?}/{:?} blockers={:?} query={:?}",
                row.try_get::<i32>("", "pid"),
                row.try_get::<Option<String>>("", "state"),
                row.try_get::<Option<String>>("", "wait_event_type"),
                row.try_get::<Option<String>>("", "wait_event"),
                row.try_get::<Option<String>>("", "blockers"),
                row.try_get::<Option<String>>("", "query"),
            )
        })
        .collect::<Vec<_>>()
        .join(" | ");
    panic!(
        "第二个人工操作未等待 smw_job 行锁；waiter={waiter_pid}, blocker={blocker_pid}: {details}"
    );
}

#[tokio::test]
async fn concurrent_retry_or_skip_rechecks_job_after_waiting_for_row_lock() {
    for second_is_retry in [true, false] {
        let case = if second_is_retry {
            "retry-after-retry"
        } else {
            "skip-after-retry"
        };
        let Some((db, app, instance_id, job_id, _runtime)) = setup(failure_action("suspend")).await
        else {
            return;
        };
        let registry = ActionRegistry {
            rust_handler: Some(Arc::new(CountingHandler {
                permanent: true,
                ..Default::default()
            })),
            ..Default::default()
        };
        scan_once(
            &db,
            &FixedClock::new(NOW + 125),
            &worker_ids(),
            &registry,
            &config(&app),
        )
        .await
        .unwrap();
        assert_eq!(instance_row(&db, instance_id).await.instance_status, 2);

        smw_api::mo::smw_job::Entity::update_many()
            .col_expr(
                smw_api::mo::smw_job::Column::LeaseOwner,
                sea_orm::sea_query::Expr::value(Some("old-worker".to_string())),
            )
            .col_expr(
                smw_api::mo::smw_job::Column::LeaseUntilMs,
                sea_orm::sea_query::Expr::value(Some(NOW + 124)),
            )
            .col_expr(
                smw_api::mo::smw_job::Column::FinishedMs,
                sea_orm::sea_query::Expr::value(Some(NOW + 125)),
            )
            .filter(smw_api::mo::smw_job::Column::Id.eq(job_id))
            .exec(&db)
            .await
            .unwrap();
        let before = job_row(&db, job_id).await;
        assert_eq!(before.job_status, JOB_DEAD_LETTER);
        assert!(before.attempt_count > 0);

        let first_now = NOW + 128;
        let second_now = NOW + 129;
        let tx1 = db.begin().await.unwrap();
        let blocker_pid = backend_pid(&tx1).await;
        retry_job(&tx1, &app, job_id, first_now)
            .await
            .unwrap_or_else(|error| panic!("{case}: tx1 retry 应成功: {error}"));

        let db2 = db.clone();
        let app2 = app.clone();
        let (pid_tx, pid_rx) = oneshot::channel();
        let second = tokio::spawn(async move {
            let tx2 = db2.begin().await.unwrap();
            pid_tx.send(backend_pid(&tx2).await).unwrap();
            let result = if second_is_retry {
                retry_job(&tx2, &app2, job_id, second_now).await.map(|_| ())
            } else {
                skip_job(&tx2, &app2, job_id, second_now).await
            };
            match result {
                Ok(()) => {
                    tx2.commit().await.unwrap();
                    Ok(())
                }
                Err(error) => {
                    let detail = (error.code().to_string(), error.to_string());
                    tx2.rollback().await.unwrap();
                    Err(detail)
                }
            }
        });

        let waiter_pid = pid_rx.await.unwrap();
        wait_for_job_row_lock_waiter(&db, waiter_pid, blocker_pid).await;
        tx1.commit().await.unwrap();

        let second_result = tokio::time::timeout(Duration::from_secs(15), second)
            .await
            .unwrap_or_else(|_| panic!("{case}: tx2 在 tx1 提交后未结束"))
            .unwrap();
        let (code, message) = second_result.expect_err(&format!(
            "{case}: tx2 必须在锁内重读 pending 后拒绝，实际成功"
        ));
        assert!(
            code == "SMW_INVALID_INSTANCE_STATE",
            "{case}: 意外错误码 {code}: {message}"
        );
        assert!(
            message.contains("不允许重试") || message.contains("JOB_ADMIN_FENCED"),
            "{case}: 应明确因状态已变化或更新栅栏失败而拒绝: {message}"
        );

        let after = job_row(&db, job_id).await;
        assert_eq!(
            after.job_status, JOB_PENDING,
            "{case}: tx2 不得覆盖 tx1 已提交的 pending"
        );
        assert_eq!(after.update_ms, first_now, "{case}: update_ms 必须来自 tx1");
        assert_eq!(
            after.finished_ms, None,
            "{case}: tx2 不得重新写入 finished_ms"
        );
        assert_eq!(after.next_attempt_ms, Some(first_now));
        assert_eq!(after.lease_owner, None);
        assert_eq!(after.lease_until_ms, None);
        assert_eq!(after.attempt_count, before.attempt_count);
        assert_eq!(after.error_class, None);
        assert_eq!(after.error_detail, None);
    }
}

#[tokio::test]
async fn http_success_and_retry_status_are_classified() {
    let Some((db, app, _instance_id, job_id, _runtime)) = setup(json!({
        "id":"http_action", "name":"HTTP", "kind":"http",
        "method":"POST", "path":"http://127.0.0.1:9/hook",
        "timeout_ms":100, "retry":{"max_attempts":2,"jitter":false}
    }))
    .await
    else {
        return;
    };
    let registry = ActionRegistry::default();
    let ids = SequentialIdGenerator::new(runtime_ids() as u64);
    let clock = FixedClock::new(NOW + 10);
    let report = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(report.retry, 1, "连接拒绝/超时应可重试");
    let job = smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert!(job.error_class.is_some());
}

#[tokio::test]
async fn successful_action_result_event_advances_instance_without_repeating_handler() {
    let Some((db, app, instance_id, job_id, _runtime)) = setup(json!({
        "id":"result_action", "name":"结果回灌", "kind":"rust", "handler_code":"result",
        "result_event":"finish", "retry":{"max_attempts":3,"jitter":false}
    }))
    .await
    else {
        return;
    };
    let handler = Arc::new(CountingHandler::default());
    let registry = ActionRegistry {
        rust_handler: Some(handler.clone()),
        ..Default::default()
    };
    let ids = SequentialIdGenerator::new(runtime_ids() as u64);
    let clock = FixedClock::new(NOW + 10);
    let report = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
    let instance = smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(instance.instance_status, 3, "结果事件应完成实例");
    let job = smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(job.job_status, 3);
    let commands = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(format!("job:{job_id}:result")))
        .all(&db)
        .await
        .unwrap();
    assert_eq!(commands.len(), 1);
    assert_eq!(commands[0].source, "action_result");
    scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(handler.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn result_event_step_limit_unstick_and_retry_use_new_recovery_command() {
    let mut options = SetupOptions::new(json!({
        "id":"result_loop_action", "name":"结果事件超限", "kind":"rust", "handler_code":"result_loop",
        "result_event":"result_loop", "retry":{"max_attempts":3,"jitter":false}
    }));
    options.result_step_limit_loop = true;
    let Some((db, app, instance_id, job_id, runtime)) = setup_with(options).await else {
        return;
    };
    let handler = Arc::new(CountingHandler::default());
    let registry = ActionRegistry {
        rust_handler: Some(handler.clone()),
        ..Default::default()
    };
    let ids = worker_ids();
    let clock = FixedClock::new(NOW + 130);
    let config = config(&app);

    let first = scan_once(&db, &clock, &ids, &registry, &config)
        .await
        .unwrap();
    assert_eq!(first.succeeded, 1, "外部动作本身成功");
    assert_eq!(
        first.dead_letter, 0,
        "立即回灌分支不重复计 dead_letter；以作业行状态为准"
    );
    let job = job_row(&db, job_id).await;
    assert_eq!(job.job_status, JOB_DEAD_LETTER);
    assert_eq!(job.error_class.as_deref(), Some("RESULT_EVENT_STEP_LIMIT"));
    assert_eq!(job.response_json, Some(json!({"ok": true})));
    let first_success_finished_ms = job.finished_ms;
    assert_eq!(first_success_finished_ms, Some(NOW + 130));
    let instance = instance_row(&db, instance_id).await;
    assert_eq!(instance.instance_status, 7);
    assert!(instance.stuck_since_ms.is_some());

    let base_command_id = format!("job:{job_id}:result");
    let result_commands = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_command::Column::Source.eq("action_result"))
        .order_by_asc(smw_api::mo::smw_command::Column::Id)
        .all(&db)
        .await
        .unwrap();
    assert_eq!(result_commands.len(), 1);
    assert_eq!(result_commands[0].command_id, base_command_id);
    assert_eq!(result_commands[0].command_status, 2);
    assert_eq!(
        result_commands[0].error_code.as_deref(),
        Some("SMW_STEP_LIMIT_EXCEEDED")
    );
    assert!(result_commands[0].finished_ms.is_some());

    let commands_after_first = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::InstanceId.eq(instance_id))
        .count(&db)
        .await
        .unwrap();
    let transitions_after_first = smw_api::mo::smw_transition::Entity::find()
        .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
        .count(&db)
        .await
        .unwrap();
    let repeated = scan_once(&db, &clock, &ids, &registry, &config)
        .await
        .unwrap();
    assert_eq!(repeated.claimed, 0);
    assert_eq!(repeated.dead_letter, 0, "死信不能被后台反复回灌");
    assert_eq!(handler.calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        smw_api::mo::smw_command::Entity::find()
            .filter(smw_api::mo::smw_command::Column::InstanceId.eq(instance_id))
            .count(&db)
            .await
            .unwrap(),
        commands_after_first
    );
    assert_eq!(
        smw_api::mo::smw_transition::Entity::find()
            .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
            .count(&db)
            .await
            .unwrap(),
        transitions_after_first
    );

    // 不修改不可变定义，因此 Unstick 只恢复可处理状态；同一自动环仍会再次超限。
    let unstick = execute_instance_admin(
        &runtime,
        &db,
        &app,
        instance_id,
        InstanceAdminAction::Unstick,
        InstanceAdminCommand {
            command_id: format!("unstick-result-step-limit-{job_id}"),
            reason: "测试结果事件超限后的人工恢复".into(),
            expected_revision: None,
        },
        &ActorContext::user(0),
    )
    .await
    .unwrap();
    assert!(!unstick.replayed);
    assert_eq!(instance_row(&db, instance_id).await.instance_status, 1);

    retry_job(&db, &app, job_id, NOW + 131).await.unwrap();
    assert_eq!(
        job_row(&db, job_id).await.job_status,
        JOB_RESULT_EVENT_PENDING
    );
    clock.advance(2_000);
    let recovered = scan_once(&db, &clock, &ids, &registry, &config)
        .await
        .unwrap();
    assert_eq!(recovered.succeeded, 0, "结果回灌再次超限，外部动作不计成功");
    assert_eq!(recovered.dead_letter, 1);
    assert_eq!(
        handler.calls.load(Ordering::SeqCst),
        1,
        "结果事件恢复不能再次执行已成功的外部动作"
    );
    let instance = instance_row(&db, instance_id).await;
    assert_eq!(instance.instance_status, 7);
    let job = job_row(&db, job_id).await;
    assert_eq!(job.job_status, JOB_DEAD_LETTER);
    assert_eq!(job.attempt_count, 1, "只回灌结果不增加外部动作尝试次数");
    assert_eq!(job.error_class.as_deref(), Some("RESULT_EVENT_STEP_LIMIT"));
    assert_eq!(job.response_json, Some(json!({"ok": true})));
    assert_eq!(
        job.finished_ms, first_success_finished_ms,
        "第二次结果超限也不能移动首次成功时间"
    );
    assert_eq!(handler.keys.lock().unwrap().len(), 1);

    let result_commands = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_command::Column::Source.eq("action_result"))
        .order_by_asc(smw_api::mo::smw_command::Column::Id)
        .all(&db)
        .await
        .unwrap();
    assert_eq!(result_commands.len(), 2);
    assert_eq!(result_commands[0].command_id, base_command_id);
    assert_eq!(
        result_commands[0].error_code.as_deref(),
        Some("SMW_STEP_LIMIT_EXCEEDED")
    );
    assert_eq!(
        result_commands[1].command_id,
        format!("{base_command_id}:recovery:1")
    );
    assert_eq!(result_commands[1].command_status, 2);
    assert_eq!(
        result_commands[1].error_code.as_deref(),
        Some("SMW_STEP_LIMIT_EXCEEDED")
    );
    assert_ne!(result_commands[0].id, result_commands[1].id);
    assert!(result_commands[1].finished_ms > result_commands[0].finished_ms);
}

#[tokio::test]
async fn local_http_success_sends_stable_idempotency_header() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut buffer = [0_u8; 8192];
        let n = stream.read(&mut buffer).await.unwrap();
        let request = String::from_utf8_lossy(&buffer[..n]).to_string();
        let key = request
            .lines()
            .find(|line| line.to_ascii_lowercase().starts_with("idempotency-key:"))
            .unwrap_or("missing")
            .to_string();
        let response = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nx-test-key: {}\r\ncontent-length: 15\r\nconnection: close\r\n\r\n{{\"accepted\":true}}",
            key.trim_start_matches("Idempotency-Key:").trim()
        );
        stream.write_all(response.as_bytes()).await.unwrap();
        stream.shutdown().await.unwrap();
        request
    });
    let url = format!("http://{addr}/hook");
    let Some((db, app, _instance_id, job_id, _runtime)) = setup(json!({
        "id":"http_ok", "name":"HTTP 成功", "kind":"http", "method":"POST", "path":url,
        "timeout_ms":2000, "retry":{"max_attempts":2,"jitter":false}
    }))
    .await
    else {
        return;
    };
    let registry = ActionRegistry::default();
    let ids = SequentialIdGenerator::new(runtime_ids() as u64);
    let clock = FixedClock::new(NOW + 10);
    let report = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
    let request = server.await.unwrap();
    assert!(request.to_ascii_lowercase().contains("idempotency-key:"));
    let job = smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(job.job_status, 3);
    assert_eq!(job.response_status, Some(200));
}

#[tokio::test]
async fn outbox_job_rolls_back_with_start_transaction() {
    if database_url().is_none() {
        return;
    }
    let db = Database::connect(database_url().unwrap()).await.unwrap();
    let unique = unique("rollback");
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let action = json!({
        "id":"test_action", "name":"回滚动作", "kind":"rust", "handler_code":"test",
        "retry":{"max_attempts":2,"jitter":false}
    });
    let definition = definition(&app, &key, action);
    let ids = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &key,
            name: &definition.name,
            definition: &definition,
            version_no: 1,
            published: true,
            operator_id: 0,
            now_ms: NOW,
            id: ids + 1,
            definition_id: ids,
        },
    )
    .await
    .unwrap();
    // 定义与实例使用不同事务：只回滚启动命令，验证 outbox 随实例一起消失。
    tx.commit().await.unwrap();
    let tx = db.begin().await.unwrap();
    let started = runtime
        .start(
            &tx,
            StartCommand {
                app_code: app.clone(),
                process_key: key,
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
    let before_rollback = smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(instance_id))
        .all(&tx)
        .await
        .unwrap();
    assert_eq!(before_rollback.len(), 1);
    tx.rollback().await.unwrap();
    let after = smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(instance_id))
        .all(&db)
        .await
        .unwrap();
    assert!(after.is_empty(), "启动事务回滚后 outbox 作业不能独立可见");
    let commands = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(format!("start-{unique}")))
        .all(&db)
        .await
        .unwrap();
    assert!(commands.is_empty());
    let _ = db;
}

#[tokio::test]
async fn crashed_worker_lease_is_reclaimed_and_retries_same_idempotency_key() {
    let Some((db, app, _instance_id, job_id, _runtime)) = setup(json!({
        "id":"crash_action", "name":"崩溃恢复", "kind":"rust", "handler_code":"crash",
        "retry":{"max_attempts":3,"jitter":false}
    }))
    .await
    else {
        return;
    };
    let config = config(&app);
    let now = NOW + 10;
    let claim_tx = db.begin().await.unwrap();
    let claimed = claim_due_jobs(
        &claim_tx,
        now,
        now + 30_000,
        "crashed-worker",
        20,
        Some(&app),
    )
    .await
    .unwrap();
    claim_tx.commit().await.unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].job_status, JOB_RUNNING);
    let original_key = claimed[0].idempotency_key.clone();
    let attempts = smw_api::mo::smw_job_attempt::Entity::find()
        .filter(smw_api::mo::smw_job_attempt::Column::JobId.eq(job_id))
        .all(&db)
        .await
        .unwrap();
    assert!(attempts.is_empty(), "模拟进程在写 attempt 前崩溃");

    let recovered = reclaim_expired_jobs(&db, now + 31_000, 20).await.unwrap();
    assert_eq!(recovered, 1);
    let recovered_job = smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recovered_job.job_status, JOB_RETRY);
    assert_eq!(recovered_job.idempotency_key, original_key);

    let handler = Arc::new(CountingHandler::default());
    let registry = ActionRegistry {
        rust_handler: Some(handler.clone()),
        ..Default::default()
    };
    let ids = SequentialIdGenerator::new(runtime_ids() as u64);
    let clock = FixedClock::new(now + 31_000);
    let report = scan_once(&db, &clock, &ids, &registry, &config)
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(handler.calls.load(Ordering::SeqCst), 1);
    assert_eq!(handler.keys.lock().unwrap()[0], original_key);
    let attempts = smw_api::mo::smw_job_attempt::Entity::find()
        .filter(smw_api::mo::smw_job_attempt::Column::JobId.eq(job_id))
        .all(&db)
        .await
        .unwrap();
    assert_eq!(attempts.len(), 1, "只为实际执行结果补写一条 attempt");
    assert_eq!(
        attempts[0].attempt_no, 2,
        "第 1 次是崩溃领取，序号保留空洞供排障"
    );
}

#[tokio::test]
async fn expired_lease_at_attempt_limit_also_converges_instance_failure() {
    let mut options = SetupOptions::new(failure_action("fail_state"));
    options.business_key = Some("lease-exhausted".into());
    options.allow_multiple_active = false;
    let Some((db, _app, instance_id, job_id, runtime)) = setup_with(options).await else {
        return;
    };
    smw_api::mo::smw_job::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_job::Column::JobStatus,
            sea_orm::sea_query::Expr::value(JOB_RUNNING),
        )
        .col_expr(
            smw_api::mo::smw_job::Column::AttemptCount,
            sea_orm::sea_query::Expr::value(3),
        )
        .col_expr(
            smw_api::mo::smw_job::Column::LeaseOwner,
            sea_orm::sea_query::Expr::value(Some("lost-worker")),
        )
        .col_expr(
            smw_api::mo::smw_job::Column::LeaseUntilMs,
            sea_orm::sea_query::Expr::value(NOW - 1),
        )
        .filter(smw_api::mo::smw_job::Column::Id.eq(job_id))
        .exec(&db)
        .await
        .unwrap();

    let recovered =
        smw_runtime::action_worker::reclaim_expired_jobs_with_runtime(&db, &runtime, NOW, 20)
            .await
            .unwrap();
    assert_eq!(recovered, 1);
    assert_eq!(job_row(&db, job_id).await.job_status, JOB_DEAD_LETTER);
    let instance = instance_row(&db, instance_id).await;
    assert_eq!(instance.instance_status, 4);
    assert_eq!(instance.active_business_key, None);
    assert_eq!(instance.business_key.as_deref(), Some("lease-exhausted"));
    assert_eq!(failure_audits(&db, instance_id).await.len(), 1);
    assert_eq!(smw_runtime::action_worker::reclaim_expired_jobs_with_runtime(
        &db, &runtime, NOW + 100, 20,
    ).await.unwrap(), 0, "死信不能被重复回收或重复执行失败策略");
}

#[tokio::test]
async fn crash_after_commit_and_after_external_action_converges_without_duplicate_transition() {
    let Some((db, app, instance_id, job_id, _runtime)) = setup(json!({
        "id":"crash_after_action", "name":"提交后崩溃", "kind":"rust", "handler_code":"crash",
        "result_event":"finish", "retry":{"max_attempts":3,"jitter":false}
    }))
    .await
    else {
        return;
    };
    let original_transitions = smw_api::mo::smw_transition::Entity::find()
        .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
        .count(&db)
        .await
        .unwrap();
    let start_command_count = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::InstanceId.eq(instance_id))
        .count(&db)
        .await
        .unwrap();

    // 模拟“状态命令提交后、外部动作前”进程消失：没有 attempt，作业仍可领取。
    let committed_job = smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(committed_job.job_status, JOB_PENDING);
    assert!(
        committed_job
            .idempotency_key
            .contains(&instance_id.to_string())
    );

    let crashing_registry = ActionRegistry {
        rust_handler: Some(Arc::new(CountingHandler::default())),
        crash_after_external_action: Some(Arc::new(|_| true)),
        ..Default::default()
    };
    let ids = SequentialIdGenerator::new(runtime_ids() as u64);
    let clock = FixedClock::new(NOW + 10);
    let result = futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(scan_once(
        &db,
        &clock,
        &ids,
        &crashing_registry,
        &config(&app),
    )))
    .await;
    assert!(result.is_err(), "故障注入必须模拟进程在外部动作后崩溃");
    let crashed = smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        crashed.job_status, JOB_RUNNING,
        "结果事务尚未提交，租约仍在"
    );
    assert_eq!(
        smw_api::mo::smw_job_attempt::Entity::find()
            .filter(smw_api::mo::smw_job_attempt::Column::JobId.eq(job_id))
            .count(&db)
            .await
            .unwrap(),
        0
    );

    let later = NOW + 10 + 61_000;
    assert_eq!(reclaim_expired_jobs(&db, later, 20).await.unwrap(), 1);
    let handler = Arc::new(CountingHandler::default());
    let registry = ActionRegistry {
        rust_handler: Some(handler.clone()),
        ..Default::default()
    };
    let clock = FixedClock::new(later + 1);
    let report = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(handler.calls.load(Ordering::SeqCst), 1);
    let job = smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(job.idempotency_key, committed_job.idempotency_key);
    assert_eq!(job.job_status, 3);
    let instance = smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(instance.instance_status, 3);
    assert_eq!(
        smw_api::mo::smw_transition::Entity::find()
            .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
            .count(&db)
            .await
            .unwrap(),
        original_transitions + 1,
        "结果事件只能产生一次有效迁移"
    );
    let commands = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::InstanceId.eq(instance_id))
        .all(&db)
        .await
        .unwrap();
    assert_eq!(commands.len() as u64, start_command_count + 1);
    assert_eq!(
        commands
            .iter()
            .filter(|row| row.command_id == format!("job:{job_id}:result"))
            .count(),
        1
    );

    // 结果事件成功后再次扫描，不得再次调用 handler 或推进实例。
    let again = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(again.claimed, 0);
    assert_eq!(handler.calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        smw_api::mo::smw_transition::Entity::find()
            .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
            .count(&db)
            .await
            .unwrap(),
        original_transitions + 1
    );
}

#[tokio::test]
async fn crash_after_action_commit_recovers_pending_result_without_reexecuting_handler() {
    let Some((db, app, instance_id, job_id, _runtime)) = setup(json!({
        "id":"crash_after_commit", "name":"提交后结果未回灌", "kind":"rust",
        "handler_code":"crash", "result_event":"finish", "retry":{"max_attempts":3,"jitter":false}
    }))
    .await
    else {
        return;
    };
    let registry = ActionRegistry {
        rust_handler: Some(Arc::new(CountingHandler::default())),
        crash_after_action_commit: Some(Arc::new(|_| true)),
        ..Default::default()
    };
    let ids = SequentialIdGenerator::new(runtime_ids() as u64);
    let clock = FixedClock::new(NOW + 10);
    let crashed = futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(scan_once(
        &db,
        &clock,
        &ids,
        &registry,
        &config(&app),
    )))
    .await;
    assert!(crashed.is_err());
    let job = smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        job.job_status, JOB_RESULT_EVENT_PENDING,
        "动作结果已提交，等待结果事件必须可恢复"
    );
    assert_eq!(job.lease_owner, None);

    let handler = Arc::new(CountingHandler::default());
    let recovered = ActionRegistry {
        rust_handler: Some(handler.clone()),
        ..Default::default()
    };
    let report = scan_once(&db, &clock, &ids, &recovered, &config(&app))
        .await
        .unwrap();
    assert_eq!(report.succeeded, 1);
    assert_eq!(
        handler.calls.load(Ordering::SeqCst),
        0,
        "结果回灌不能重新执行外部动作"
    );
    let instance = smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(instance.instance_status, 3);
    let job = smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(job.job_status, 3);
    assert_eq!(
        smw_api::mo::smw_command::Entity::find()
            .filter(smw_api::mo::smw_command::Column::CommandId.eq(format!("job:{job_id}:result")))
            .count(&db)
            .await
            .unwrap(),
        1
    );
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PausedResult {
    Success,
    RetryableFailure,
    PermanentFailure,
}

struct PausedHandler {
    entered: Arc<AsyncMutex<Option<oneshot::Sender<smw_api::mo::smw_job::Model>>>>,
    release: Arc<AsyncMutex<Option<oneshot::Receiver<()>>>>,
    calls: AtomicU32,
    result: PausedResult,
}

impl PausedHandler {
    fn new(
        result: PausedResult,
    ) -> (
        Self,
        oneshot::Receiver<smw_api::mo::smw_job::Model>,
        oneshot::Sender<()>,
    ) {
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        (
            Self {
                entered: Arc::new(AsyncMutex::new(Some(entered_tx))),
                release: Arc::new(AsyncMutex::new(Some(release_rx))),
                calls: AtomicU32::new(0),
                result,
            },
            entered_rx,
            release_tx,
        )
    }
}

#[async_trait]
impl RustActionHandler for PausedHandler {
    async fn execute(&self, request: &ActionRequest) -> Result<ActionExecution, ActionFailure> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        if let Some(entered) = self.entered.lock().await.take() {
            entered.send(request.job.clone()).unwrap();
        }
        if let Some(release) = self.release.lock().await.take() {
            release.await.unwrap();
        }
        match self.result {
            PausedResult::Success => Ok(ActionExecution {
                response_json: json!({"winner": "old-a"}),
                response_status: None,
            }),
            PausedResult::RetryableFailure => Err(ActionFailure::retryable(
                "OLD_A_RETRYABLE",
                "旧 A 的可重试失败不得覆盖新租约",
            )),
            PausedResult::PermanentFailure => Err(ActionFailure::permanent(
                "OLD_A_PERMANENT",
                "旧 A 的永久失败和收敛不得覆盖 B",
            )),
        }
    }
}

async fn attempt_rows(
    db: &sea_orm::DatabaseConnection,
    job_id: i64,
) -> Vec<smw_api::mo::smw_job_attempt::Model> {
    smw_api::mo::smw_job_attempt::Entity::find()
        .filter(smw_api::mo::smw_job_attempt::Column::JobId.eq(job_id))
        .order_by_asc(smw_api::mo::smw_job_attempt::Column::AttemptNo)
        .all(db)
        .await
        .unwrap()
}

async fn action_result_commands(
    db: &sea_orm::DatabaseConnection,
    instance_id: i64,
) -> Vec<smw_api::mo::smw_command::Model> {
    smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_command::Column::Source.eq("action_result"))
        .all(db)
        .await
        .unwrap()
}

#[tokio::test]
async fn fenced_old_success_cannot_overwrite_reclaimed_retry_or_emit_result() {
    let Some((db, app, instance_id, job_id, _runtime)) = setup(json!({
        "id":"old_success", "name":"旧成功 fencing", "kind":"rust", "handler_code":"pause",
        "result_event":"finish", "retry":{"max_attempts":3,"jitter":false}
    }))
    .await
    else {
        return;
    };
    let (handler, entered, release) = PausedHandler::new(PausedResult::Success);
    let handler = Arc::new(handler);
    let clock = FixedClock::new(NOW + 10);
    let ids = SequentialIdGenerator::new(runtime_ids() as u64);
    let mut worker_config = config(&app);
    worker_config.worker_id = "old-worker-a".into();
    let old_registry = ActionRegistry {
        rust_handler: Some(handler.clone()),
        ..Default::default()
    };
    let old_db = db.clone();
    let old_clock = FixedClock::new(NOW + 10);
    let old_ids = SequentialIdGenerator::new(runtime_ids() as u64);
    let old_scan = tokio::spawn(async move {
        scan_once(&old_db, &old_clock, &old_ids, &old_registry, &worker_config).await
    });
    let claimed = tokio::time::timeout(Duration::from_secs(10), entered)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(claimed.lease_owner.as_deref(), Some("old-worker-a"));
    assert_eq!(claimed.attempt_count, 1);
    assert_eq!(claimed.lease_until_ms, Some(NOW + 60_010));

    // 不 sleep：handler 已暂停且旧租约确定过期，直接在真实 PG 上 reclaim。
    clock.set(NOW + 60_011);
    assert!(reclaim_expired_jobs(&db, clock.now_ms(), 20).await.unwrap() >= 1);
    let reclaimed = job_row(&db, job_id).await;
    assert_eq!(reclaimed.job_status, JOB_RETRY);
    assert_eq!(reclaimed.lease_owner, None);
    assert_eq!(reclaimed.attempt_count, 1);
    let before_commands = action_result_commands(&db, instance_id).await.len();
    let before_transitions = smw_api::mo::smw_transition::Entity::find()
        .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
        .count(&db)
        .await
        .unwrap();

    release.send(()).unwrap();
    let old_report = tokio::time::timeout(Duration::from_secs(10), old_scan)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(old_report.lease_lost, 1);
    assert_eq!(old_report.succeeded, 0);
    assert_eq!(old_report.result_fenced, 0);
    assert_eq!(
        handler.calls.load(Ordering::SeqCst),
        1,
        "旧 scan 不得重新执行 handler"
    );
    let after = job_row(&db, job_id).await;
    assert_eq!(after.job_status, JOB_RETRY);
    assert_eq!(after.error_class, None);
    assert_eq!(after.response_json, None);
    assert_eq!(after.lease_owner, None);
    assert_eq!(after.attempt_count, 1);
    assert!(
        attempt_rows(&db, job_id).await.is_empty(),
        " fencing 失败必须回滚本次 insert_attempt"
    );
    assert_eq!(
        action_result_commands(&db, instance_id).await.len(),
        before_commands
    );
    assert_eq!(
        smw_api::mo::smw_transition::Entity::find()
            .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
            .count(&db)
            .await
            .unwrap(),
        before_transitions
    );

    // B 作为新持有者正常成功，证明 reclaim 后的有效结果不受 fencing 影响。
    clock.set(NOW + 60_100);
    let new_handler = Arc::new(CountingHandler::default());
    let new_registry = ActionRegistry {
        rust_handler: Some(new_handler.clone()),
        ..Default::default()
    };
    let mut new_config = config(&app);
    new_config.worker_id = "new-worker-b".into();
    let new_report = scan_once(&db, &clock, &ids, &new_registry, &new_config)
        .await
        .unwrap();
    assert_eq!(new_report.succeeded, 1);
    assert_eq!(new_report.lease_lost, 0);
    assert_eq!(new_handler.calls.load(Ordering::SeqCst), 1);
    assert_eq!(job_row(&db, job_id).await.job_status, JOB_SUCCEEDED);
    let attempts = attempt_rows(&db, job_id).await;
    assert_eq!(attempts.len(), 1);
    assert_eq!(attempts[0].attempt_no, 2);
    assert_eq!(attempts[0].worker_id.as_deref(), Some("new-worker-b"));
}

#[tokio::test]
async fn fenced_old_failures_cannot_overwrite_new_retry_or_reclaimed_dead_letter() {
    for old_result in [
        PausedResult::RetryableFailure,
        PausedResult::PermanentFailure,
    ] {
        for exhausted in [false, true] {
            let case = format!("{old_result:?}-exhausted-{exhausted}");
            let mut options = SetupOptions::new(failure_action("fail_state"));
            options.business_key = Some(format!("fence-old-{case}"));
            options.allow_multiple_active = false;
            let Some((db, app, instance_id, job_id, _runtime)) = setup_with(options).await else {
                return;
            };
            if exhausted {
                smw_api::mo::smw_job::Entity::update_many()
                    .col_expr(
                        smw_api::mo::smw_job::Column::AttemptCount,
                        sea_orm::sea_query::Expr::value(3),
                    )
                    .filter(smw_api::mo::smw_job::Column::Id.eq(job_id))
                    .exec(&db)
                    .await
                    .unwrap();
            }

            let (handler, entered, release) = PausedHandler::new(old_result);
            let handler = Arc::new(handler);
            let old_registry = ActionRegistry {
                rust_handler: Some(handler.clone()),
                ..Default::default()
            };
            let old_config = ActionWorkerConfig {
                worker_id: "old-worker-a".into(),
                ..config(&app)
            };
            let old_db = db.clone();
            let old_clock = FixedClock::new(NOW + 10);
            let old_ids = SequentialIdGenerator::new(runtime_ids() as u64);
            let old_scan = tokio::spawn(async move {
                scan_once(&old_db, &old_clock, &old_ids, &old_registry, &old_config).await
            });
            let claimed = tokio::time::timeout(Duration::from_secs(10), entered)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                claimed.attempt_count,
                if exhausted { 4 } else { 1 },
                "{case}"
            );
            assert_eq!(claimed.lease_owner.as_deref(), Some("old-worker-a"));

            let recovery_at = NOW + 60_011;
            let recovery_clock = FixedClock::new(recovery_at);
            let recovery_runtime = TestRuntime::new(
                FixedClock::new(recovery_at),
                SequentialIdGenerator::new(runtime_ids() as u64),
            );
            assert!(
                reclaim_expired_jobs_with_runtime(&db, &recovery_runtime, recovery_at, 20,)
                    .await
                    .unwrap()
                    >= 1,
                "{case}"
            );

            if !exhausted {
                // B 接管后先提交自己的 retry，再恢复 A；A 不得覆盖 B 的错误证据。
                let b_registry = ActionRegistry {
                    rust_handler: Some(Arc::new(AlwaysRetryableHandler)),
                    ..Default::default()
                };
                let b_ids = SequentialIdGenerator::new(runtime_ids() as u64);
                let mut b_config = config(&app);
                b_config.worker_id = "new-worker-b".into();
                let b_report = scan_once(&db, &recovery_clock, &b_ids, &b_registry, &b_config)
                    .await
                    .unwrap();
                assert_eq!(b_report.retry, 1, "{case}");
            }

            let before_job = job_row(&db, job_id).await;
            let expected_status = if exhausted {
                JOB_DEAD_LETTER
            } else {
                JOB_RETRY
            };
            assert_eq!(before_job.job_status, expected_status, "{case}");
            assert_eq!(before_job.lease_owner, None, "{case}");
            let before_instance = instance_row(&db, instance_id).await;
            let before_attempts = attempt_rows(&db, job_id).await;
            let before_commands = smw_api::mo::smw_command::Entity::find()
                .filter(smw_api::mo::smw_command::Column::InstanceId.eq(instance_id))
                .order_by_asc(smw_api::mo::smw_command::Column::Id)
                .all(&db)
                .await
                .unwrap();
            let before_transitions = smw_api::mo::smw_transition::Entity::find()
                .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
                .order_by_asc(smw_api::mo::smw_transition::Column::Id)
                .all(&db)
                .await
                .unwrap();
            let before_audits = failure_audits(&db, instance_id).await;
            if exhausted {
                assert_eq!(
                    before_job.error_class.as_deref(),
                    Some("LEASE_EXPIRED"),
                    "{case}"
                );
                assert_eq!(before_instance.instance_status, 4, "{case}");
                assert_eq!(before_audits.len(), 1, "{case}");
            } else {
                assert_eq!(
                    before_job.error_class.as_deref(),
                    Some("RETRYABLE"),
                    "{case}"
                );
                assert_eq!(
                    before_job.error_detail.as_deref(),
                    Some("持续可重试失败"),
                    "{case}"
                );
                assert_eq!(before_attempts.len(), 1, "{case}");
                assert_eq!(before_attempts[0].attempt_no, 2, "{case}");
                assert_eq!(
                    before_attempts[0].worker_id.as_deref(),
                    Some("new-worker-b"),
                    "{case}"
                );
            }

            release.send(()).unwrap();
            let old_report = tokio::time::timeout(Duration::from_secs(10), old_scan)
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert_eq!(old_report.lease_lost, 1, "{case}");
            assert_eq!(old_report.dead_letter + old_report.retry, 0, "{case}");
            assert_eq!(handler.calls.load(Ordering::SeqCst), 1, "{case}");

            assert_eq!(
                job_row(&db, job_id).await,
                before_job,
                "{case}: 旧 A 不得覆盖 B/reclaim 状态"
            );
            assert_eq!(
                instance_row(&db, instance_id).await,
                before_instance,
                "{case}: 旧失败收敛不得改变实例"
            );
            assert_eq!(
                attempt_rows(&db, job_id).await,
                before_attempts,
                "{case}: 旧 attempt 必须回滚"
            );
            assert_eq!(
                smw_api::mo::smw_command::Entity::find()
                    .filter(smw_api::mo::smw_command::Column::InstanceId.eq(instance_id))
                    .order_by_asc(smw_api::mo::smw_command::Column::Id)
                    .all(&db)
                    .await
                    .unwrap(),
                before_commands,
                "{case}"
            );
            assert_eq!(
                smw_api::mo::smw_transition::Entity::find()
                    .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
                    .order_by_asc(smw_api::mo::smw_transition::Column::Id)
                    .all(&db)
                    .await
                    .unwrap(),
                before_transitions,
                "{case}"
            );
            assert_eq!(
                failure_audits(&db, instance_id).await,
                before_audits,
                "{case}"
            );
        }
    }
}

#[tokio::test]
async fn stale_result_event_snapshot_cannot_issue_command_or_overwrite_dead_letter() {
    let Some((db, app, instance_id, job_id, _runtime)) = setup(json!({
        "id":"stale_result", "name":"陈旧结果回灌", "kind":"rust", "handler_code":"ok",
        "result_event":"finish", "retry":{"max_attempts":3,"jitter":false}
    }))
    .await
    else {
        return;
    };
    let ids = SequentialIdGenerator::new(runtime_ids() as u64);
    let clock = FixedClock::new(NOW + 10);
    let registry = ActionRegistry {
        rust_handler: Some(Arc::new(CountingHandler::default())),
        ..Default::default()
    };
    let first = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(first.succeeded, 1);
    let pending = job_row(&db, job_id).await;
    assert_eq!(
        pending.job_status, JOB_SUCCEEDED,
        "finish 已在首次 scan 内同事务回灌成功"
    );

    // 构造仍为 status=8 的陈旧快照，模拟另一个在人工变更前已读取结果的回灌者。
    let mut stale = pending.clone();
    stale.job_status = JOB_RESULT_EVENT_PENDING;
    stale.update_ms = NOW + 10;
    stale.finished_ms = Some(NOW + 10);
    stale.next_attempt_ms = Some(NOW + 10);
    stale.response_json = Some(json!({"ok": true}));
    smw_api::mo::smw_job::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_job::Column::JobStatus,
            sea_orm::sea_query::Expr::value(JOB_DEAD_LETTER),
        )
        .col_expr(
            smw_api::mo::smw_job::Column::ErrorClass,
            sea_orm::sea_query::Expr::value(Some("MANUAL_DEAD")),
        )
        .filter(smw_api::mo::smw_job::Column::Id.eq(job_id))
        .exec(&db)
        .await
        .unwrap();
    let commands_before = action_result_commands(&db, instance_id).await.len();
    let transitions_before = smw_api::mo::smw_transition::Entity::find()
        .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
        .count(&db)
        .await
        .unwrap();

    let report = scan_once(&db, &clock, &ids, &registry, &config(&app))
        .await
        .unwrap();
    assert_eq!(report.claimed, 0);
    assert_eq!(
        report.result_fenced, 0,
        "数据库已不是 status=8，不会进入回灌扫描"
    );
    assert_eq!(
        job_row(&db, job_id).await.error_class.as_deref(),
        Some("MANUAL_DEAD")
    );
    assert_eq!(
        action_result_commands(&db, instance_id).await.len(),
        commands_before
    );
    assert_eq!(
        smw_api::mo::smw_transition::Entity::find()
            .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
            .count(&db)
            .await
            .unwrap(),
        transitions_before
    );

    // 直接调用内部回灌入口，验证即使调用方持有旧 status=8 快照也会被锁内令牌拒绝。
    let error = dispatch_result_event_for_test(&db, &clock, &ids, &stale)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("RESULT_EVENT_FENCED"), "{error}");
    assert_eq!(job_row(&db, job_id).await.job_status, JOB_DEAD_LETTER);
    assert_eq!(
        job_row(&db, job_id).await.error_class.as_deref(),
        Some("MANUAL_DEAD")
    );
    assert_eq!(
        action_result_commands(&db, instance_id).await.len(),
        commands_before
    );
    assert_eq!(
        smw_api::mo::smw_transition::Entity::find()
            .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
            .count(&db)
            .await
            .unwrap(),
        transitions_before
    );
}

#[tokio::test]
async fn local_http_statuses_follow_retry_policy_and_keep_idempotency_key() {
    for (status, expected_retry) in [(408_u16, true), (429, true), (500, true), (400, false)] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let mut buffer = [0_u8; 8192];
            let _ = stream.read(&mut buffer).await.unwrap();
            let reason = if status == 400 { "Bad Request" } else { "Test" };
            let body = format!(r#"{{"status":{status}}}"#);
            let response = format!(
                "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
            stream.shutdown().await.unwrap();
        });
        let url = format!("http://{addr}/status/{status}");
        let Some((db, app, _instance_id, job_id, _runtime)) = setup(json!({
            "id":"http_status", "name":"HTTP 状态", "kind":"http", "method":"POST", "path":url,
            "timeout_ms":2000, "retry":{"max_attempts":3,"initial_backoff_ms":1000,"jitter":false}
        }))
        .await
        else {
            return;
        };
        let registry = ActionRegistry::default();
        let ids = SequentialIdGenerator::new(runtime_ids() as u64);
        let clock = FixedClock::new(NOW + 10);
        let mut config = config(&app);
        config.retry_initial_backoff = std::time::Duration::from_millis(1_000);
        let report = scan_once(&db, &clock, &ids, &registry, &config)
            .await
            .unwrap();
        if expected_retry {
            assert_eq!(report.retry, 1, "HTTP {status} 应进入退避重试");
        } else {
            assert_eq!(report.dead_letter, 1, "HTTP {status} 应永久失败");
        }
        let job = smw_api::mo::smw_job::Entity::find_by_id(job_id)
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(job.response_status, Some(status as i32));
        assert_eq!(job.response_json, Some(json!({"status": status})));
        assert_eq!(job.idempotency_key.split(':').count(), 6);
        server.await.unwrap();
    }
}

#[tokio::test]
async fn local_http_oversize_response_is_permanent_and_not_buffered_as_json() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let body = "x".repeat(4096);
    let server_body = body.clone();
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut buffer = [0_u8; 8192];
        let _ = stream.read(&mut buffer).await.unwrap();
        let response = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{server_body}",
            server_body.len()
        );
        // 客户端可能在发现超限时提前断开，写入失败属于预期。
        let _ = stream.write_all(response.as_bytes()).await;
        let _ = stream.shutdown().await;
    });
    let url = format!("http://{addr}/oversize");
    let Some((db, app, _instance_id, job_id, _runtime)) = setup(json!({
        "id":"http_large", "name":"HTTP 超限", "kind":"http", "method":"POST", "path":url,
        "timeout_ms":2000, "retry":{"max_attempts":3,"jitter":false}
    }))
    .await
    else {
        return;
    };
    let registry = ActionRegistry::default();
    let ids = SequentialIdGenerator::new(runtime_ids() as u64);
    let clock = FixedClock::new(NOW + 10);
    let mut config = config(&app);
    config.http_policy.max_response_bytes = 1024;
    let report = scan_once(&db, &clock, &ids, &registry, &config)
        .await
        .unwrap();
    assert_eq!(report.dead_letter, 1);
    let job = smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(job.job_status, 5);
    assert_eq!(job.error_class.as_deref(), Some("RESPONSE_TOO_LARGE"));
    assert_eq!(job.response_status, Some(200));
    assert_eq!(job.response_json, None, "超限正文不得写入作业详情");
    server.await.unwrap();
}

#[tokio::test]
async fn rendered_payload_is_persisted_once_and_business_success_condition_is_enforced() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        for accepted in [false, true] {
            let (mut stream, _) = listener.accept().await.unwrap();
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let mut received = Vec::new();
            let mut buffer = [0_u8; 4096];
            let body_len = loop {
                let n = stream.read(&mut buffer).await.unwrap();
                assert!(n > 0, "客户端提前关闭请求");
                received.extend_from_slice(&buffer[..n]);
                let Some(header_end) = received.windows(4).position(|window| window == b"\r\n\r\n")
                else {
                    continue;
                };
                let headers = String::from_utf8_lossy(&received[..header_end]);
                let length = headers
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap_or(0);
                if received.len() >= header_end + 4 + length {
                    break length;
                }
            };
            let request = String::from_utf8_lossy(&received);
            assert_eq!(body_len, 36);
            assert!(
                request.contains("\"order\":\"o-42\""),
                "请求未渲染输入：{request}"
            );
            assert!(
                request.contains("\"biz\":\"business-42\""),
                "请求未渲染业务键：{request}"
            );
            let body = format!(r#"{{"accepted":{accepted}}}"#);
            let response = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
            stream.shutdown().await.unwrap();
        }
    });
    let url = format!("http://{addr}/conditional");
    let Some((db, app, _instance_id, job_id, _runtime)) = setup(json!({
        "id":"conditional_action", "name":"业务条件", "kind":"http", "method":"POST", "path":url,
        "payload_template": {"order":"${input.order_id}", "biz":"${business_key}"},
        "success_condition": {"op":"eq", "path":"response.accepted", "value":true},
        "timeout_ms":2000,
        "retry":{"max_attempts":3,"initial_backoff_ms":1000,"jitter":false}
    }))
    .await
    else {
        return;
    };

    let persisted = smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        persisted.request_json,
        Some(json!({
            "order": "o-42", "biz": "business-42"
        }))
    );
    let original_key = persisted.idempotency_key;

    let registry = ActionRegistry::default();
    let ids = SequentialIdGenerator::new(runtime_ids() as u64);
    let clock = FixedClock::new(NOW + 10);
    let mut config = config(&app);
    config.retry_initial_backoff = std::time::Duration::from_millis(1_000);
    let report = scan_once(&db, &clock, &ids, &registry, &config)
        .await
        .unwrap();
    assert_eq!(report.retry, 1, "HTTP 200 但业务条件不满足应退避");
    let failed = smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        failed.error_class.as_deref(),
        Some("SUCCESS_CONDITION_NOT_MET")
    );
    let response = failed.response_json.expect("失败作业应保留最近一次响应");
    assert_eq!(response["status"], 200);
    assert_eq!(response["body"], json!({"accepted": false}));
    assert_eq!(response["headers"]["content-type"], "application/json");

    assert_eq!(failed.next_attempt_ms, Some(NOW + 10 + 1_000));
    clock.advance(1_100);
    let report = scan_once(&db, &clock, &ids, &registry, &config)
        .await
        .unwrap();
    assert_eq!(
        report.succeeded, 1,
        "第二次业务条件满足后应成功，report={report:?}"
    );
    let succeeded = smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(succeeded.idempotency_key, original_key);
    assert_eq!(succeeded.request_json, persisted.request_json);
    server.await.unwrap();
}

#[tokio::test]
async fn retention_skips_running_instance_and_cleans_terminal_history_in_fk_order() {
    let Some((db, app, instance_id, job_id, _runtime)) = setup(json!({
        "id":"retain_action", "name":"保留清理", "kind":"rust", "handler_code":"retain",
        "retry":{"max_attempts":2,"jitter":false}
    }))
    .await
    else {
        return;
    };
    let handler = Arc::new(CountingHandler::default());
    let registry = ActionRegistry {
        rust_handler: Some(handler),
        ..Default::default()
    };
    let ids = SequentialIdGenerator::new(runtime_ids() as u64);
    let clock = FixedClock::new(NOW + 10);
    let config = config(&app);
    assert_eq!(
        scan_once(&db, &clock, &ids, &registry, &config)
            .await
            .unwrap()
            .succeeded,
        1
    );

    let policy = smw_runtime::retention::RetentionPolicy {
        app_code: Some(app.clone()),
        batch_size: 10,
        max_batches_per_run: 3,
        history_retention_ms: 1_000,
        audit_retention_ms: 1_000,
        job_retention_ms: 1_000,
        command_retention_ms: 1_000,
    };
    let now = NOW + 100_000;
    let running = smw_runtime::retention::cleanup_once(&db, now, &policy)
        .await
        .unwrap();
    assert_eq!(
        running,
        Default::default(),
        "运行中实例即使历史很旧也不能清理"
    );

    // 加入同属本实例、引用正向作业的补偿作业，覆盖同批 DELETE 的自引用顺序。
    let source = smw_api::mo::smw_job::Entity::find_by_id(job_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    let compensation_id = runtime_ids();
    let mut compensation: smw_api::mo::smw_job::ActiveModel = source.into();
    compensation.id = sea_orm::ActiveValue::Set(compensation_id);
    compensation.job_status = sea_orm::ActiveValue::Set(3);
    compensation.job_kind = sea_orm::ActiveValue::Set(4);
    compensation.compensation_for_job_id = sea_orm::ActiveValue::Set(Some(job_id));
    compensation.idempotency_key = sea_orm::ActiveValue::Set(format!("compensate:{job_id}"));
    compensation.attempt_count = sea_orm::ActiveValue::Set(0);
    sea_orm::EntityTrait::insert(compensation)
        .exec(&db)
        .await
        .unwrap();

    smw_api::mo::smw_instance::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_instance::Column::InstanceStatus,
            sea_orm::sea_query::Expr::value(3),
        )
        .col_expr(
            smw_api::mo::smw_instance::Column::EndedMs,
            sea_orm::sea_query::Expr::value(Some(NOW)),
        )
        .filter(smw_api::mo::smw_instance::Column::Id.eq(instance_id))
        .exec(&db)
        .await
        .unwrap();
    smw_api::mo::smw_job::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_job::Column::FinishedMs,
            sea_orm::sea_query::Expr::value(Some(NOW)),
        )
        .filter(smw_api::mo::smw_job::Column::Id.eq(job_id))
        .exec(&db)
        .await
        .unwrap();
    smw_api::mo::smw_transition::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_transition::Column::OccurredMs,
            sea_orm::sea_query::Expr::value(NOW),
        )
        .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
        .exec(&db)
        .await
        .unwrap();
    let commands = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::InstanceId.eq(instance_id))
        .all(&db)
        .await
        .unwrap();
    smw_api::mo::smw_command::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_command::Column::FinishedMs,
            sea_orm::sea_query::Expr::value(Some(NOW)),
        )
        .filter(smw_api::mo::smw_command::Column::InstanceId.eq(instance_id))
        .exec(&db)
        .await
        .unwrap();
    let audit_id = runtime_ids();
    smw_api::mo::smw_audit_log::ActiveModel {
        id: sea_orm::ActiveValue::Set(audit_id),
        app_code: sea_orm::ActiveValue::Set(app.clone()),
        instance_id: sea_orm::ActiveValue::Set(Some(instance_id)),
        definition_id: sea_orm::ActiveValue::Set(None),
        definition_version_id: sea_orm::ActiveValue::Set(None),
        task_id: sea_orm::ActiveValue::Set(None),
        job_id: sea_orm::ActiveValue::Set(Some(job_id)),
        command_record_id: sea_orm::ActiveValue::Set(commands.first().map(|row| row.id)),
        audit_category: sea_orm::ActiveValue::Set(2),
        audit_action: sea_orm::ActiveValue::Set("RETENTION_TEST".into()),
        actor_id: sea_orm::ActiveValue::Set(0),
        actor_subject: sea_orm::ActiveValue::Set(None),
        source: sea_orm::ActiveValue::Set("test".into()),
        reason: sea_orm::ActiveValue::Set(None),
        before_json: sea_orm::ActiveValue::Set(None),
        after_json: sea_orm::ActiveValue::Set(None),
        detail_json: sea_orm::ActiveValue::Set(None),
        trace_id: sea_orm::ActiveValue::Set(None),
        occurred_ms: sea_orm::ActiveValue::Set(NOW),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(NOW),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(NOW),
    }
    .insert(&db)
    .await
    .unwrap();

    let report = smw_runtime::retention::cleanup_once(&db, now, &policy)
        .await
        .unwrap();
    assert_eq!(report.jobs, 2, "正向作业与补偿作业都应在本批删除");
    assert_eq!(report.attempts, 1);
    assert!(report.transitions >= 1);
    assert!(report.commands >= 1);
    assert_eq!(report.audits, 1);
    assert_eq!(
        smw_api::mo::smw_job::Entity::find_by_id(job_id)
            .one(&db)
            .await
            .unwrap(),
        None
    );
    assert!(
        smw_api::mo::smw_transition::Entity::find()
            .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
            .all(&db)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        smw_api::mo::smw_command::Entity::find()
            .filter(smw_api::mo::smw_command::Column::InstanceId.eq(instance_id))
            .all(&db)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        smw_api::mo::smw_audit_log::Entity::find_by_id(audit_id)
            .one(&db)
            .await
            .unwrap(),
        None
    );
    assert!(
        smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
            .one(&db)
            .await
            .unwrap()
            .is_some()
    );
}

#[tokio::test]
async fn retention_honors_exact_cutoff_and_batch_cap() {
    let Some((db, app, instance_id, _job_id, _runtime)) = setup(json!({
        "id":"retention_boundary", "name":"保留边界", "kind":"rust", "handler_code":"retain"
    }))
    .await
    else {
        return;
    };
    let now = NOW + 100_000;
    let cutoff = now - 10_000;
    let policy = smw_runtime::retention::RetentionPolicy {
        app_code: Some(app.clone()),
        batch_size: 1,
        max_batches_per_run: 1,
        // 其它数据使用很长的保留期，确保本测试只观察审计清理。
        history_retention_ms: 1_000_000_000,
        audit_retention_ms: 10_000,
        job_retention_ms: 1_000_000_000,
        command_retention_ms: 1_000_000_000,
    };
    smw_api::mo::smw_instance::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_instance::Column::InstanceStatus,
            sea_orm::sea_query::Expr::value(3),
        )
        .col_expr(
            smw_api::mo::smw_instance::Column::EndedMs,
            sea_orm::sea_query::Expr::value(Some(cutoff + 1)),
        )
        .filter(smw_api::mo::smw_instance::Column::Id.eq(instance_id))
        .exec(&db)
        .await
        .unwrap();
    let boundary_audit = runtime_ids();
    insert_retention_audit(&db, boundary_audit, &app, instance_id, cutoff - 1).await;

    let report = smw_runtime::retention::cleanup_once(&db, now, &policy)
        .await
        .unwrap();
    assert_eq!(
        report.audits, 0,
        "实例结束时间晚于 cutoff 时，其旧审计也不能清理"
    );
    assert!(
        smw_api::mo::smw_audit_log::Entity::find_by_id(boundary_audit)
            .one(&db)
            .await
            .unwrap()
            .is_some()
    );

    smw_api::mo::smw_instance::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_instance::Column::EndedMs,
            sea_orm::sea_query::Expr::value(Some(cutoff)),
        )
        .filter(smw_api::mo::smw_instance::Column::Id.eq(instance_id))
        .exec(&db)
        .await
        .unwrap();
    smw_api::mo::smw_audit_log::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_audit_log::Column::OccurredMs,
            sea_orm::sea_query::Expr::value(cutoff),
        )
        .filter(smw_api::mo::smw_audit_log::Column::Id.eq(boundary_audit))
        .exec(&db)
        .await
        .unwrap();
    let fresh_audit = runtime_ids();
    insert_retention_audit(&db, fresh_audit, &app, instance_id, cutoff + 1).await;

    let report = smw_runtime::retention::cleanup_once(&db, now, &policy)
        .await
        .unwrap();
    assert_eq!(report.audits, 1, "occurred_ms == cutoff 属于可清理范围");
    assert!(
        smw_api::mo::smw_audit_log::Entity::find_by_id(boundary_audit)
            .one(&db)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        smw_api::mo::smw_audit_log::Entity::find_by_id(fresh_audit)
            .one(&db)
            .await
            .unwrap()
            .is_some()
    );

    let mut old_ids = Vec::new();
    for offset in 1..=3_i64 {
        let id = runtime_ids();
        insert_retention_audit(&db, id, &app, instance_id, cutoff - offset).await;
        old_ids.push(id);
    }
    for expected_remaining in (0..=2).rev() {
        let report = smw_runtime::retention::cleanup_once(&db, now, &policy)
            .await
            .unwrap();
        assert_eq!(report.audits, 1, "batch_size=1 且每轮最多 1 批，只能删一条");
        let remaining = smw_api::mo::smw_audit_log::Entity::find()
            .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(instance_id))
            .filter(smw_api::mo::smw_audit_log::Column::OccurredMs.lte(cutoff))
            .all(&db)
            .await
            .unwrap();
        assert_eq!(remaining.len(), expected_remaining);
    }
    assert!(
        smw_api::mo::smw_audit_log::Entity::find_by_id(fresh_audit)
            .one(&db)
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
            .one(&db)
            .await
            .unwrap()
            .is_some()
    );
    for id in old_ids {
        assert!(
            smw_api::mo::smw_audit_log::Entity::find_by_id(id)
                .one(&db)
                .await
                .unwrap()
                .is_none()
        );
    }
}

async fn insert_retention_audit(
    db: &sea_orm::DatabaseConnection,
    id: i64,
    app: &str,
    instance_id: i64,
    occurred_ms: i64,
) {
    smw_api::mo::smw_audit_log::ActiveModel {
        id: sea_orm::ActiveValue::Set(id),
        app_code: sea_orm::ActiveValue::Set(app.into()),
        instance_id: sea_orm::ActiveValue::Set(Some(instance_id)),
        definition_id: sea_orm::ActiveValue::Set(None),
        definition_version_id: sea_orm::ActiveValue::Set(None),
        task_id: sea_orm::ActiveValue::Set(None),
        job_id: sea_orm::ActiveValue::Set(None),
        command_record_id: sea_orm::ActiveValue::Set(None),
        audit_category: sea_orm::ActiveValue::Set(2),
        audit_action: sea_orm::ActiveValue::Set("RETENTION_BOUNDARY_TEST".into()),
        actor_id: sea_orm::ActiveValue::Set(0),
        actor_subject: sea_orm::ActiveValue::Set(None),
        source: sea_orm::ActiveValue::Set("test".into()),
        reason: sea_orm::ActiveValue::Set(None),
        before_json: sea_orm::ActiveValue::Set(None),
        after_json: sea_orm::ActiveValue::Set(None),
        detail_json: sea_orm::ActiveValue::Set(None),
        trace_id: sea_orm::ActiveValue::Set(None),
        occurred_ms: sea_orm::ActiveValue::Set(occurred_ms),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(occurred_ms),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(occurred_ms),
    }
    .insert(db)
    .await
    .unwrap();
}

#[derive(Default)]
struct CountingHandler {
    calls: AtomicU32,
    fail_first: u32,
    permanent: bool,
    permanent_fail_first: u32,
    fail_action_id: Option<String>,
    keys: Mutex<Vec<String>>,
}

#[async_trait]
impl RustActionHandler for CountingHandler {
    async fn execute(&self, request: &ActionRequest) -> Result<ActionExecution, ActionFailure> {
        let call = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        self.keys
            .lock()
            .unwrap()
            .push(request.idempotency_key.clone());
        if self.permanent
            || call <= self.permanent_fail_first
            || self.fail_action_id.as_deref() == request.job.action_id.as_deref()
        {
            return Err(ActionFailure::permanent("PERMANENT", "测试永久失败"));
        }
        if call <= self.fail_first {
            return Err(ActionFailure::retryable("RETRYABLE", "测试可重试失败"));
        }
        Ok(ActionExecution {
            response_json: json!({"ok": true}),
            response_status: None,
        })
    }
}

struct AlwaysRetryableHandler;

#[async_trait]
impl RustActionHandler for AlwaysRetryableHandler {
    async fn execute(&self, _request: &ActionRequest) -> Result<ActionExecution, ActionFailure> {
        Err(ActionFailure::retryable("RETRYABLE", "持续可重试失败"))
    }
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
    ID.fetch_add(10_000, Ordering::SeqCst)
}

#[allow(dead_code)]
fn _value(value: Value) -> Value {
    value
}
