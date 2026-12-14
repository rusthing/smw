//! 真实 HTTP 子流程结果重投边界测试。
//! 需要 SMW_TEST_DATABASE_URL；SMW_TEST_HTTP_URL 指向已启动的 smw-svr。
//! 未设置 HTTP URL 时明确跳过，不伪造 HTTP 403/StepLimit 断言。

use sea_orm::{
    ActiveModelTrait, ColumnTrait, Database, DatabaseConnection, EntityTrait, PaginatorTrait,
    QueryFilter, TransactionTrait,
};
use serde_json::{Value, json};
use smw_runtime::actor::ActorContext;
use smw_runtime::admin::{InstanceAdminAction, InstanceAdminCommand, execute_instance_admin};
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::runtime::WorkflowRuntime;
use smw_runtime::store::{self, NewDefinitionVersion};

const NOW: i64 = 1_700_000_950_000;

#[tokio::test]
async fn http_retry_result_requires_app_grant_reason_and_recoverable_parent() {
    let Ok(database_url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if database_url.is_empty() {
        return;
    }
    let Ok(base) = std::env::var("SMW_TEST_HTTP_URL") else {
        eprintln!("SMW_TEST_HTTP_URL 未设置：跳过真实 HTTP 子流程结果重投测试");
        return;
    };
    if base.is_empty() {
        return;
    }

    let db = Database::connect(database_url).await.unwrap();
    let unique = format!("http_retry_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let parent_key = format!("parent_{unique}");
    let child_key = format!("child_{unique}");
    let ids = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let actor = ActorContext::user(0);
    let child_def: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":child_key,"name":"HTTP 重投子流程",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
            {"id":"finish","source":"waiting","target":"done","trigger":{"kind":"event","event":"finish"}}
        ]
    })).unwrap();
    let parent_def: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":parent_key,"name":"HTTP 重投父流程",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"call","kind":"subprocess","name":"调用"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[
            {"id":"start","source":"__start","target":"call","trigger":{"kind":"automatic"}},
            {"id":"child_done","source":"call","target":"done",
             "trigger":{"kind":"event","event":"child_finished"}}
        ],
        "subprocesses":[{
            "id":"child_call","state_id":"call","app_code":app,"process_key":child_key,
            "version_policy":"pinned","pinned_version":1,"complete_event":"child_finished",
            "failure_policy":"fail_parent","cancel_policy":"keep_child"
        }]
    }))
    .unwrap();
    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &child_key,
            name: &child_def.name,
            definition: &child_def,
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
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &parent_key,
            name: &parent_def.name,
            definition: &parent_def,
            version_no: 1,
            published: true,
            operator_id: 0,
            now_ms: NOW,
            id: ids + 3,
            definition_id: ids + 2,
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    insert_app_grant(&db, &app, "user:0").await;

    let tx = db.begin().await.unwrap();
    let started = runtime
        .start(
            &tx,
            smw_runtime::StartCommand {
                app_code: app.clone(),
                process_key: parent_key,
                definition_version: Some(1),
                command_id: format!("start-{unique}"),
                business_key: None,
                input: json!({}),
                variables: json!({}),
                depth: Some(0),
            },
            &actor,
        )
        .await
        .unwrap();
    let parent_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    tx.commit().await.unwrap();
    let link = only_link(&db, parent_id).await;
    let path = format!("{base}/smw/subprocess/link/{}/retry-result", link.id);
    let http = reqwest::Client::new();

    // user:1 是可信身份但没有该 app_code 授权；应用域中间件必须在控制器前拒绝。
    let forbidden = http
        .post(&path)
        .header("content-type", "application/json")
        .header("X-User-Id", "1")
        .json(&retry_body(
            &app,
            &format!("forbidden-{unique}"),
            "无权限测试",
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(forbidden.status(), 403, "无应用域授权必须返回 403");

    let no_reason = http
        .post(&path)
        .header("content-type", "application/json")
        .header("X-User-Id", "0")
        .json(&retry_body(&app, &format!("no-reason-{unique}"), "   "))
        .send()
        .await
        .unwrap();
    assert!(
        no_reason.status().is_client_error(),
        "空原因必须拒绝: {}",
        no_reason.status()
    );

    // 子实例先保持等待，避免后台扫描器提前收敛 link；父实例置于 7 后必须先 Unstick。
    let child = smw_api::mo::smw_instance::Entity::find_by_id(link.child_instance_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(child.instance_status, 1);
    smw_api::mo::smw_instance::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_instance::Column::InstanceStatus,
            sea_orm::sea_query::Expr::value(7_i16),
        )
        .filter(smw_api::mo::smw_instance::Column::Id.eq(parent_id))
        .exec(&db)
        .await
        .unwrap();
    let stuck = http
        .post(&path)
        .header("content-type", "application/json")
        .header("X-User-Id", "0")
        .json(&retry_body(&app, &format!("stuck-{unique}"), "未 Unstick"))
        .send()
        .await
        .unwrap();
    let stuck_status = stuck.status();
    let stuck_body: Value = stuck.json().await.unwrap();
    assert!(
        stuck_status.is_client_error() || stuck_status.is_server_error(),
        "7 必须先 Unstick: {stuck_status} {stuck_body}"
    );
    assert!(
        stuck_body
            .to_string()
            .contains("SMW_INVALID_INSTANCE_STATE"),
        "{stuck_body}"
    );

    let tx = db.begin().await.unwrap();
    execute_instance_admin(
        &runtime,
        &tx,
        &app,
        parent_id,
        InstanceAdminAction::Unstick,
        InstanceAdminCommand {
            command_id: format!("unstick-{unique}"),
            reason: "HTTP 恢复".into(),
            expected_revision: None,
        },
        &actor,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    // 将子实例置为完成；后台扫描器或显式扫描会完成唯一一次结果回灌。
    smw_api::mo::smw_instance::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_instance::Column::InstanceStatus,
            sea_orm::sea_query::Expr::value(3_i16),
        )
        .col_expr(
            smw_api::mo::smw_instance::Column::EndedMs,
            sea_orm::sea_query::Expr::value(NOW),
        )
        .filter(smw_api::mo::smw_instance::Column::Id.eq(link.child_instance_id))
        .exec(&db)
        .await
        .unwrap();
    // 不启动后台扫描器；由本次人工重投完成 running→completed 的结果收敛。
    let operation_command_id = format!("http-retry-ok-{unique}");
    let accepted = http
        .post(&path)
        .header("content-type", "application/json")
        .header("X-User-Id", "0")
        .json(&retry_body(
            &app,
            &operation_command_id,
            "子实例已完成，人工重投",
        ))
        .send()
        .await
        .unwrap();
    let accepted_status = accepted.status();
    let accepted_body: Value = accepted.json().await.unwrap();
    assert!(
        accepted_status.is_success(),
        "重投应成功: {accepted_status} {accepted_body}"
    );
    assert_eq!(
        accepted_body["extra"]["link_status"],
        json!(2),
        "{accepted_body}"
    );
    assert_eq!(
        accepted_body["extra"]["parent_status"],
        json!(3),
        "{accepted_body}"
    );
    let replay = http
        .post(&path)
        .header("content-type", "application/json")
        .header("X-User-Id", "0")
        .json(&retry_body(
            &app,
            &operation_command_id,
            "子实例已完成，人工重投",
        ))
        .send()
        .await
        .unwrap();
    let replay_status = replay.status();
    let replay_body: Value = replay.json().await.unwrap();
    assert!(
        replay_status.is_success(),
        "重放应成功: {replay_status} {replay_body}"
    );
    assert_eq!(
        replay_body["extra"]["replayed"],
        json!(true),
        "{replay_body}"
    );
    let completed = only_link(&db, parent_id).await;
    assert_eq!(completed.link_status, 2);
    let rejected = http
        .post(&path)
        .header("content-type", "application/json")
        .header("X-User-Id", "0")
        .json(&retry_body(
            &app,
            &format!("completed-{unique}"),
            "完成 link 拒绝",
        ))
        .send()
        .await
        .unwrap();
    let rejected_status = rejected.status();
    let rejected_body: Value = rejected.json().await.unwrap();
    assert!(
        rejected_status.is_client_error() || rejected_status.is_server_error(),
        "completed link 必须拒绝: {rejected_status} {rejected_body}"
    );
    assert!(
        rejected_body
            .to_string()
            .contains("SMW_INVALID_INSTANCE_STATE"),
        "{rejected_body}"
    );
    let command_count = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(format!("completed-{unique}")))
        .count(&db)
        .await
        .unwrap();
    assert_eq!(
        command_count, 0,
        "状态校验失败回滚运维命令，避免占用幂等 ID"
    );

    // 跨 app_code 不能借请求体选择另一个域；真实归属仍由中间件/运行时核对。
    let wrong_domain = http
        .post(&path)
        .header("content-type", "application/json")
        .header("X-User-Id", "0")
        .json(&retry_body(
            "another-app",
            &format!("domain-{unique}"),
            "跨域",
        ))
        .send()
        .await
        .unwrap();
    let wrong_domain_body: Value = wrong_domain.json().await.unwrap();
    assert!(
        wrong_domain_body
            .to_string()
            .contains("SMW_APP_DOMAIN_FORBIDDEN"),
        "请求体 app_code 不得绕过真实 link 域校验: {wrong_domain_body}"
    );
}

