//! 补偿作业真实 PostgreSQL 测试。

use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use sea_orm::{
    ColumnTrait, Database, DatabaseConnection, EntityTrait, QueryFilter, QueryOrder,
    TransactionTrait,
};
use serde_json::{Value, json};
use smw_runtime::action_worker::{
    ActionExecution, ActionFailure, ActionRegistry, ActionRequest, ActionWorkerConfig,
    JOB_DEAD_LETTER, JOB_PENDING, JOB_RESULT_EVENT_PENDING, JOB_RETRY, JOB_RUNNING, JOB_SKIPPED,
    JOB_SUCCEEDED, RustActionHandler, claim_due_jobs, retry_job, scan_once, skip_job,
};
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::compensation::{
    CompensationCreateAudit, create_for_instance, create_for_instance_manual,
};
use smw_runtime::http_security::HttpTargetPolicy;
use smw_runtime::runtime::StartCommand;
use smw_runtime::store::{self, NewDefinitionVersion};

const NOW: i64 = 1_760_006_000_000;

#[tokio::test]
async fn compensation_jobs_follow_lifo_and_are_idempotent() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("comp_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"补偿测试",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[{"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}}],
        "actions":[
            {"id":"a1","name":"正向1","kind":"rust","handler_code":"a1"},
            {"id":"a2","name":"正向2","kind":"rust","handler_code":"a2"},
            {"id":"c1","name":"补偿1","kind":"rust","handler_code":"c1"},
            {"id":"c2","name":"补偿2","kind":"rust","handler_code":"c2"},
            {"id":"unmapped","name":"无补偿","kind":"rust","handler_code":"u"}
        ],
        "compensations":[
            {"id":"k1","action_id":"a1","compensation_action_id":"c1"},
            {"id":"k2","action_id":"a2","compensation_action_id":"c2"}
        ]
    })).unwrap();
    let runtime = smw_runtime::runtime::WorkflowRuntime::new(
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
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    tx.commit().await.unwrap();

    // 直接插入三条成功正向作业，模拟按完成顺序 a1/a2/unmapped。
    for (index, action) in ["a1", "a2", "unmapped"].into_iter().enumerate() {
        let job_id = ids + 100 + index as i64;
        insert_success_job(
            &db,
            job_id,
            &app,
            instance_id,
            ids + 1,
            action,
            NOW + index as i64,
        )
        .await;
    }
    let tx = db.begin().await.unwrap();
    let first = create_for_instance(&tx, instance_id, || Ok(runtime_ids()), NOW + 10)
        .await
        .unwrap();
    assert_eq!(first.len(), 2, "只有映射了补偿的两个动作生成作业");
    tx.commit().await.unwrap();
    let jobs = smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_job::Column::JobKind.eq(4))
        .order_by_asc(smw_api::mo::smw_job::Column::NextAttemptMs)
        .all(&db)
        .await
        .unwrap();
    assert_eq!(jobs.len(), 2);
    assert_eq!(jobs[0].action_id.as_deref(), Some("c2"), "LIFO: a2 先补偿");
    assert_eq!(jobs[1].action_id.as_deref(), Some("c1"));
    assert!(jobs[0].compensation_for_job_id.unwrap() > 0);

    let tx = db.begin().await.unwrap();
    let second = create_for_instance(&tx, instance_id, || Ok(runtime_ids()), NOW + 20)
        .await
        .unwrap();
    assert!(second.is_empty(), "重复触发依靠固定幂等键不新增补偿作业");
    tx.commit().await.unwrap();
    let count = smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_job::Column::JobKind.eq(4))
        .count(&db)
        .await
        .unwrap();
    assert_eq!(count, 2);
    let skips = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq("COMPENSATION_SKIPPED"))
        .all(&db)
        .await
        .unwrap();
    assert_eq!(skips.len(), 1);
}

#[tokio::test]
async fn manual_compensation_creation_audits_actor_reason_and_atomic_rollback() {
    let Some(db) = connect_for_rank_test().await else {
        return;
    };
    let app = format!("app_manual_audit_{}_{}", std::process::id(), NOW);
    let (instance_id, version_id) = create_compensation_domain_probe(&db, &app).await;
    let source_id = runtime_ids();
    insert_success_job(&db, source_id, &app, instance_id, version_id, "a1", NOW).await;
    let command_record_id = source_id + 7;
    smw_api::mo::smw_command::ActiveModel {
        id: sea_orm::ActiveValue::Set(command_record_id),
        app_code: sea_orm::ActiveValue::Set(app.clone()),
        command_id: sea_orm::ActiveValue::Set(format!("manual-audit-command-{source_id}")),
        instance_id: sea_orm::ActiveValue::Set(Some(instance_id)),
        command_type: sea_orm::ActiveValue::Set(2),
        expected_revision: sea_orm::ActiveValue::Set(None),
        payload_hash: sea_orm::ActiveValue::Set("manual-audit".into()),
        request_json: sea_orm::ActiveValue::Set(json!({})),
        actor_json: sea_orm::ActiveValue::Set(json!({"user_id":0})),
        command_status: sea_orm::ActiveValue::Set(3),
        result_json: sea_orm::ActiveValue::Set(None),
        error_code: sea_orm::ActiveValue::Set(None),
        error_message: sea_orm::ActiveValue::Set(None),
        source: sea_orm::ActiveValue::Set("test".into()),
        operator_id: sea_orm::ActiveValue::Set(0),
        attempt_count: sea_orm::ActiveValue::Set(1),
        lease_owner: sea_orm::ActiveValue::Set(None),
        lease_until_ms: sea_orm::ActiveValue::Set(None),
        started_ms: sea_orm::ActiveValue::Set(Some(NOW)),
        heartbeat_ms: sea_orm::ActiveValue::Set(None),
        finished_ms: sea_orm::ActiveValue::Set(Some(NOW)),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(NOW),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(NOW),
    }
    .insert(&db)
    .await
    .unwrap();
    smw_api::mo::smw_job::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_job::Column::CommandRecordId,
            sea_orm::sea_query::Expr::value(command_record_id),
        )
        .filter(smw_api::mo::smw_job::Column::Id.eq(source_id))
        .exec(&db)
        .await
        .unwrap();

    let alloc_base = runtime_ids();
    let mut allocated = 0_i64;
    let mut alloc = || {
        allocated += 1;
        Ok(alloc_base + allocated)
    };
    let tx = db.begin().await.unwrap();
    let first = create_for_instance_manual(
        &tx,
        &app,
        instance_id,
        CompensationCreateAudit {
            audit_id: alloc_base,
            actor_id: 42,
            actor_subject: "user:42",
            reason: "  人工确认需要回滚  ",
        },
        &mut alloc,
        NOW + 10,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(first.job_ids.len(), 1);
    assert!(first.existing_job_ids.is_empty());
    let compensation_id = first.job_ids[0];

    let audits = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq("COMPENSATION_CREATED"))
        .all(&db)
        .await
        .unwrap();
    assert_eq!(audits.len(), 1);
    let audit = &audits[0];
    assert_eq!(audit.actor_id, 42);
    assert_eq!(audit.actor_subject.as_deref(), Some("user:42"));
    assert_eq!(audit.reason.as_deref(), Some("人工确认需要回滚"));
    assert_eq!(audit.audit_category, 7);
    assert_eq!(audit.definition_version_id, Some(version_id));
    assert_eq!(audit.command_record_id, Some(command_record_id));
    assert_eq!(
        audit.detail_json.as_ref().unwrap()["source_job_ids"],
        json!([source_id.to_string()])
    );
    assert_eq!(
        audit.detail_json.as_ref().unwrap()["command_record_ids"],
        json!([command_record_id.to_string()])
    );
    assert_eq!(audit.before_json.as_ref().unwrap()["count"], json!(0));
    assert_eq!(
        audit.after_json.as_ref().unwrap()["created_job_ids"],
        json!([compensation_id.to_string()])
    );
    assert_eq!(
        audit.after_json.as_ref().unwrap()["job_ids"],
        json!([compensation_id.to_string()])
    );

    // 重复请求不新增来源作业，但每次成功请求都保留独立审计与既有 ID。
    let second_audit_id = alloc_base + 100;
    let tx = db.begin().await.unwrap();
    let second = create_for_instance_manual(
        &tx,
        &app,
        instance_id,
        CompensationCreateAudit {
            audit_id: second_audit_id,
            actor_id: 43,
            actor_subject: "service:order-worker",
            reason: "重复请求也必须留痕",
        },
        &mut alloc,
        NOW + 20,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    assert!(second.job_ids.is_empty());
    assert_eq!(second.existing_job_ids, vec![compensation_id]);
    let audits = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq("COMPENSATION_CREATED"))
        .order_by_asc(smw_api::mo::smw_audit_log::Column::OccurredMs)
        .all(&db)
        .await
        .unwrap();
    assert_eq!(audits.len(), 2);
    assert_eq!(audits[1].actor_id, 43);
    assert_eq!(
        audits[1].after_json.as_ref().unwrap()["created_count"],
        json!(0)
    );
    assert_eq!(
        audits[1].after_json.as_ref().unwrap()["existing_job_ids"],
        json!([compensation_id.to_string()])
    );

    let before_rejected = compensation_rows(&db, instance_id).await.len();
    let tx = db.begin().await.unwrap();
    let empty_reason = create_for_instance_manual(
        &tx,
        &app,
        instance_id,
        CompensationCreateAudit {
            audit_id: alloc_base + 101,
            actor_id: 42,
            actor_subject: "user:42",
            reason: "   ",
        },
        &mut alloc,
        NOW + 30,
    )
    .await;
    assert!(empty_reason.is_err(), "空原因必须在写计划前拒绝");
    tx.rollback().await.unwrap();

    let tx = db.begin().await.unwrap();
    let too_long_reason = "😀".repeat(501);
    let too_long = create_for_instance_manual(
        &tx,
        &app,
        instance_id,
        CompensationCreateAudit {
            audit_id: alloc_base + 103,
            actor_id: 42,
            actor_subject: "user:42",
            reason: &too_long_reason,
        },
        &mut alloc,
        NOW + 31,
    )
    .await;
    assert!(too_long.is_err(), "超过 500 个 Unicode 字符必须拒绝");
    tx.rollback().await.unwrap();
    assert_eq!(
        compensation_rows(&db, instance_id).await.len(),
        before_rejected,
        "超长原因不得创建计划"
    );

    let tx = db.begin().await.unwrap();
    let emoji_reason = "😀".repeat(300);
    let emoji_accepted = create_for_instance_manual(
        &tx,
        &app,
        instance_id,
        CompensationCreateAudit {
            audit_id: alloc_base + 104,
            actor_id: 42,
            actor_subject: "user:42",
            reason: &emoji_reason,
        },
        &mut alloc,
        NOW + 32,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    assert!(
        emoji_accepted.job_ids.is_empty(),
        "来源已去重，但请求应通过"
    );
    let emoji_audit = smw_api::mo::smw_audit_log::Entity::find_by_id(alloc_base + 104)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(emoji_audit.reason.as_deref(), Some(emoji_reason.as_str()));

    let tx = db.begin().await.unwrap();
    let forbidden = create_for_instance_manual(
        &tx,
        "other-app",
        instance_id,
        CompensationCreateAudit {
            audit_id: alloc_base + 102,
            actor_id: 42,
            actor_subject: "user:42",
            reason: "跨应用",
        },
        &mut alloc,
        NOW + 30,
    )
    .await;
    assert_eq!(forbidden.unwrap_err().code(), "SMW_APP_DOMAIN_FORBIDDEN");
    tx.rollback().await.unwrap();
    assert_eq!(
        compensation_rows(&db, instance_id).await.len(),
        before_rejected
    );

    // 人为让审计 ID 冲突：计划 INSERT 已执行，随后审计失败，整个事务回滚。
    let source_id_2 = runtime_ids();
    insert_success_job(
        &db,
        source_id_2,
        &app,
        instance_id,
        version_id,
        "a2",
        NOW + 2,
    )
    .await;
    let tx = db.begin().await.unwrap();
    let duplicate_audit = create_for_instance_manual(
        &tx,
        &app,
        instance_id,
        CompensationCreateAudit {
            audit_id: audit.id,
            actor_id: 42,
            actor_subject: "user:42",
            reason: "审计冲突必须回滚计划",
        },
        &mut alloc,
        NOW + 40,
    )
    .await;
    assert!(duplicate_audit.is_err(), "重复审计主键必须使整笔请求失败");
    tx.rollback().await.unwrap();
    assert_eq!(
        compensation_rows(&db, instance_id).await.len(),
        before_rejected,
        "回滚不得留下第三个补偿作业"
    );
    let created_audits = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq("COMPENSATION_CREATED"))
        .count(&db)
        .await
        .unwrap();
    assert_eq!(
        created_audits, 3,
        "失败请求不能留下成功审计；emoji 合法请求应留痕"
    );

    // 自动规划仍走 system 路径，不产生 COMPENSATION_CREATED 人工审计。
    let source_id_3 = runtime_ids();
    insert_success_job(
        &db,
        source_id_3,
        &app,
        instance_id,
        version_id,
        "a1",
        NOW + 3,
    )
    .await;
    let tx = db.begin().await.unwrap();
    create_for_instance(&tx, instance_id, &mut alloc, NOW + 50)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let automatic_audits = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq("COMPENSATION_CREATED"))
        .count(&db)
        .await
        .unwrap();
    assert_eq!(automatic_audits, 3);
}

