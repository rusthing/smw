//! 版本迁移 dry-run/确认的真实 PostgreSQL 测试。

use std::collections::BTreeSet;

use sea_orm::{
    ActiveModelTrait, ColumnTrait, Database, DatabaseConnection, EntityTrait, QueryFilter,
    QueryOrder, TransactionTrait,
};
use serde_json::{Value, json};
use smw_api::dto::MigrationMappings;
use smw_api::mo::{
    smw_instance, smw_instance_link, smw_state_token, smw_task, smw_timer, smw_transition,
};
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::runtime::{SendEventCommand, StartCommand, WorkflowRuntime};
use smw_runtime::store::{self, NewDefinitionVersion};
use smw_runtime::version_migration::{
    dry_run, dry_run_with_mappings, execute_migration, execute_migration_with_mappings,
};

const NOW: i64 = 1_760_004_000_000;

#[tokio::test]
async fn compatible_migration_executes_and_missing_active_state_is_rejected() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("migration_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let actor = ActorContext::user(1);
    let v1: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"迁移测试",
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
    let mut v2 = v1.clone();
    v2.name = "迁移测试 V2".into();
    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &key,
            name: &v1.name,
            definition: &v1,
            version_no: 1,
            published: true,
            operator_id: 1,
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
        .parse()
        .unwrap();
    tx.commit().await.unwrap();

    let tx = db.begin().await.unwrap();
    store::insert_version_only(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &key,
            name: &v2.name,
            definition: &v2,
            version_no: 2,
            published: true,
            operator_id: 1,
            now_ms: NOW + 1,
            id: ids + 2,
            definition_id: ids,
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let report = dry_run(&db, &app, instance_id, 2).await.unwrap();
    assert!(report.compatible, "{:?}", report.issues);
    let tx = db.begin().await.unwrap();
    let result = execute_migration(&tx, &app, instance_id, 2, &actor, None, ids + 10)
        .await
        .unwrap();
    assert_eq!(result["from_version"], 1);
    assert_eq!(result["to_version"], 2);
    tx.commit().await.unwrap();
    let instance = smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(instance.version_no, 2);

    // 发布删除 waiting 的 v3；dry-run 必须指出活动状态缺失，确认执行失败。
    let mut v3 = v2.clone();
    v3.states.retain(|state| state.id != "waiting");
    let tx = db.begin().await.unwrap();
    store::insert_version_only(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &key,
            name: &v3.name,
            definition: &v3,
            version_no: 3,
            published: true,
            operator_id: 1,
            now_ms: NOW + 2,
            id: ids + 3,
            definition_id: ids,
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let report = dry_run(&db, &app, instance_id, 3).await.unwrap();
    assert!(!report.compatible);
    assert!(
        report
            .issues
            .iter()
            .any(|issue| issue["code"] == "MISSING_ACTIVE_STATE")
    );
    let tx = db.begin().await.unwrap();
    let error = execute_migration(&tx, &app, instance_id, 3, &actor, None, ids + 11)
        .await
        .unwrap_err();
    tx.rollback().await.unwrap();
    assert_eq!(error.code(), "SMW_DEFINITION_INVALID");
    let instance = smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(instance.version_no, 2, "失败迁移不能改变绑定版本");
}

#[tokio::test]
async fn variable_policy_drift_blocks_migration_without_writing() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("migration_vars_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let actor = ActorContext::user(1);
    let v1: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"变量迁移测试",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
            {"id":"finish","source":"waiting","target":"done","trigger":{"kind":"event","event":"finish"}}
        ],
        "variables":{"max_bytes":4096,"max_array_len":100,"max_depth":16}
    })).unwrap();
    let mut v2 = v1.clone();
    v2.variables.max_bytes = 32;
    v2.variables.max_array_len = 1;
    v2.variables.max_depth = 1;
    v2.variables.writable_top_level = vec!["allowed".into()];

    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &key,
            name: &v1.name,
            definition: &v1,
            version_no: 1,
            published: true,
            operator_id: 1,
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
                variables: json!({"order":{"id":"o-1"},"items":[1,2]}),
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
    let tx = db.begin().await.unwrap();
    store::insert_version_only(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &key,
            name: &v2.name,
            definition: &v2,
            version_no: 2,
            published: true,
            operator_id: 1,
            now_ms: NOW + 1,
            id: ids + 2,
            definition_id: ids,
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let before = smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    let report = dry_run(&db, &app, instance_id, 2).await.unwrap();
    assert!(!report.compatible);
    for code in [
        "VARIABLE_NOT_WRITABLE",
        "VARIABLE_TOO_LARGE",
        "VARIABLE_ARRAY_TOO_LONG",
        "VARIABLE_DEPTH_EXCEEDED",
    ] {
        assert!(
            report.issues.iter().any(|issue| issue["code"] == code),
            "缺少 {code}: {:?}",
            report.issues
        );
    }
    let after = smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after.version_no, before.version_no);
    assert_eq!(after.revision, before.revision);
    assert_eq!(after.variables_json, before.variables_json);

    let tx = db.begin().await.unwrap();
    assert!(
        execute_migration(&tx, &app, instance_id, 2, &actor, None, ids + 10)
            .await
            .is_err()
    );
    tx.rollback().await.unwrap();
    let after_failed = smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after_failed.version_no, 1);
    assert_eq!(after_failed.revision, before.revision);
}

