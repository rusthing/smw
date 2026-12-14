//! 真实 HTTP 手工补偿创建：可信主体、原因、幂等结果与同事务审计。

use sea_orm::{
    ActiveModelTrait, ColumnTrait, Database, DatabaseConnection, EntityTrait, PaginatorTrait,
    QueryFilter, QueryOrder, TransactionTrait,
};
use serde_json::{Value, json};
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::runtime::{StartCommand, WorkflowRuntime};
use smw_runtime::store::{self, NewDefinitionVersion};

const NOW: i64 = 1_700_000_970_000;
const USER_ID: u64 = 42;

#[tokio::test]
async fn http_manual_compensation_create_records_actor_reason_and_duplicate_request() {
    let Ok(database_url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if database_url.is_empty() {
        return;
    }
    let Ok(base) = std::env::var("SMW_TEST_HTTP_URL") else {
        eprintln!("SMW_TEST_HTTP_URL 未设置：跳过真实 HTTP 补偿创建审计测试");
        return;
    };
    if base.is_empty() {
        return;
    }

    let db = Database::connect(database_url).await.unwrap();
    let ids = runtime_ids();
    let unique = format!("http_compensation_create_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version": 1,
        "app_code": app,
        "process_key": key,
        "name": "HTTP 补偿创建审计",
        "states": [
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}}
        ],
        "actions": [
            {"id":"a1","name":"正向动作","kind":"rust","handler_code":"a1"},
            {"id":"c1","name":"补偿动作","kind":"rust","handler_code":"c1"}
        ],
        "compensations": [
            {"id":"k1","action_id":"a1","compensation_action_id":"c1"}
        ]
    }))
    .unwrap();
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
                business_key: None,
                input: json!({}),
                variables: json!({}),
                depth: Some(0),
            },
            &ActorContext::user(0),
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    let version_id = started.result["definition_version_id"]
        .as_str()
        .and_then(|id| id.parse::<i64>().ok())
        .unwrap_or(ids + 1);
    insert_grant(&db, &app).await;

    let source_id = ids + 2;
    smw_api::mo::smw_job::ActiveModel {
        id: sea_orm::ActiveValue::Set(source_id),
        app_code: sea_orm::ActiveValue::Set(app.clone()),
        instance_id: sea_orm::ActiveValue::Set(instance_id),
        definition_version_id: sea_orm::ActiveValue::Set(version_id),
        job_kind: sea_orm::ActiveValue::Set(3),
        job_status: sea_orm::ActiveValue::Set(3),
        action_id: sea_orm::ActiveValue::Set(Some("a1".into())),
        idempotency_key: sea_orm::ActiveValue::Set(format!("source-{source_id}")),
        request_json: sea_orm::ActiveValue::Set(Some(json!({}))),
        attempt_count: sea_orm::ActiveValue::Set(1),
        max_attempts: sea_orm::ActiveValue::Set(3),
        finished_ms: sea_orm::ActiveValue::Set(Some(NOW)),
        next_attempt_ms: sea_orm::ActiveValue::Set(Some(NOW)),
        timeout_ms: sea_orm::ActiveValue::Set(1000),
        create_ms: sea_orm::ActiveValue::Set(NOW),
        update_ms: sea_orm::ActiveValue::Set(NOW),
        creater_id: sea_orm::ActiveValue::Set(0),
        updater_id: sea_orm::ActiveValue::Set(0),
        ..Default::default()
    }
    .insert(&db)
    .await
    .unwrap();

    let http = reqwest::Client::new();
    let url = format!("{base}/smw/instance/{instance_id}/compensate");

    let empty = http
        .post(&url)
        .header("content-type", "application/json")
        .header("X-User-Id", USER_ID.to_string())
        .json(&json!({"app_code": app, "reason": "   "}))
        .send()
        .await
        .unwrap();
    assert!(!empty.status().is_success(), "空白原因必须拒绝");
    assert_eq!(compensation_count(&db, instance_id).await, 0);

    let too_long = http
        .post(&url)
        .header("content-type", "application/json")
        .header("X-User-Id", USER_ID.to_string())
        .json(&json!({"app_code": app, "reason": "😀".repeat(501)}))
        .send()
        .await
        .unwrap();
    assert!(!too_long.status().is_success(), "501 个 emoji 必须拒绝");
    let bom_too_long = http
        .post(&url)
        .header("content-type", "application/json")
        .header("X-User-Id", USER_ID.to_string())
        .json(&json!({"app_code": app, "reason": format!("\u{FEFF}{}\u{FEFF}", "x".repeat(500))}))
        .send()
        .await
        .unwrap();
    assert!(
        !bom_too_long.status().is_success(),
        "U+FEFF 不属于可剥离空白，502 字符必须拒绝"
    );
    assert_eq!(compensation_count(&db, instance_id).await, 0);

    let first = http
        .post(&url)
        .header("content-type", "application/json")
        .header("X-User-Id", USER_ID.to_string())
        .json(&json!({"app_code": app, "reason": " \u{0085}  HTTP 人工补偿依据 \u{0085} "}))
        .send()
        .await
        .unwrap();
    assert!(
        first.status().is_success(),
        "首次创建失败: {}",
        first.status()
    );
    let first_body: Value = first.json().await.unwrap();
    assert_eq!(first_body["result"], 1, "{first_body}");
    assert_eq!(first_body["extra"]["created_count"], 1, "{first_body}");
    let created_ids = first_body["extra"]["job_ids"].as_array().unwrap();
    assert_eq!(created_ids.len(), 1);
    let compensation_id = created_ids[0].as_str().unwrap().parse::<i64>().unwrap();

    let duplicate = http
        .post(&url)
        .header("content-type", "application/json")
        .header("X-User-Id", USER_ID.to_string())
        .json(&json!({"app_code": app, "reason": "重复请求仍需审计"}))
        .send()
        .await
        .unwrap();
    assert!(duplicate.status().is_success());
    let duplicate_body: Value = duplicate.json().await.unwrap();
    assert_eq!(
        duplicate_body["extra"]["created_count"], 0,
        "{duplicate_body}"
    );
    assert_eq!(
        duplicate_body["extra"]["existing_count"], 1,
        "{duplicate_body}"
    );
    assert_eq!(
        duplicate_body["extra"]["existing_job_ids"],
        json!([compensation_id.to_string()])
    );
    assert_eq!(compensation_count(&db, instance_id).await, 1);

    let forbidden = http
        .post(&url)
        .header("content-type", "application/json")
        .header("X-User-Id", USER_ID.to_string())
        .json(&json!({"app_code": "another-app", "reason": "跨应用不得创建"}))
        .send()
        .await
        .unwrap();
    assert!(!forbidden.status().is_success());

    let audits = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq("COMPENSATION_CREATED"))
        .order_by_asc(smw_api::mo::smw_audit_log::Column::OccurredMs)
        .all(&db)
        .await
        .unwrap();
    assert_eq!(audits.len(), 2, "失败/跨应用请求不能写成功审计");
    assert_eq!(audits[0].actor_id, USER_ID as i64);
    assert_eq!(audits[0].actor_subject.as_deref(), Some("user:42"));
    assert_eq!(audits[0].reason.as_deref(), Some("HTTP 人工补偿依据"));
    assert_eq!(audits[0].source, "compensation_admin");
    assert_eq!(audits[0].after_json.as_ref().unwrap()["created_count"], 1);
    assert_eq!(
        audits[0].after_json.as_ref().unwrap()["created_job_ids"],
        json!([compensation_id.to_string()])
    );
    assert_eq!(audits[1].actor_id, USER_ID as i64);
    assert_eq!(audits[1].reason.as_deref(), Some("重复请求仍需审计"));
    assert_eq!(audits[1].after_json.as_ref().unwrap()["created_count"], 0);
}

async fn compensation_count(db: &DatabaseConnection, instance_id: i64) -> u64 {
    smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_job::Column::JobKind.eq(4))
        .count(db)
        .await
        .unwrap()
}

async fn insert_grant(db: &DatabaseConnection, app: &str) {
    let id = runtime_ids();
    smw_api::mo::smw_app_grant::ActiveModel {
        id: sea_orm::ActiveValue::Set(id),
        app_code: sea_orm::ActiveValue::Set(app.into()),
        subject: sea_orm::ActiveValue::Set(format!("user:{USER_ID}")),
        grant_kind: sea_orm::ActiveValue::Set(2),
        enabled: sea_orm::ActiveValue::Set(true),
        expires_ms: sea_orm::ActiveValue::Set(None),
        granted_by: sea_orm::ActiveValue::Set(0),
        reason: sea_orm::ActiveValue::Set("HTTP compensation create audit test".into()),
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
            * 1_000
            + 950_000;
        NEXT.store(base, Ordering::Relaxed);
    }
    NEXT.fetch_add(100, Ordering::Relaxed)
}