#[test]
fn compensation_reason_whitespace_contract_matches_shared_vectors() {
    let vectors: Value = serde_json::from_str(include_str!(
        "../../smw-web/src/pages/compensationReasonVectors.json"
    ))
    .unwrap();
    let whitespace = vectors["whiteSpaceCodePoints"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_u64().unwrap() as u32)
        .collect::<Vec<_>>();
    let not_whitespace = vectors["notWhiteSpaceCodePoints"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_u64().unwrap() as u32)
        .collect::<Vec<_>>();
    for cp in whitespace {
        let ch = char::from_u32(cp).unwrap();
        assert!(
            smw_runtime::compensation::is_compensation_reason_whitespace(ch),
            "U+{cp:04X}"
        );
        assert_eq!(
            smw_runtime::compensation::normalize_compensation_reason(&format!("{ch}原因{ch}")),
            "原因"
        );
    }
    for cp in not_whitespace {
        let ch = char::from_u32(cp).unwrap();
        assert!(
            !smw_runtime::compensation::is_compensation_reason_whitespace(ch),
            "U+{cp:04X}"
        );
        let input = format!("{ch}原因{ch}");
        assert_eq!(
            smw_runtime::compensation::normalize_compensation_reason(&input),
            input
        );
    }
    for sample in vectors["samples"].as_array().unwrap() {
        let raw = sample["raw"].as_str().unwrap();
        let normalized = sample["normalized"].as_str().unwrap();
        assert_eq!(
            smw_runtime::compensation::normalize_compensation_reason(raw),
            normalized,
            "{}",
            sample["name"]
        );
        assert_eq!(
            normalized.chars().count(),
            sample["length"].as_u64().unwrap() as usize
        );
    }
}

#[tokio::test]
async fn manual_compensation_reason_unicode_boundaries_are_normalized_in_audit() {
    let Some(db) = connect_for_rank_test().await else {
        return;
    };
    let app = format!("app_reason_unicode_{}_{}", std::process::id(), NOW);
    let (instance_id, version_id) = create_compensation_domain_probe(&db, &app).await;
    insert_success_job(&db, runtime_ids(), &app, instance_id, version_id, "a1", NOW).await;
    let base = runtime_ids();
    let mut allocated = 0_i64;
    let mut next_id = || {
        allocated += 1;
        Ok(base + allocated)
    };

    let n85_reason = format!(" \u{0085}{}\u{0085} ", "x".repeat(500));
    let tx = db.begin().await.unwrap();
    create_for_instance_manual(
        &tx,
        &app,
        instance_id,
        CompensationCreateAudit {
            audit_id: base,
            actor_id: 42,
            actor_subject: "user:42",
            reason: &n85_reason,
        },
        &mut next_id,
        NOW,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let audit = smw_api::mo::smw_audit_log::Entity::find_by_id(base)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(audit.reason.as_deref(), Some("x".repeat(500).as_str()));

    let before = compensation_rows(&db, instance_id).await.len();
    let bom_too_long = format!("\u{FEFF}{}\u{FEFF}", "x".repeat(500));
    let tx = db.begin().await.unwrap();
    let rejected = create_for_instance_manual(
        &tx,
        &app,
        instance_id,
        CompensationCreateAudit {
            audit_id: base + 10,
            actor_id: 42,
            actor_subject: "user:42",
            reason: &bom_too_long,
        },
        &mut next_id,
        NOW + 1,
    )
    .await;
    assert!(rejected.is_err(), "U+FEFF 不属于首尾空白，502 字符必须拒绝");
    tx.rollback().await.unwrap();
    assert_eq!(compensation_rows(&db, instance_id).await.len(), before);
    assert!(
        smw_api::mo::smw_audit_log::Entity::find_by_id(base + 10)
            .one(&db)
            .await
            .unwrap()
            .is_none()
    );

    let tx = db.begin().await.unwrap();
    create_for_instance_manual(
        &tx,
        &app,
        instance_id,
        CompensationCreateAudit {
            audit_id: base + 11,
            actor_id: 42,
            actor_subject: "user:42",
            reason: "\u{FEFF}",
        },
        &mut next_id,
        NOW + 2,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let bom_audit = smw_api::mo::smw_audit_log::Entity::find_by_id(base + 11)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(bom_audit.reason.as_deref(), Some("\u{FEFF}"));

    let tx = db.begin().await.unwrap();
    let only_n85 = create_for_instance_manual(
        &tx,
        &app,
        instance_id,
        CompensationCreateAudit {
            audit_id: base + 12,
            actor_id: 42,
            actor_subject: "user:42",
            reason: " \u{0085} ",
        },
        &mut next_id,
        NOW + 3,
    )
    .await;
    assert!(only_n85.is_err(), "统一集合内的纯空白必须视为空原因");
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn compensation_claim_is_strictly_serial_until_predecessor_succeeds_or_skips() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("comp_serial_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let version_id = ids + 1;
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"串行补偿",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"}
        ],
        "transitions":[{"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}}],
        "actions":[
            {"id":"a1","name":"正向1","kind":"rust","handler_code":"a1"},
            {"id":"a2","name":"正向2","kind":"rust","handler_code":"a2"},
            {"id":"c1","name":"补偿1","kind":"rust","handler_code":"c1"},
            {"id":"c2","name":"补偿2","kind":"rust","handler_code":"c2"}
        ],
        "compensations":[
            {"id":"k1","action_id":"a1","compensation_action_id":"c1"},
            {"id":"k2","action_id":"a2","compensation_action_id":"c2"}
        ]
    })).unwrap();
    let runtime = runtime_for_claim_test(ids);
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
            id: version_id,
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
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    tx.commit().await.unwrap();

    let a1 = ids + 100;
    let a2 = ids + 101;
    insert_success_job(&db, a1, &app, instance_id, version_id, "a1", NOW + 1).await;
    insert_success_job(&db, a2, &app, instance_id, version_id, "a2", NOW + 2).await;
    let tx = db.begin().await.unwrap();
    create_for_instance(&tx, instance_id, || Ok(runtime_ids()), NOW + 10)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let compensations = compensation_rows(&db, instance_id).await;
    let c1 = compensations
        .iter()
        .find(|job| job.action_id.as_deref() == Some("c1"))
        .unwrap();
    let c2 = compensations
        .iter()
        .find(|job| job.action_id.as_deref() == Some("c2"))
        .unwrap();

    let claim = || async {
        let tx = db.begin().await.unwrap();
        let jobs = claim_due_jobs(
            &tx,
            NOW + 1_000,
            NOW + 60_000,
            "serial-test",
            20,
            Some(&app),
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
        jobs
    };
    let (claim_a, claim_b) = tokio::join!(
        claim_in_tx(&db, &app, "serial-a"),
        claim_in_tx(&db, &app, "serial-b")
    );
    let mut claimed = [claim_a.unwrap(), claim_b.unwrap()].concat();
    assert_eq!(
        claimed.len(),
        1,
        "两个 worker 并发只能有一个领到 LIFO 第一项"
    );
    assert_eq!(claimed.pop().unwrap().id, c2.id);
    assert!(claim().await.is_empty(), "c2 running 时 c1 不可领取");

    for status in [
        JOB_RETRY,
        JOB_DEAD_LETTER,
        smw_runtime::compensation::COMPENSATION_PAUSED,
        smw_runtime::compensation::COMPENSATION_NEEDS_CONFIRMATION,
    ] {
        set_job_status(&db, c2.id, status).await;
        let claimed = claim().await;
        assert!(
            claimed.iter().all(|job| job.id != c1.id),
            "前项 status={status} 时只能重试/处理 c2，绝不能领取后继 c1: {:?}",
            claimed.iter().map(|job| job.id).collect::<Vec<_>>()
        );
    }

    set_job_status(&db, c2.id, JOB_SUCCEEDED).await;
    let claimed = claim().await;
    assert_eq!(claimed.len(), 1, "前项成功后放行 c1");
    assert_eq!(claimed[0].id, c1.id);
    set_job_status(&db, c1.id, JOB_PENDING).await;

    // 第二项单独构造“前项人工跳过”路径：c2 再次成为未完成前项时阻塞，
    // skip 成功后 c1 可领取。这里只验证领取谓词，不重复管理员 API 测试。
    set_job_status(&db, c2.id, JOB_PENDING).await;
    set_job_status(&db, c1.id, JOB_PENDING).await;
    assert_eq!(claim().await.len(), 1);
    set_job_status(&db, c2.id, JOB_SKIPPED).await;
    let claimed = claim().await;
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].id, c1.id);
}

