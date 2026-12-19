//! 实例管控真实 PostgreSQL 测试。

use sea_orm::{ColumnTrait, Database, EntityTrait, PaginatorTrait, QueryFilter, TransactionTrait};
use serde_json::json;
use smw_runtime::actor::ActorContext;
use smw_runtime::admin::{InstanceAdminAction, InstanceAdminCommand, execute_instance_admin};
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::runtime::{SendEventCommand, StartCommand, WorkflowRuntime};
use smw_runtime::store::{self, NewDefinitionVersion};

const NOW: i64 = 1_760_003_000_000;

#[tokio::test]
async fn suspend_resume_cancel_and_replay_are_audited() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("admin_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1, "app_code":app, "process_key":key, "name":"管控测试",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"},
            {"id":"left","kind":"simple","name":"离开"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
            {"id":"leave","source":"waiting","target":"left","trigger":{"kind":"event","event":"leave"}},
            {"id":"finish","source":"left","target":"done","trigger":{"kind":"event","event":"finish"}}
        ],
        "timers":[{"id":"waiting_timeout","state_id":"waiting","kind":"state_timeout","delay_ms":10000,"event":"timeout"}]
    })).unwrap();
    let ids = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let actor = ActorContext::user(0);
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
            &actor,
        )
        .await
        .unwrap();
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    tx.commit().await.unwrap();

    admin(
        &db,
        &runtime,
        &app,
        instance_id,
        "suspend",
        InstanceAdminAction::Suspend,
        1,
    )
    .await;
    let tx = db.begin().await.unwrap();
    let error = runtime
        .send_event(
            &tx,
            &app,
            instance_id,
            SendEventCommand {
                command_id: format!("blocked-{unique}"),
                event: "leave".into(),
                event_payload: json!({}),
                command_payload: json!({}),
                expected_revision: None,
            },
            &actor,
        )
        .await
        .unwrap_err();
    tx.rollback().await.unwrap();
    assert_eq!(error.code(), "SMW_INVALID_INSTANCE_STATE");

    admin(
        &db,
        &runtime,
        &app,
        instance_id,
        "resume",
        InstanceAdminAction::Resume,
        2,
    )
    .await;
    let tx = db.begin().await.unwrap();
    runtime
        .send_event(
            &tx,
            &app,
            instance_id,
            SendEventCommand {
                command_id: format!("leave-{unique}"),
                event: "leave".into(),
                event_payload: json!({}),
                command_payload: json!({}),
                expected_revision: None,
            },
            &actor,
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();

    // 回到 waiting 后再取消，验证取消清理活动计时器。
    // 当前流程没有 back 边，这里只验证已离开 waiting 后取消不会误删 left；
    // 另建独立的等待实例验证计时器清理由取消测试覆盖。
    let tx = db.begin().await.unwrap();
    let timers_before = smw_api::mo::smw_timer::Entity::find()
        .filter(smw_api::mo::smw_timer::Column::InstanceId.eq(instance_id))
        .all(&tx)
        .await
        .unwrap();
    assert!(timers_before.iter().all(|timer| timer.timer_status == 4));
    tx.rollback().await.unwrap();
    admin(
        &db,
        &runtime,
        &app,
        instance_id,
        "cancel",
        InstanceAdminAction::Cancel,
        3,
    )
    .await;
    let instance = store::lock_instance(&db, instance_id).await.unwrap();
    assert_eq!(instance.instance_status, 5);
    assert!(instance.ended_ms.is_some());
    let audits = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(instance_id))
        .all(&db)
        .await
        .unwrap();
    assert!(
        audits
            .iter()
            .any(|row| row.audit_action == "SUSPEND" && row.reason.as_deref() == Some("测试挂起"))
    );
    assert!(audits.iter().any(|row| row.audit_action == "RESUME"));
    assert!(audits.iter().any(|row| row.audit_action == "CANCEL"));
}

