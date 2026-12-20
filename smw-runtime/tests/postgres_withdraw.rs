//! 发起人撤回的真实 PostgreSQL 回归测试。
//!
//! 除了业务结果（实例 5、任务 5、审计 WITHDRAW），这里额外断言**撤回之后同一条
//! 数据库连接仍然可用**：生产上曾出现过撤回把连接写成协议错位、之后所有写请求都
//! 报 `insufficient data left in message` / `incorrect binary data format in bind
//! parameter 1` 的事故，只有重启进程才恢复。回归用例必须在撤回后立刻在同一条
//! 连接池上再跑几条普通语句，才能把这类问题钉住。
//!
//! 未设置 `SMW_TEST_DATABASE_URL` 时跳过。

use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};

use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, Database, DatabaseConnection, EntityTrait,
    QueryFilter, TransactionTrait,
};
use serde_json::{Value, json};
use smw_core::model::ProcessDefinition;
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::runtime::{StartCommand, WorkflowRuntime};
use smw_runtime::store::{self, NewDefinitionVersion};
use smw_runtime::withdraw::{WithdrawCommand, execute_withdraw, inspect_withdrawable};

const LEAVE_JSON: &str = include_str!("../../smw-web/src/examples/leave-request.json");
const NOW: i64 = 1_765_200_000_000;

fn database_url() -> Option<String> {
    std::env::var("SMW_TEST_DATABASE_URL")
        .ok()
        .filter(|url| !url.trim().is_empty())
}

fn unique(tag: &str) -> String {
    static SEQ: AtomicU64 = AtomicU64::new(1);
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    format!(
        "withdraw_{tag}_{}_{millis}_{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::SeqCst)
    )
}

fn runtime_ids() -> i64 {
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

fn definition() -> ProcessDefinition {
    let definition: ProcessDefinition =
        serde_json::from_str(LEAVE_JSON).expect("请假 JSON 必须符合 DSL");
    definition
}

fn input(days: f64) -> Value {
    json!({
        "employee_id": "employee-demo",
        "start_date": "2026-12-21",
        "end_date": "2026-12-22",
        "days": days,
        "reason": "家中有事，申请休假"
    })
}

struct Fixture {
    db: DatabaseConnection,
    runtime: WorkflowRuntime<FixedClock, SequentialIdGenerator>,
    app: String,
    unique: String,
    instance_id: i64,
    initiator: u64,
}

async fn start_fixture(tag: &str) -> Option<Fixture> {
    let url = database_url()?;
    let db = Database::connect(url).await.unwrap();
    let unique = unique(tag);
    let app = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let mut definition = definition();
    definition.app_code = app.clone();
    definition.process_key = process_key.clone();
    let ids = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new((ids + 100) as u64),
    );
    let initiator = 900_u64;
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
                process_key,
                definition_version: Some(1),
                command_id: format!("start-{unique}"),
                business_key: Some(format!("bk-{unique}")),
                input: input(2.0),
                variables: json!({}),
                depth: Some(0),
            },
            &ActorContext::user(initiator),
        )
        .await
        .unwrap();
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    tx.commit().await.unwrap();
    Some(Fixture {
        db,
        runtime,
        app,
        unique,
        instance_id,
        initiator,
    })
}

/// 撤回之后连接必须立刻可用：任何一条普通语句失败都说明上一次请求把连接写坏了。
async fn assert_connection_healthy(db: &DatabaseConnection, stage: &str) {
    for round in 0..3 {
        let probe = db
            .execute_raw(sea_orm::Statement::from_string(
                sea_orm::DbBackend::Postgres,
                "select 1 as withdraw_probe".to_string(),
            ))
            .await;
        assert!(
            probe.is_ok(),
            "[{stage}] 第 {round} 次探针失败，连接已被上一次撤回破坏: {:?}",
            probe.err()
        );
    }
}

