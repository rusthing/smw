//! Task 24 / TR-24.1 的真实 PostgreSQL 端到端场景。
//!
//! 设置 `SMW_TEST_DATABASE_URL` 后运行；未设置时四个测试明确跳过。每个流程
//! 都使用唯一 app_code/process_key/command_id 和 ID 段，只保留自身数据，不清表。
//! 这些测试覆盖运行时 API、已发布定义、实例/转移/命令/outbox 的真实数据库
//! 持久化，不依赖浏览器或外部消息中间件。

use std::collections::BTreeSet;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use sea_orm::{
    ColumnTrait, Database, DatabaseConnection, EntityTrait, PaginatorTrait, QueryFilter,
    QueryOrder, TransactionTrait,
};
use serde_json::{Value, json};
use smw_core::engine::MachineSnapshot;
use smw_core::tasks::Vote;
use smw_runtime::action_worker::{
    ActionExecution, ActionFailure, ActionRegistry, ActionRequest, ActionWorkerConfig,
    EventPublisher, RustActionHandler, scan_once,
};
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::compensation::{self, CompensationAdminAction, create_for_instance};
use smw_runtime::http_security::HttpTargetPolicy;
use smw_runtime::runtime::{CommandOutcome, SendEventCommand, StartCommand, WorkflowRuntime};
use smw_runtime::store::{self, NewDefinitionVersion};
use smw_runtime::task_ops::{TaskCommand, TaskOperation};

const NOW: i64 = 1_765_100_000_000;

type Runtime = WorkflowRuntime<FixedClock, SequentialIdGenerator>;

fn database_url() -> Option<String> {
    std::env::var("SMW_TEST_DATABASE_URL")
        .ok()
        .filter(|url| !url.trim().is_empty())
}

async fn connect() -> Option<DatabaseConnection> {
    let url = database_url()?;
    Some(
        Database::connect(url)
            .await
            .expect("连接 SMW_TEST_DATABASE_URL 失败"),
    )
}

/// 重放结果会把传输层标记 `replayed` 覆盖为 true，比较首次与重放结果时要去掉它。
fn without_replayed(value: &Value) -> Value {
    let mut value = value.clone();
    if let Some(object) = value.as_object_mut() {
        object.remove("replayed");
    }
    value
}

fn unique(scenario: &str) -> String {
    static SEQ: AtomicU64 = AtomicU64::new(1);
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    format!(
        "{scenario}_{}_{}_{}",
        std::process::id(),
        millis,
        SEQ.fetch_add(1, Ordering::SeqCst)
    )
}

fn runtime_ids() -> i64 {
    // 并行用例共用进程内基数：只初始化一次再自增，避免并发首次调用算出不同基数撞主键。
    static BASE: std::sync::OnceLock<i64> = std::sync::OnceLock::new();
    static OFFSET: AtomicI64 = AtomicI64::new(0);
    let base = *BASE.get_or_init(|| {
        let millis = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        millis.saturating_mul(1_000_000)
    });
    base + OFFSET.fetch_add(1_000_000, Ordering::SeqCst)
}

fn id_u64(value: i64) -> u64 {
    value as u64
}

fn new_runtime(now: i64, ids: i64) -> Runtime {
    WorkflowRuntime::new(
        FixedClock::new(now),
        SequentialIdGenerator::new(id_u64(ids + 100)),
    )
}

struct Fixture {
    db: DatabaseConnection,
    app: String,
    process_key: String,
    unique: String,
    definition_id: i64,
    version_id: i64,
    instance_id: i64,
    start_command: StartCommand,
    started: CommandOutcome,
}

async fn fixture<F>(
    scenario: &str,
    publish_second_version: bool,
    build: F,
) -> Option<(Fixture, Runtime)>
where
    F: FnOnce(&str, &str) -> smw_core::model::ProcessDefinition,
{
    let db = connect().await?;
    let unique = unique(scenario);
    let app = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition = build(&app, &process_key);
    let validation = smw_core::validate(&definition);
    assert!(
        validation.valid,
        "{scenario} 定义必须有效: {:?}",
        validation.errors
    );

    let ids = runtime_ids();
    let definition_id = ids;
    let version_id = ids + 1;
    let runtime = new_runtime(NOW, ids);
    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &process_key,
            name: &definition.name,
            definition: &definition,
            version_no: 1,
            published: true,
            operator_id: 0,
            now_ms: NOW,
            id: version_id,
            definition_id,
        },
    )
    .await
    .unwrap();

    if publish_second_version {
        let mut second = definition.clone();
        second.name = format!("{}（v2，不应被 v1 启动绑定）", second.name);
        store::insert_version_only(
            &tx,
            NewDefinitionVersion {
                app_code: &app,
                process_key: &process_key,
                name: &second.name,
                definition: &second,
                version_no: 2,
                published: true,
                operator_id: 0,
                now_ms: NOW + 1,
                id: ids + 2,
                definition_id,
            },
        )
        .await
        .unwrap();
    }

    let start_command = StartCommand {
        app_code: app.clone(),
        process_key: process_key.clone(),
        definition_version: Some(1),
        command_id: format!("start-{unique}"),
        business_key: Some(format!("biz-{unique}")),
        input: json!({"order_id": format!("order-{unique}")}),
        variables: json!({}),
        depth: Some(0),
    };
    let started = runtime
        .start(&tx, start_command.clone(), &ActorContext::user(0))
        .await
        .unwrap();
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    tx.commit().await.unwrap();

    eprintln!(
        "E2E {scenario}: app={app}, process={process_key}, instance={instance_id}, definition_version_id={version_id}"
    );
    Some((
        Fixture {
            db,
            app,
            process_key,
            unique,
            definition_id,
            version_id,
            instance_id,
            start_command,
            started,
        },
        runtime,
    ))
}

async fn run_event(
    db: &DatabaseConnection,
    runtime: &Runtime,
    app: &str,
    instance_id: i64,
    command_id: String,
    event: &str,
    expected_revision: Option<u64>,
) -> Result<CommandOutcome, smw_runtime::error::WorkflowError> {
    let tx = db.begin().await.unwrap();
    let request = SendEventCommand {
        command_id,
        event: event.into(),
        event_payload: json!({}),
        command_payload: json!({}),
        expected_revision,
    };
    match runtime
        .send_event(&tx, app, instance_id, request, &ActorContext::user(0))
        .await
    {
        Ok(outcome) => {
            tx.commit().await.unwrap();
            Ok(outcome)
        }
        Err(error) => {
            tx.rollback().await.unwrap();
            Err(error)
        }
    }
}