#[tokio::test]
async fn same_name_parent_change_and_missing_mappings_are_reported_without_writes() {
    let Some(db) = test_db().await else {
        return;
    };
    let unique = unique("migration-parent");
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let actor = ActorContext::user(1);
    let v1 = parse_definition(layered_definition(&app, &key));
    publish(&db, &app, &key, 1, ids, ids + 1, &v1).await;
    let instance_id = start_layered_instance(&db, ids, &app, &key, &unique, &actor).await;

    // v2 保留 waiting 同名、同 kind，但把它从 box_a 移到 box_b。
    let mut v2_value = layered_definition(&app, &key);
    mutate_state(&mut v2_value, "waiting")["parent_id"] = json!("box_b");
    let v2 = parse_definition(v2_value);
    publish(&db, &app, &key, 2, ids, ids + 2, &v2).await;

    let before = persisted_migration_rows(&db, instance_id).await;
    let report = dry_run(&db, &app, instance_id, 2).await.unwrap();
    assert!(!report.compatible);
    assert!(
        report
            .issues
            .iter()
            .any(|issue| { issue["code"] == "STATE_PARENT_MISMATCH" && issue["id"] == "waiting" }),
        "应列出同名活动状态父级变化: {:?}",
        report.issues
    );
    assert_eq!(
        persisted_migration_rows(&db, instance_id).await,
        before,
        "dry-run 不得写入"
    );

    let mut missing_target = MigrationMappings::default();
    missing_target
        .active_states
        .insert("waiting".into(), "removed".into());
    let report = dry_run_with_mappings(&db, &app, instance_id, 2, &missing_target)
        .await
        .unwrap();
    assert!(
        report.issues.iter().any(|issue| {
            issue["code"] == "MAPPING_TARGET_NOT_FOUND" && issue["id"] == "waiting"
        }),
        "显式映射的目标不存在必须列出: {:?}",
        report.issues
    );

    let mut bad_mapping = MigrationMappings::default();
    bad_mapping
        .active_states
        .insert("waiting".into(), "box_a".into());
    let report = dry_run_with_mappings(&db, &app, instance_id, 2, &bad_mapping)
        .await
        .unwrap();
    assert!(
        report
            .issues
            .iter()
            .any(|issue| { issue["code"] == "STATE_KIND_MISMATCH" && issue["id"] == "waiting" }),
        "映射到 compound 应因 kind 不兼容被拒绝: {:?}",
        report.issues
    );
    assert_eq!(persisted_migration_rows(&db, instance_id).await, before);

    let tx = db.begin().await.unwrap();
    let error = execute_migration(&tx, &app, instance_id, 2, &actor, None, ids + 30)
        .await
        .unwrap_err();
    tx.rollback().await.unwrap();
    assert_eq!(error.code(), "SMW_DEFINITION_INVALID");
    assert_eq!(persisted_migration_rows(&db, instance_id).await, before);

    // v3 同时改名活动状态、运行中任务定义和计时器定义；不给映射时三项都必须列出。
    let mut v3_value = layered_definition(&app, &key);
    mutate_state(&mut v3_value, "waiting")["id"] = json!("waiting_v2");
    for transition in v3_value["transitions"].as_array_mut().unwrap() {
        if transition["source"] == "waiting" {
            transition["source"] = json!("waiting_v2");
        }
    }
    v3_value["tasks"][0]["id"] = json!("approval_task_v2");
    v3_value["tasks"][0]["state_id"] = json!("waiting_v2");
    v3_value["timers"][0]["id"] = json!("waiting_timeout_v2");
    v3_value["timers"][0]["state_id"] = json!("waiting_v2");
    let v3 = parse_definition(v3_value);
    publish(&db, &app, &key, 3, ids, ids + 3, &v3).await;

    let before_v3 = persisted_migration_rows(&db, instance_id).await;
    let report = dry_run(&db, &app, instance_id, 3).await.unwrap();
    for code in [
        "MISSING_ACTIVE_STATE",
        "MISSING_TASK_DEFINITION",
        "MISSING_TIMER_DEFINITION",
    ] {
        assert!(
            report.issues.iter().any(|issue| issue["code"] == code),
            "缺少 {code}: {:?}",
            report.issues
        );
    }
    assert_eq!(persisted_migration_rows(&db, instance_id).await, before_v3);

    let mut partial = MigrationMappings::default();
    partial
        .active_states
        .insert("waiting".into(), "waiting_v2".into());
    let report = dry_run_with_mappings(&db, &app, instance_id, 3, &partial)
        .await
        .unwrap();
    assert!(!report.compatible, "只映射活动状态不能跳过任务/计时器");
    assert!(
        report
            .issues
            .iter()
            .any(|issue| issue["code"] == "MISSING_TASK_DEFINITION")
    );
    assert!(
        report
            .issues
            .iter()
            .any(|issue| issue["code"] == "MISSING_TIMER_DEFINITION")
    );
    assert_eq!(persisted_migration_rows(&db, instance_id).await, before_v3);
}