#[tokio::test]
async fn withdraw_cancels_instance_and_keeps_connection_healthy() {
    let Some(fixture) = start_fixture("basic").await else {
        return;
    };
    let Fixture {
        db,
        runtime,
        app,
        unique,
        instance_id,
        initiator,
    } = fixture;
    let actor = ActorContext::user(initiator);

    // 撤回归发起人本人：单据停在申请人环节，还没人签过字。
    let tx = db.begin().await.unwrap();
    let outcome = execute_withdraw(
        &runtime,
        &tx,
        &app,
        instance_id,
        WithdrawCommand {
            command_id: format!("withdraw-{unique}"),
            reason: "日期填错了，撤回重填".into(),
        },
        &actor,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    assert_eq!(outcome.outcome.result["status"], json!(5));
    assert_eq!(outcome.outcome.result["audit_action"], json!("WITHDRAW"));
    // 单据停在主管手上，撤回要给在途办理人（主管）发通知；发起人自己不该收到。
    let notice = outcome
        .notice
        .as_ref()
        .expect("有在途办理人时必须产出撤回通知");
    let targets = notice["targets"].as_array().expect("撤回载荷要带 targets");
    assert!(!targets.is_empty(), "撤回通知必须有收件主体: {notice}");
    assert!(
        !targets
            .iter()
            .any(|t| t == &json!(format!("user:{initiator}"))),
        "撤回通知不该发回给发起人自己: {notice}"
    );

    // 业务结果
    let instance = store::lock_instance(&db, instance_id).await.unwrap();
    assert_eq!(instance.instance_status, 5);
    assert_eq!(instance.end_reason.as_deref(), Some("日期填错了，撤回重填"));
    let tasks = smw_api::mo::smw_task::Entity::find()
        .filter(smw_api::mo::smw_task::Column::InstanceId.eq(instance_id))
        .all(&db)
        .await
        .unwrap();
    // 撤回只取消「在途」任务；申请人环节在发起时已自动完成（status 3）保持原样。
    assert!(
        tasks.iter().all(|task| !matches!(task.task_status, 1 | 2)),
        "撤回后在途任务必须清零: {:?}",
        tasks
            .iter()
            .map(|task| (task.task_definition_id.clone(), task.task_status))
            .collect::<Vec<_>>()
    );
    assert!(
        tasks
            .iter()
            .any(|task| task.task_definition_id == "manager_approval_task"
                && task.task_status == 5),
        "在途的主管任务应被置为已取消"
    );
    assert!(
        !outcome.outcome.result["cancelled_task_ids"]
            .as_array()
            .expect("响应要带回被取消的任务 id")
            .is_empty(),
        "cancelled_task_ids 不能为空"
    );
    let audits = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(instance_id))
        .all(&db)
        .await
        .unwrap();
    assert!(
        audits
            .iter()
            .any(|row| { row.audit_action == "WITHDRAW" && row.source == "initiator_withdraw" }),
        "撤回必须留一条 initiator_withdraw 来源的审计"
    );

    // 连接健康：撤回后同一条连接池上再跑几条语句
    assert_connection_healthy(&db, "撤回后").await;

    // 再走一遍完整写事务，确认写入路径没有留下后遗症
    let tx = db.begin().await.unwrap();
    let started = runtime
        .start(
            &tx,
            StartCommand {
                app_code: app.clone(),
                process_key: format!("p_{unique}"),
                definition_version: Some(1),
                command_id: format!("after-withdraw-{unique}"),
                business_key: Some(format!("bk2-{unique}")),
                input: input(2.0),
                variables: json!({}),
                depth: Some(0),
            },
            &ActorContext::user(initiator),
        )
        .await
        .expect("撤回后新的发起指令必须能正常执行");
    tx.commit().await.unwrap();
    assert!(started.result["instance_id"].is_string());

    assert_connection_healthy(&db, "撤回后第二次写").await;
}