fn task_command(unique: &str, operation: TaskOperation, seq: u32) -> TaskCommand {
    TaskCommand {
        command_id: format!("{}-{unique}-{seq}", operation.code().to_lowercase()),
        operation,
        targets: vec![],
        reason: None,
        vote: None,
        comment: None,
        form_data: json!({}),
        expected_revision: None,
        return_to: None,
    }
}

async fn run_task(
    db: &DatabaseConnection,
    runtime: &Runtime,
    app: &str,
    instance_id: i64,
    task_id: i64,
    command: TaskCommand,
    actor: &ActorContext,
) -> Result<CommandOutcome, smw_runtime::error::WorkflowError> {
    let tx = db.begin().await.unwrap();
    match runtime
        .execute_task(&tx, app, instance_id, task_id, command, actor, false)
        .await
    {
        Ok(outcome) => {
            tx.commit().await.unwrap();
            Ok(outcome)
        }
        Err(error) => {
            tx.rollback().await.unwrap();
            Err(error)
        }
    }
}

async fn instance(db: &DatabaseConnection, instance_id: i64) -> smw_api::mo::smw_instance::Model {
    smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
        .one(db)
        .await
        .unwrap()
        .unwrap()
}

async fn transitions(
    db: &DatabaseConnection,
    instance_id: i64,
) -> Vec<smw_api::mo::smw_transition::Model> {
    smw_api::mo::smw_transition::Entity::find()
        .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
        .order_by_asc(smw_api::mo::smw_transition::Column::Id)
        .all(db)
        .await
        .unwrap()
}

async fn jobs(db: &DatabaseConnection, instance_id: i64) -> Vec<smw_api::mo::smw_job::Model> {
    smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(instance_id))
        .order_by_asc(smw_api::mo::smw_job::Column::Id)
        .all(db)
        .await
        .unwrap()
}

async fn command_count(db: &DatabaseConnection, app: &str, command_id: &str) -> u64 {
    smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(app))
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(command_id))
        .count(db)
        .await
        .unwrap()
}

fn active_states(outcome: &CommandOutcome) -> BTreeSet<String> {
    outcome.result["active_states"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
async fn business_lifecycle_with_replay_binds_published_version() {
    let Some((fixture, runtime)) = fixture(
        "business",
        true,
        |app, key| {
            serde_json::from_value(json!({
                "schema_version": 1,
                "app_code": app,
                "process_key": key,
                "name": "E2E 业务生命周期",
                "states": [
                    {"id":"__start","name":"开始","kind":"initial"},
                    {"id":"draft","name":"草稿","kind":"simple","entry_actions":["business_outbox"]},
                    {"id":"done","name":"完成","kind":"final"}
                ],
                "transitions": [
                    {"id":"start","source":"__start","target":"draft","trigger":{"kind":"automatic"}},
                    {"id":"finish","source":"draft","target":"done","trigger":{"kind":"event","event":"finish"},
                     "variable_changes":[{"op":"set","path":"status","value":"done"}]}
                ],
                "actions": [{
                    "id":"business_outbox", "name":"业务事件 outbox 探针", "kind":"rust",
                    "handler_code":"not_executed_in_lifecycle_test"
                }]
            }))
            .unwrap()
        },
    )
    .await
    else {
        eprintln!("SMW_TEST_DATABASE_URL 未设置：跳过 business_lifecycle_with_replay");
        return;
    };

    let f = &fixture;
    assert_eq!(f.started.result["revision"], 2);
    assert!(active_states(&f.started).contains("draft"));
    assert!(!f.started.result["finished"].as_bool().unwrap());
    let outbox_before_replay = jobs(&f.db, f.instance_id).await;
    assert_eq!(outbox_before_replay.len(), 1);
    assert_eq!(outbox_before_replay[0].job_status, 1);
    let outbox_id = outbox_before_replay[0].id;

    // 发布 v2 后，显式绑定 v1 的运行实例仍必须读取 v1 定义。
    let published_root = smw_api::mo::smw_definition::Entity::find_by_id(f.definition_id)
        .one(&f.db)
        .await
        .unwrap()
        .unwrap();
    let expected_published = smw_api::mo::smw_definition_version::Entity::find()
        .filter(smw_api::mo::smw_definition_version::Column::DefinitionId.eq(f.definition_id))
        .filter(smw_api::mo::smw_definition_version::Column::VersionNo.eq(2))
        .one(&f.db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        published_root.current_published_version_id,
        Some(expected_published.id),
        "第二次发布应推进当前发布指针"
    );
    let running = instance(&f.db, f.instance_id).await;
    assert_eq!(running.definition_id, f.definition_id);
    assert_eq!(running.definition_version_id, f.version_id);
    assert_eq!(running.version_no, 1);
    assert_eq!(running.instance_status, 1);
    let (_version, bound_definition) =
        store::load_version_by_id(&f.db, running.definition_version_id)
            .await
            .unwrap();
    assert_eq!(bound_definition.process_key, f.process_key);
    assert_eq!(bound_definition.name, "E2E 业务生命周期");
    assert_ne!(
        bound_definition.name,
        "E2E 业务生命周期（v2，不应被 v1 启动绑定）"
    );

    let start_replay = runtime
        .start(&f.db, f.start_command.clone(), &ActorContext::user(0))
        .await
        .unwrap();
    assert!(start_replay.replayed);
    assert_eq!(
        without_replayed(&start_replay.result),
        without_replayed(&f.started.result)
    );
    assert_eq!(
        command_count(&f.db, &f.app, &f.start_command.command_id).await,
        1
    );

    let finish_command = format!("finish-{}", f.unique);
    let finished = run_event(
        &f.db,
        &runtime,
        &f.app,
        f.instance_id,
        finish_command.clone(),
        "finish",
        Some(running.revision as u64),
    )
    .await
    .unwrap();
    assert!(finished.result["finished"].as_bool().unwrap());
    assert!(active_states(&finished).contains("done"));

    let event_replay = run_event(
        &f.db,
        &runtime,
        &f.app,
        f.instance_id,
        finish_command.clone(),
        "finish",
        Some(running.revision as u64),
    )
    .await
    .unwrap();
    assert!(event_replay.replayed);
    assert_eq!(
        without_replayed(&event_replay.result),
        without_replayed(&finished.result)
    );
    assert_eq!(command_count(&f.db, &f.app, &finish_command).await, 1);

    let completed = instance(&f.db, f.instance_id).await;
    assert_eq!(completed.instance_status, 3);
    assert_eq!(completed.revision, 3);
    assert_eq!(completed.variables_json["status"], json!("done"));
    let history = transitions(&f.db, f.instance_id).await;
    assert_eq!(history.len(), 3, "__start__ + start + finish 各一条");
    assert_eq!(
        history
            .iter()
            .filter(|row| row.transition_id.as_deref() == Some("finish"))
            .count(),
        1
    );
    let commands = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&f.app))
        .all(&f.db)
        .await
        .unwrap();
    assert_eq!(commands.len(), 2, "重复 start/event 不能新增命令台账");
    assert!(commands.iter().all(|row| row.command_status == 1));
    let outbox = jobs(&f.db, f.instance_id).await;
    assert_eq!(
        outbox.len(),
        1,
        "重复 start/event 不得新增或重复执行 outbox 作业"
    );
    assert_eq!(outbox[0].id, outbox_id);
    assert_eq!(
        outbox[0].job_status, 1,
        "本场景只验证提交与幂等，不运行 worker"
    );
    assert_eq!(outbox[0].attempt_count, 0);
    let instances = smw_api::mo::smw_instance::Entity::find()
        .filter(smw_api::mo::smw_instance::Column::AppCode.eq(&f.app))
        .count(&f.db)
        .await
        .unwrap();
    assert_eq!(instances, 1);

    eprintln!(
        "E2E PASS business_lifecycle: app={}, instances=1, commands=2, transitions={}, outbox=1(same_id,pending,no_duplicate), bound_version=1",
        f.app,
        history.len()
    );
}