#[tokio::test]
async fn region_path_change_is_reported_for_descendant_without_writes() {
    let Some(db) = test_db().await else {
        return;
    };
    let unique = unique("migration-region");
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let actor = ActorContext::user(1);
    let v1 = parse_definition(parallel_definition(&app, &key));
    publish(&db, &app, &key, 1, ids, ids + 1, &v1).await;
    let instance_id = start_layered_instance(&db, ids, &app, &key, &unique, &actor).await;

    // 实际活动叶子 leaf2 同名保留，但从 r2 移到 c1，父级与区域祖先链均改变。
    let mut v2_value = parallel_definition(&app, &key);
    mutate_state(&mut v2_value, "leaf2")["parent_id"] = json!("c1");
    let v2 = parse_definition(v2_value);
    publish(&db, &app, &key, 2, ids, ids + 2, &v2).await;

    let before = persisted_migration_rows(&db, instance_id).await;
    let report = dry_run(&db, &app, instance_id, 2).await.unwrap();
    assert!(
        report.active_states.iter().any(|id| id == "leaf2"),
        "测试实例应停留在 leaf2: {:?}",
        report.active_states
    );
    assert!(
        report.issues.iter().any(|issue| {
            (issue["code"] == "REGION_MISMATCH" || issue["code"] == "STATE_PARENT_MISMATCH")
                && issue["id"] == "leaf2"
        }),
        "leaf2 的父级/区域变化必须列出: {:?}",
        report.issues
    );
    assert_eq!(persisted_migration_rows(&db, instance_id).await, before);
}

#[tokio::test]
async fn dangling_running_subprocess_link_is_reported_without_writes() {
    let Some(db) = test_db().await else {
        return;
    };
    let unique = unique("migration-link");
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let actor = ActorContext::user(1);
    let v1 = parse_definition(layered_definition(&app, &key));
    publish(&db, &app, &key, 1, ids, ids + 1, &v1).await;
    let instance_id = start_layered_instance(&db, ids, &app, &key, &unique, &actor).await;

    let link_id = ids + 40;
    smw_api::mo::smw_instance_link::ActiveModel {
        id: sea_orm::ActiveValue::Set(link_id),
        app_code: sea_orm::ActiveValue::Set(app.clone()),
        parent_instance_id: sea_orm::ActiveValue::Set(instance_id),
        child_instance_id: sea_orm::ActiveValue::Set(instance_id),
        parent_version_id: sea_orm::ActiveValue::Set(ids + 1),
        child_version_id: sea_orm::ActiveValue::Set(ids + 1),
        call_state_id: sea_orm::ActiveValue::Set("waiting".into()),
        call_node_id: sea_orm::ActiveValue::Set("call_old".into()),
        link_round: sea_orm::ActiveValue::Set(1),
        link_status: sea_orm::ActiveValue::Set(1),
        failure_policy: sea_orm::ActiveValue::Set(1),
        cancel_policy: sea_orm::ActiveValue::Set(1),
        depth: sea_orm::ActiveValue::Set(1),
        correlation_id: sea_orm::ActiveValue::Set(None),
        result_command_id: sea_orm::ActiveValue::Set(None),
        result_json: sea_orm::ActiveValue::Set(None),
        result_ms: sea_orm::ActiveValue::Set(None),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(NOW),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(NOW),
    }
    .insert(&db)
    .await
    .unwrap();

    let mut v2_value = layered_definition(&app, &key);
    v2_value["name"] = json!("删除子流程引用");
    v2_value["subprocesses"] = json!([]);
    let v2 = parse_definition(v2_value);
    publish(&db, &app, &key, 2, ids, ids + 2, &v2).await;

    let before = persisted_migration_rows(&db, instance_id).await;
    let report = dry_run(&db, &app, instance_id, 2).await.unwrap();
    assert!(
        report.issues.iter().any(|issue| {
            issue["code"] == "DANGLING_SUBPROCESS_LINK"
                && issue["id"] == "call_old"
                && issue["kind"] == "subprocess_link"
        }),
        "运行中 link 的 call_node 必须在目标 subprocesses 中: {:?}",
        report.issues
    );
    assert_eq!(persisted_migration_rows(&db, instance_id).await, before);

    let tx = db.begin().await.unwrap();
    assert!(
        execute_migration(&tx, &app, instance_id, 2, &actor, None, ids + 41)
            .await
            .is_err()
    );
    tx.rollback().await.unwrap();
    assert_eq!(persisted_migration_rows(&db, instance_id).await, before);
}