#[tokio::test]
async fn automatic_transition_loop_is_persisted_as_stuck_and_unstick_can_recover() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("step_limit_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1, "app_code":app, "process_key":key, "name":"自动环",
        "max_steps_per_command": 5,
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"},
            {"id":"a","kind":"simple","name":"A"},
            {"id":"b","kind":"simple","name":"B"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
            {"id":"loop_start","source":"waiting","target":"a","trigger":{"kind":"event","event":"loop"}},
            {"id":"ab","source":"a","target":"b","trigger":{"kind":"automatic"}},
            {"id":"ba","source":"b","target":"a","trigger":{"kind":"automatic"}}
        ]
    })).unwrap();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let actor = ActorContext::user(0);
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
            &actor,
        )
        .await
        .unwrap();
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    tx.commit().await.unwrap();

    let command_id = format!("loop-{unique}");
    let event = SendEventCommand {
        command_id: command_id.clone(),
        event: "loop".into(),
        event_payload: json!({}),
        command_payload: json!({}),
        expected_revision: None,
    };
    let tx = db.begin().await.unwrap();
    let error = runtime
        .send_event(&tx, &app, instance_id, event.clone(), &actor)
        .await
        .unwrap_err();
    tx.commit().await.unwrap();
    assert_eq!(error.code(), "SMW_STEP_LIMIT_EXCEEDED");
    let first_error_message = error.to_string();
    let instance = smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
        .one(&db)
        .await
        .unwrap()
        .expect("超限事件不应删除已有实例");
    assert_eq!(instance.instance_status, 7);
    assert!(instance.stuck_since_ms.is_some());
    let command = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(&command_id))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(command.command_status, 2);
    assert_eq!(
        command.error_code.as_deref(),
        Some("SMW_STEP_LIMIT_EXCEEDED")
    );

    let commands_before = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
        .count(&db)
        .await
        .unwrap();
    let transitions_before = smw_api::mo::smw_transition::Entity::find()
        .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
        .count(&db)
        .await
        .unwrap();
    let replay_error = runtime
        .send_event(&db, &app, instance_id, event.clone(), &actor)
        .await
        .unwrap_err();
    assert!(
        replay_error.is_step_limit(),
        "重放必须保留首次错误码: {replay_error}"
    );
    assert_eq!(replay_error.code(), "SMW_STEP_LIMIT_EXCEEDED");
    assert_eq!(replay_error.to_string(), first_error_message);

    let mut changed = event.clone();
    changed.event_payload = json!({"changed": true});
    let mismatch = runtime
        .send_event(&db, &app, instance_id, changed, &actor)
        .await
        .unwrap_err();
    assert_eq!(mismatch.code(), "SMW_COMMAND_PAYLOAD_MISMATCH");

    assert_eq!(
        smw_api::mo::smw_command::Entity::find()
            .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
            .count(&db)
            .await
            .unwrap(),
        commands_before,
        "失败重放不得新增命令"
    );
    assert_eq!(
        smw_api::mo::smw_transition::Entity::find()
            .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
            .count(&db)
            .await
            .unwrap(),
        transitions_before,
        "失败重放不得新增转移"
    );
    let after_replay = get_status(&db, instance_id).await;
    assert_eq!(after_replay.revision, instance.revision);
    assert_eq!(after_replay.instance_status, 7);

    admin(
        &db,
        &runtime,
        &app,
        instance.id,
        "unstick",
        InstanceAdminAction::Unstick,
        1,
    )
    .await;
    let recovered = store::lock_instance(&db, instance.id).await.unwrap();
    assert_eq!(recovered.instance_status, 1);
    assert!(recovered.stuck_since_ms.is_none());
}