#[tokio::test]
async fn human_all_sign_permission_reverse_and_command_replay() {
    let Some((fixture, runtime)) = fixture(
        "all-sign",
        false,
        |app, key| {
            serde_json::from_value(json!({
                "schema_version": 1,
                "app_code": app,
                "process_key": key,
                "name": "E2E 两人 all 会签",
                "states": [
                    {"id":"__start","name":"开始","kind":"initial"},
                    {"id":"approval","name":"会签","kind":"simple"},
                    {"id":"done","name":"完成","kind":"final"}
                ],
                "transitions": [
                    {"id":"start","source":"__start","target":"approval","trigger":{"kind":"automatic"}},
                    {"id":"approve","source":"approval","target":"done","trigger":{"kind":"event","event":"approved"}},
                    {"id":"reject","source":"approval","target":"done","trigger":{"kind":"event","event":"rejected"}}
                ],
                "tasks": [{
                    "id":"approval_task", "state_id":"approval", "name":"双人 all 会签",
                    "mode":"all",
                    "claim_required": false,
                    "subjects":[
                        {"kind":"role","value":"auditor_e2e"},
                        {"kind":"user","value":"2"}
                    ],
                    "complete_event":"approved", "reject_event":"rejected",
                    "allow_reassign":false, "allow_delegate":false, "allow_add_sign":false
                }]
            }))
            .unwrap()
        },
    )
    .await
    else {
        eprintln!("SMW_TEST_DATABASE_URL 未设置：跳过 human_all_sign_permission_reverse");
        return;
    };

    let f = &fixture;
    // 使用本场景唯一用户 ID，避免依赖或修改其它测试的用户/角色数据。角色由
    // 已认证上下文显式注入；数据库只保存可信主体字符串，不伪造 ADM 角色行。
    let first_user = 7_310_000_000_u64 + (std::process::id() as u64 % 10_000);
    // 与发布定义中的 user:2 候选人一致；user:2 是第二真实用户主体。
    let second_user = 2_u64;
    let stranger = 7_330_000_000_u64 + (std::process::id() as u64 % 10_000);

    // 角色由可信认证上下文注入，任务主体表保存 role:auditor_e2e；app 隔离
    // 保证这个角色名不会命中其它场景的任务。
    let before_denied_instance = instance(&f.db, f.instance_id).await;
    let task = smw_api::mo::smw_task::Entity::find()
        .filter(smw_api::mo::smw_task::Column::InstanceId.eq(f.instance_id))
        .one(&f.db)
        .await
        .unwrap()
        .unwrap();
    let task_before = task.clone();

    let denied_command = task_command(&f.unique, TaskOperation::Complete, 90);
    let denied = run_task(
        &f.db,
        &runtime,
        &f.app,
        f.instance_id,
        task.id,
        denied_command,
        &ActorContext::user(stranger),
    )
    .await
    .unwrap_err();
    assert_eq!(denied.code(), "SMW_FORBIDDEN");
    let after_denied = instance(&f.db, f.instance_id).await;
    assert_eq!(after_denied.revision, before_denied_instance.revision);
    assert_eq!(after_denied.instance_status, 1);
    let task_after_denied = smw_api::mo::smw_task::Entity::find_by_id(task.id)
        .one(&f.db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(task_after_denied.task_status, 1);
    assert_eq!(task_after_denied.revision, task_before.revision);

    let role_actor = ActorContext {
        user_id: first_user,
        subjects: BTreeSet::from([format!("user:{first_user}"), "role:auditor_e2e".to_string()]),
    };
    let second_actor = ActorContext::user(second_user);

    let mut first_vote = task_command(&f.unique, TaskOperation::Complete, 1);
    first_vote.vote = Some(Vote::Approve);
    first_vote.comment = Some("第一位角色候选人同意".into());
    let first = run_task(
        &f.db,
        &runtime,
        &f.app,
        f.instance_id,
        task.id,
        first_vote.clone(),
        &role_actor,
    )
    .await
    .unwrap();
    assert_eq!(first.result["task"]["status"], 1, "all 第一票不能结束任务");
    assert!(first.result["flow"].is_null(), "部分会签票不应触发流程事件");

    let first_replay = run_task(
        &f.db,
        &runtime,
        &f.app,
        f.instance_id,
        task.id,
        first_vote.clone(),
        &role_actor,
    )
    .await
    .unwrap();
    assert!(first_replay.replayed);
    assert_eq!(
        without_replayed(&first_replay.result),
        without_replayed(&first.result)
    );

    let mut duplicate_vote = task_command(&f.unique, TaskOperation::Complete, 2);
    duplicate_vote.vote = Some(Vote::Approve);
    let duplicate_error = run_task(
        &f.db,
        &runtime,
        &f.app,
        f.instance_id,
        task.id,
        duplicate_vote,
        &role_actor,
    )
    .await
    .unwrap_err();
    assert_eq!(duplicate_error.code(), "SMW_TASK_ALREADY_RESPONDED");

    let responded_after_first = smw_api::mo::smw_task_subject::Entity::find()
        .filter(smw_api::mo::smw_task_subject::Column::TaskId.eq(task.id))
        .filter(smw_api::mo::smw_task_subject::Column::RespondedBy.eq(first_user as i64))
        .count(&f.db)
        .await
        .unwrap();
    assert_eq!(responded_after_first, 1);

    let mut final_vote = task_command(&f.unique, TaskOperation::Complete, 3);
    final_vote.vote = Some(Vote::Approve);
    final_vote.comment = Some("第二位用户同意，流程完成".into());
    let final_outcome = run_task(
        &f.db,
        &runtime,
        &f.app,
        f.instance_id,
        task.id,
        final_vote.clone(),
        &second_actor,
    )
    .await
    .unwrap();
    assert_eq!(final_outcome.result["task"]["status"], 3);
    assert!(final_outcome.result["flow"]["finished"].as_bool().unwrap());

    let final_replay = run_task(
        &f.db,
        &runtime,
        &f.app,
        f.instance_id,
        task.id,
        final_vote,
        &second_actor,
    )
    .await
    .unwrap();
    assert!(final_replay.replayed);
    assert_eq!(
        without_replayed(&final_replay.result),
        without_replayed(&final_outcome.result)
    );

    let completed = instance(&f.db, f.instance_id).await;
    assert_eq!(completed.instance_status, 3);
    let completed_task = smw_api::mo::smw_task::Entity::find_by_id(task.id)
        .one(&f.db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(completed_task.task_status, 3);
    assert_eq!(completed_task.handled_by, Some(second_user as i64));
    let history = transitions(&f.db, f.instance_id).await;
    assert_eq!(
        history
            .iter()
            .filter(|row| row.transition_id.as_deref() == Some("approve"))
            .count(),
        1,
        "两票只允许产生一次 approve 转移"
    );
    let audits = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::TaskId.eq(task.id))
        .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq("COMPLETE"))
        .all(&f.db)
        .await
        .unwrap();
    assert_eq!(audits.len(), 2, "重放和重复投票不能新增 COMPLETE 审计");
    let commands = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&f.app))
        .all(&f.db)
        .await
        .unwrap();
    assert_eq!(
        commands.len(),
        4,
        "start + 两张有效票 + 完成时派生的一条 :flow 命令；拒绝/重复命令回滚"
    );
    assert!(commands.iter().all(|row| row.command_status == 1));
    assert_eq!(
        commands
            .iter()
            .filter(|row| row.command_id.ends_with(":flow"))
            .count(),
        1
    );
    assert!(jobs(&f.db, f.instance_id).await.is_empty());

    eprintln!(
        "E2E PASS human_all_sign: app={}, mode=all(role+user), denied=1, valid_votes=2, complete_audits=2, approve_transitions=1, commands=4(incl_flow=1), replay=2",
        f.app
    );
}

