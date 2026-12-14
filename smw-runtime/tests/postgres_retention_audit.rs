//! 保留清理结果审计的真实 PostgreSQL 测试。设置 SMW_TEST_DATABASE_URL 后运行。

use std::sync::atomic::{AtomicI64, AtomicU32, Ordering};

use sea_orm::{
    ActiveModelTrait, ColumnTrait, Database, EntityTrait, QueryFilter, TransactionTrait,
};
use serde_json::json;
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::retention::{
    self, RETENTION_AUDIT_ACTION, RETENTION_AUDIT_CATEGORY, RETENTION_AUDIT_SOURCE, RetentionPolicy,
};
use smw_runtime::runtime::{StartCommand, WorkflowRuntime};
use smw_runtime::store::{self, NewDefinitionVersion};

const NOW: i64 = 1_760_100_000_000;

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

fn runtime_ids() -> i64 {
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

#[tokio::test]
async fn cleanup_result_audit_is_queryable_by_app_and_keeps_instance() {
    let Some(url) = database_url() else {
        eprintln!("未设置 SMW_TEST_DATABASE_URL，跳过 PostgreSQL 保留审计测试");
        return;
    };
    idworker::setup_id_worker(idworker::IdWorkerConfig::default(), &None).unwrap();

    let db = Database::connect(url).await.unwrap();
    let unique = unique("retention_audit");
    let app = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition = serde_json::from_value(json!({
        "schema_version": 1,
        "app_code": app,
        "process_key": process_key,
        "name": "保留审计测试",
        "states": [
            {"id": "__start", "kind": "initial", "name": "开始"},
            {"id": "waiting", "kind": "simple", "name": "等待"},
            {"id": "done", "kind": "final", "name": "完成"}
        ],
        "transitions": [
            {"id": "start", "source": "__start", "target": "waiting", "trigger": {"kind": "automatic"}},
            {"id": "finish", "source": "waiting", "target": "done", "trigger": {"kind": "event", "event": "finish"}}
        ],
        "actions": []
    }))
    .unwrap();

    let definition_id = runtime_ids();
    let version_id = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(runtime_ids() as u64 + 100),
    );
    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &process_key,
            name: "保留审计测试",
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
    let started = runtime
        .start(
            &tx,
            StartCommand {
                app_code: app.clone(),
                process_key: process_key.clone(),
                definition_version: Some(1),
                command_id: format!("start-{unique}"),
                business_key: Some("retention-audit-business".into()),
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

    let now = NOW + 100_000;
    let policy = RetentionPolicy {
        app_code: Some(app.clone()),
        batch_size: 100,
        max_batches_per_run: 3,
        // 仅清理本实例的旧审计，避免触碰其它类型数据。
        history_retention_ms: 1_000_000_000,
        audit_retention_ms: 1_000,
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
            sea_orm::sea_query::Expr::value(Some(NOW)),
        )
        .filter(smw_api::mo::smw_instance::Column::Id.eq(instance_id))
        .exec(&db)
        .await
        .unwrap();
    let old_audit_id = runtime_ids();
    insert_old_audit(&db, old_audit_id, &app, instance_id, NOW).await;
    let expected_audits = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_audit_log::Column::OccurredMs.lte(now - 1_000))
        .all(&db)
        .await
        .unwrap()
        .len() as u64;
    assert!(expected_audits >= 1);

    let report = retention::cleanup_once(&db, now, &policy).await.unwrap();
    assert_eq!(report.audits, expected_audits);
    assert_eq!(report.transitions, 0);
    assert_eq!(report.jobs, 0);
    assert_eq!(report.commands, 0);
    assert!(
        retention::record_cleanup_audit(&db, now, policy.app_code.as_deref(), report, &policy,)
            .await
            .is_ok()
    );

    let page = retention::retention_report(&db, &app, None, None, 20)
        .await
        .unwrap();
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.limit, 20);
    assert!(!page.has_more);
    let item = &page.items[0];
    assert_eq!(item.app_code, app);
    assert_eq!(item.actor_id, "0");
    assert_eq!(item.occurred_ms, now);
    let detail = item.detail_json.as_ref().unwrap();
    assert_eq!(detail["report"]["audits"], expected_audits);
    assert_eq!(detail["policy"]["app_code"], app);
    assert_eq!(detail["policy"]["cutoff_ms"]["audits"], now - 1_000);

    let audit_id = item.id.parse::<i64>().unwrap();
    let audit = smw_api::mo::smw_audit_log::Entity::find_by_id(audit_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(audit.audit_category, RETENTION_AUDIT_CATEGORY);
    assert_eq!(audit.audit_action, RETENTION_AUDIT_ACTION);
    assert_eq!(audit.source, RETENTION_AUDIT_SOURCE);
    assert_eq!(audit.instance_id, None);
    assert_eq!(audit.actor_id, 0);

    // 同毫秒记录也必须靠 before_id 继续向前翻页，不能在第一页后漏掉。
    retention::record_cleanup_audit(&db, now + 1, Some(&app), report, &policy)
        .await
        .unwrap();
    retention::record_cleanup_audit(&db, now + 1, Some(&app), report, &policy)
        .await
        .unwrap();
    let first = retention::retention_report(&db, &app, None, None, 1)
        .await
        .unwrap();
    assert_eq!(first.items.len(), 1);
    assert!(first.has_more);
    assert_eq!(first.next_before_ms, Some(now + 1));
    let second = retention::retention_report(
        &db,
        &app,
        first.next_before_ms,
        first
            .next_before_id
            .as_deref()
            .map(|id| id.parse().unwrap()),
        1,
    )
    .await
    .unwrap();
    assert_eq!(second.items.len(), 1);
    assert_eq!(second.items[0].occurred_ms, now + 1);
    assert_ne!(second.items[0].id, first.items[0].id);
    let third = retention::retention_report(
        &db,
        &app,
        second.next_before_ms,
        second
            .next_before_id
            .as_deref()
            .map(|id| id.parse().unwrap()),
        1,
    )
    .await
    .unwrap();
    assert_eq!(third.items.len(), 1);
    assert_eq!(third.items[0].occurred_ms, now);

    assert!(
        retention::retention_report(&db, " ", None, None, 20)
            .await
            .is_err()
    );
    assert!(
        retention::retention_report(&db, "*", None, None, 20)
            .await
            .is_err()
    );
    let other = retention::retention_report(&db, &format!("unused_{unique}"), None, None, 20)
        .await
        .unwrap();
    assert!(other.items.is_empty());

    assert!(
        smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
            .one(&db)
            .await
            .unwrap()
            .is_some()
    );
}

async fn insert_old_audit(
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
        audit_action: sea_orm::ActiveValue::Set("RETENTION_AUDIT_TEST".into()),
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