#[tokio::test]
async fn null_finished_rank_matches_claim_and_predecessor_is_instance_scoped() {
    let Some(db) = connect_for_rank_test().await else {
        return;
    };
    let unique = format!("comp_rank_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let version_id = ids + 1;
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"完成 rank",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"}
        ],
        "transitions":[{"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}}],
        "actions":[
            {"id":"a1","name":"正向1","kind":"rust","handler_code":"a1"},
            {"id":"a2","name":"正向2","kind":"rust","handler_code":"a2"},
            {"id":"a3","name":"增量正向3","kind":"rust","handler_code":"a3"},
            {"id":"c1","name":"补偿1","kind":"rust","handler_code":"c1"},
            {"id":"c2","name":"补偿2","kind":"rust","handler_code":"c2"},
            {"id":"c3","name":"增量补偿3","kind":"rust","handler_code":"c3"}
        ],
        "compensations":[
            {"id":"k1","action_id":"a1","compensation_action_id":"c1"},
            {"id":"k2","action_id":"a2","compensation_action_id":"c2"},
            {"id":"k3","action_id":"a3","compensation_action_id":"c3"}
        ]
    })).unwrap();
    let runtime = runtime_for_claim_test(ids);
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
            id: version_id,
            definition_id: ids,
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let mut instance_ids = Vec::new();
    for suffix in ["one", "two"] {
        let started = runtime
            .start(
                &db,
                StartCommand {
                    app_code: app.clone(),
                    process_key: key.clone(),
                    definition_version: Some(1),
                    command_id: format!("start-{unique}-{suffix}"),
                    business_key: None,
                    input: json!({}),
                    variables: json!({}),
                    depth: Some(0),
                },
                &ActorContext::user(0),
            )
            .await
            .unwrap();
        instance_ids.push(
            started.result["instance_id"]
                .as_str()
                .unwrap()
                .parse::<i64>()
                .unwrap(),
        );
    }

    for instance_id in &instance_ids {
        let a1 = runtime_ids();
        let a2 = runtime_ids();
        insert_success_job(&db, a1, &app, *instance_id, version_id, "a1", NOW).await;
        insert_success_job(&db, a2, &app, *instance_id, version_id, "a2", NOW + 1).await;
        for source_id in [a1, a2] {
            smw_api::mo::smw_job::Entity::update_many()
                .col_expr(
                    smw_api::mo::smw_job::Column::CreateMs,
                    sea_orm::sea_query::Expr::value(100),
                )
                .filter(smw_api::mo::smw_job::Column::Id.eq(source_id))
                .exec(&db)
                .await
                .unwrap();
        }
        smw_api::mo::smw_job::Entity::update_many()
            .col_expr(
                smw_api::mo::smw_job::Column::FinishedMs,
                sea_orm::sea_query::Expr::value(Option::<i64>::None),
            )
            .filter(smw_api::mo::smw_job::Column::Id.eq(a1))
            .exec(&db)
            .await
            .unwrap();
        smw_api::mo::smw_job::Entity::update_many()
            .col_expr(
                smw_api::mo::smw_job::Column::FinishedMs,
                sea_orm::sea_query::Expr::value(Some(100_i64)),
            )
            .filter(smw_api::mo::smw_job::Column::Id.eq(a2))
            .exec(&db)
            .await
            .unwrap();
        let tx = db.begin().await.unwrap();
        create_for_instance(&tx, *instance_id, || Ok(runtime_ids()), NOW + 10)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }

    let rows_one = compensation_rows(&db, instance_ids[0]).await;
    let rows_two = compensation_rows(&db, instance_ids[1]).await;
    let c1_one = rows_one
        .iter()
        .find(|job| job.action_id.as_deref() == Some("c1"))
        .unwrap()
        .clone();
    let c2_one = rows_one
        .iter()
        .find(|job| job.action_id.as_deref() == Some("c2"))
        .unwrap()
        .clone();
    let c1_two = rows_two
        .iter()
        .find(|job| job.action_id.as_deref() == Some("c1"))
        .unwrap()
        .clone();
    let c2_two = rows_two
        .iter()
        .find(|job| job.action_id.as_deref() == Some("c2"))
        .unwrap()
        .clone();
    assert!(
        c2_one.next_attempt_ms < c1_one.next_attempt_ms,
        "计划必须把 rank 更大的 c2 排在前面"
    );
    assert!(c2_two.next_attempt_ms < c1_two.next_attempt_ms);

    let claimed = claim_in_tx_at(&db, &app, "rank-a", NOW + 1_000).await;
    let ids_claimed = claimed.iter().map(|job| job.id).collect::<Vec<_>>();
    assert!(ids_claimed.contains(&c2_one.id) && ids_claimed.contains(&c2_two.id));
    assert!(!ids_claimed.contains(&c1_one.id) && !ids_claimed.contains(&c1_two.id));

    set_job_status(&db, c2_one.id, JOB_SUCCEEDED).await;
    let claimed = claim_in_tx_at(&db, &app, "rank-b", NOW + 2_000).await;
    let ids_claimed = claimed.iter().map(|job| job.id).collect::<Vec<_>>();
    assert!(
        ids_claimed.contains(&c1_one.id),
        "另一实例 c2 不得阻塞本实例"
    );
    assert!(
        !ids_claimed.contains(&c1_two.id),
        "同实例 c2 running 必须继续阻塞 c1"
    );

    // I-27：c1_one 正在执行时增量加入更晚成功的 a3/c3。c3 没有更高前项，
    // 但同实例已有 running 补偿，仍不得与 c1 并行。
    let a3 = runtime_ids();
    insert_success_job(&db, a3, &app, instance_ids[0], version_id, "a3", NOW + 100).await;
    let tx = db.begin().await.unwrap();
    let planned = create_for_instance(&tx, instance_ids[0], || Ok(runtime_ids()), NOW + 100)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let rows_one = compensation_rows(&db, instance_ids[0]).await;
    let c3_one = rows_one
        .iter()
        .find(|job| job.action_id.as_deref() == Some("c3"))
        .unwrap()
        .clone();
    assert!(planned.contains(&c3_one.id));
    let blocked = claim_in_tx_at(&db, &app, "rank-c", NOW + 3_000).await;
    assert!(
        !blocked.iter().any(|job| job.id == c3_one.id),
        "running c1 时增量 c3 不得领取"
    );

    set_job_status(&db, c1_one.id, JOB_SUCCEEDED).await;
    let claimed = claim_in_tx_at(&db, &app, "rank-d", NOW + 4_000).await;
    assert!(
        claimed.iter().any(|job| job.id == c3_one.id),
        "c1 完成后 c3 应可按 LIFO 领取"
    );
}

async fn claim_in_tx_at(
    db: &DatabaseConnection,
    app: &str,
    owner: &str,
    now: i64,
) -> Vec<smw_api::mo::smw_job::Model> {
    let tx = db.begin().await.unwrap();
    let jobs = claim_due_jobs(&tx, now, now + 60_000, owner, 20, Some(app))
        .await
        .unwrap();
    tx.commit().await.unwrap();
    jobs
}

async fn claim_in_tx(
    db: &DatabaseConnection,
    app: &str,
    owner: &str,
) -> Result<Vec<smw_api::mo::smw_job::Model>, smw_runtime::WorkflowError> {
    let tx = db.begin().await?;
    let jobs = claim_due_jobs(&tx, NOW + 1_000, NOW + 60_000, owner, 20, Some(app)).await?;
    tx.commit().await?;
    Ok(jobs)
}