#[tokio::test]
async fn parallel_history_persist_and_recover_from_database() {
    // 主场景：parallel + 两个 region 各一个活动叶子，完成第一支后丢弃 runtime，
    // 从数据库重载实例、绑定版本和 MachineSnapshot，再完成第二支并汇总。
    let Some((parallel, _)) = fixture(
        "parallel",
        false,
        |app, key| {
            serde_json::from_value(json!({
                "schema_version":1,"app_code":app,"process_key":key,"name":"E2E 设备并行恢复",
                "states":[
                    {"id":"__start","name":"开始","kind":"initial"},
                    {"id":"p","name":"设备并行","kind":"parallel"},
                    {"id":"r1","name":"区域1","kind":"region","parent_id":"p"},
                    {"id":"r1-start","name":"区域1开始","kind":"initial","parent_id":"r1"},
                    {"id":"a1","name":"采集1","kind":"simple","parent_id":"r1"},
                    {"id":"f1","name":"完成1","kind":"final","parent_id":"r1"},
                    {"id":"r2","name":"区域2","kind":"region","parent_id":"p"},
                    {"id":"r2-start","name":"区域2开始","kind":"initial","parent_id":"r2"},
                    {"id":"a2","name":"采集2","kind":"simple","parent_id":"r2"},
                    {"id":"f2","name":"完成2","kind":"final","parent_id":"r2"},
                    {"id":"after","name":"汇总完成","kind":"final"}
                ],
                "transitions":[
                    {"id":"to-p","source":"__start","target":"p","trigger":{"kind":"automatic"}},
                    {"id":"r1-start-a1","source":"r1-start","target":"a1","trigger":{"kind":"automatic"}},
                    {"id":"r2-start-a2","source":"r2-start","target":"a2","trigger":{"kind":"automatic"}},
                    {"id":"finish1","source":"a1","target":"f1","trigger":{"kind":"event","event":"f1"}},
                    {"id":"finish2","source":"a2","target":"f2","trigger":{"kind":"event","event":"f2"}},
                    {"id":"p-done","source":"p","target":"after","trigger":{"kind":"event","event":"done.p"}}
                ]
            }))
            .unwrap()
        },
    )
    .await
    else {
        eprintln!("SMW_TEST_DATABASE_URL 未设置：跳过 parallel_history_persist_and_recover");
        return;
    };

    let p = &parallel;
    assert!(active_states(&p.started).contains("a1"));
    assert!(active_states(&p.started).contains("a2"));
    let first = run_event(
        &p.db,
        &new_runtime(NOW, runtime_ids()),
        &p.app,
        p.instance_id,
        format!("f1-{}", p.unique),
        "f1",
        None,
    )
    .await
    .unwrap();
    assert!(active_states(&first).contains("a2"));
    assert!(!active_states(&first).contains("a1"));

    let persisted = instance(&p.db, p.instance_id).await;
    let snapshot: MachineSnapshot =
        serde_json::from_value(persisted.current_state_json.clone()).unwrap();
    assert!(snapshot.active.contains("a2"));
    assert!(snapshot.completed_regions.contains("r1"));
    let (_version, definition) = store::load_version_by_id(&p.db, persisted.definition_version_id)
        .await
        .unwrap();
    assert_eq!(definition.process_key, p.process_key);
    assert!(definition.state("a2").is_some());
    assert_eq!(persisted.definition_version_id, p.version_id);

    // 新 runtime、新 ID 段模拟进程重启；只使用 DB 中的快照和绑定版本继续。
    let recovered_runtime = new_runtime(NOW + 500, runtime_ids());
    let second_command = format!("f2-{}", p.unique);
    let second = run_event(
        &p.db,
        &recovered_runtime,
        &p.app,
        p.instance_id,
        second_command.clone(),
        "f2",
        Some(persisted.revision as u64),
    )
    .await
    .unwrap();
    assert!(second.result["finished"].as_bool().unwrap());
    assert!(active_states(&second).contains("after"));
    assert!(!active_states(&second).contains("a2"));
    let completed = instance(&p.db, p.instance_id).await;
    assert_eq!(completed.instance_status, 3);
    let completed_snapshot: MachineSnapshot =
        serde_json::from_value(completed.current_state_json.clone()).unwrap();
    assert!(!completed_snapshot.active.contains("a1"));
    assert!(!completed_snapshot.active.contains("a2"));
    assert!(completed_snapshot.active.contains("after"));
    // 离开 p 时引擎会清除 p/r1/r2 的 completed_regions；汇合事实由恰好一条
    // p-done 历史和最终 after 状态证明，而不是要求退出后的临时标记仍保留。

    let replay = run_event(
        &p.db,
        &recovered_runtime,
        &p.app,
        p.instance_id,
        second_command,
        "f2",
        Some(persisted.revision as u64),
    )
    .await
    .unwrap();
    assert!(replay.replayed);
    assert_eq!(
        without_replayed(&replay.result),
        without_replayed(&second.result)
    );
    let parallel_history_rows = transitions(&p.db, p.instance_id).await;
    for id in ["finish1", "finish2", "p-done"] {
        assert_eq!(
            parallel_history_rows
                .iter()
                .filter(|row| row.transition_id.as_deref() == Some(id))
                .count(),
            1,
            "{id} 只能执行一次"
        );
    }
    assert_eq!(
        instance(&p.db, p.instance_id).await.revision,
        completed.revision,
        "重放不能再次推进 revision"
    );
    eprintln!(
        "E2E PASS parallel_recovery: app={}, instance={}, active_after_first=a2, regions_completed=2+parallel, transitions={}, replay=1",
        p.app,
        p.instance_id,
        parallel_history_rows.len()
    );

    // 历史子场景：离开 compound 时持久化 shallow history，重启后恢复 b，再 finish。
    let Some((history, history_runtime)) = fixture(
        "history",
        false,
        |app, key| {
            serde_json::from_value(json!({
                "schema_version":1,"app_code":app,"process_key":key,"name":"E2E history 恢复",
                "states":[
                    {"id":"__start","name":"开始","kind":"initial"},
                    {"id":"group","name":"设备组","kind":"compound"},
                    {"id":"g-start","name":"组开始","kind":"initial","parent_id":"group"},
                    {"id":"a","name":"状态A","kind":"simple","parent_id":"group"},
                    {"id":"b","name":"状态B","kind":"simple","parent_id":"group"},
                    {"id":"h","name":"历史","kind":"history","parent_id":"group",
                     "history_kind":"shallow","default_history_target":"a"},
                    {"id":"outside","name":"组外","kind":"simple"},
                    {"id":"done","name":"完成","kind":"final"}
                ],
                "transitions":[
                    {"id":"to-group","source":"__start","target":"group","trigger":{"kind":"automatic"}},
                    {"id":"g-start-a","source":"g-start","target":"a","trigger":{"kind":"automatic"}},
                    {"id":"choose-b","source":"a","target":"b","trigger":{"kind":"event","event":"choose"}},
                    {"id":"leave","source":"b","target":"outside","trigger":{"kind":"event","event":"leave"}},
                    {"id":"restore","source":"outside","target":"h","trigger":{"kind":"event","event":"restore"}},
                    {"id":"finish","source":"b","target":"done","trigger":{"kind":"event","event":"finish"}}
                ]
            }))
            .unwrap()
        },
    )
    .await
    else {
        return;
    };
    let h = &history;
    run_event(
        &h.db,
        &history_runtime,
        &h.app,
        h.instance_id,
        format!("choose-{}", h.unique),
        "choose",
        None,
    )
    .await
    .unwrap();
    run_event(
        &h.db,
        &history_runtime,
        &h.app,
        h.instance_id,
        format!("leave-{}", h.unique),
        "leave",
        None,
    )
    .await
    .unwrap();
    let left = instance(&h.db, h.instance_id).await;
    let left_snapshot: MachineSnapshot =
        serde_json::from_value(left.current_state_json.clone()).unwrap();
    assert!(
        left_snapshot.history.contains_key("h"),
        "离开组时必须保存 history"
    );
    assert!(!left_snapshot.active.contains("b"));

    let history_runtime = new_runtime(NOW + 700, runtime_ids());
    let restored = run_event(
        &h.db,
        &history_runtime,
        &h.app,
        h.instance_id,
        format!("restore-{}", h.unique),
        "restore",
        Some(left.revision as u64),
    )
    .await
    .unwrap();
    assert!(
        active_states(&restored).contains("b"),
        "shallow history 应恢复离开前的 b"
    );
    assert!(!active_states(&restored).contains("a"));
    let finished = run_event(
        &h.db,
        &history_runtime,
        &h.app,
        h.instance_id,
        format!("history-finish-{}", h.unique),
        "finish",
        None,
    )
    .await
    .unwrap();
    assert!(finished.result["finished"].as_bool().unwrap());
    assert_eq!(instance(&h.db, h.instance_id).await.instance_status, 3);
    let history_rows = transitions(&h.db, h.instance_id).await;
    assert_eq!(
        history_rows
            .iter()
            .filter(|row| row.transition_id.as_deref() == Some("restore"))
            .count(),
        1
    );
    eprintln!(
        "E2E PASS history_recovery: app={}, history_kind=shallow, restored=b, finished=true, transitions={}; deep_history_not_in_this_e2e",
        h.app,
        history_rows.len()
    );
}