fn retry_body(app: &str, command_id: &str, reason: &str) -> Value {
    json!({"app_code":app, "command_id":command_id, "reason":reason})
}

async fn only_link(
    db: &DatabaseConnection,
    parent_id: i64,
) -> smw_api::mo::smw_instance_link::Model {
    smw_api::mo::smw_instance_link::Entity::find()
        .filter(smw_api::mo::smw_instance_link::Column::ParentInstanceId.eq(parent_id))
        .one(db)
        .await
        .unwrap()
        .unwrap()
}

async fn insert_app_grant(db: &DatabaseConnection, app: &str, subject: &str) {
    smw_api::mo::smw_app_grant::ActiveModel {
        id: sea_orm::ActiveValue::Set(runtime_ids()),
        app_code: sea_orm::ActiveValue::Set(app.into()),
        subject: sea_orm::ActiveValue::Set(subject.into()),
        grant_kind: sea_orm::ActiveValue::Set(2),
        enabled: sea_orm::ActiveValue::Set(true),
        expires_ms: sea_orm::ActiveValue::Set(None),
        granted_by: sea_orm::ActiveValue::Set(0),
        reason: sea_orm::ActiveValue::Set("HTTP 子流程重投测试".into()),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(NOW),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(NOW),
    }
    .insert(db)
    .await
    .unwrap();
}

fn runtime_ids() -> i64 {
    use std::sync::atomic::{AtomicI64, Ordering};
    static NEXT: AtomicI64 = AtomicI64::new(0);
    if NEXT.load(Ordering::Relaxed) == 0 {
        let base = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
            * 1000
            + 900_000;
        NEXT.store(base, Ordering::Relaxed);
    }
    NEXT.fetch_add(100, Ordering::Relaxed)
}