#[tokio::test]
async fn uncommitted_claim_serializes_and_legacy_null_source_still_blocked_by_running() {
    let Some(db) = connect_for_rank_test().await else {
        return;
    };
    let unique = format!("comp_tx_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let version_id = ids + 1;
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"领取事务",
        "states":[{"id":"__start","kind":"initial","name":"开始"},{"id":"waiting","kind":"simple","name":"等待"}],
        "transitions":[{"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}}],
        "actions":[
            {"id":"a1","name":"正向1","kind":"rust","handler_code":"a1"},
            {"id":"a2","name":"正向2","kind":"rust","handler_code":"a2"},
            {"id":"c1","name":"补偿1","kind":"rust","handler_code":"c1"},
            {"id":"c2","name":"补偿2","kind":"rust","handler_code":"c2"}
        ],
        "compensations":[
            {"id":"k1","action_id":"a1","compensation_action_id":"c1"},
            {"id":"k2","action_id":"a2","compensation_action_id":"c2"}
        ]
    })).unwrap();
    let runtime = runtime_for_claim_test(ids);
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
            id: version_id,
            definition_id: ids,
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let started = runtime
        .start(
            &db,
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
    let a1 = runtime_ids();
    let a2 = runtime_ids();
    insert_success_job(&db, a1, &app, instance_id, version_id, "a1", NOW).await;
    insert_success_job(&db, a2, &app, instance_id, version_id, "a2", NOW + 1).await;
    let tx = db.begin().await.unwrap();
    create_for_instance(&tx, instance_id, || Ok(runtime_ids()), NOW + 10)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let rows = compensation_rows(&db, instance_id).await;
    let c1 = rows
        .iter()
        .find(|job| job.action_id.as_deref() == Some("c1"))
        .unwrap();
    let c2 = rows
        .iter()
        .find(|job| job.action_id.as_deref() == Some("c2"))
        .unwrap();

    // A 开启领取事务但不提交；B 的同实例领取必须等待实例 advisory lock。
    let tx_a = db.begin().await.unwrap();
    let claimed_a = claim_due_jobs(&tx_a, NOW + 1_000, NOW + 60_000, "tx-a", 20, Some(&app))
        .await
        .unwrap();
    assert_eq!(claimed_a.len(), 1);
    assert_eq!(claimed_a[0].id, c2.id);
    let db_b = db.clone();
    let app_b = app.clone();
    let pending_b = tokio::spawn(async move {
        let tx_b = db_b.begin().await.unwrap();
        let result = claim_due_jobs(&tx_b, NOW + 1_000, NOW + 60_000, "tx-b", 20, Some(&app_b))
            .await
            .unwrap();
        tx_b.commit().await.unwrap();
        result
    });
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(!pending_b.is_finished(), "A 未提交时 B 不应完成同实例领取");
    tx_a.commit().await.unwrap();
    let claimed_b = tokio::time::timeout(std::time::Duration::from_secs(10), pending_b)
        .await
        .unwrap()
        .unwrap();
    assert!(
        claimed_b.iter().all(|job| job.id != c1.id),
        "A 提交后 B 必须看到 running 并拒绝 c1"
    );

    // 无 source 的历史补偿豁免 rank，但不豁免 running 互斥。
    let legacy_id = runtime_ids();
    smw_api::mo::smw_job::ActiveModel {
        id: sea_orm::ActiveValue::Set(legacy_id),
        app_code: sea_orm::ActiveValue::Set(app.clone()),
        instance_id: sea_orm::ActiveValue::Set(instance_id),
        definition_version_id: sea_orm::ActiveValue::Set(version_id),
        job_kind: sea_orm::ActiveValue::Set(4),
        job_status: sea_orm::ActiveValue::Set(JOB_PENDING),
        action_id: sea_orm::ActiveValue::Set(Some("legacy".into())),
        idempotency_key: sea_orm::ActiveValue::Set(format!("legacy-{legacy_id}")),
        request_json: sea_orm::ActiveValue::Set(Some(json!({}))),
        attempt_count: sea_orm::ActiveValue::Set(0),
        max_attempts: sea_orm::ActiveValue::Set(3),
        next_attempt_ms: sea_orm::ActiveValue::Set(Some(NOW + 1_000)),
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
    // 先结束 c1/c2，在没有 running 或其他候选竞争时验证无 source 旧数据
    // 仍可领取；随后重置 legacy 为 pending、c2 为 running 验证互斥。
    set_job_status(&db, c1.id, JOB_SUCCEEDED).await;
    set_job_status(&db, c2.id, JOB_SUCCEEDED).await;
    let claimed = claim_in_tx_at(&db, &app, "legacy-allowed", NOW + 2_000).await;
    assert!(claimed.iter().any(|job| job.id == legacy_id));
    set_job_status(&db, legacy_id, JOB_PENDING).await;
    set_job_status(&db, c2.id, JOB_RUNNING).await;
    let blocked = claim_in_tx_at(&db, &app, "legacy-blocked", NOW + 3_000).await;
    assert!(blocked.iter().all(|job| job.id != legacy_id));
}

#[tokio::test]
async fn empty_prequery_domain_lock_covers_later_committed_plain_action() {
    let Some(db) = connect_for_rank_test().await else {
        return;
    };
    let app = format!("app_domain_{}_{}", std::process::id(), NOW);

    // 本用例只证明普通到期动作（job_kind=3）在 A 持锁期间提交后，
    // 等待者 B 能在获锁后的新查询中看到它。它不创建也不声称覆盖
    // create_for_instance 生成的 job_kind=4 补偿计划；真实计划见下一个用例。

    // A 的领取事务在查询前取得域锁；即使没有任何作业也不例外。
    let tx_a = db.begin().await.unwrap();
    let empty = claim_due_jobs(&tx_a, NOW + 1_000, NOW + 60_000, "domain-a", 20, Some(&app))
        .await
        .unwrap();
    assert!(empty.is_empty());

    let db_b = db.clone();
    let app_b = app.clone();
    let pending_b = tokio::spawn(async move {
        let tx = db_b.begin().await.unwrap();
        let result =
            claim_due_jobs(&tx, NOW + 1_000, NOW + 60_000, "domain-b", 20, Some(&app_b)).await;
        tx.commit().await.unwrap();
        result
    });
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(!pending_b.is_finished(), "空域预查询也必须持有领取域锁");

    // global/app 共用同一领取域；另一 app 的领取也会等待，但不会读到
    // app 的作业（其查询仍按 app_code 过滤）。
    let other = format!("{app}_other");
    let db_other = db.clone();
    let other_task = tokio::spawn(async move { claim_in_tx(&db_other, &other, "other").await });
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!other_task.is_finished(), "所有 app 必须共享互斥域");
    // A 持锁期间由第三连接真实插入并提交一个到期普通作业（job_kind=3）。
    // B 必须等锁，并在 A 提交后的新查询中看到该行；普通动作不被
    // compensation guard 过滤，本断言与 job_kind=4 补偿计划无关。
    let inserted_id = runtime_ids();
    let probe = create_rank_probe_instance(&db, &app).await;
    let tx_c = db.begin().await.unwrap();
    insert_probe_action(&tx_c, inserted_id, &app, probe.0, probe.1, NOW + 1_000).await;
    tx_c.commit().await.unwrap();

    tx_a.commit().await.unwrap();
    let other_result = tokio::time::timeout(Duration::from_secs(5), other_task)
        .await
        .unwrap()
        .unwrap();
    assert!(other_result.unwrap().is_empty());

    let after = tokio::time::timeout(Duration::from_secs(10), pending_b)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(
        after.iter().any(|job| job.id == inserted_id),
        "等待者获锁后必须看见持锁期间提交的新作业"
    );
}

#[tokio::test]
async fn empty_prequery_domain_lock_covers_later_real_compensation_plan() {
    let Some(db) = connect_for_rank_test().await else {
        return;
    };
    let unique = format!("app_real_domain_{}_{}", std::process::id(), NOW);
    let app = unique;
    let (instance_id, version_id) = create_compensation_domain_probe(&db, &app).await;
    let source_a1 = runtime_ids();
    let source_a2 = runtime_ids();

    // A 在任何来源动作和补偿计划出现之前执行空域预查询，但仍须持有
    // 全局领取域锁直到事务提交。不断言整个 app 为空，只关注本实例。
    let tx_a = db.begin().await.unwrap();
    let before = claim_due_jobs(
        &tx_a,
        NOW + 1_000,
        NOW + 60_000,
        "real-domain-a",
        20,
        Some(&app),
    )
    .await
    .unwrap();
    assert!(
        before.iter().all(|job| job.instance_id != instance_id),
        "A 预查询时本实例还没有可领取作业"
    );

    let db_b = db.clone();
    let app_b = app.clone();
    let pending_b = tokio::spawn(async move {
        let tx = db_b.begin().await.unwrap();
        let result = claim_due_jobs(
            &tx,
            NOW + 1_000,
            NOW + 60_000,
            "real-domain-b",
            20,
            Some(&app_b),
        )
        .await;
        tx.commit().await.unwrap();
        result
    });
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(!pending_b.is_finished(), "A 持锁时 B 必须等待");

    // 第三连接在 A 持锁期间提交两个真实成功的正向来源动作，并调用
    // create_for_instance 生成、提交真实补偿计划。这里不手写 job_kind=4。
    let tx_c = db.begin().await.unwrap();
    insert_success_job(
        &tx_c,
        source_a1,
        &app,
        instance_id,
        version_id,
        "a1",
        NOW + 1,
    )
    .await;
    insert_success_job(
        &tx_c,
        source_a2,
        &app,
        instance_id,
        version_id,
        "a2",
        NOW + 2,
    )
    .await;
    let planned = create_for_instance(&tx_c, instance_id, || Ok(runtime_ids()), NOW + 10)
        .await
        .unwrap();
    assert_eq!(planned.len(), 2, "两个已映射来源各生成一条补偿");
    tx_c.commit().await.unwrap();

    // C 已提交而 A 尚未提交：B 仍未完成，直接证明计划在 A 持锁期间
    // 已经提交，且等待者不能在 A 释放域锁前完成候选查询/领取。
    assert!(
        !pending_b.is_finished(),
        "补偿计划提交后 A 仍持锁，B 必须继续等待"
    );

    let rows = compensation_rows(&db, instance_id).await;
    assert_eq!(rows.len(), 2);
    let c1 = rows
        .iter()
        .find(|job| job.action_id.as_deref() == Some("c1"))
        .expect("真实计划必须包含 c1");
    let c2 = rows
        .iter()
        .find(|job| job.action_id.as_deref() == Some("c2"))
        .expect("真实计划必须包含 c2");
    assert_eq!(c1.job_kind, 4);
    assert_eq!(c2.job_kind, 4);
    assert_eq!(c1.compensation_for_job_id, Some(source_a1));
    assert_eq!(c2.compensation_for_job_id, Some(source_a2));
    assert_eq!(c1.idempotency_key, format!("compensate:{source_a1}"));
    assert_eq!(c2.idempotency_key, format!("compensate:{source_a2}"));
    assert!(planned.contains(&c1.id) && planned.contains(&c2.id));
    assert!(
        c2.next_attempt_ms < c1.next_attempt_ms,
        "后完成的 a2 对应 c2，LIFO 排名必须早于 c1: c2={:?}, c1={:?}",
        c2.next_attempt_ms,
        c1.next_attempt_ms
    );
    assert!(c1.next_attempt_ms <= Some(NOW + 1_000));
    assert!(c2.next_attempt_ms <= Some(NOW + 1_000));

    for (source_id, source_action) in [(source_a1, "a1"), (source_a2, "a2")] {
        let source = smw_api::mo::smw_job::Entity::find_by_id(source_id)
            .one(&db)
            .await
            .unwrap()
            .expect("真实正向来源作业必须已提交");
        assert_eq!(source.job_kind, 3);
        assert_eq!(source.job_status, JOB_SUCCEEDED);
        assert_eq!(source.action_id.as_deref(), Some(source_action));
        assert_eq!(source.compensation_for_job_id, None);
    }

    let version = smw_api::mo::smw_definition_version::Entity::find_by_id(version_id)
        .one(&db)
        .await
        .unwrap()
        .expect("流程版本必须存在");
    let definition: smw_core::model::ProcessDefinition =
        serde_json::from_value(version.definition_json).unwrap();
    for (source_action, compensation_action) in [("a1", "c1"), ("a2", "c2")] {
        assert!(
            definition.compensations.iter().any(|mapping| {
                mapping.action_id == source_action
                    && mapping.compensation_action_id == compensation_action
            }),
            "来源动作 {source_action} 必须声明到 {compensation_action} 的补偿映射"
        );
    }

    tx_a.commit().await.unwrap();
    let after_b = tokio::time::timeout(Duration::from_secs(10), pending_b)
        .await
        .expect("B 必须在 A 提交后完成")
        .unwrap()
        .unwrap();
    let claimed_for_instance = after_b
        .iter()
        .filter(|job| job.instance_id == instance_id)
        .collect::<Vec<_>>();
    assert_eq!(
        claimed_for_instance.len(),
        1,
        "无 running 时只能领取 LIFO 最前的一条: {claimed_for_instance:?}"
    );
    assert_eq!(claimed_for_instance[0].id, c2.id);
    assert_eq!(claimed_for_instance[0].job_kind, 4);
    assert_eq!(
        claimed_for_instance[0].compensation_for_job_id,
        Some(source_a2)
    );
    assert!(
        after_b.iter().all(|job| job.id != c1.id),
        "c2 已被 B 领取为 running，c1 不得同批或并行领取"
    );

    let blocked = claim_in_tx_at(&db, &app, "real-domain-c", NOW + 2_000).await;
    assert!(
        blocked.iter().all(|job| job.id != c1.id),
        "c2 running 时后续领取事务必须被 running 互斥挡住，不能领取 c1"
    );
    let c2_running = smw_api::mo::smw_job::Entity::find_by_id(c2.id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(c2_running.job_status, JOB_RUNNING);
    assert_eq!(c2_running.lease_owner.as_deref(), Some("real-domain-b"));

    set_job_status(&db, c2.id, JOB_SUCCEEDED).await;
    let after_success = claim_in_tx_at(&db, &app, "real-domain-d", NOW + 3_000).await;
    let claimed_for_instance = after_success
        .iter()
        .filter(|job| job.instance_id == instance_id)
        .collect::<Vec<_>>();
    assert_eq!(claimed_for_instance.len(), 1);
    assert_eq!(claimed_for_instance[0].id, c1.id);
    assert_eq!(
        claimed_for_instance[0].compensation_for_job_id,
        Some(source_a1)
    );
}

#[tokio::test]
async fn global_and_app_scan_share_claim_domain() {
    let Some(db) = connect_for_rank_test().await else {
        return;
    };
    let app = format!("app_mixed_{}_{}", std::process::id(), NOW);
    let tx_a = db.begin().await.unwrap();
    let _global = claim_due_jobs(&tx_a, NOW + 1_000, NOW + 60_000, "global-a", 20, None)
        .await
        .unwrap();

    let db_b = db.clone();
    let app_b = app.clone();
    let app_task = tokio::spawn(async move {
        let tx = db_b.begin().await.unwrap();
        let result =
            claim_due_jobs(&tx, NOW + 1_000, NOW + 60_000, "app-b", 20, Some(&app_b)).await;
        tx.commit().await.unwrap();
        result
    });
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(!app_task.is_finished(), "global 持锁时 app 必须等待");
    tx_a.commit().await.unwrap();
    let claimed = tokio::time::timeout(Duration::from_secs(10), app_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(claimed.is_empty());

    // 反向：app 持锁时 global 也必须等待。
    let tx_app = db.begin().await.unwrap();
    let app_again = format!("{app}_reverse");
    let _ = claim_due_jobs(
        &tx_app,
        NOW + 1_000,
        NOW + 60_000,
        "app-a",
        20,
        Some(&app_again),
    )
    .await
    .unwrap();
    let db_global = db.clone();
    let global_task = tokio::spawn(async move {
        let tx = db_global.begin().await.unwrap();
        let result = claim_due_jobs(&tx, NOW + 1_000, NOW + 60_000, "global-b", 20, None).await;
        tx.commit().await.unwrap();
        result
    });
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(!global_task.is_finished(), "app 持锁时 global 必须等待");
    tx_app.commit().await.unwrap();
    tokio::time::timeout(Duration::from_secs(10), global_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

async fn create_rank_probe_instance(db: &DatabaseConnection, app: &str) -> (i64, i64) {
    let ids = runtime_ids();
    let key = format!("probe_{ids}");
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"锁探测",
        "states":[{"id":"__start","kind":"initial","name":"开始"},{"id":"waiting","kind":"simple","name":"等待"}],
        "transitions":[{"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}}]
    })).unwrap();
    let runtime = runtime_for_claim_test(ids);
    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: app,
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
                app_code: app.into(),
                process_key: key,
                definition_version: Some(1),
                command_id: format!("probe-start-{ids}"),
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
        .parse()
        .unwrap();
    let version_id = started.result["definition_version_id"]
        .as_str()
        .and_then(|id| id.parse().ok())
        .unwrap_or(ids + 1);
    tx.commit().await.unwrap();
    (instance_id, version_id)
}

/// 真实补偿域锁探针：定义包含 a1/a2 -> c1/c2 映射，start 不产生 entry
/// 动作，因此新实例在插入来源前没有成功正向作业或历史补偿。
async fn create_compensation_domain_probe(db: &DatabaseConnection, app: &str) -> (i64, i64) {
    let ids = runtime_ids();
    let key = format!("real_domain_probe_{ids}");
    let version_id = ids + 1;
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"真实补偿域锁探测",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"}
        ],
        "transitions":[{"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}}],
        "actions":[
            {"id":"a1","name":"正向1","kind":"rust","handler_code":"a1"},
            {"id":"a2","name":"正向2","kind":"rust","handler_code":"a2"},
            {"id":"c1","name":"补偿1","kind":"rust","handler_code":"c1"},
            {"id":"c2","name":"补偿2","kind":"rust","handler_code":"c2"}
        ],
        "compensations":[
            {"id":"k1","action_id":"a1","compensation_action_id":"c1"},
            {"id":"k2","action_id":"a2","compensation_action_id":"c2"}
        ]
    }))
    .unwrap();
    let runtime = runtime_for_claim_test(ids);
    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: app,
            process_key: &key,
            name: &definition.name,
            definition: &definition,
            version_no: 1,
            published: true,
            operator_id: 0,
            now_ms: NOW,
            id: version_id,
            definition_id: ids,
        },
    )
    .await
    .unwrap();
    let started = runtime
        .start(
            &tx,
            StartCommand {
                app_code: app.into(),
                process_key: key,
                definition_version: Some(1),
                command_id: format!("real-domain-probe-start-{ids}"),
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
        .parse()
        .unwrap();
    let started_version_id = started.result["definition_version_id"]
        .as_str()
        .and_then(|id| id.parse().ok())
        .unwrap_or(version_id);
    tx.commit().await.unwrap();
    assert_eq!(started_version_id, version_id);
    (instance_id, started_version_id)
}

async fn insert_probe_action<C: sea_orm::ConnectionTrait>(
    db: &C,
    id: i64,
    app: &str,
    instance_id: i64,
    version_id: i64,
    now: i64,
) {
    smw_api::mo::smw_job::ActiveModel {
        id: sea_orm::ActiveValue::Set(id),
        app_code: sea_orm::ActiveValue::Set(app.into()),
        instance_id: sea_orm::ActiveValue::Set(instance_id),
        definition_version_id: sea_orm::ActiveValue::Set(version_id),
        job_kind: sea_orm::ActiveValue::Set(3),
        job_status: sea_orm::ActiveValue::Set(JOB_PENDING),
        action_id: sea_orm::ActiveValue::Set(Some("probe".into())),
        idempotency_key: sea_orm::ActiveValue::Set(format!("probe-{id}")),
        request_json: sea_orm::ActiveValue::Set(Some(json!({}))),
        attempt_count: sea_orm::ActiveValue::Set(0),
        max_attempts: sea_orm::ActiveValue::Set(3),
        next_attempt_ms: sea_orm::ActiveValue::Set(Some(now)),
        timeout_ms: sea_orm::ActiveValue::Set(1000),
        create_ms: sea_orm::ActiveValue::Set(NOW),
        update_ms: sea_orm::ActiveValue::Set(NOW),
        creater_id: sea_orm::ActiveValue::Set(0),
        updater_id: sea_orm::ActiveValue::Set(0),
        ..Default::default()
    }
    .insert(db)
    .await
    .unwrap();
}

async fn connect_for_rank_test() -> Option<DatabaseConnection> {
    let url = std::env::var("SMW_TEST_DATABASE_URL")
        .ok()
        .filter(|url| !url.is_empty())?;
    Some(Database::connect(url).await.unwrap())
}

type WorkflowRuntimeForTest =
    smw_runtime::runtime::WorkflowRuntime<FixedClock, SequentialIdGenerator>;

fn runtime_for_claim_test(ids: i64) -> WorkflowRuntimeForTest {
    WorkflowRuntimeForTest::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    )
}

async fn set_job_status(db: &DatabaseConnection, job_id: i64, status: i16) {
    smw_api::mo::smw_job::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_job::Column::JobStatus,
            sea_orm::sea_query::Expr::value(status),
        )
        .col_expr(
            smw_api::mo::smw_job::Column::LeaseOwner,
            sea_orm::sea_query::Expr::value(Option::<String>::None),
        )
        .col_expr(
            smw_api::mo::smw_job::Column::LeaseUntilMs,
            sea_orm::sea_query::Expr::value(Option::<i64>::None),
        )
        .filter(smw_api::mo::smw_job::Column::Id.eq(job_id))
        .exec(db)
        .await
        .unwrap();
}