#[derive(Debug, Clone)]
struct ProbeCall {
    action_id: String,
    idempotency_key: String,
    job_kind: i16,
}

#[derive(Default)]
struct RustProbe {
    calls: Mutex<Vec<ProbeCall>>,
}

#[async_trait]
impl RustActionHandler for RustProbe {
    async fn execute(&self, request: &ActionRequest) -> Result<ActionExecution, ActionFailure> {
        self.calls.lock().unwrap().push(ProbeCall {
            action_id: request.job.action_id.clone().unwrap_or_default(),
            idempotency_key: request.idempotency_key.clone(),
            job_kind: request.job.job_kind,
        });
        Ok(ActionExecution {
            response_json: json!({"accepted": true, "action_id": request.job.action_id}),
            response_status: None,
        })
    }
}

impl RustProbe {
    fn calls(&self, action_id: &str) -> Vec<ProbeCall> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|call| call.action_id == action_id)
            .cloned()
            .collect()
    }
}

#[derive(Debug, Clone)]
struct EventProbeCall {
    subject: String,
    idempotency_key: String,
    payload: Value,
}

#[derive(Default)]
struct EventProbe {
    calls: Mutex<Vec<EventProbeCall>>,
}

#[async_trait]
impl EventPublisher for EventProbe {
    async fn publish(
        &self,
        subject: &str,
        payload: &Value,
        idempotency_key: &str,
    ) -> anyhow::Result<()> {
        self.calls.lock().unwrap().push(EventProbeCall {
            subject: subject.to_string(),
            idempotency_key: idempotency_key.to_string(),
            payload: payload.clone(),
        });
        Ok(())
    }
}