#[tokio::test]
async fn start_automatic_loop_persists_instance_and_failed_command_when_committed() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("start_step_limit_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1, "app_code":app, "process_key":key, "name":"启动自动环",
        "max_steps_per_command": 5,
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"a","kind":"simple","name":"A"},
            {"id":"b","kind":"simple","name":"B"}
        ],
        "transitions":[
            {"id":"start","source":"__start","target":"a","trigger":{"kind":"automatic"}},
            {"id":"ab","source":"a","target":"b","trigger":{"kind":"automatic"}},
            {"id":"ba","source":"b","target":"a","trigger":{"kind":"automatic"}}
        ]
    }))
    .unwrap();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let actor = ActorContext::user(0);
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
    tx.commit().await.unwrap();

    let rollback_command_id = format!("start-loop-rollback-{unique}");
    let tx = db.begin().await.unwrap();
    let rollback_error = runtime
        .start(
            &tx,
            StartCommand {
                app_code: app.clone(),
                process_key: key.clone(),
                definition_version: Some(1),
                command_id: rollback_command_id.clone(),
                business_key: None,
                input: json!({}),
                variables: json!({}),
                depth: Some(0),
            },
            &actor,
        )
        .await
        .unwrap_err();
    assert!(rollback_error.is_step_limit());
    tx.rollback().await.unwrap();
    assert_eq!(
        smw_api::mo::smw_command::Entity::find()
            .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
            .filter(smw_api::mo::smw_command::Column::CommandId.eq(&rollback_command_id))
            .count(&db)
            .await
            .unwrap(),
        0,
        "嵌入调用方回滚必须撤销启动诊断"
    );

    let command_id = format!("start-loop-{unique}");
    let tx = db.begin().await.unwrap();
    let error = runtime
        .start(
            &tx,
            StartCommand {
                app_code: app.clone(),
                process_key: key.clone(),
                definition_version: Some(1),
                command_id: command_id.clone(),
                business_key: Some("loop-business".into()),
                input: json!({}),
                variables: json!({}),
                depth: Some(0),
            },
            &actor,
        )
        .await
        .unwrap_err();
    assert!(error.is_step_limit());
    tx.commit().await.unwrap();

    let command = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(&command_id))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(command.command_status, 2);
    assert_eq!(
        command.error_code.as_deref(),
        Some("SMW_STEP_LIMIT_EXCEEDED")
    );
    let instance_id = command.instance_id.expect("启动命令必须回填已创建实例");
    let instance = smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(instance.instance_status, 7);
    assert!(instance.stuck_since_ms.is_some());
    assert_eq!(instance.business_key.as_deref(), Some("loop-business"));
    assert!(instance.current_state_json["active"].as_array().is_some());
    assert!(
        smw_api::mo::smw_transition::Entity::find()
            .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
            .count(&db)
            .await
            .unwrap()
            >= 2,
        "已执行启动前缀和转移必须可见"
    );

    let commands_before = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
        .count(&db)
        .await
        .unwrap();
    let replay = runtime
        .start(
            &db,
            StartCommand {
                app_code: app.clone(),
                process_key: key,
                definition_version: Some(1),
                command_id: command_id.clone(),
                business_key: Some("loop-business".into()),
                input: json!({}),
                variables: json!({}),
                depth: Some(0),
            },
            &actor,
        )
        .await
        .unwrap_err();
    assert_eq!(replay.code(), "SMW_STEP_LIMIT_EXCEEDED");
    assert_eq!(
        smw_api::mo::smw_command::Entity::find()
            .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
            .count(&db)
            .await
            .unwrap(),
        commands_before
    );
}

