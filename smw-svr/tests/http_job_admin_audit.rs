//! 真实 HTTP 作业运维审计：before 必须等待并读取锁内最新作业状态。

use std::time::Duration;

use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, Database, DatabaseConnection, EntityTrait,
    QueryFilter, TransactionTrait,
};
use serde_json::{Value, json};
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::runtime::{StartCommand, WorkflowRuntime};
use smw_runtime::store::{self, NewDefinitionVersion};

const NOW: i64 = 1_700_000_960_000;

#[tokio::test]
async fn http_job_retry_audit_uses_locked_before_after_worker_change() {
    let Ok(database_url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if database_url.is_empty() {
        return;
    }
    let Ok(base) = std::env::var("SMW_TEST_HTTP_URL") else {
        eprintln!("SMW_TEST_HTTP_URL 未设置：跳过真实 HTTP 作业审计测试");
        return;
    };
    if base.is_empty() {
        return;
    }

    let db = Database::connect(database_url).await.unwrap();
    let unique = format!("http_job_audit_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"作业审计",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待","entry_actions":["a1"]},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[{"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}}],
        "actions":[{"id":"a1","name":"动作","kind":"rust","handler_code":"audit_probe"}]
    })).unwrap();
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
    insert_grant(&db, &app).await;
    let job = smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(instance_id))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    smw_api::mo::smw_job::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_job::Column::JobStatus,
            sea_orm::sea_query::Expr::value(4),
        )
        .col_expr(
            smw_api::mo::smw_job::Column::AttemptCount,
            sea_orm::sea_query::Expr::value(0),
        )
        .col_expr(
            smw_api::mo::smw_job::Column::UpdateMs,
            sea_orm::sea_query::Expr::value(NOW),
        )
        .filter(smw_api::mo::smw_job::Column::Id.eq(job.id))
        .exec(&db)
        .await
        .unwrap();

    // 模拟 worker 已领取并在未提交事务中把 attempt 推进到 1。HTTP 必须先
    // 等待 job 锁，再生成 before；不能使用等待前读到的 status=4/attempt=0。
    let worker_tx = db.begin().await.unwrap();
    let locked = smw_api::mo::smw_job::Entity::find_by_id(job.id)
        .one(&worker_tx)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(locked.job_status, 4);
    smw_api::mo::smw_job::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_job::Column::JobStatus,
            sea_orm::sea_query::Expr::value(5),
        )
        .col_expr(
            smw_api::mo::smw_job::Column::AttemptCount,
            sea_orm::sea_query::Expr::value(1),
        )
        .col_expr(
            smw_api::mo::smw_job::Column::UpdateMs,
            sea_orm::sea_query::Expr::value(NOW + 100),
        )
        .filter(smw_api::mo::smw_job::Column::Id.eq(job.id))
        .exec(&worker_tx)
        .await
        .unwrap();

    let http = reqwest::Client::new();
    let request = http
        .post(format!("{base}/smw/job/{}/retry", job.id))
        .header("content-type", "application/json")
        .header("X-User-Id", "0")
        .json(&json!({"app_code": app, "reason": "审计锁内状态测试"}))
        .send();
    let response_task = tokio::spawn(async move { request.await.unwrap() });

    let wait_statement = sea_orm::Statement::from_sql_and_values(
        sea_orm::DatabaseBackend::Postgres,
        r#"SELECT count(*)::int8 AS n FROM pg_stat_activity
           WHERE wait_event_type = 'Lock' AND state = 'active'
             AND query ILIKE '%smw_job%FOR UPDATE%'"#,
        [],
    );
    let mut saw_wait = false;
    for _ in 0..100 {
        let row = db
            .query_one_raw(wait_statement.clone())
            .await
            .unwrap()
            .unwrap();
        let count: i64 = row.try_get("", "n").unwrap();
        if count > 0 {
            saw_wait = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(saw_wait, "HTTP 应在 job 行锁上等待");
    worker_tx.commit().await.unwrap();

    let response = tokio::time::timeout(Duration::from_secs(10), response_task)
        .await
        .unwrap()
        .unwrap();
    assert!(
        response.status().is_success(),
        "retry HTTP {}",
        response.status()
    );
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["result"], 1, "{body}");

    let audit = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::JobId.eq(job.id))
        .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq("RETRY_JOB"))
        .one(&db)
        .await
        .unwrap()
        .expect("必须写 RETRY_JOB 审计");
    assert_eq!(audit.before_json.as_ref().unwrap()["status"], json!(5));
    assert_eq!(
        audit.before_json.as_ref().unwrap()["attempt_count"],
        json!(1)
    );
    assert_eq!(
        audit.before_json.as_ref().unwrap()["update_ms"],
        json!(NOW + 100)
    );
    assert_eq!(audit.after_json.as_ref().unwrap()["status"], json!(1));
    assert_eq!(
        audit.after_json.as_ref().unwrap()["attempt_count"],
        json!(1)
    );
}

async fn insert_grant(db: &DatabaseConnection, app: &str) {
    let id = runtime_ids();
    smw_api::mo::smw_app_grant::ActiveModel {
        id: sea_orm::ActiveValue::Set(id),
        app_code: sea_orm::ActiveValue::Set(app.into()),
        subject: sea_orm::ActiveValue::Set("user:0".into()),
        grant_kind: sea_orm::ActiveValue::Set(2),
        enabled: sea_orm::ActiveValue::Set(true),
        expires_ms: sea_orm::ActiveValue::Set(None),
        granted_by: sea_orm::ActiveValue::Set(0),
        reason: sea_orm::ActiveValue::Set("HTTP job audit test".into()),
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
            + 900_000;
        NEXT.store(base, Ordering::Relaxed);
    }
    NEXT.fetch_add(100, Ordering::Relaxed)
}