impl EventProbe {
    fn calls(&self) -> Vec<EventProbeCall> {
        self.calls.lock().unwrap().clone()
    }
}

fn worker_config(app: &str) -> ActionWorkerConfig {
    ActionWorkerConfig {
        worker_id: format!("e2e-worker-{}", std::process::id()),
        batch_size: 20,
        retry_initial_backoff: Duration::from_millis(250),
        retry_max_backoff: Duration::from_millis(2_000),
        http_policy: HttpTargetPolicy {
            allow_private_network: true,
            ..Default::default()
        },
        app_code: Some(app.into()),
        ..Default::default()
    }
}

async fn read_http_request(stream: &mut tokio::net::TcpStream) -> (String, String, String) {
    use tokio::io::AsyncReadExt;

    let mut received = Vec::new();
    let mut buffer = [0_u8; 4096];
    let header_end = loop {
        if let Some(position) = received.windows(4).position(|window| window == b"\r\n\r\n") {
            break position;
        }
        let n = stream.read(&mut buffer).await.unwrap();
        assert!(n > 0, "HTTP 客户端提前关闭请求");
        received.extend_from_slice(&buffer[..n]);
    };
    let headers = String::from_utf8_lossy(&received[..header_end]).to_string();
    let content_length = headers
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().unwrap())
        })
        .unwrap_or(0);
    while received.len() < header_end + 4 + content_length {
        let n = stream.read(&mut buffer).await.unwrap();
        assert!(n > 0, "HTTP 请求正文不完整");
        received.extend_from_slice(&buffer[..n]);
    }
    let header_value = |name: &str| {
        headers
            .lines()
            .find_map(|line| {
                let (key, value) = line.split_once(':')?;
                key.eq_ignore_ascii_case(name)
                    .then(|| value.trim().to_string())
            })
            .unwrap_or_default()
    };
    (
        header_value("idempotency-key"),
        header_value("x-smw-instance-id"),
        header_value("x-smw-job-id"),
    )
}