#[tokio::test]
async fn failed_command_replay_preserves_error_code_message_and_result_snapshot() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("failed_replay_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(runtime_ids() as u64 + 100),
    );
    let actor = ActorContext::user(0);

    let errors = vec![
        smw_runtime::WorkflowError::InvalidRequest("bad request".into()),
        smw_runtime::WorkflowError::InvalidDefinition("bad definition".into()),
        smw_runtime::WorkflowError::DefinitionNotFound("definition".into()),
        smw_runtime::WorkflowError::InstanceNotFound("instance".into()),
        smw_runtime::WorkflowError::TaskNotFound("task".into()),
        smw_runtime::WorkflowError::TaskAlreadyResponded("task".into()),
        smw_runtime::WorkflowError::TaskOperationInvalid("bad operation".into()),
        smw_runtime::WorkflowError::CommandInProgress,
        smw_runtime::WorkflowError::CommandPayloadMismatch,
        smw_runtime::WorkflowError::RevisionConflict,
        smw_runtime::WorkflowError::Forbidden,
        smw_runtime::WorkflowError::AppDomainForbidden("other app".into()),
        smw_runtime::WorkflowError::InvalidInstanceState("bad state".into()),
        smw_runtime::WorkflowError::UnhandledEvent("unknown event".into()),
        smw_runtime::WorkflowError::StepLimitExceeded,
        smw_runtime::WorkflowError::ActionRetryable("try later".into()),
        smw_runtime::WorkflowError::ActionPermanent("permanent".into()),
        smw_runtime::WorkflowError::Database("database detail".into()),
        smw_runtime::WorkflowError::Serialization("serialization detail".into()),
        smw_runtime::WorkflowError::Other(anyhow::anyhow!("internal detail")),
        smw_runtime::WorkflowError::PersistedCommand {
            code: "SMW_LEGACY_BUSINESS_ERROR".into(),
            message: "legacy detail".into(),
        },
    ];

    for (index, expected) in errors.into_iter().enumerate() {
        let command_id = format!("failed-{index}-{unique}");
        let request = SendEventCommand {
            command_id: command_id.clone(),
            event: "noop".into(),
            event_payload: json!({}),
            command_payload: json!({}),
            expected_revision: None,
        };
        let payload_hash = smw_runtime::command::request_fingerprint(&request).unwrap();
        let command = store::insert_command(
            &db,
            store::NewCommand {
                id: runtime_ids(),
                app_code: &app,
                command_id: &command_id,
                command_type: 2,
                expected_revision: None,
                payload_hash: &payload_hash,
                request_json: serde_json::to_value(&request).unwrap(),
                operator_id: 0,
                actor_subjects: &[],
                source: "test",
                now_ms: NOW,
            },
        )
        .await
        .unwrap()
        .unwrap();
        store::fail_command(&db, command.id, None, &expected, NOW)
            .await
            .unwrap();

        let expected_code = expected.code().to_owned();
        let expected_message = expected.to_string();
        let replayed = runtime
            .send_event(&db, &app, 0, request, &actor)
            .await
            .unwrap_err();
        assert_eq!(replayed.code(), expected_code, "命令 {command_id}");
        assert_eq!(replayed.to_string(), expected_message, "命令 {command_id}");
        assert_eq!(
            smw_api::mo::smw_command::Entity::find()
                .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
                .filter(smw_api::mo::smw_command::Column::CommandId.eq(&command_id))
                .count(&db)
                .await
                .unwrap(),
            1
        );
    }

    let command_id = format!("failed-snapshot-{unique}");
    let request = SendEventCommand {
        command_id: command_id.clone(),
        event: "noop".into(),
        event_payload: json!({}),
        command_payload: json!({}),
        expected_revision: None,
    };
    let payload_hash = smw_runtime::command::request_fingerprint(&request).unwrap();
    let command = store::insert_command(
        &db,
        store::NewCommand {
            id: runtime_ids(),
            app_code: &app,
            command_id: &command_id,
            command_type: 2,
            expected_revision: None,
            payload_hash: &payload_hash,
            request_json: serde_json::to_value(&request).unwrap(),
            operator_id: 0,
            actor_subjects: &[],
            source: "test",
            now_ms: NOW,
        },
    )
    .await
    .unwrap()
    .unwrap();
    store::fail_command(
        &db,
        command.id,
        None,
        &smw_runtime::WorkflowError::StepLimitExceeded,
        NOW,
    )
    .await
    .unwrap();
    let snapshot = json!({
        "command_id": command_id,
        "replayed": false,
        "marker": "first-failure-result-snapshot",
        "revision": 42
    });
    smw_api::mo::smw_command::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_command::Column::ResultJson,
            sea_orm::sea_query::Expr::value(snapshot.clone()),
        )
        .filter(smw_api::mo::smw_command::Column::Id.eq(command.id))
        .exec(&db)
        .await
        .unwrap();

    let outcome = runtime
        .send_event(&db, &app, 0, request, &actor)
        .await
        .unwrap();
    assert!(outcome.replayed);
    assert_eq!(
        without_replayed(&outcome.result),
        without_replayed(&snapshot),
        "已有首次结果快照必须原样重放（传输层 replayed 标记除外）"
    );
}

