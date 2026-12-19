//! 人工任务真实 PostgreSQL 闭环测试。设置 SMW_TEST_DATABASE_URL 后运行。

use sea_orm::{
    ColumnTrait, ConnectionTrait, Database, EntityTrait, QueryFilter, QueryOrder, QueryTrait,
    TransactionTrait,
};
use serde_json::{Value, json};
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::runtime::{SendEventCommand, StartCommand, WorkflowRuntime};
use smw_runtime::store::{self, NewDefinitionVersion};
use smw_runtime::task_ops::{TaskCommand, TaskOperation};
use smw_runtime::task_query::{TodoFilter, task_detail, todo_page};

fn database_url() -> Option<String> {
    std::env::var("SMW_TEST_DATABASE_URL")
        .ok()
        .filter(|url| !url.is_empty())
}

/// 委托规则按请求时刻判定；这些用例不写规则，固化一个时刻即可。
fn now_ms() -> i64 {
    1_767_000_000_000
}

fn unique(prefix: &str) -> String {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    format!("{prefix}_{}_{seq}", std::process::id())
}

fn task_definition(
    app_code: &str,
    process_key: &str,
    mode: &str,
    subjects: Value,
) -> smw_core::model::ProcessDefinition {
    serde_json::from_value(json!({
        "schema_version": 1,
        "app_code": app_code,
        "process_key": process_key,
        "name": "人工任务测试",
        "states": [
            {"id":"__start","name":"开始","kind":"initial"},
            {"id":"approval","name":"审批","kind":"simple"},
            {"id":"done","name":"完成","kind":"final"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"approval","trigger":{"kind":"automatic"}},
            {"id":"approve","source":"approval","target":"done","trigger":{"kind":"event","event":"approved"}},
            {"id":"reject","source":"approval","target":"done","trigger":{"kind":"event","event":"rejected"}}
        ],
        "tasks": [{
            "id":"approval_task", "state_id":"approval", "name":"审批",
            "mode": mode, "subjects": subjects,
            "complete_event":"approved", "reject_event":"rejected",
            "allow_reassign": true, "allow_delegate": true, "allow_add_sign": true,
            "due_ms": 100000
        }]
    })).unwrap()
}

async fn setup(
    definition: smw_core::model::ProcessDefinition,
    app_code: &str,
    process_key: &str,
    unique: &str,
) -> (
    sea_orm::DatabaseConnection,
    i64,
    i64,
    WorkflowRuntime<FixedClock, SequentialIdGenerator>,
) {
    let db = Database::connect(database_url().unwrap()).await.unwrap();
    let ids = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code,
            process_key,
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
                app_code: app_code.into(),
                process_key: process_key.into(),
                definition_version: Some(1),
                command_id: format!("start-{unique}"),
                business_key: Some(format!("biz-{unique}")),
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
        .parse()
        .unwrap();
    tx.commit().await.unwrap();
    let task = smw_api::mo::smw_task::Entity::find()
        .filter(smw_api::mo::smw_task::Column::InstanceId.eq(instance_id))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    (db, instance_id, task.id, runtime)
}