#[tokio::test]
async fn http_event_retry_and_compensation_recovery() {
    // 本地 HTTP：第一次 503，第二次 200；两次必须使用同一个幂等键。
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let http_server = tokio::spawn(async move {
        let mut seen = Vec::new();
        for attempt in 1..=2 {
            let (mut stream, _) = listener.accept().await.unwrap();
            seen.push(read_http_request(&mut stream).await);
            use tokio::io::AsyncWriteExt;
            let (status, reason, body) = if attempt == 1 {
                ("503", "Service Unavailable", r#"{"ok":false}"#)
            } else {
                ("200", "OK", r#"{"accepted":true}"#)
            };
            let response = format!(
                "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
            stream.shutdown().await.unwrap();
        }
        seen
    });
    let url = format!("http://{addr}/e2e/order");

    let Some((fixture, _)) = fixture(
        "action-recovery",
        false,
        move |app, key| {
            let event_subject = format!("e2e.{app}.accepted");
            serde_json::from_value(json!({
                "schema_version":1,"app_code":app,"process_key":key,"name":"E2E HTTP 重试、事件与补偿",
                "states":[
                    {"id":"__start","name":"开始","kind":"initial"},
                    {"id":"waiting","name":"执行中","kind":"simple",
                     "entry_actions":["http_order","rust_a2","rust_unmapped","event_published"]},
                    {"id":"done","name":"完成","kind":"final"}
                ],
                "transitions":[
                    {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
                    {"id":"http_done","source":"waiting","target":"done","trigger":{"kind":"event","event":"http_done"}}
                ],
                "actions":[
                    {"id":"http_order","name":"HTTP下单","kind":"http","method":"POST","path":url,
                     "timeout_ms":2000,"result_event":"http_done",
                     "retry":{"max_attempts":3,"initial_backoff_ms":250,"max_backoff_ms":2000,"jitter":false}},
                    {"id":"rust_a2","name":"第二笔已完成资源","kind":"rust","handler_code":"e2e_probe",
                     "retry":{"max_attempts":3,"jitter":false}},
                    {"id":"rust_unmapped","name":"无补偿映射动作","kind":"rust","handler_code":"e2e_probe",
                     "retry":{"max_attempts":3,"jitter":false}},
                    {"id":"event_published","name":"持久化业务事件","kind":"event","event_subject":event_subject,
                     "payload_template":{"order_id":"${input.order_id}"}},
                    {"id":"c1","name":"补偿HTTP订单","kind":"rust","handler_code":"e2e_probe",
                     "retry":{"max_attempts":3,"initial_backoff_ms":100,"jitter":false}},
                    {"id":"c2","name":"补偿第二资源","kind":"rust","handler_code":"e2e_probe",
                     "retry":{"max_attempts":3,"initial_backoff_ms":100,"jitter":false}}
                ],
                "compensations":[
                    {"id":"k1","action_id":"http_order","compensation_action_id":"c1"},
                    {"id":"k2","action_id":"rust_a2","compensation_action_id":"c2"}
                ]
            }))
            .unwrap()
        },
    )
    .await
    else {
        eprintln!("SMW_TEST_DATABASE_URL 未设置：跳过 http_event_compensation_recovery");
        http_server.abort();
        return;
    };

    let f = &fixture;
    let start_command = command_count(&f.db, &f.app, &f.start_command.command_id).await;
    assert_eq!(start_command, 1);
    let initial_jobs = jobs(&f.db, f.instance_id).await;
    assert_eq!(
        initial_jobs.len(),
        4,
        "HTTP、两个 Rust 与一个事件 entry action 必须与启动事务同时 outbox"
    );
    let start_record = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&f.app))
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(&f.start_command.command_id))
        .one(&f.db)
        .await
        .unwrap()
        .unwrap();
    assert!(initial_jobs.iter().all(|job| {
        job.job_status == 1
            && job.command_record_id == Some(start_record.id)
            && job.transition_record_id.is_some()
    }));
    let http_job_before = initial_jobs
        .iter()
        .find(|job| job.action_id.as_deref() == Some("http_order"))
        .unwrap()
        .clone();
    eprintln!(
        "E2E outbox_committed_before_execution: app={}, jobs=4, start_command_id={}, http_job={}",
        f.app, start_record.id, http_job_before.id
    );

    let config = worker_config(&f.app);
    let probe = Arc::new(RustProbe::default());
    let event_probe = Arc::new(EventProbe::default());
    let registry = ActionRegistry {
        rust_handler: Some(probe.clone()),
        event_publisher: Some(event_probe.clone()),
        ..ActionRegistry::with_http_policy(&config.http_policy)
    };
    let clock = FixedClock::new(NOW + 10);
    let ids = SequentialIdGenerator::new(id_u64(runtime_ids()));

    let first = scan_once(&f.db, &clock, &ids, &registry, &config)
        .await
        .unwrap();
    assert_eq!(first.claimed, 4);
    assert_eq!(first.retry, 1);
    assert_eq!(first.succeeded, 3);
    let events_after_first = event_probe.calls();
    assert_eq!(events_after_first.len(), 1, "事件 outbox 应实际发布一次");
    let event_job = initial_jobs
        .iter()
        .find(|job| job.action_id.as_deref() == Some("event_published"))
        .unwrap();
    assert_eq!(
        events_after_first[0].subject,
        format!("e2e.{}.accepted", f.app)
    );
    assert_eq!(
        events_after_first[0].idempotency_key,
        event_job.idempotency_key
    );
    assert_eq!(
        events_after_first[0].payload["order_id"],
        json!(format!("order-{}", f.unique))
    );
    let failed_http = smw_api::mo::smw_job::Entity::find_by_id(http_job_before.id)
        .one(&f.db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(failed_http.job_status, 4);
    assert_eq!(failed_http.attempt_count, 1);
    assert_eq!(failed_http.next_attempt_ms, Some(NOW + 10 + 250));
    let http_key = failed_http.idempotency_key.clone();

    let early = scan_once(&f.db, &clock, &ids, &registry, &config)
        .await
        .unwrap();
    assert_eq!(early.claimed, 0, "未到退避时间不能提前重试");
    assert_eq!(probe.calls("rust_a2").len(), 1);

    clock.advance(300);
    let second = scan_once(&f.db, &clock, &ids, &registry, &config)
        .await
        .unwrap();
    assert_eq!(
        second.succeeded, 1,
        "退避后 HTTP 应成功并回灌结果事件: {second:?}"
    );
    let succeeded_http = smw_api::mo::smw_job::Entity::find_by_id(http_job_before.id)
        .one(&f.db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(succeeded_http.job_status, 3);
    assert_eq!(succeeded_http.attempt_count, 2);
    assert_eq!(succeeded_http.idempotency_key, http_key);

    let http_attempts = smw_api::mo::smw_job_attempt::Entity::find()
        .filter(smw_api::mo::smw_job_attempt::Column::JobId.eq(http_job_before.id))
        .order_by_asc(smw_api::mo::smw_job_attempt::Column::AttemptNo)
        .all(&f.db)
        .await
        .unwrap();
    assert_eq!(http_attempts.len(), 2);
    assert_eq!(http_attempts[0].attempt_no, 1);
    assert_eq!(http_attempts[0].attempt_status, 2);
    assert_eq!(http_attempts[1].attempt_no, 2);
    assert_eq!(http_attempts[1].attempt_status, 1);

    let http_command_id = format!("job:{}:result", http_job_before.id);
    let result_command = store::find_command(&f.db, &f.app, &http_command_id)
        .await
        .unwrap()
        .expect("成功动作的 result_event 必须形成命令台账");
    assert_eq!(result_command.source, "action_result");
    assert_eq!(result_command.command_status, 1);
    let completed = instance(&f.db, f.instance_id).await;
    assert_eq!(completed.instance_status, 3, "http_done 应完成实例");
    assert_eq!(
        transitions(&f.db, f.instance_id)
            .await
            .iter()
            .filter(|row| row.transition_id.as_deref() == Some("http_done"))
            .count(),
        1
    );
    let seen_http = http_server.await.unwrap();
    assert_eq!(seen_http.len(), 2);
    assert_eq!(seen_http[0].0, http_key);
    assert_eq!(seen_http[1].0, http_key, "HTTP 重试不能更换幂等键");
    assert!(seen_http.iter().all(|(_, instance, job)| {
        instance == &f.instance_id.to_string() && job == &http_job_before.id.to_string()
    }));

    // 手工触发补偿计划。实际完成顺序为 rust_a2/rust_unmapped 在前、HTTP 在
    // 重试成功后最后，因此两个已映射动作的 LIFO 是 c1(HTTP) -> c2(rust_a2)。
    let compensation_now = NOW + 2_000;
    let admin_runtime = new_runtime(compensation_now, runtime_ids());
    let tx = f.db.begin().await.unwrap();
    let planned = create_for_instance(
        &tx,
        f.instance_id,
        || admin_runtime.next_id_for_admin(),
        compensation_now,
    )
    .await
    .unwrap();
    assert_eq!(planned.len(), 2, "两个有映射的成功正向动作生成补偿作业");
    tx.commit().await.unwrap();
    let tx = f.db.begin().await.unwrap();
    let duplicate_plan = create_for_instance(
        &tx,
        f.instance_id,
        || admin_runtime.next_id_for_admin(),
        compensation_now + 1,
    )
    .await
    .unwrap();
    assert!(duplicate_plan.is_empty(), "重复触发不能新增补偿作业");
    tx.commit().await.unwrap();

    let compensation_jobs = jobs(&f.db, f.instance_id)
        .await
        .into_iter()
        .filter(|job| job.job_kind == 4)
        .collect::<Vec<_>>();
    assert_eq!(compensation_jobs.len(), 2);
    let c1 = compensation_jobs
        .iter()
        .find(|job| job.action_id.as_deref() == Some("c1"))
        .unwrap()
        .clone();
    let c2 = compensation_jobs
        .iter()
        .find(|job| job.action_id.as_deref() == Some("c2"))
        .unwrap()
        .clone();
    assert_eq!(c1.compensation_for_job_id, Some(http_job_before.id));
    assert_eq!(
        c2.compensation_for_job_id,
        jobs(&f.db, f.instance_id)
            .await
            .into_iter()
            .find(|job| job.action_id.as_deref() == Some("rust_a2"))
            .map(|job| job.id)
    );

    // 对后执行的 c2 做一次真实人工暂停/确认，验证原因、操作人和类别 7 审计。
    compensation::admin_compensation(
        &f.db,
        &f.app,
        c2.id,
        CompensationAdminAction::Pause,
        "E2E：等待上游确认后再补偿",
        9_100_001,
        admin_runtime.next_id_for_admin().unwrap(),
        compensation_now + 2,
    )
    .await
    .unwrap();

    clock.set(compensation_now + 10);
    let c1_scan = scan_once(&f.db, &clock, &ids, &registry, &config)
        .await
        .unwrap();
    assert_eq!(c1_scan.succeeded, 1, "c1 应先于 c2 执行: {c1_scan:?}");
    assert_eq!(probe.calls("c1").len(), 1);
    assert!(probe.calls("c2").is_empty(), "c2 尚未确认且未到期");

    compensation::admin_compensation(
        &f.db,
        &f.app,
        c2.id,
        CompensationAdminAction::Confirm,
        "E2E：上游已确认，可以补偿",
        9_100_002,
        admin_runtime.next_id_for_admin().unwrap(),
        compensation_now + 20,
    )
    .await
    .unwrap();
    clock.set(compensation_now + 30);
    let c2_scan = scan_once(&f.db, &clock, &ids, &registry, &config)
        .await
        .unwrap();
    assert_eq!(c2_scan.succeeded, 1);
    assert_eq!(probe.calls("c1").len(), 1);
    assert_eq!(probe.calls("c2").len(), 1);

    let compensation_order = probe
        .calls
        .lock()
        .unwrap()
        .iter()
        .filter(|call| call.job_kind == 4)
        .map(|call| call.action_id.clone())
        .collect::<Vec<_>>();
    assert_eq!(compensation_order, vec!["c1", "c2"], "补偿必须按 LIFO");
    for (action, source) in [("c1", &c1), ("c2", &c2)] {
        let calls = probe.calls(action);
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].idempotency_key, source.idempotency_key);
        let model = smw_api::mo::smw_job::Entity::find_by_id(source.id)
            .one(&f.db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(model.job_status, 3);
        assert_eq!(model.attempt_count, 1);
        assert_eq!(
            model.compensation_for_job_id,
            source.compensation_for_job_id
        );
    }

    clock.advance(100_000);
    let repeated_worker = scan_once(&f.db, &clock, &ids, &registry, &config)
        .await
        .unwrap();
    assert_eq!(repeated_worker.claimed, 0);
    assert_eq!(probe.calls("c1").len(), 1);
    assert_eq!(probe.calls("c2").len(), 1);
    let tx = f.db.begin().await.unwrap();
    assert!(
        create_for_instance(
            &tx,
            f.instance_id,
            || admin_runtime.next_id_for_admin(),
            compensation_now + 100_000,
        )
        .await
        .unwrap()
        .is_empty()
    );
    tx.commit().await.unwrap();

    let compensation_audits = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::JobId.eq(c2.id))
        .filter(smw_api::mo::smw_audit_log::Column::AuditCategory.eq(7))
        .order_by_asc(smw_api::mo::smw_audit_log::Column::OccurredMs)
        .all(&f.db)
        .await
        .unwrap();
    assert_eq!(compensation_audits.len(), 2);
    assert_eq!(compensation_audits[0].audit_action, "PAUSE_COMPENSATION");
    assert_eq!(compensation_audits[1].audit_action, "CONFIRM_COMPENSATION");
    assert!(compensation_audits.iter().all(|row| row.reason.is_some()));

    let skipped_audits = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(f.instance_id))
        .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq("COMPENSATION_SKIPPED"))
        .all(&f.db)
        .await
        .unwrap();
    assert_eq!(
        skipped_audits.len(),
        2,
        "Rust 与事件两个无映射动作都必须留下跳过审计"
    );

    let all_jobs = jobs(&f.db, f.instance_id).await;
    let forward_attempts = smw_api::mo::smw_job_attempt::Entity::find()
        .filter(
            smw_api::mo::smw_job_attempt::Column::JobId.is_in(
                all_jobs
                    .iter()
                    .filter(|job| job.job_kind != 4)
                    .map(|job| job.id)
                    .collect::<Vec<_>>(),
            ),
        )
        .count(&f.db)
        .await
        .unwrap();
    assert_eq!(
        forward_attempts, 5,
        "HTTP 两次 + rust_a2/unmapped/event 各一次"
    );
    assert_eq!(event_probe.calls().len(), 1, "成功事件作业不能重复发布");

    eprintln!(
        "E2E PASS http_event_compensation: app={}, outbox_initial=4, http_attempts=2, same_key=true, backoff_ms=250, result_command=1, event_published=1, instance=completed, compensation_lifo=c1->c2, compensation_jobs=2, compensation_audits=2, skip_audits=2, duplicate_executions=0",
        f.app
    );
}