#[tokio::test]
async fn status8_success_joins_lifo_and_later_success_is_planned_incrementally() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("comp_incremental_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let version_id = ids + 1;
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"增量补偿测试",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[{"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}}],
        "actions":[
            {"id":"a1","name":"正向1","kind":"rust","handler_code":"a1"},
            {"id":"a2","name":"正向2待回灌","kind":"rust","handler_code":"a2","result_event":"finish"},
            {"id":"a3","name":"后出现的正向3","kind":"rust","handler_code":"a3"},
            {"id":"u1","name":"无映射","kind":"rust","handler_code":"u1"},
            {"id":"c1","name":"补偿1","kind":"rust","handler_code":"c1"},
            {"id":"c2","name":"补偿2","kind":"rust","handler_code":"c2"},
            {"id":"c3","name":"补偿3","kind":"rust","handler_code":"c3"}
        ],
        "compensations":[
            {"id":"k1","action_id":"a1","compensation_action_id":"c1"},
            {"id":"k2","action_id":"a2","compensation_action_id":"c2"},
            {"id":"k3","action_id":"a3","compensation_action_id":"c3"}
        ]
    })).unwrap();
    let runtime = smw_runtime::runtime::WorkflowRuntime::new(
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
            id: version_id,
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
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    tx.commit().await.unwrap();

    let a1_id = ids + 100;
    let u1_id = ids + 101;
    let a2_id = ids + 102;
    let a3_id = ids + 103;
    insert_success_job(&db, a1_id, &app, instance_id, version_id, "a1", NOW).await;
    insert_success_job(&db, u1_id, &app, instance_id, version_id, "u1", NOW + 1).await;
    insert_finished_job(
        &db,
        a2_id,
        &app,
        instance_id,
        version_id,
        "a2",
        NOW + 2,
        8,
        Some("finish"),
    )
    .await;

    let mut next_id = ids + 1_000;
    let first = plan_once(&db, instance_id, &mut next_id, NOW + 10).await;
    assert_eq!(first.len(), 2);
    let jobs = compensation_rows(&db, instance_id).await;
    assert_eq!(jobs.len(), 2);
    let c1 = jobs
        .iter()
        .find(|job| job.action_id.as_deref() == Some("c1"))
        .unwrap();
    let c2 = jobs
        .iter()
        .find(|job| job.action_id.as_deref() == Some("c2"))
        .unwrap();
    assert_eq!(c1.compensation_for_job_id, Some(a1_id));
    assert_eq!(c2.compensation_for_job_id, Some(a2_id));
    assert!(
        c2.next_attempt_ms < c1.next_attempt_ms,
        "状态 8 的 a2 晚于 a1 完成，其补偿必须排在 LIFO 前面"
    );
    let pending_a2 = smw_api::mo::smw_job::Entity::find_by_id(a2_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(pending_a2.job_status, 8);
    assert_eq!(pending_a2.response_json, Some(json!({"ok": true})));
    assert_eq!(pending_a2.finished_ms, Some(NOW + 2));
    assert_eq!(skip_audit_count(&db, instance_id).await, 1);

    // 首次计划已存在且 u1 已 skip 后，才出现新的成功动作 a3。
    insert_success_job(&db, a3_id, &app, instance_id, version_id, "a3", NOW + 3).await;
    let second = plan_once(&db, instance_id, &mut next_id, NOW + 20).await;
    assert_eq!(second.len(), 1, "只能为新可见且尚未计划的 a3 生成补偿");
    let jobs = compensation_rows(&db, instance_id).await;
    assert_eq!(jobs.len(), 3);
    let c3 = jobs
        .iter()
        .find(|job| job.action_id.as_deref() == Some("c3"))
        .unwrap();
    assert_eq!(c3.id, second[0]);
    assert_eq!(
        c3.compensation_for_job_id,
        Some(a3_id),
        "过滤已计划/已 skip 项后仍必须按原 sequence 找到 a3"
    );
    for (source_id, action) in [(a1_id, "c1"), (a2_id, "c2")] {
        assert_eq!(
            jobs.iter()
                .filter(|job| {
                    job.compensation_for_job_id == Some(source_id)
                        && job.action_id.as_deref() == Some(action)
                })
                .count(),
            1,
            "旧来源不能重复生成"
        );
    }
    assert_eq!(
        skip_audit_count(&db, instance_id).await,
        1,
        "历史 skip 不能重复写，也不能阻塞 a3"
    );

    let third = plan_once(&db, instance_id, &mut next_id, NOW + 30).await;
    assert!(third.is_empty());
    assert_eq!(compensation_rows(&db, instance_id).await.len(), 3);
    assert_eq!(skip_audit_count(&db, instance_id).await, 1);
}

#[tokio::test]
async fn result_step_limit_success_keeps_lifo_and_recovery_does_not_duplicate_compensation() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("comp_result_recovery_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let version_id = ids + 1;
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"结果恢复补偿测试",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[{"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}}],
        "actions":[
            {"id":"a1","name":"先完成但结果回灌超限","kind":"rust","handler_code":"a1","result_event":"finish"},
            {"id":"a2","name":"后完成成功","kind":"rust","handler_code":"a2"},
            {"id":"c1","name":"补偿1","kind":"rust","handler_code":"c1"},
            {"id":"c2","name":"补偿2","kind":"rust","handler_code":"c2"}
        ],
        "compensations":[
            {"id":"k1","action_id":"a1","compensation_action_id":"c1"},
            {"id":"k2","action_id":"a2","compensation_action_id":"c2"}
        ]
    }))
    .unwrap();
    let runtime = smw_runtime::runtime::WorkflowRuntime::new(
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
            id: version_id,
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
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    tx.commit().await.unwrap();

    let a1_id = ids + 100;
    let a2_id = ids + 101;
    let a1_finished = NOW + 1;
    let a2_finished = NOW + 2;
    insert_finished_job(
        &db,
        a1_id,
        &app,
        instance_id,
        version_id,
        "a1",
        a1_finished,
        5,
        Some("finish"),
    )
    .await;
    smw_api::mo::smw_job::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_job::Column::ErrorClass,
            sea_orm::sea_query::Expr::value(Some("RESULT_EVENT_STEP_LIMIT".to_string())),
        )
        .col_expr(
            smw_api::mo::smw_job::Column::ErrorDetail,
            sea_orm::sea_query::Expr::value(Some("结果事件超过自动转移上限".to_string())),
        )
        .filter(smw_api::mo::smw_job::Column::Id.eq(a1_id))
        .exec(&db)
        .await
        .unwrap();
    insert_success_job(&db, a2_id, &app, instance_id, version_id, "a2", a2_finished).await;

    let before_skip = smw_api::mo::smw_job::Entity::find_by_id(a1_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    let skip_error = skip_job(&db, &app, a1_id, NOW + 5).await.unwrap_err();
    assert_eq!(skip_error.code(), "SMW_INVALID_INSTANCE_STATE");
    let after_skip = smw_api::mo::smw_job::Entity::find_by_id(a1_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after_skip.job_status, before_skip.job_status);
    assert_eq!(after_skip.finished_ms, Some(a1_finished));
    assert_eq!(after_skip.response_json, before_skip.response_json);
    assert_eq!(
        after_skip.error_class.as_deref(),
        Some("RESULT_EVENT_STEP_LIMIT")
    );

    let mut next_id = ids + 1_000;
    let first = plan_once(&db, instance_id, &mut next_id, NOW + 10).await;
    assert_eq!(first.len(), 2, "status=5 的 StepLimit 成功动作也必须补偿");
    let jobs = compensation_rows(&db, instance_id).await;
    let c1 = jobs
        .iter()
        .find(|job| job.compensation_for_job_id == Some(a1_id))
        .expect("A 应生成且只生成一条补偿");
    let c2 = jobs
        .iter()
        .find(|job| job.compensation_for_job_id == Some(a2_id))
        .expect("B 应生成且只生成一条补偿");
    assert_eq!(c1.action_id.as_deref(), Some("c1"));
    assert_eq!(c2.action_id.as_deref(), Some("c2"));
    assert!(
        c2.next_attempt_ms < c1.next_attempt_ms,
        "B finished_ms={a2_finished} 晚于 A finished_ms={a1_finished}，B 的 LIFO 计划必须更早: c2={:?}, c1={:?}",
        c2.next_attempt_ms,
        c1.next_attempt_ms
    );
    assert_eq!(first, vec![c2.id, c1.id], "返回顺序也必须符合 LIFO");

    // 将实例恢复为非终态后，通过真实 retry_job 走人工结果恢复。
    smw_api::mo::smw_instance::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_instance::Column::InstanceStatus,
            sea_orm::sea_query::Expr::value(1),
        )
        .col_expr(
            smw_api::mo::smw_instance::Column::StuckSinceMs,
            sea_orm::sea_query::Expr::value(Option::<i64>::None),
        )
        .filter(smw_api::mo::smw_instance::Column::Id.eq(instance_id))
        .exec(&db)
        .await
        .unwrap();
    let recovery_now = NOW + 20;
    let recovered = retry_job(&db, &app, a1_id, recovery_now).await.unwrap();
    assert_eq!(recovered.job_status, JOB_RESULT_EVENT_PENDING);
    assert_eq!(recovered.finished_ms, Some(a1_finished));
    assert_eq!(recovered.error_class, None);
    assert_eq!(recovered.error_detail, None);
    assert_eq!(recovered.response_json, Some(json!({"ok": true})));
    assert_eq!(recovered.update_ms, recovery_now);
    assert_eq!(recovered.next_attempt_ms, Some(recovery_now));
    assert_eq!(recovered.lease_owner, None);
    assert_eq!(recovered.lease_until_ms, None);

    let second = plan_once(&db, instance_id, &mut next_id, NOW + 30).await;
    assert!(
        second.is_empty(),
        "A 恢复为 status=8 且 B 已计划后，不应生成新补偿"
    );
    let jobs_after = compensation_rows(&db, instance_id).await;
    assert_eq!(jobs_after.len(), 2);
    for source_id in [a1_id, a2_id] {
        assert_eq!(
            jobs_after
                .iter()
                .filter(|job| job.compensation_for_job_id == Some(source_id))
                .count(),
            1,
            "来源 {source_id} 只能有一条补偿"
        );
    }
    let a1_after = smw_api::mo::smw_job::Entity::find_by_id(a1_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(a1_after.job_status, JOB_RESULT_EVENT_PENDING);
    assert_eq!(a1_after.finished_ms, Some(a1_finished));
}

#[tokio::test]
async fn previous_unmapped_skip_does_not_block_new_success_or_duplicate_audit() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("comp_skip_incr_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let version_id = ids + 1;
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"skip 增量补偿测试",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"}
        ],
        "transitions":[{"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}}],
        "actions":[
            {"id":"u1","name":"无映射","kind":"rust","handler_code":"u1"},
            {"id":"a1","name":"后成功","kind":"rust","handler_code":"a1"},
            {"id":"c1","name":"补偿1","kind":"rust","handler_code":"c1"}
        ],
        "compensations":[
            {"id":"k1","action_id":"a1","compensation_action_id":"c1"}
        ]
    })).unwrap();
    let runtime = smw_runtime::runtime::WorkflowRuntime::new(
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
            id: version_id,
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
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    tx.commit().await.unwrap();

    let u1_id = ids + 100;
    let a1_id = ids + 101;
    insert_success_job(&db, u1_id, &app, instance_id, version_id, "u1", NOW).await;
    let mut next_id = ids + 1_000;
    assert!(
        plan_once(&db, instance_id, &mut next_id, NOW + 10)
            .await
            .is_empty()
    );
    assert!(
        plan_once(&db, instance_id, &mut next_id, NOW + 20)
            .await
            .is_empty()
    );
    assert_eq!(skip_audit_count(&db, instance_id).await, 1);

    insert_success_job(&db, a1_id, &app, instance_id, version_id, "a1", NOW + 1).await;
    let planned = plan_once(&db, instance_id, &mut next_id, NOW + 30).await;
    assert_eq!(planned.len(), 1);
    let jobs = compensation_rows(&db, instance_id).await;
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].compensation_for_job_id, Some(a1_id));
    assert_eq!(jobs[0].action_id.as_deref(), Some("c1"));
    assert!(
        plan_once(&db, instance_id, &mut next_id, NOW + 40)
            .await
            .is_empty()
    );
    assert_eq!(compensation_rows(&db, instance_id).await.len(), 1);
    assert_eq!(
        skip_audit_count(&db, instance_id).await,
        1,
        "同一无映射来源重复扫描只能有一条 skip 审计"
    );
}