fn command(unique: &str, operation: TaskOperation, seq: u32) -> TaskCommand {
    TaskCommand {
        command_id: format!("{}-{}-{seq}", operation.code().to_lowercase(), unique),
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

async fn execute(
    db: &sea_orm::DatabaseConnection,
    runtime: &WorkflowRuntime<FixedClock, SequentialIdGenerator>,
    app_code: &str,
    instance_id: i64,
    task_id: i64,
    command: TaskCommand,
    actor: &ActorContext,
    admin: bool,
) -> Result<smw_runtime::runtime::CommandOutcome, smw_runtime::error::WorkflowError> {
    let tx = db.begin().await.unwrap();
    let result = runtime
        .execute_task(&tx, app_code, instance_id, task_id, command, actor, admin)
        .await;
    match result {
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

const NOW: i64 = 1_760_001_000_000;

#[tokio::test]
async fn claim_complete_replay_and_forbidden_user() {
    let Some(_) = database_url() else {
        return;
    };
    let unique = unique("single");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition = task_definition(
        &app_code,
        &process_key,
        "single",
        json!([{"kind":"user","value":"1"}]),
    );
    let (db, instance_id, task_id, runtime) =
        setup(definition, &app_code, &process_key, &unique).await;
    let owner = ActorContext::user(1);
    let stranger = ActorContext::user(2);

    let todo = todo_page(
        &db,
        &app_code,
        &stranger,
        TodoFilter::All,
        None,
        None,
        20,
        0,
        now_ms(),
    )
    .await
    .unwrap();
    assert!(
        todo["items"].as_array().unwrap().is_empty(),
        "非候选人不可见"
    );
    let error = execute(
        &db,
        &runtime,
        &app_code,
        instance_id,
        task_id,
        command(&unique, TaskOperation::Claim, 90),
        &stranger,
        false,
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "SMW_FORBIDDEN");

    let statement = smw_runtime::task_query::todo_select(
        &app_code,
        &owner,
        TodoFilter::All,
        None,
        None,
        now_ms(),
    )
    .build(sea_orm::DatabaseBackend::Postgres);
    assert!(
        statement
            .to_string()
            .contains("\"smw_task_subject\".\"task_id\" = \"smw_task\".\"id\"")
    );
    let explain_rows = db
        .query_all_raw(sea_orm::Statement::from_sql_and_values(
            sea_orm::DatabaseBackend::Postgres,
            format!("EXPLAIN {statement}"),
            [],
        ))
        .await
        .unwrap();
    let explain = explain_rows
        .into_iter()
        .map(|row| row.try_get::<String>("", "QUERY PLAN").unwrap_or_default())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(explain.contains("smw_task_subject"), "{explain}");

    smw_api::mo::smw_task::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_task::Column::AssigneeId,
            sea_orm::sea_query::Expr::value(1_i64),
        )
        .filter(smw_api::mo::smw_task::Column::Id.eq(task_id))
        .exec(&db)
        .await
        .unwrap();
    for filter in [TodoFilter::All, TodoFilter::Candidate] {
        let overlapping = todo_page(&db, &app_code, &owner, filter, None, None, 20, 0, now_ms())
            .await
            .unwrap();
        let items = overlapping["items"].as_array().unwrap();
        assert_eq!(
            items
                .iter()
                .filter(|item| item["id"] == task_id.to_string())
                .count(),
            1,
            "候选与直接指派命中同一任务时不得重复: {filter:?}"
        );
    }
    smw_api::mo::smw_task::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_task::Column::AssigneeId,
            sea_orm::sea_query::Expr::value(Option::<i64>::None),
        )
        .filter(smw_api::mo::smw_task::Column::Id.eq(task_id))
        .exec(&db)
        .await
        .unwrap();

    let claim = command(&unique, TaskOperation::Claim, 1);
    let claimed = execute(
        &db,
        &runtime,
        &app_code,
        instance_id,
        task_id,
        claim.clone(),
        &owner,
        false,
    )
    .await
    .unwrap();
    assert_eq!(claimed.result["task"]["status"], 2);
    let replay = execute(
        &db,
        &runtime,
        &app_code,
        instance_id,
        task_id,
        claim,
        &owner,
        false,
    )
    .await
    .unwrap();
    assert!(replay.replayed, "相同 command_id 必须重放");

    let mut complete = command(&unique, TaskOperation::Complete, 2);
    complete.vote = Some(smw_core::tasks::Vote::Approve);
    complete.comment = Some("同意".into());
    let done = execute(
        &db,
        &runtime,
        &app_code,
        instance_id,
        task_id,
        complete.clone(),
        &owner,
        false,
    )
    .await
    .unwrap();
    assert_eq!(done.result["task"]["status"], 3);
    assert!(done.result["flow"]["finished"].as_bool().unwrap());
    let instance = smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    let history = smw_api::mo::smw_transition::Entity::find()
        .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
        .order_by_asc(smw_api::mo::smw_transition::Column::Id)
        .all(&db)
        .await
        .unwrap();
    assert_eq!(history.len(), 3, "初始进入、自动转移、任务完成各一条");
    assert_eq!(history[0].revision_before, 0);
    for pair in history.windows(2) {
        assert_eq!(
            pair[0].revision_after, pair[1].revision_before,
            "历史链必须连续: {:?} -> {:?}",
            pair[0].id, pair[1].id
        );
    }
    assert_eq!(history.last().unwrap().revision_after, instance.revision);
    assert_eq!(instance.current_state_json["active"], json!(["done"]));
    let replay = execute(
        &db,
        &runtime,
        &app_code,
        instance_id,
        task_id,
        complete,
        &owner,
        false,
    )
    .await
    .unwrap();
    assert!(replay.replayed);
    assert_eq!(
        replay.result["replayed"], true,
        "重放 JSON 也必须标记 replayed=true，不能沿用首次持久化结果"
    );
    let audit = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::TaskId.eq(task_id))
        .order_by_asc(smw_api::mo::smw_audit_log::Column::OccurredMs)
        .all(&db)
        .await
        .unwrap();
    assert_eq!(audit.len(), 2);
    assert_eq!(audit[0].audit_action, "CLAIM");
    assert_eq!(audit[1].audit_action, "COMPLETE");
    let detail = task_detail(&db, &app_code, task_id, &owner, false, now_ms())
        .await
        .unwrap();
    assert_eq!(detail["audits"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn cross_domain_reads_and_commands_are_rejected() {
    let Some(_) = database_url() else {
        return;
    };
    let unique = unique("domain");
    let app_code = format!("app_{unique}");
    let other_app = format!("other_{unique}");
    let process_key = format!("p_{unique}");
    let definition = task_definition(
        &app_code,
        &process_key,
        "single",
        json!([{"kind":"user","value":"1"}]),
    );
    let (db, instance_id, task_id, runtime) =
        setup(definition, &app_code, &process_key, &unique).await;

    let detail = task_detail(
        &db,
        &other_app,
        task_id,
        &ActorContext::user(1),
        false,
        now_ms(),
    )
    .await
    .unwrap_err();
    assert_eq!(detail.code(), "SMW_APP_DOMAIN_FORBIDDEN");
    let instance = smw_runtime::query::instance_detail(&db, &other_app, instance_id)
        .await
        .unwrap_err();
    assert_eq!(instance.code(), "SMW_APP_DOMAIN_FORBIDDEN");
    let history = smw_runtime::query::transition_page(&db, &other_app, instance_id, None, 20)
        .await
        .unwrap();
    assert!(
        history["items"].as_array().unwrap().is_empty(),
        "历史查询必须按 app_code 过滤"
    );
    let wrong_todo = todo_page(
        &db,
        &other_app,
        &ActorContext::user(1),
        TodoFilter::All,
        None,
        None,
        20,
        0,
        now_ms(),
    )
    .await
    .unwrap();
    assert!(wrong_todo["items"].as_array().unwrap().is_empty());

    let error = execute(
        &db,
        &runtime,
        &other_app,
        instance_id,
        task_id,
        command(&unique, TaskOperation::Claim, 80),
        &ActorContext::user(1),
        false,
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "SMW_APP_DOMAIN_FORBIDDEN");
    let tx = db.begin().await.unwrap();
    let event = runtime
        .send_event(
            &tx,
            &other_app,
            instance_id,
            SendEventCommand {
                command_id: format!("cross-domain-event-{unique}"),
                event: "approved".into(),
                event_payload: json!({}),
                command_payload: json!({}),
                expected_revision: None,
            },
            &ActorContext::user(1),
        )
        .await
        .unwrap_err();
    tx.rollback().await.unwrap();
    assert_eq!(event.code(), "SMW_APP_DOMAIN_FORBIDDEN");

    // 即使调用者是当前候选人，也不能通过普通运行时入口执行管理员改派。
    let mut reassign = command(&unique, TaskOperation::Reassign, 81);
    reassign.targets = vec!["user:70".into()];
    reassign.reason = Some("试图绕过独立权限".into());
    let denied = execute(
        &db,
        &runtime,
        &app_code,
        instance_id,
        task_id,
        reassign,
        &ActorContext::user(1),
        false,
    )
    .await
    .unwrap_err();
    assert_eq!(denied.code(), "SMW_FORBIDDEN");
    let task = smw_api::mo::smw_task::Entity::find_by_id(task_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(task.task_status, 1, "拒绝管理员改派不能改变任务状态");
}

#[tokio::test]
async fn role_candidate_vote_uses_real_user_and_all_requires_everyone() {
    let Some(_) = database_url() else {
        return;
    };
    let unique = unique("all");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition = task_definition(
        &app_code,
        &process_key,
        "all",
        json!([
            {"kind":"role","value":"auditor"}, {"kind":"user","value":"2"}
        ]),
    );
    let (db, instance_id, task_id, runtime) =
        setup(definition, &app_code, &process_key, &unique).await;
    let role_user = ActorContext {
        user_id: 1001,
        subjects: ["user:1001", "role:auditor"]
            .into_iter()
            .map(str::to_string)
            .collect(),
    };
    let second = ActorContext::user(2);
    let mut first = command(&unique, TaskOperation::Complete, 1);
    first.vote = Some(smw_core::tasks::Vote::Approve);
    let partial = execute(
        &db,
        &runtime,
        &app_code,
        instance_id,
        task_id,
        first,
        &role_user,
        false,
    )
    .await
    .unwrap();
    assert_eq!(
        partial.result["task"]["status"], 1,
        "会签第一票不能结束任务"
    );
    let subjects = smw_api::mo::smw_task_subject::Entity::find()
        .filter(smw_api::mo::smw_task_subject::Column::TaskId.eq(task_id))
        .filter(smw_api::mo::smw_task_subject::Column::RespondedBy.eq(1001))
        .all(&db)
        .await
        .unwrap();
    assert_eq!(subjects.len(), 1);

    let mut duplicate = command(&unique, TaskOperation::Complete, 2);
    duplicate.vote = Some(smw_core::tasks::Vote::Approve);
    let error = execute(
        &db,
        &runtime,
        &app_code,
        instance_id,
        task_id,
        duplicate,
        &role_user,
        false,
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "SMW_TASK_ALREADY_RESPONDED");

    let mut final_vote = command(&unique, TaskOperation::Complete, 3);
    final_vote.vote = Some(smw_core::tasks::Vote::Approve);
    let done = execute(
        &db,
        &runtime,
        &app_code,
        instance_id,
        task_id,
        final_vote,
        &second,
        false,
    )
    .await
    .unwrap();
    assert_eq!(done.result["task"]["status"], 3);
    let task = smw_api::mo::smw_task::Entity::find_by_id(task_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(task.handled_by, Some(2));
}

#[tokio::test]
async fn sequential_rounds_advance_and_last_round_finishes() {
    let Some(_) = database_url() else {
        return;
    };
    let unique = unique("sequential");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition = task_definition(
        &app_code,
        &process_key,
        "sequential",
        json!([
            {"kind":"user","value":"1"}, {"kind":"user","value":"2"}, {"kind":"user","value":"3"}
        ]),
    );
    let (db, instance_id, task_id, runtime) =
        setup(definition, &app_code, &process_key, &unique).await;
    for (index, user_id) in [1_u64, 2, 3].into_iter().enumerate() {
        let actor = ActorContext::user(user_id);
        let mut complete = command(&unique, TaskOperation::Complete, index as u32 + 1);
        complete.vote = Some(smw_core::tasks::Vote::Approve);
        let outcome = execute(
            &db,
            &runtime,
            &app_code,
            instance_id,
            task_id,
            complete,
            &actor,
            false,
        )
        .await
        .unwrap();
        if index < 2 {
            assert_eq!(outcome.result["task"]["round_no"], (index + 2) as i32);
            assert_eq!(outcome.result["task"]["status"], 1);
            let next = todo_page(
                &db,
                &app_code,
                &ActorContext::user(user_id + 1),
                TodoFilter::Candidate,
                None,
                None,
                20,
                0,
                now_ms(),
            )
            .await
            .unwrap();
            if next["items"].as_array().unwrap().len() != 1 {
                let task = smw_api::mo::smw_task::Entity::find_by_id(task_id)
                    .one(&db)
                    .await
                    .unwrap()
                    .unwrap();
                let subjects = smw_api::mo::smw_task_subject::Entity::find()
                    .filter(smw_api::mo::smw_task_subject::Column::TaskId.eq(task_id))
                    .all(&db)
                    .await
                    .unwrap();
                panic!(
                    "下一轮待办为空: user={}, task={task:?}, subjects={subjects:?}, outcome={outcome:?}",
                    user_id + 1
                );
            }
        } else {
            assert_eq!(outcome.result["task"]["status"], 3);
            assert!(outcome.result["flow"]["finished"].as_bool().unwrap());
        }
    }
}

#[tokio::test]
async fn transfer_add_remove_and_admin_reassign_are_audited() {
    let Some(_) = database_url() else {
        return;
    };
    let unique = unique("mutations");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition = task_definition(
        &app_code,
        &process_key,
        "all",
        json!([
            {"kind":"user","value":"1"}, {"kind":"user","value":"2"}
        ]),
    );
    let (db, instance_id, task_id, runtime) =
        setup(definition, &app_code, &process_key, &unique).await;
    let owner = ActorContext::user(1);
    let target = ActorContext::user(50);

    let mut add = command(&unique, TaskOperation::AddSign, 1);
    add.targets = vec!["user:50".into()];
    add.reason = Some("需要专家会签".into());
    execute(
        &db,
        &runtime,
        &app_code,
        instance_id,
        task_id,
        add,
        &owner,
        false,
    )
    .await
    .unwrap();
    let visible = todo_page(
        &db,
        &app_code,
        &target,
        TodoFilter::Candidate,
        None,
        None,
        20,
        0,
        now_ms(),
    )
    .await
    .unwrap();
    assert_eq!(visible["items"].as_array().unwrap().len(), 1);

    let mut remove = command(&unique, TaskOperation::RemoveSign, 2);
    remove.targets = vec!["user:2".into()];
    execute(
        &db,
        &runtime,
        &app_code,
        instance_id,
        task_id,
        remove,
        &owner,
        false,
    )
    .await
    .unwrap();

    let mut transfer = command(&unique, TaskOperation::Transfer, 3);
    transfer.targets = vec!["user:60".into()];
    transfer.reason = Some("转交办理".into());
    execute(
        &db,
        &runtime,
        &app_code,
        instance_id,
        task_id,
        transfer,
        &owner,
        false,
    )
    .await
    .unwrap();
    let old_todo = todo_page(
        &db,
        &app_code,
        &owner,
        TodoFilter::All,
        None,
        None,
        20,
        0,
        now_ms(),
    )
    .await
    .unwrap();
    assert!(old_todo["items"].as_array().unwrap().is_empty());
    let mut reassign = command(&unique, TaskOperation::Reassign, 5);
    reassign.targets = vec!["user:70".into()];
    reassign.reason = Some("管理员改派".into());
    execute(
        &db,
        &runtime,
        &app_code,
        instance_id,
        task_id,
        reassign,
        &ActorContext::user(0),
        true,
    )
    .await
    .unwrap();

    // 减签移除 user:2，转办/改派后唯一当前候选为 user:70；一票即满足会签。
    let final_owner = ActorContext::user(70);
    let mut complete = command(&unique, TaskOperation::Complete, 4);
    complete.vote = Some(smw_core::tasks::Vote::Approve);
    let finished = execute(
        &db,
        &runtime,
        &app_code,
        instance_id,
        task_id,
        complete,
        &final_owner,
        false,
    )
    .await
    .unwrap();
    assert_eq!(finished.result["task"]["status"], 3);
    let audits = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::TaskId.eq(task_id))
        .all(&db)
        .await
        .unwrap();
    let actions: Vec<_> = audits.iter().map(|row| row.audit_action.as_str()).collect();
    assert!(actions.contains(&"ADD_SIGN"));
    assert!(actions.contains(&"REMOVE_SIGN"));
    assert!(actions.contains(&"TRANSFER"));
    assert!(actions.contains(&"REASSIGN"));
}

fn runtime_ids() -> i64 {
    use std::sync::atomic::{AtomicI64, Ordering};
    // 并行用例共用进程内基数：只初始化一次再自增，避免并发首次调用算出不同基数撞主键。
    static BASE: std::sync::OnceLock<i64> = std::sync::OnceLock::new();
    static OFFSET: AtomicI64 = AtomicI64::new(0);
    let base = *BASE.get_or_init(|| {
        let millis = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        millis.saturating_mul(1_000)
    });
    base + OFFSET.fetch_add(10_000, Ordering::SeqCst)
}

#[allow(dead_code)]
fn _json(value: Value) -> Value {
    value
}