#[tokio::test]
async fn withdraw_gate_follows_oa_rules() {
    let Some(fixture) = start_fixture("guard").await else {
        return;
    };
    let Fixture {
        db,
        runtime,
        app,
        unique,
        instance_id,
        initiator,
    } = fixture;
    let instance = store::lock_instance(&db, instance_id).await.unwrap();

    // ① 非发起人：越权一律 Forbidden
    let tx = db.begin().await.unwrap();
    let error = execute_withdraw(
        &runtime,
        &tx,
        &app,
        instance_id,
        WithdrawCommand {
            command_id: format!("withdraw-other-{unique}"),
            reason: "越权".into(),
        },
        &ActorContext::user(initiator + 1),
    )
    .await
    .err()
    .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(error.code(), "SMW_FORBIDDEN");
    let view = inspect_withdrawable(&db, &instance, &ActorContext::user(initiator + 1))
        .await
        .unwrap();
    assert_eq!(view["is_initiator"], json!(false));
    assert_eq!(view["allowed"], json!(false));

    // ② 申请人环节在发起时已被引擎自动完成（handled_by=发起人本人），
    //    这不算「有人签过字」，单据还在流转 → 仍可撤。
    let instance = store::lock_instance(&db, instance_id).await.unwrap();
    let view = inspect_withdrawable(&db, &instance, &ActorContext::user(initiator))
        .await
        .unwrap();
    assert_eq!(
        view["allowed"],
        json!(true),
        "发起人自己提交后没人签过字，应仍可撤回: {view}"
    );

    // ③ 已有第三方签字且单据不在本人手上 → 拒绝，并给出两条出路
    //    直接把主管任务改成「已被他人办理」来构造该状态，避免依赖真实组织解析。
    let manager_task = active_task_id(&db, instance_id, "manager_approval_task").await;
    db.execute_raw(sea_orm::Statement::from_sql_and_values(
        sea_orm::DbBackend::Postgres,
        r#"UPDATE "smw_task" SET "task_status" = 3, "handled_by" = $1 WHERE "id" = $2"#,
        vec![(initiator as i64 + 7).into(), manager_task.into()],
    ))
    .await
    .expect("构造第三方签字状态");

    let instance = store::lock_instance(&db, instance_id).await.unwrap();
    let view = inspect_withdrawable(&db, &instance, &ActorContext::user(initiator))
        .await
        .unwrap();
    assert_eq!(view["allowed"], json!(false), "已有人审过不该给撤: {view}");
    let blocked = view["blocked_reason"].as_str().unwrap_or_default();
    assert!(
        blocked.contains("退回到发起人"),
        "文案要给出出路: {blocked}"
    );
    assert!(blocked.contains("终止"), "文案要给出出路: {blocked}");

    let tx = db.begin().await.unwrap();
    let error = execute_withdraw(
        &runtime,
        &tx,
        &app,
        instance_id,
        WithdrawCommand {
            command_id: format!("withdraw-signed-{unique}"),
            reason: "想撤回".into(),
        },
        &ActorContext::user(initiator),
    )
    .await
    .err()
    .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(error.code(), "SMW_TASK_OPERATION_INVALID");

    assert_connection_healthy(&db, "拒绝路径后").await;
}

async fn active_task_id(db: &DatabaseConnection, instance_id: i64, task_definition: &str) -> i64 {
    let tasks = smw_api::mo::smw_task::Entity::find()
        .filter(smw_api::mo::smw_task::Column::InstanceId.eq(instance_id))
        .all(db)
        .await
        .unwrap();
    tasks
        .into_iter()
        .find(|task| {
            task.task_definition_id == task_definition && matches!(task.task_status, 1 | 2)
        })
        .unwrap_or_else(|| panic!("找不到活动任务 {task_definition}"))
        .id
}

/// 回归：同一条连接上「撤回」和「状态出边」都要能取消任务。
///
/// 这两处曾经各写一句同文本的 `UPDATE smw_task SET task_status…`，一处绑 `i16`、
/// 一处绑字面量 `i32`；`task_status` 是 INT2，sqlx 按 SQL 文本复用预编译语句，
/// 后一次在 PostgreSQL 上报 `incorrect binary data format in bind parameter 1`
/// （生产表现为「撤回之后同容器所有写请求全失败」）。
/// 本用例在**同一事务（同一连接）**里先后跑两条路径，参数宽度不一致会立刻炸。
#[tokio::test]
async fn withdraw_and_state_exit_share_same_binding() {
    let Some(fixture) = start_fixture("binding").await else {
        return;
    };
    let Fixture {
        db,
        runtime,
        app,
        unique,
        instance_id,
        initiator,
    } = fixture;
    let actor = ActorContext::user(initiator);

    let tx = db.begin().await.unwrap();
    execute_withdraw(
        &runtime,
        &tx,
        &app,
        instance_id,
        WithdrawCommand {
            command_id: format!("withdraw-bind-{unique}"),
            reason: "同连接绑定回归".into(),
        },
        &actor,
    )
    .await
    .expect("撤回必须先在这条连接上成功");

    // 同一条连接上再走「状态出边取消任务」的共用绑定
    let cancelled =
        smw_runtime::task_runtime::cancel_state_tasks(&tx, instance_id, "manager_approval", 0)
            .await
            .expect("同一连接上第二次绑定 task_status 不能失败");
    assert_eq!(
        cancelled, 0,
        "撤回已把在途任务取消，这里应当没有可取消的任务"
    );
    tx.rollback().await.unwrap();

    assert_connection_healthy(&db, "同连接绑定回归后").await;
}