#[tokio::test]
async fn explicit_mappings_update_runtime_references_and_preserve_history() {
    let Some(db) = test_db().await else {
        return;
    };
    let unique = unique("migration-valid");
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let actor = ActorContext::user(1);
    let v1 = parse_definition(layered_definition(&app, &key));
    publish(&db, &app, &key, 1, ids, ids + 1, &v1).await;
    let instance_id = start_layered_instance(&db, ids, &app, &key, &unique, &actor).await;

    let mut v2_value = layered_definition(&app, &key);
    mutate_state(&mut v2_value, "waiting")["id"] = json!("approved");
    for transition in v2_value["transitions"].as_array_mut().unwrap() {
        if transition["source"] == "waiting" {
            transition["source"] = json!("approved");
        }
    }
    v2_value["tasks"][0]["id"] = json!("approval_task_v2");
    v2_value["tasks"][0]["state_id"] = json!("approved");
    v2_value["timers"][0]["id"] = json!("waiting_timeout_v2");
    v2_value["timers"][0]["state_id"] = json!("approved");
    let v2 = parse_definition(v2_value);
    publish(&db, &app, &key, 2, ids, ids + 2, &v2).await;

    let mut mappings = MigrationMappings::default();
    mappings
        .active_states
        .insert("waiting".into(), "approved".into());
    mappings
        .tasks
        .insert("approval_task".into(), "approval_task_v2".into());
    mappings
        .timers
        .insert("waiting_timeout".into(), "waiting_timeout_v2".into());

    let before = persisted_migration_rows(&db, instance_id).await;
    let before_tokens = smw_state_token::Entity::find()
        .filter(smw_state_token::Column::InstanceId.eq(instance_id))
        .filter(smw_state_token::Column::TokenKind.eq(1))
        .all(&db)
        .await
        .unwrap();
    let old_waiting_token = before_tokens
        .iter()
        .find(|token| token.state_id == "waiting")
        .unwrap()
        .clone();
    let old_box_token = before_tokens
        .iter()
        .find(|token| token.state_id == "box_a")
        .unwrap()
        .clone();
    let old_task = smw_task::Entity::find()
        .filter(smw_task::Column::InstanceId.eq(instance_id))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    let old_timer = smw_timer::Entity::find()
        .filter(smw_timer::Column::InstanceId.eq(instance_id))
        .one(&db)
        .await
        .unwrap()
        .unwrap();

    let report = dry_run_with_mappings(&db, &app, instance_id, 2, &mappings)
        .await
        .unwrap();
    assert!(report.compatible, "{:?}", report.issues);
    assert_eq!(persisted_migration_rows(&db, instance_id).await, before);

    let tx = db.begin().await.unwrap();
    let result = execute_migration_with_mappings(
        &tx,
        &app,
        instance_id,
        2,
        &mappings,
        &actor,
        None,
        ids + 50,
    )
    .await
    .unwrap();
    assert_eq!(result["migrated_tasks"], 1);
    assert_eq!(result["migrated_timers"], 1);
    tx.commit().await.unwrap();

    let instance = smw_instance::Entity::find_by_id(instance_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(instance.definition_version_id, ids + 2);
    assert_eq!(instance.version_no, 2);
    let snapshot: smw_core::engine::MachineSnapshot =
        serde_json::from_value(instance.current_state_json).unwrap();
    assert!(snapshot.active.contains("approved"));
    assert!(snapshot.active.contains("box_a"));
    assert!(!snapshot.active.contains("waiting"));

    let approved_token = smw_state_token::Entity::find_by_id(old_waiting_token.id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        approved_token.state_id, "approved",
        "保留令牌 ID 并更新状态"
    );
    assert_eq!(approved_token.parent_token_id, Some(old_box_token.id));
    assert_eq!(approved_token.entered_ms, old_waiting_token.entered_ms);
    let box_token = smw_state_token::Entity::find_by_id(old_box_token.id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(box_token.state_id, "box_a");

    let task = smw_task::Entity::find_by_id(old_task.id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(task.definition_version_id, ids + 2);
    assert_eq!(task.task_definition_id, "approval_task_v2");
    assert_eq!(task.state_id, "approved");
    assert_eq!(task.task_status, old_task.task_status);

    let timer = smw_timer::Entity::find_by_id(old_timer.id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(timer.definition_version_id, ids + 2);
    assert_eq!(timer.timer_definition_id, "waiting_timeout_v2");
    assert_eq!(timer.state_id.as_deref(), Some("approved"));
    assert_eq!(timer.timer_status, old_timer.timer_status);

    let after = persisted_migration_rows(&db, instance_id).await;
    assert_eq!(
        after["transitions"], before["transitions"],
        "转移历史不得改写"
    );
    assert_eq!(
        after["links"], before["links"],
        "历史/运行 link 不由迁移改写"
    );
    let audit = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq("MIGRATE_VERSION"))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(audit.definition_version_id, Some(ids + 2));
    assert_eq!(
        audit.detail_json.as_ref().unwrap()["mappings"]["active_states"]["waiting"],
        json!("approved")
    );
    assert_eq!(
        audit.detail_json.as_ref().unwrap()["resolved_active_states"]["waiting"],
        json!("approved")
    );
}

#[tokio::test]
async fn history_configuration_migration_requires_mappings_and_restores_mapped_graph() {
    let Some(db) = test_db().await else {
        return;
    };
    let unique = unique("migration-history");
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let actor = ActorContext::user(1);
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 1_000),
    );

    let v1 = parse_definition(history_migration_definition(&app, &key));
    publish(&db, &app, &key, 1, ids, ids + 1, &v1).await;
    let instance_id = start_layered_instance(&db, ids, &app, &key, &unique, &actor).await;

    send_history_event(
        &db,
        &runtime,
        &app,
        instance_id,
        format!("next-{unique}"),
        "next",
    )
    .await;
    send_history_event(
        &db,
        &runtime,
        &app,
        instance_id,
        format!("leave-{unique}"),
        "leave",
    )
    .await;
    let left = smw_instance::Entity::find_by_id(instance_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    let left_snapshot: smw_core::engine::MachineSnapshot =
        serde_json::from_value(left.current_state_json).unwrap();
    assert_eq!(
        left_snapshot.history["h_shallow"],
        ["nested".to_string()].into_iter().collect()
    );
    assert_eq!(
        left_snapshot.history["h_deep"],
        ["nested".to_string(), "leaf2".to_string()]
            .into_iter()
            .collect()
    );

    // 先恢复到 group 内，使 history 令牌拥有真实的活动父令牌；迁移时同时验证
    // parent_token_id 和 region_id，而不只是 history_json。
    send_history_event(
        &db,
        &runtime,
        &app,
        instance_id,
        format!("restore-before-migration-{unique}"),
        "restore_deep",
    )
    .await;
    let group_token = smw_state_token::Entity::find()
        .filter(smw_state_token::Column::InstanceId.eq(instance_id))
        .filter(smw_state_token::Column::TokenKind.eq(1))
        .filter(smw_state_token::Column::StateId.eq("group"))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    smw_state_token::Entity::update_many()
        .col_expr(
            smw_state_token::Column::RegionId,
            sea_orm::sea_query::Expr::value(Some("r1".to_string())),
        )
        .filter(smw_state_token::Column::InstanceId.eq(instance_id))
        .filter(smw_state_token::Column::TokenKind.eq(2))
        .exec(&db)
        .await
        .unwrap();

    let mut v2_value = history_migration_definition(&app, &key);
    for (old, new) in [
        ("r1", "r1_v2"),
        ("nested", "nested_v2"),
        ("leaf", "leaf_v2"),
        ("leaf2", "leaf2_v2"),
        ("h_shallow", "h_shallow_v2"),
        ("h_deep", "h_deep_v2"),
    ] {
        rename_state_everywhere(&mut v2_value, old, new);
    }
    let v2 = parse_definition(v2_value);
    publish(&db, &app, &key, 2, ids, ids + 2, &v2).await;

    let before = persisted_migration_rows(&db, instance_id).await;
    let no_mappings = dry_run(&db, &app, instance_id, 2).await.unwrap();
    assert!(!no_mappings.compatible);
    for code in ["MISSING_ACTIVE_STATE", "MISSING_HISTORY_NODE"] {
        assert!(
            no_mappings.issues.iter().any(|issue| issue["code"] == code),
            "缺少 {code}: {:?}",
            no_mappings.issues
        );
    }

    let mut mappings = MigrationMappings::default();
    for (old, new) in [
        ("r1", "r1_v2"),
        ("nested", "nested_v2"),
        ("leaf", "leaf_v2"),
        ("leaf2", "leaf2_v2"),
        ("h_shallow", "h_shallow_v2"),
        ("h_deep", "h_deep_v2"),
    ] {
        mappings.active_states.insert(old.into(), new.into());
    }

    let mut missing_history_state = mappings.clone();
    missing_history_state.active_states.remove("leaf2");
    let report = dry_run_with_mappings(&db, &app, instance_id, 2, &missing_history_state)
        .await
        .unwrap();
    assert!(
        report.issues.iter().any(|issue| {
            issue["code"] == "MISSING_HISTORY_STATE"
                && issue["kind"] == "history_state"
                && issue["id"] == "leaf2"
        }),
        "history 配置中的旧活动 ID 也必须单独预检: {:?}",
        report.issues
    );

    let mut missing_target = mappings.clone();
    missing_target
        .active_states
        .insert("nested".into(), "does_not_exist".into());
    let report = dry_run_with_mappings(&db, &app, instance_id, 2, &missing_target)
        .await
        .unwrap();
    assert!(
        report.issues.iter().any(|issue| {
            issue["code"] == "MAPPING_TARGET_NOT_FOUND" && issue["id"] == "nested"
        }),
        "history 映射目标不存在必须拒绝: {:?}",
        report.issues
    );

    let mut missing_history_target = mappings.clone();
    missing_history_target
        .active_states
        .insert("h_deep".into(), "does_not_exist".into());
    let report = dry_run_with_mappings(&db, &app, instance_id, 2, &missing_history_target)
        .await
        .unwrap();
    assert!(
        report.issues.iter().any(|issue| {
            issue["code"] == "MAPPING_TARGET_NOT_FOUND"
                && issue["kind"] == "history"
                && issue["id"] == "h_deep"
        }),
        "history key 自身的映射目标不存在必须拒绝: {:?}",
        report.issues
    );

    let mut cross_region = mappings.clone();
    cross_region
        .active_states
        .insert("nested".into(), "other".into());
    let report = dry_run_with_mappings(&db, &app, instance_id, 2, &cross_region)
        .await
        .unwrap();
    assert!(
        report.issues.iter().any(|issue| {
            issue["code"] == "REGION_MISMATCH"
                && issue["kind"] == "history_state"
                && issue["id"] == "h_deep"
        }),
        "history 配置跨 region 必须拒绝: {:?}",
        report.issues
    );
    assert_eq!(persisted_migration_rows(&db, instance_id).await, before);

    let tx = db.begin().await.unwrap();
    assert!(
        execute_migration_with_mappings(
            &tx,
            &app,
            instance_id,
            2,
            &missing_history_state,
            &actor,
            None,
            ids + 60,
        )
        .await
        .is_err()
    );
    tx.rollback().await.unwrap();
    assert_eq!(persisted_migration_rows(&db, instance_id).await, before);

    let report = dry_run_with_mappings(&db, &app, instance_id, 2, &mappings)
        .await
        .unwrap();
    assert!(report.compatible, "{:?}", report.issues);
    assert_eq!(persisted_migration_rows(&db, instance_id).await, before);

    let tx = db.begin().await.unwrap();
    execute_migration_with_mappings(&tx, &app, instance_id, 2, &mappings, &actor, None, ids + 61)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let migrated_instance = smw_instance::Entity::find_by_id(instance_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    let migrated_snapshot: smw_core::engine::MachineSnapshot =
        serde_json::from_value(migrated_instance.current_state_json).unwrap();
    assert_eq!(
        migrated_snapshot.history["h_shallow_v2"],
        ["nested_v2".to_string()].into_iter().collect()
    );
    assert_eq!(
        migrated_snapshot.history["h_deep_v2"],
        ["nested_v2".to_string(), "leaf2_v2".to_string()]
            .into_iter()
            .collect()
    );
    assert!(!migrated_snapshot.history.contains_key("h_shallow"));
    assert!(!migrated_snapshot.history.contains_key("h_deep"));

    let history_tokens = smw_state_token::Entity::find()
        .filter(smw_state_token::Column::InstanceId.eq(instance_id))
        .filter(smw_state_token::Column::TokenKind.eq(2))
        .order_by_asc(smw_state_token::Column::StateId)
        .all(&db)
        .await
        .unwrap();
    assert_eq!(history_tokens.len(), 2);
    for token in &history_tokens {
        assert_eq!(token.parent_token_id, Some(group_token.id));
        assert_eq!(token.region_id.as_deref(), Some("r1_v2"));
        assert_eq!(
            token.history_kind,
            if token.state_id == "h_deep_v2" {
                Some(2)
            } else {
                Some(1)
            }
        );
    }
    let deep_token = history_tokens
        .iter()
        .find(|token| token.state_id == "h_deep_v2")
        .unwrap();
    assert_eq!(
        deep_token.history_json,
        Some(json!(["leaf2_v2", "nested_v2"]))
    );

    let after_migration = persisted_migration_rows(&db, instance_id).await;
    assert_eq!(
        after_migration["transitions"], before["transitions"],
        "迁移不得改写不可变 transition before/after"
    );

    // 在 group 内直接 restore deep：退出 nested 时不会重写 group 的 history，
    // 因而这里使用的正是迁移后的 deep 配置，应恢复 leaf2_v2 而非默认 leaf_v2。
    let restored = send_history_event(
        &db,
        &runtime,
        &app,
        instance_id,
        format!("restore-deep-after-migration-{unique}"),
        "restore_deep",
    )
    .await;
    let active = restored.result["active_states"]
        .as_array()
        .unwrap()
        .iter()
        .map(|id| id.as_str().unwrap())
        .collect::<BTreeSet<_>>();
    assert!(active.contains("nested_v2"), "{active:?}");
    assert!(active.contains("leaf2_v2"), "{active:?}");
    assert!(!active.contains("leaf_v2"), "{active:?}");
    assert!(!active.contains("h_deep_v2"), "{active:?}");

    // shallow 配置也已改写到 nested_v2；恢复后进入该容器的默认 initial，
    // 与 deep 的完整叶子配置形成对照。
    let restored = send_history_event(
        &db,
        &runtime,
        &app,
        instance_id,
        format!("restore-shallow-after-migration-{unique}"),
        "restore_shallow",
    )
    .await;
    let active = restored.result["active_states"]
        .as_array()
        .unwrap()
        .iter()
        .map(|id| id.as_str().unwrap())
        .collect::<BTreeSet<_>>();
    assert!(active.contains("nested_v2"), "{active:?}");
    assert!(active.contains("leaf_v2"), "{active:?}");
    assert!(!active.contains("leaf2_v2"), "{active:?}");
    assert!(!active.contains("h_shallow_v2"), "{active:?}");

    let original_transitions = before["transitions"].as_array().unwrap();
    for original in original_transitions {
        let id = original["id"].as_i64().unwrap();
        let current = smw_transition::Entity::find_by_id(id)
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::to_value(&current).unwrap(),
            original.clone(),
            "转移 {id} 的 before/after/版本引用在后续恢复后仍须原样"
        );
    }
}

async fn send_history_event(
    db: &DatabaseConnection,
    runtime: &WorkflowRuntime<smw_runtime::clock::FixedClock, SequentialIdGenerator>,
    app: &str,
    instance_id: i64,
    command_id: String,
    event: &str,
) -> smw_runtime::runtime::CommandOutcome {
    let tx = db.begin().await.unwrap();
    let outcome = runtime
        .send_event(
            &tx,
            app,
            instance_id,
            SendEventCommand {
                command_id,
                event: event.into(),
                event_payload: json!({}),
                command_payload: json!({}),
                expected_revision: None,
            },
            &ActorContext::user(1),
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();
    outcome
}

fn rename_state_everywhere(definition: &mut Value, old: &str, new: &str) {
    for state in definition["states"].as_array_mut().unwrap() {
        if state["id"] == old {
            state["id"] = json!(new);
        }
        if state["parent_id"] == old {
            state["parent_id"] = json!(new);
        }
        if state["default_history_target"] == old {
            state["default_history_target"] = json!(new);
        }
    }
    for transition in definition["transitions"].as_array_mut().unwrap() {
        if transition["source"] == old {
            transition["source"] = json!(new);
        }
        if transition["target"] == old {
            transition["target"] = json!(new);
        }
    }
    if let Some(tasks) = definition.get_mut("tasks").and_then(Value::as_array_mut) {
        for task in tasks {
            if task["state_id"] == old {
                task["state_id"] = json!(new);
            }
        }
    }
    if let Some(timers) = definition.get_mut("timers").and_then(Value::as_array_mut) {
        for timer in timers {
            if timer["state_id"] == old {
                timer["state_id"] = json!(new);
            }
        }
    }
}

fn history_migration_definition(app: &str, key: &str) -> Value {
    json!({
        "schema_version": 1,
        "app_code": app,
        "process_key": key,
        "name": "history 迁移测试",
        "states": [
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"p","kind":"parallel","name":"并行"},
            {"id":"r1","kind":"region","name":"区域 1","parent_id":"p"},
            {"id":"r1_initial","kind":"initial","name":"R1 初始","parent_id":"r1"},
            {"id":"group","kind":"compound","name":"历史容器","parent_id":"r1"},
            {"id":"g_start","kind":"initial","name":"组初始","parent_id":"group"},
            {"id":"nested","kind":"compound","name":"嵌套容器","parent_id":"group"},
            {"id":"n_start","kind":"initial","name":"嵌套初始","parent_id":"nested"},
            {"id":"leaf","kind":"simple","name":"叶子","parent_id":"nested"},
            {"id":"leaf2","kind":"simple","name":"叶子 2","parent_id":"nested"},
            {"id":"h_shallow","kind":"history","name":"浅历史","parent_id":"group",
             "history_kind":"shallow","default_history_target":"nested"},
            {"id":"h_deep","kind":"history","name":"深历史","parent_id":"group",
             "history_kind":"deep","default_history_target":"nested"},
            {"id":"r2","kind":"region","name":"区域 2","parent_id":"p"},
            {"id":"r2_initial","kind":"initial","name":"R2 初始","parent_id":"r2"},
            {"id":"other","kind":"simple","name":"另一区域","parent_id":"r2"},
            {"id":"outside","kind":"simple","name":"组外"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"p","trigger":{"kind":"automatic"}},
            {"id":"r1_start","source":"r1_initial","target":"group","trigger":{"kind":"automatic"}},
            {"id":"g_start_nested","source":"g_start","target":"nested","trigger":{"kind":"automatic"}},
            {"id":"n_start_leaf","source":"n_start","target":"leaf","trigger":{"kind":"automatic"}},
            {"id":"r2_start","source":"r2_initial","target":"other","trigger":{"kind":"automatic"}},
            {"id":"next","source":"leaf","target":"leaf2","trigger":{"kind":"event","event":"next"}},
            {"id":"leave","source":"leaf2","target":"outside","trigger":{"kind":"event","event":"leave"}},
            {"id":"restore_deep_outside","source":"outside","target":"h_deep","trigger":{"kind":"event","event":"restore_deep"}},
            {"id":"restore_deep","source":"leaf2","target":"h_deep","trigger":{"kind":"event","event":"restore_deep"}},
            {"id":"restore_shallow","source":"leaf2","target":"h_shallow","trigger":{"kind":"event","event":"restore_shallow"}},
            {"id":"finish","source":"leaf2","target":"done","trigger":{"kind":"event","event":"finish"}}
        ]
    })
}

async fn test_db() -> Option<DatabaseConnection> {
    let url = std::env::var("SMW_TEST_DATABASE_URL")
        .ok()
        .filter(|url| !url.is_empty())?;
    Some(Database::connect(url).await.unwrap())
}

fn unique(prefix: &str) -> String {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    format!("{prefix}_{}_{seq}", std::process::id())
}

fn parse_definition(value: Value) -> smw_core::model::ProcessDefinition {
    serde_json::from_value(value).unwrap()
}

async fn publish(
    db: &DatabaseConnection,
    app: &str,
    key: &str,
    version_no: i32,
    definition_id: i64,
    version_id: i64,
    definition: &smw_core::model::ProcessDefinition,
) {
    let tx = db.begin().await.unwrap();
    if version_no == 1 {
        store::insert_definition_with_version(
            &tx,
            NewDefinitionVersion {
                app_code: app,
                process_key: key,
                name: &definition.name,
                definition,
                version_no,
                published: true,
                operator_id: 1,
                now_ms: NOW,
                id: version_id,
                definition_id,
            },
        )
        .await
        .unwrap();
    } else {
        store::insert_version_only(
            &tx,
            NewDefinitionVersion {
                app_code: app,
                process_key: key,
                name: &definition.name,
                definition,
                version_no,
                published: true,
                operator_id: 1,
                now_ms: NOW + version_no as i64,
                id: version_id,
                definition_id,
            },
        )
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
}

async fn start_layered_instance(
    db: &DatabaseConnection,
    ids: i64,
    app: &str,
    key: &str,
    unique: &str,
    actor: &ActorContext,
) -> i64 {
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let tx = db.begin().await.unwrap();
    let started = runtime
        .start(
            &tx,
            StartCommand {
                app_code: app.into(),
                process_key: key.into(),
                definition_version: Some(1),
                command_id: format!("start-{unique}"),
                business_key: None,
                input: json!({}),
                variables: json!({}),
                depth: Some(0),
            },
            actor,
        )
        .await
        .unwrap();
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    tx.commit().await.unwrap();
    instance_id
}

fn mutate_state<'a>(definition: &'a mut Value, id: &str) -> &'a mut Value {
    definition["states"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|state| state["id"] == id)
        .unwrap_or_else(|| panic!("缺少状态 {id}"))
}

fn layered_definition(app: &str, key: &str) -> Value {
    json!({
        "schema_version": 1,
        "app_code": app,
        "process_key": key,
        "name": "分层迁移测试",
        "states": [
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"box_a","kind":"compound","name":"容器 A"},
            {"id":"a_initial","kind":"initial","name":"A 初始","parent_id":"box_a"},
            {"id":"waiting","kind":"simple","name":"等待","parent_id":"box_a"},
            {"id":"box_b","kind":"compound","name":"容器 B"},
            {"id":"b_initial","kind":"initial","name":"B 初始","parent_id":"box_b"},
            {"id":"other","kind":"simple","name":"其他","parent_id":"box_b"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"box_a","trigger":{"kind":"automatic"}},
            {"id":"a_start","source":"a_initial","target":"waiting","trigger":{"kind":"automatic"}},
            {"id":"finish","source":"waiting","target":"done","trigger":{"kind":"event","event":"finish"}}
        ],
        "tasks": [{
            "id":"approval_task","state_id":"waiting","name":"审批",
            "mode":"single","subjects":[{"kind":"user","value":"1"}]
        }],
        "timers": [{
            "id":"waiting_timeout","state_id":"waiting","kind":"state_timeout",
            "delay_ms":60000,"event":"finish"
        }]
    })
}