async fn plan_once(
    db: &sea_orm::DatabaseConnection,
    instance_id: i64,
    next_id: &mut i64,
    now_ms: i64,
) -> Vec<i64> {
    let tx = db.begin().await.unwrap();
    let planned = create_for_instance(
        &tx,
        instance_id,
        || {
            let id = *next_id;
            *next_id += 1;
            Ok(id)
        },
        now_ms,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    planned
}

async fn compensation_rows(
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

async fn skip_audit_count(db: &sea_orm::DatabaseConnection, instance_id: i64) -> u64 {
    smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq("COMPENSATION_SKIPPED"))
        .count(db)
        .await
        .unwrap()
}

#[tokio::test]
async fn failed_compensation_retries_same_key_then_succeeds_without_repeat() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("comp_retry_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"补偿重试",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[{"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}}],
        "actions":[
            {"id":"a1","name":"正向1","kind":"rust","handler_code":"a1"},
            {"id":"c1","name":"补偿1","kind":"rust","handler_code":"c1",
             "retry":{"max_attempts":3,"initial_backoff_ms":100,"max_backoff_ms":1000,"jitter":false}}
        ],
        "compensations":[
            {"id":"k1","action_id":"a1","compensation_action_id":"c1"}
        ]
    })).unwrap();
    let runtime = smw_runtime::runtime::WorkflowRuntime::new(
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
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    tx.commit().await.unwrap();
    insert_success_job(&db, ids + 100, &app, instance_id, ids + 1, "a1", NOW).await;

    let tx = db.begin().await.unwrap();
    let planned = create_for_instance(&tx, instance_id, || Ok(runtime_ids()), NOW + 10)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(planned.len(), 1);
    let compensation_id = planned[0];

    let handler = Arc::new(CompensationFlakyHandler::default());
    let registry = ActionRegistry {
        rust_handler: Some(handler.clone()),
        ..Default::default()
    };
    let clock = FixedClock::new(NOW + 20);
    let id_gen = SequentialIdGenerator::new(runtime_ids() as u64);
    let config = worker_config(&app);
    let first = scan_once(&db, &clock, &id_gen, &registry, &config)
        .await
        .unwrap();
    assert_eq!(first.retry, 1);
    let failed = smw_api::mo::smw_job::Entity::find_by_id(compensation_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(failed.job_status, 4);
    assert_eq!(failed.attempt_count, 1);
    let idempotency_key = failed.idempotency_key.clone();
    assert_eq!(
        handler.keys.lock().unwrap().as_slice(),
        [idempotency_key.clone()]
    );

    // 未到退避时间不能被提前领取。
    let early = scan_once(&db, &clock, &id_gen, &registry, &config)
        .await
        .unwrap();
    assert_eq!(early.claimed, 0);
    assert_eq!(handler.calls.load(Ordering::SeqCst), 1);

    clock.advance(1_100);
    let second = scan_once(&db, &clock, &id_gen, &registry, &config)
        .await
        .unwrap();
    assert_eq!(second.succeeded, 1);
    assert_eq!(handler.calls.load(Ordering::SeqCst), 2);
    assert_eq!(handler.keys.lock().unwrap()[1], idempotency_key);
    let succeeded = smw_api::mo::smw_job::Entity::find_by_id(compensation_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(succeeded.job_status, 3);
    assert_eq!(succeeded.attempt_count, 2);
    assert!(succeeded.finished_ms.is_some());

    clock.advance(10_000);
    let third = scan_once(&db, &clock, &id_gen, &registry, &config)
        .await
        .unwrap();
    assert_eq!(third.claimed, 0, "成功补偿不能再次执行");
    assert_eq!(handler.calls.load(Ordering::SeqCst), 2);
    let attempts = smw_api::mo::smw_job_attempt::Entity::find()
        .filter(smw_api::mo::smw_job_attempt::Column::JobId.eq(compensation_id))
        .order_by_asc(smw_api::mo::smw_job_attempt::Column::AttemptNo)
        .all(&db)
        .await
        .unwrap();
    assert_eq!(attempts.len(), 2);
    assert_eq!(attempts[0].attempt_status, 2);
    assert_eq!(attempts[1].attempt_status, 1);
}

#[derive(Default)]
struct CompensationFlakyHandler {
    calls: AtomicU32,
    keys: std::sync::Mutex<Vec<String>>,
}

#[async_trait]
impl RustActionHandler for CompensationFlakyHandler {
    async fn execute(&self, request: &ActionRequest) -> Result<ActionExecution, ActionFailure> {
        self.keys
            .lock()
            .unwrap()
            .push(request.idempotency_key.clone());
        let call = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        if call == 1 {
            return Err(ActionFailure::retryable(
                "COMPENSATION_TEMPORARY",
                "补偿暂时失败",
            ));
        }
        Ok(ActionExecution {
            response_json: json!({"compensated": true}),
            response_status: None,
        })
    }
}

fn worker_config(app: &str) -> ActionWorkerConfig {
    ActionWorkerConfig {
        worker_id: "compensation-test-worker".into(),
        batch_size: 20,
        http_policy: HttpTargetPolicy {
            allow_private_network: true,
            ..Default::default()
        },
        app_code: Some(app.into()),
        ..Default::default()
    }
}

#[tokio::test]
async fn compensation_pause_confirm_and_skip_require_reason_and_audit() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("comp_admin_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let definition_id = runtime_ids();
    let version_id = definition_id + 1;
    let source_id = runtime_ids();
    let compensation_id = runtime_ids();
    let now = NOW;
    let key = format!("p_{unique}");
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"补偿人工状态",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[{"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}}]
    })).unwrap();
    let runtime = smw_runtime::runtime::WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(runtime_ids() as u64),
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
        .parse()
        .unwrap();
    tx.commit().await.unwrap();
    insert_success_job(&db, source_id, &app, instance_id, version_id, "a1", now).await;
    smw_api::mo::smw_job::Entity::insert(smw_api::mo::smw_job::ActiveModel {
        id: sea_orm::ActiveValue::Set(compensation_id),
        app_code: sea_orm::ActiveValue::Set(app.clone()),
        instance_id: sea_orm::ActiveValue::Set(instance_id),
        definition_version_id: sea_orm::ActiveValue::Set(version_id),
        command_record_id: sea_orm::ActiveValue::Set(None),
        transition_record_id: sea_orm::ActiveValue::Set(None),
        endpoint_record_id: sea_orm::ActiveValue::Set(None),
        compensation_for_job_id: sea_orm::ActiveValue::Set(Some(source_id)),
        job_kind: sea_orm::ActiveValue::Set(4),
        job_status: sea_orm::ActiveValue::Set(1),
        action_id: sea_orm::ActiveValue::Set(Some("c1".into())),
        action_epoch: sea_orm::ActiveValue::Set(0),
        idempotency_key: sea_orm::ActiveValue::Set(format!("compensate:{source_id}")),
        handler_code: sea_orm::ActiveValue::Set(Some("c1".into())),
        handler_version: sea_orm::ActiveValue::Set(None),
        method: sea_orm::ActiveValue::Set(None),
        request_url: sea_orm::ActiveValue::Set(None),
        request_headers_json: sea_orm::ActiveValue::Set(None),
        request_json: sea_orm::ActiveValue::Set(Some(json!({}))),
        response_json: sea_orm::ActiveValue::Set(None),
        response_status: sea_orm::ActiveValue::Set(None),
        error_class: sea_orm::ActiveValue::Set(None),
        error_detail: sea_orm::ActiveValue::Set(None),
        attempt_count: sea_orm::ActiveValue::Set(0),
        max_attempts: sea_orm::ActiveValue::Set(3),
        backoff_ms: sea_orm::ActiveValue::Set(100),
        next_attempt_ms: sea_orm::ActiveValue::Set(Some(now)),
        lease_owner: sea_orm::ActiveValue::Set(None),
        lease_until_ms: sea_orm::ActiveValue::Set(None),
        timeout_ms: sea_orm::ActiveValue::Set(1000),
        wait_for_result: sea_orm::ActiveValue::Set(false),
        failure_policy: sea_orm::ActiveValue::Set(1),
        result_event: sea_orm::ActiveValue::Set(None),
        trace_id: sea_orm::ActiveValue::Set(None),
        started_ms: sea_orm::ActiveValue::Set(None),
        heartbeat_ms: sea_orm::ActiveValue::Set(None),
        finished_ms: sea_orm::ActiveValue::Set(None),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(now),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(now),
    })
    .exec(&db)
    .await
    .unwrap();

    let err = smw_runtime::compensation::admin_compensation(
        &db,
        &app,
        compensation_id,
        smw_runtime::compensation::CompensationAdminAction::Pause,
        "  ",
        7,
        runtime_ids(),
        now,
    )
    .await
    .unwrap_err();
    assert_eq!(err.code(), "SMW_TASK_OPERATION_INVALID");

    smw_runtime::compensation::admin_compensation(
        &db,
        &app,
        compensation_id,
        smw_runtime::compensation::CompensationAdminAction::Pause,
        "等待财务确认",
        7,
        runtime_ids(),
        now + 1,
    )
    .await
    .unwrap();
    let paused = smw_api::mo::smw_job::Entity::find_by_id(compensation_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(paused.job_status, 9);
    assert_eq!(paused.next_attempt_ms, None);

    smw_runtime::compensation::admin_compensation(
        &db,
        &app,
        compensation_id,
        smw_runtime::compensation::CompensationAdminAction::Confirm,
        "财务已确认",
        8,
        runtime_ids(),
        now + 2,
    )
    .await
    .unwrap();
    let confirmed = smw_api::mo::smw_job::Entity::find_by_id(compensation_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(confirmed.job_status, 1);
    assert_eq!(confirmed.next_attempt_ms, Some(now + 2));

    smw_runtime::compensation::admin_compensation(
        &db,
        &app,
        compensation_id,
        smw_runtime::compensation::CompensationAdminAction::Pause,
        "再次暂停",
        8,
        runtime_ids(),
        now + 3,
    )
    .await
    .unwrap();
    smw_runtime::compensation::admin_compensation(
        &db,
        &app,
        compensation_id,
        smw_runtime::compensation::CompensationAdminAction::Skip,
        "线下已完成退款",
        9,
        runtime_ids(),
        now + 4,
    )
    .await
    .unwrap();
    let skipped = smw_api::mo::smw_job::Entity::find_by_id(compensation_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(skipped.job_status, 6);
    assert_eq!(skipped.finished_ms, Some(now + 4));

    let err = smw_runtime::compensation::admin_compensation(
        &db,
        &app,
        compensation_id,
        smw_runtime::compensation::CompensationAdminAction::Confirm,
        "重复确认",
        9,
        runtime_ids(),
        now + 5,
    )
    .await
    .unwrap_err();
    assert_eq!(err.code(), "SMW_INVALID_INSTANCE_STATE");
    let audits = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::JobId.eq(compensation_id))
        .filter(smw_api::mo::smw_audit_log::Column::AuditCategory.eq(7))
        .order_by_asc(smw_api::mo::smw_audit_log::Column::OccurredMs)
        .all(&db)
        .await
        .unwrap();
    assert_eq!(audits.len(), 4);
    assert_eq!(audits[0].audit_action, "PAUSE_COMPENSATION");
    assert_eq!(audits[0].reason.as_deref(), Some("等待财务确认"));
    assert_eq!(audits[1].audit_action, "CONFIRM_COMPENSATION");
    assert_eq!(audits[2].audit_action, "PAUSE_COMPENSATION");
    assert_eq!(audits[3].audit_action, "SKIP_COMPENSATION");
}

async fn insert_success_job<C: sea_orm::ConnectionTrait>(
    db: &C,
    id: i64,
    app: &str,
    instance_id: i64,
    version_id: i64,
    action: &str,
    now: i64,
) {
    insert_finished_job(db, id, app, instance_id, version_id, action, now, 3, None).await;
}

#[allow(clippy::too_many_arguments)]
async fn insert_finished_job<C: sea_orm::ConnectionTrait>(
    db: &C,
    id: i64,
    app: &str,
    instance_id: i64,
    version_id: i64,
    action: &str,
    now: i64,
    job_status: i16,
    result_event: Option<&str>,
) {
    smw_api::mo::smw_job::ActiveModel {
        id: sea_orm::ActiveValue::Set(id),
        app_code: sea_orm::ActiveValue::Set(app.into()),
        instance_id: sea_orm::ActiveValue::Set(instance_id),
        definition_version_id: sea_orm::ActiveValue::Set(version_id),
        command_record_id: sea_orm::ActiveValue::Set(None),
        transition_record_id: sea_orm::ActiveValue::Set(None),
        endpoint_record_id: sea_orm::ActiveValue::Set(None),
        compensation_for_job_id: sea_orm::ActiveValue::Set(None),
        job_kind: sea_orm::ActiveValue::Set(3),
        job_status: sea_orm::ActiveValue::Set(job_status),
        action_id: sea_orm::ActiveValue::Set(Some(action.into())),
        action_epoch: sea_orm::ActiveValue::Set(0),
        idempotency_key: sea_orm::ActiveValue::Set(format!("source-{id}")),
        handler_code: sea_orm::ActiveValue::Set(Some(action.into())),
        handler_version: sea_orm::ActiveValue::Set(None),
        method: sea_orm::ActiveValue::Set(None),
        request_url: sea_orm::ActiveValue::Set(None),
        request_headers_json: sea_orm::ActiveValue::Set(None),
        request_json: sea_orm::ActiveValue::Set(Some(json!({}))),
        response_json: sea_orm::ActiveValue::Set(Some(json!({"ok":true}))),
        response_status: sea_orm::ActiveValue::Set(None),
        error_class: sea_orm::ActiveValue::Set(None),
        error_detail: sea_orm::ActiveValue::Set(None),
        attempt_count: sea_orm::ActiveValue::Set(1),
        max_attempts: sea_orm::ActiveValue::Set(3),
        backoff_ms: sea_orm::ActiveValue::Set(100),
        next_attempt_ms: sea_orm::ActiveValue::Set(None),
        lease_owner: sea_orm::ActiveValue::Set(None),
        lease_until_ms: sea_orm::ActiveValue::Set(None),
        timeout_ms: sea_orm::ActiveValue::Set(1000),
        wait_for_result: sea_orm::ActiveValue::Set(false),
        failure_policy: sea_orm::ActiveValue::Set(1),
        result_event: sea_orm::ActiveValue::Set(result_event.map(str::to_owned)),
        trace_id: sea_orm::ActiveValue::Set(None),
        started_ms: sea_orm::ActiveValue::Set(Some(now)),
        heartbeat_ms: sea_orm::ActiveValue::Set(None),
        finished_ms: sea_orm::ActiveValue::Set(Some(now)),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(now),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(now),
    }
    .insert(db)
    .await
    .unwrap();
}

use sea_orm::ActiveModelTrait;
use sea_orm::PaginatorTrait;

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