/// 审计探针行用的 id 段，避开业务 id 区间。
fn next_probe_id() -> i64 {
    static PROBE: AtomicI64 = AtomicI64::new(9_100_000_000_000_000_000);
    PROBE.fetch_add(1, Ordering::SeqCst)
}

/// 生产的真实症状不是「撤回自己失败」，而是**撤回之后同容器所有写请求都失败**：
/// 审计 INSERT（ActiveModel，列清单固定）与任务/实例 UPDATE 在 sqlx 里同文本复用，
/// 只要有一处 int2 列绑了 i32，后面所有走这条语句的写都会踩同一句坏预编译。
/// 本用例在一条连接上把「撤回 → 审计插入 → 任务状态写」串起来跑，覆盖两个类别。
#[tokio::test]
async fn withdraw_keeps_audit_and_task_writes_usable_on_same_connection() {
    let Some(fixture) = start_fixture("audit").await else {
        return;
    };
    let Fixture {
        db,
        runtime,
        app,
        unique,
        instance_id,
        initiator,
    } = fixture;
    let actor = ActorContext::user(initiator);

    let tx = db.begin().await.unwrap();
    execute_withdraw(
        &runtime,
        &tx,
        &app,
        instance_id,
        WithdrawCommand {
            command_id: format!("withdraw-audit-{unique}"),
            reason: "审计写入回归".into(),
        },
        &actor,
    )
    .await
    .expect("撤回先落库");

    // 1) 审计写入：ActiveModel INSERT，列清单固定，audit_category 是 INT2
    smw_api::mo::smw_audit_log::ActiveModel {
        id: sea_orm::ActiveValue::Set(next_probe_id()),
        app_code: sea_orm::ActiveValue::Set(app.clone()),
        instance_id: sea_orm::ActiveValue::Set(Some(instance_id)),
        definition_id: sea_orm::ActiveValue::Set(None),
        definition_version_id: sea_orm::ActiveValue::Set(None),
        task_id: sea_orm::ActiveValue::Set(None),
        job_id: sea_orm::ActiveValue::Set(None),
        command_record_id: sea_orm::ActiveValue::Set(None),
        audit_category: sea_orm::ActiveValue::Set(1i16),
        audit_action: sea_orm::ActiveValue::Set("PROBE".into()),
        actor_id: sea_orm::ActiveValue::Set(initiator as i64),
        actor_subject: sea_orm::ActiveValue::Set(Some(format!("user:{initiator}"))),
        source: sea_orm::ActiveValue::Set("binding_regression".into()),
        reason: sea_orm::ActiveValue::Set(Some("审计写入回归".into())),
        before_json: sea_orm::ActiveValue::Set(None),
        after_json: sea_orm::ActiveValue::Set(None),
        detail_json: sea_orm::ActiveValue::Set(None),
        trace_id: sea_orm::ActiveValue::Set(None),
        occurred_ms: sea_orm::ActiveValue::Set(0),
        creater_id: sea_orm::ActiveValue::Set(initiator as i64),
        create_ms: sea_orm::ActiveValue::Set(0),
        updater_id: sea_orm::ActiveValue::Set(initiator as i64),
        update_ms: sea_orm::ActiveValue::Set(0),
    }
    .insert(&tx)
    .await
    .expect("同连接上审计 INSERT 必须可用");

    // 2) 任务状态写：与撤回共用 cancel_state_tasks 之外的直写路径
    let touched = smw_api::mo::smw_task::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_task::Column::TaskStatus,
            sea_orm::sea_query::Expr::value(5i16),
        )
        .filter(smw_api::mo::smw_task::Column::InstanceId.eq(instance_id))
        .exec(&tx)
        .await
        .expect("同连接上 task_status 写必须可用");
    assert!(touched.rows_affected >= 1, "撤回已把任务置 5，这里应命中");
    tx.rollback().await.unwrap();

    assert_connection_healthy(&db, "撤回+审计+任务写之后").await;
}