fn parallel_definition(app: &str, key: &str) -> Value {
    json!({
        "schema_version": 1,
        "app_code": app,
        "process_key": key,
        "name": "区域迁移测试",
        "states": [
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"p","kind":"parallel","name":"并行"},
            {"id":"r1","kind":"region","name":"区域 1","parent_id":"p"},
            {"id":"c1","kind":"compound","name":"容器 1","parent_id":"r1"},
            {"id":"c1_initial","kind":"initial","name":"C1 初始","parent_id":"c1"},
            {"id":"leaf","kind":"simple","name":"叶子","parent_id":"c1"},
            {"id":"r2","kind":"region","name":"区域 2","parent_id":"p"},
            {"id":"r2_initial","kind":"initial","name":"R2 初始","parent_id":"r2"},
            {"id":"leaf2","kind":"simple","name":"叶子 2","parent_id":"r2"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"p","trigger":{"kind":"automatic"}},
            {"id":"c1_start","source":"c1_initial","target":"leaf","trigger":{"kind":"automatic"}},
            {"id":"r2_start","source":"r2_initial","target":"leaf2","trigger":{"kind":"automatic"}},
            {"id":"finish","source":"leaf","target":"done","trigger":{"kind":"event","event":"finish"}}
        ]
    })
}

async fn persisted_migration_rows(db: &DatabaseConnection, instance_id: i64) -> Value {
    let instance = smw_instance::Entity::find_by_id(instance_id)
        .one(db)
        .await
        .unwrap();
    let tokens = smw_state_token::Entity::find()
        .filter(smw_state_token::Column::InstanceId.eq(instance_id))
        .order_by_asc(smw_state_token::Column::Id)
        .all(db)
        .await
        .unwrap();
    let tasks = smw_task::Entity::find()
        .filter(smw_task::Column::InstanceId.eq(instance_id))
        .order_by_asc(smw_task::Column::Id)
        .all(db)
        .await
        .unwrap();
    let timers = smw_timer::Entity::find()
        .filter(smw_timer::Column::InstanceId.eq(instance_id))
        .order_by_asc(smw_timer::Column::Id)
        .all(db)
        .await
        .unwrap();
    let links = smw_instance_link::Entity::find()
        .filter(smw_instance_link::Column::ParentInstanceId.eq(instance_id))
        .order_by_asc(smw_instance_link::Column::Id)
        .all(db)
        .await
        .unwrap();
    let transitions = smw_transition::Entity::find()
        .filter(smw_transition::Column::InstanceId.eq(instance_id))
        .order_by_asc(smw_transition::Column::Id)
        .all(db)
        .await
        .unwrap();
    let audits = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(instance_id))
        .order_by_asc(smw_api::mo::smw_audit_log::Column::Id)
        .all(db)
        .await
        .unwrap();
    json!({
        "instance": instance,
        "tokens": tokens,
        "tasks": tasks,
        "timers": timers,
        "links": links,
        "transitions": transitions,
        "audits": audits,
    })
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