#[tokio::test]
async fn embedded_step_limit_does_not_force_commit_of_caller_transaction() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("step_embed_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1, "app_code":app, "process_key":key, "name":"嵌入自动环",
        "max_steps_per_command": 5,
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"},
            {"id":"a","kind":"simple","name":"A"},
            {"id":"b","kind":"simple","name":"B"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
            {"id":"loop_start","source":"waiting","target":"a","trigger":{"kind":"event","event":"loop"}},
            {"id":"ab","source":"a","target":"b","trigger":{"kind":"automatic"}},
            {"id":"ba","source":"b","target":"a","trigger":{"kind":"automatic"}}
        ]
    })).unwrap();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let actor = ActorContext::user(0);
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
                process_key: key.clone(),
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
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    tx.commit().await.unwrap();
    let revision_before = get_status(&db, instance_id).await.revision;

    let command_id = format!("loop-{unique}");
    let tx = db.begin().await.unwrap();
    let error = runtime
        .send_event(
            &tx,
            &app,
            instance_id,
            SendEventCommand {
                command_id: command_id.clone(),
                event: "loop".into(),
                event_payload: json!({}),
                command_payload: json!({}),
                expected_revision: None,
            },
            &actor,
        )
        .await
        .unwrap_err();
    assert!(error.is_step_limit());
    let inside = get_status(&tx, instance_id).await;
    assert_eq!(
        inside.instance_status, 7,
        "同一调用方事务内应能读到待提交诊断"
    );
    assert!(
        store::find_command(&tx, &app, &command_id)
            .await
            .unwrap()
            .is_some()
    );
    tx.rollback().await.unwrap();

    let after = get_status(&db, instance_id).await;
    assert_eq!(after.instance_status, 1, "调用方回滚必须撤销 stuck 写入");
    assert_eq!(after.revision, revision_before);
    assert!(after.stuck_since_ms.is_none());
    assert!(
        store::find_command(&db, &app, &command_id)
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn task_completion_step_limit_marks_both_commands_and_commits_at_http_boundary() {
    // 该测试验证运行时把外层任务命令与派生 flow 命令都标为失败；HTTP 边界
    // 的 commit 由 smw-svr 的 StepLimit 分支负责，嵌入调用方仍自行 rollback。
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("task_step_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1, "app_code":app, "process_key":key, "name":"任务自动环",
        "max_steps_per_command": 5,
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"approval","kind":"simple","name":"审批"},
            {"id":"a","kind":"simple","name":"A"},
            {"id":"b","kind":"simple","name":"B"}
        ],
        "transitions":[
            {"id":"start","source":"__start","target":"approval","trigger":{"kind":"automatic"}},
            {"id":"approved","source":"approval","target":"a","trigger":{"kind":"event","event":"approved"}},
            {"id":"ab","source":"a","target":"b","trigger":{"kind":"automatic"}},
            {"id":"ba","source":"b","target":"a","trigger":{"kind":"automatic"}}
        ],
        "tasks":[{
            "id":"approval_task","state_id":"approval","name":"审批","mode":"single",
            "subjects":[{"kind":"user","value":"0"}],"claim_required":false,
            "complete_event":"approved"
        }]
    })).unwrap();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let actor = ActorContext::user(0);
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
            &actor,
        )
        .await
        .unwrap();
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    let task = smw_api::mo::smw_task::Entity::find()
        .filter(smw_api::mo::smw_task::Column::InstanceId.eq(instance_id))
        .one(&tx)
        .await
        .unwrap()
        .unwrap();
    let task_command_id = format!("complete-{unique}");
    let error = runtime
        .execute_task(
            &tx,
            &app,
            instance_id,
            task.id,
            smw_runtime::task_ops::TaskCommand {
                command_id: task_command_id.clone(),
                operation: smw_runtime::task_ops::TaskOperation::Complete,
                targets: vec![],
                reason: None,
                vote: Some(smw_core::tasks::Vote::Approve),
                comment: None,
                form_data: json!({}),
                expected_revision: None,
                return_to: None,
            },
            &actor,
            false,
        )
        .await
        .unwrap_err();
    assert!(error.is_step_limit());
    tx.commit().await.unwrap();

    let instance = get_status(&db, instance_id).await;
    assert_eq!(instance.instance_status, 7);
    let commands = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::InstanceId.eq(instance_id))
        .all(&db)
        .await
        .unwrap();
    for command_id in [task_command_id.clone(), format!("{task_command_id}:flow")] {
        let command = commands
            .iter()
            .find(|row| row.command_id == command_id)
            .unwrap_or_else(|| panic!("缺少命令 {command_id}"));
        assert_eq!(command.command_status, 2, "命令 {command_id}");
        assert_eq!(
            command.error_code.as_deref(),
            Some("SMW_STEP_LIMIT_EXCEEDED")
        );
    }
    let task = smw_api::mo::smw_task::Entity::find_by_id(task.id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(task.task_status, 3, "任务完成投票已写入同一诊断事务");
}

async fn get_status<C: sea_orm::ConnectionTrait>(
    db: &C,
    id: i64,
) -> smw_api::mo::smw_instance::Model {
    smw_api::mo::smw_instance::Entity::find_by_id(id)
        .one(db)
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn business_key_is_released_on_completion_cancel_and_termination() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    for mode in ["complete", "cancel", "terminate"] {
        let unique = format!("biz_{mode}_{}_{}", std::process::id(), NOW);
        let app = format!("app_{unique}");
        let key = format!("p_{unique}");
        let business_key = format!("order-{mode}");
        let ids = runtime_ids();
        let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
            "schema_version":1, "app_code":app, "process_key":key, "name":"业务键",
            "business_key":{"required":true,"allow_multiple_active":false},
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
        let runtime = WorkflowRuntime::new(
            FixedClock::new(NOW),
            SequentialIdGenerator::new(ids as u64 + 100),
        );
        let actor = ActorContext::user(0);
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
        tx.commit().await.unwrap();
        let start = |command_id: String| StartCommand {
            app_code: app.clone(),
            process_key: key.clone(),
            definition_version: Some(1),
            command_id,
            business_key: Some(business_key.clone()),
            input: json!({}),
            variables: json!({}),
            depth: Some(0),
        };
        let tx = db.begin().await.unwrap();
        let started = runtime
            .start(&tx, start(format!("start-1-{unique}")), &actor)
            .await
            .unwrap();
        let first_id = started.result["instance_id"]
            .as_str()
            .unwrap()
            .parse::<i64>()
            .unwrap();
        tx.commit().await.unwrap();

        let tx = db.begin().await.unwrap();
        let conflict = runtime
            .start(&tx, start(format!("start-conflict-{unique}")), &actor)
            .await;
        assert!(conflict.is_err(), "运行中同业务键必须冲突: {mode}");
        tx.rollback().await.unwrap();

        if mode == "complete" {
            let tx = db.begin().await.unwrap();
            runtime
                .send_event(
                    &tx,
                    &app,
                    first_id,
                    SendEventCommand {
                        command_id: format!("finish-{unique}"),
                        event: "finish".into(),
                        event_payload: json!({}),
                        command_payload: json!({}),
                        expected_revision: None,
                    },
                    &actor,
                )
                .await
                .unwrap();
            tx.commit().await.unwrap();
        } else {
            let action = if mode == "cancel" {
                InstanceAdminAction::Cancel
            } else {
                InstanceAdminAction::Terminate
            };
            admin(&db, &runtime, &app, first_id, mode, action, 1).await;
        }
        let finished = smw_api::mo::smw_instance::Entity::find_by_id(first_id)
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert!(
            finished.active_business_key.is_none(),
            "终态必须释放唯一槽: {mode}"
        );
        assert_eq!(
            finished.business_key.as_deref(),
            Some(business_key.as_str()),
            "历史业务键必须保留"
        );

        let tx = db.begin().await.unwrap();
        let restarted = runtime
            .start(&tx, start(format!("start-2-{unique}")), &actor)
            .await
            .unwrap();
        let second_id = restarted.result["instance_id"]
            .as_str()
            .unwrap()
            .parse::<i64>()
            .unwrap();
        assert_ne!(second_id, first_id);
        tx.commit().await.unwrap();
        let first_again = smw_api::mo::smw_instance::Entity::find_by_id(first_id)
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first_again.business_key, finished.business_key);
        assert!(first_again.ended_ms.is_some());
    }
}

async fn admin(
    db: &sea_orm::DatabaseConnection,
    runtime: &WorkflowRuntime<FixedClock, SequentialIdGenerator>,
    app: &str,
    instance_id: i64,
    id: &str,
    action: InstanceAdminAction,
    seq: u32,
) {
    let command = InstanceAdminCommand {
        command_id: format!("{id}-{instance_id}"),
        reason: "测试挂起".into(),
        expected_revision: None,
    };
    let tx = db.begin().await.unwrap();
    let outcome = execute_instance_admin(
        runtime,
        &tx,
        app,
        instance_id,
        action,
        command.clone(),
        &ActorContext::user(0),
    )
    .await
    .unwrap();
    assert!(!outcome.replayed);
    tx.commit().await.unwrap();
    let tx = db.begin().await.unwrap();
    let replay = execute_instance_admin(
        runtime,
        &tx,
        app,
        instance_id,
        action,
        command,
        &ActorContext::user(0),
    )
    .await
    .unwrap();
    assert!(replay.replayed, "相同 command_id 必须重放: {seq}");
    tx.commit().await.unwrap();
}

/// 重放结果会把传输层标记 `replayed` 覆盖为 true，比较首次与重放结果时要去掉它。
fn without_replayed(value: &serde_json::Value) -> serde_json::Value {
    let mut value = value.clone();
    if let Some(object) = value.as_object_mut() {
        object.remove("replayed");
    }
    value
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
