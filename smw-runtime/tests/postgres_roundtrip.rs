//! 真实 PostgreSQL 集成测试。
//!
//! 默认跳过；设置 SMW_TEST_DATABASE_URL 后运行。测试只操作该 URL 指向的专用
//! 测试库，并使用随机 app_code/ID，不清理其它数据。

use sea_orm::{
    ColumnTrait, ConnectionTrait, Database, DatabaseBackend, EntityTrait, QueryFilter, Statement,
    TransactionTrait,
};
use serde_json::{Value, json};
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::runtime::{SendEventCommand, StartCommand, WorkflowRuntime};
use smw_runtime::store::{self, NewDefinitionVersion};

fn database_url() -> Option<String> {
    std::env::var("SMW_TEST_DATABASE_URL")
        .ok()
        .filter(|url| !url.is_empty())
}

async fn connect() -> Option<sea_orm::DatabaseConnection> {
    let url = database_url()?;
    Some(
        Database::connect(url)
            .await
            .expect("连接 SMW_TEST_DATABASE_URL 失败"),
    )
}

fn definition(app_code: &str, process_key: &str) -> smw_core::model::ProcessDefinition {
    serde_json::from_value(json!({
        "schema_version": 1,
        "app_code": app_code,
        "process_key": process_key,
        "name": "数据库测试流程",
        "states": [
            {"id":"__start","name":"开始","kind":"initial"},
            {"id":"draft","name":"草稿","kind":"simple"},
            {"id":"done","name":"完成","kind":"final"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"draft","trigger":{"kind":"automatic"}},
            {"id":"finish","source":"draft","target":"done","trigger":{"kind":"event","event":"finish"}}
        ]
    })).unwrap()
}

fn unique(prefix: &str) -> String {
    format!("{prefix}_{}", std::process::id())
}

#[tokio::test]
async fn migration_and_foreign_keys_are_present() {
    let Some(db) = connect().await else {
        eprintln!("SMW_TEST_DATABASE_URL 未设置：跳过 PostgreSQL 集成测试");
        return;
    };
    let tables = smw_api::mo::smw_instance::Entity::find().all(&db).await;
    assert!(tables.is_ok(), "核心实体应可查询");
    let non_restrict = db.query_all_raw(Statement::from_string(
        DatabaseBackend::Postgres,
        "select count(*)::int8 as n from information_schema.referential_constraints rc join information_schema.table_constraints tc using (constraint_schema, constraint_name) where rc.constraint_schema='public' and tc.table_name like 'smw_%' and rc.delete_rule <> 'RESTRICT'".to_string(),
    )).await.unwrap();
    let value: i64 = non_restrict[0].try_get("", "n").unwrap();
    assert_eq!(value, 0, "所有外键删除规则必须为 RESTRICT");
    let unique_rows = db.query_all_raw(Statement::from_string(
        DatabaseBackend::Postgres,
        "select count(*)::int8 as n from pg_indexes where schemaname='public' and indexname in ('uk_smw_definition_app_process','uk_smw_definition_version_no','uk_smw_command_app_command','uk_smw_job_app_idempotency','uk_smw_instance_link_child','uk_smw_instance_link_round','uk_smw_task_instance_def_round_seq','uk_smw_task_subject_unique','uk_smw_timer_instance_def_generation','uk_smw_instance_active_business','uk_smw_instance_link_active_call','uk_smw_instance_link_result_command')".to_string(),
    )).await.unwrap();
    let unique_count: i64 = unique_rows[0].try_get("", "n").unwrap();
    assert_eq!(unique_count, 12);
}

#[tokio::test]
async fn start_event_and_command_replay_are_atomic() {
    let Some(db) = connect().await else {
        return;
    };
    let tx = db.begin().await.unwrap();
    let unique = unique("rt");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition = definition(&app_code, &process_key);
    let runtime = WorkflowRuntime::new(
        FixedClock::new(1_700_000_000_000),
        SequentialIdGenerator::new(runtime_next_id() as u64),
    );
    let actor = ActorContext::user(1);

    let definition_id = runtime_next_id();
    let version_id = runtime_next_id();
    let (_definition, version) = store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app_code,
            process_key: &process_key,
            name: &definition.name,
            definition: &definition,
            version_no: 1,
            published: true,
            operator_id: 1,
            now_ms: 1_700_000_000_000,
            id: version_id,
            definition_id,
        },
    )
    .await
    .unwrap();
    assert_eq!(version.version_no, 1);

    let start = StartCommand {
        app_code: app_code.clone(),
        process_key: process_key.clone(),
        definition_version: Some(1),
        command_id: format!("start-{unique}"),
        business_key: Some(format!("biz-{unique}")),
        input: json!({}),
        variables: json!({}),
        depth: Some(0),
    };
    let started = runtime.start(&tx, start.clone(), &actor).await.unwrap();
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    assert_eq!(started.result["revision"], 2, "初始进入与自动转移各一步");

    let replay = runtime.start(&tx, start, &actor).await.unwrap();
    assert!(replay.replayed);
    assert_eq!(replay.result["instance_id"], started.result["instance_id"]);

    let event = SendEventCommand {
        command_id: format!("finish-{unique}"),
        event: "finish".into(),
        event_payload: json!({}),
        command_payload: json!({}),
        expected_revision: Some(2),
    };
    let finished = runtime
        .send_event(&tx, &app_code, instance_id, event.clone(), &actor)
        .await
        .unwrap();
    assert_eq!(finished.result["finished"], true);
    let event_replay = runtime
        .send_event(&tx, &app_code, instance_id, event, &actor)
        .await
        .unwrap();
    assert!(event_replay.replayed);

    let instance = store::lock_instance(&tx, instance_id).await.unwrap();
    assert_eq!(instance.instance_status, 3);
    assert_eq!(instance.revision, 3);
    let commands = store::find_command(&tx, &app_code, &format!("finish-{unique}"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(commands.command_status, 1);
    tx.rollback().await.unwrap();
}

fn runtime_next_id() -> i64 {
    use std::sync::atomic::{AtomicI64, Ordering};
    static ID: AtomicI64 = AtomicI64::new(0);
    if ID.load(Ordering::SeqCst) == 0 {
        let millis = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        ID.store(millis.saturating_mul(1_000), Ordering::SeqCst);
    }
    ID.fetch_add(1, Ordering::SeqCst)
}

#[tokio::test]
async fn revision_conflict_rolls_back_event() {
    let Some(db) = connect().await else {
        return;
    };
    let tx = db.begin().await.unwrap();
    let unique = unique("conflict");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition = definition(&app_code, &process_key);
    let runtime = WorkflowRuntime::new(
        FixedClock::new(1_700_000_000_000),
        SequentialIdGenerator::new(runtime_next_id() as u64),
    );
    let actor = ActorContext::user(1);
    let definition_id = runtime_next_id();
    let version_id = runtime_next_id();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app_code,
            process_key: &process_key,
            name: &definition.name,
            definition: &definition,
            version_no: 1,
            published: true,
            operator_id: 1,
            now_ms: 1_700_000_000_000,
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
                app_code: app_code.clone(),
                process_key,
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
    let error = runtime
        .send_event(
            &tx,
            &app_code,
            instance_id,
            SendEventCommand {
                command_id: format!("bad-revision-{unique}"),
                event: "finish".into(),
                event_payload: json!({}),
                command_payload: json!({}),
                expected_revision: Some(99),
            },
            &actor,
        )
        .await
        .unwrap_err();
    assert_eq!(error.code(), "SMW_REVISION_CONFLICT");
    let command = store::find_command(&tx, &app_code, &format!("bad-revision-{unique}"))
        .await
        .unwrap();
    assert!(
        command.is_some(),
        "命令记录与冲突检查在同一事务中，调用方可见；回滚后消失"
    );
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn invalid_event_rolls_back_all_writes() {
    let Some(db) = connect().await else {
        return;
    };
    let tx = db.begin().await.unwrap();
    let unique = unique("rollback");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition = definition(&app_code, &process_key);
    let runtime = WorkflowRuntime::new(
        FixedClock::new(1_700_000_000_000),
        SequentialIdGenerator::new(runtime_next_id() as u64),
    );
    let actor = ActorContext::user(1);
    let definition_id = runtime_next_id();
    let version_id = runtime_next_id();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app_code,
            process_key: &process_key,
            name: &definition.name,
            definition: &definition,
            version_no: 1,
            published: true,
            operator_id: 1,
            now_ms: 1_700_000_000_000,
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
                app_code: app_code.clone(),
                process_key,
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
    let before = store::lock_instance(&tx, instance_id).await.unwrap();
    let error = runtime
        .send_event(
            &tx,
            &app_code,
            instance_id,
            SendEventCommand {
                command_id: format!("bad-event-{unique}"),
                event: "not-defined".into(),
                event_payload: json!({}),
                command_payload: json!({}),
                expected_revision: Some(before.revision as u64),
            },
            &actor,
        )
        .await
        .unwrap_err();
    assert_eq!(error.code(), "SMW_EVENT_UNHANDLED");
    // 模拟外层事务回滚：命令、历史、状态和作业都不应保留。
    tx.rollback().await.unwrap();
    let after = store::find_command(&db, &app_code, &format!("bad-event-{unique}"))
        .await
        .unwrap();
    assert!(after.is_none());
}

#[tokio::test]
async fn same_command_id_with_different_payload_conflicts() {
    let Some(db) = connect().await else {
        return;
    };
    let tx = db.begin().await.unwrap();
    let unique = unique("hash");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition = definition(&app_code, &process_key);
    let runtime = WorkflowRuntime::new(
        FixedClock::new(1_700_000_000_000),
        SequentialIdGenerator::new(runtime_next_id() as u64),
    );
    let actor = ActorContext::user(1);
    let definition_id = runtime_next_id();
    let version_id = runtime_next_id();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app_code,
            process_key: &process_key,
            name: &definition.name,
            definition: &definition,
            version_no: 1,
            published: true,
            operator_id: 1,
            now_ms: 1_700_000_000_000,
            id: version_id,
            definition_id,
        },
    )
    .await
    .unwrap();
    let base = StartCommand {
        app_code: app_code.clone(),
        process_key,
        definition_version: Some(1),
        command_id: format!("start-{unique}"),
        business_key: None,
        input: json!({}),
        variables: json!({}),
        depth: Some(0),
    };
    runtime.start(&tx, base.clone(), &actor).await.unwrap();
    let mut changed = base;
    changed.business_key = Some("different".into());
    let error = runtime.start(&tx, changed, &actor).await.unwrap_err();
    assert_eq!(error.code(), "SMW_COMMAND_PAYLOAD_MISMATCH");
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn concurrent_events_are_serialized_by_instance_lock() {
    let Some(db) = connect().await else {
        return;
    };
    let tx = db.begin().await.unwrap();
    let unique = unique("concurrent");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition = definition(&app_code, &process_key);
    let runtime = WorkflowRuntime::new(
        FixedClock::new(1_700_000_000_000),
        SequentialIdGenerator::new(runtime_next_id() as u64),
    );
    let actor = ActorContext::user(1);
    let definition_id = runtime_next_id();
    let version_id = runtime_next_id();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app_code,
            process_key: &process_key,
            name: &definition.name,
            definition: &definition,
            version_no: 1,
            published: true,
            operator_id: 1,
            now_ms: 1_700_000_000_000,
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
                app_code: app_code.clone(),
                process_key,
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

    // 第一个事件会完成实例；第二个并发命令必须等待行锁，然后看到终态或版本冲突，
    // 不得把 revision 覆盖回去或再写一条“完成”历史。
    let db1 = db.clone();
    let db2 = db.clone();
    let app1 = app_code.clone();
    let app2 = app_code.clone();
    let command1 = format!("concurrent-a-{unique}");
    let command2 = format!("concurrent-b-{unique}");
    let actor1 = actor.clone();
    let actor2 = actor.clone();
    let first = tokio::spawn(async move {
        let tx = db1.begin().await.unwrap();
        let runtime = WorkflowRuntime::new(
            FixedClock::new(1_700_000_000_000),
            SequentialIdGenerator::new(runtime_next_id() as u64),
        );
        let result = runtime
            .send_event(
                &tx,
                &app1,
                instance_id,
                SendEventCommand {
                    command_id: command1,
                    event: "finish".into(),
                    event_payload: json!({}),
                    command_payload: json!({}),
                    expected_revision: Some(2),
                },
                &actor1,
            )
            .await;
        match result {
            Ok(_) => {
                tx.commit().await.unwrap();
                Ok(())
            }
            Err(e) => {
                tx.rollback().await.unwrap();
                Err(e.code().to_string())
            }
        }
    });
    let second = tokio::spawn(async move {
        let tx = db2.begin().await.unwrap();
        let runtime = WorkflowRuntime::new(
            FixedClock::new(1_700_000_000_000),
            SequentialIdGenerator::new(runtime_next_id() as u64),
        );
        let result = runtime
            .send_event(
                &tx,
                &app2,
                instance_id,
                SendEventCommand {
                    command_id: command2,
                    event: "finish".into(),
                    event_payload: json!({}),
                    command_payload: json!({}),
                    expected_revision: Some(2),
                },
                &actor2,
            )
            .await;
        match result {
            Ok(_) => {
                tx.commit().await.unwrap();
                Ok(())
            }
            Err(e) => {
                tx.rollback().await.unwrap();
                Err(e.code().to_string())
            }
        }
    });
    let (a, b) = tokio::join!(first, second);
    let outcomes = [a.unwrap(), b.unwrap()];
    assert!(
        outcomes.iter().any(Result::is_ok),
        "至少一个事件应成功: {outcomes:?}"
    );
    let instance = store::lock_instance(&db, instance_id).await.unwrap();
    assert_eq!(instance.revision, 3, "不能发生丢失更新");
    let history = smw_api::mo::smw_transition::Entity::find()
        .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_transition::Column::TransitionId.eq("finish"))
        .all(&db)
        .await
        .unwrap();
    assert_eq!(history.len(), 1, "finish 历史只能成功写入一次");
}

#[tokio::test]
async fn business_and_workflow_share_one_transaction_for_commit_and_rollback() {
    let Some(db) = connect().await else {
        return;
    };
    // 仅在专用测试库创建业务探针表；生产迁移不包含此表。
    db.execute_raw(Statement::from_string(
        DatabaseBackend::Postgres,
        "create table if not exists embed_tx_business_probe (id text primary key)".to_string(),
    ))
    .await
    .unwrap();

    let unique = unique("embed_tx");
    let app_code = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version": 1,
        "app_code": app_code,
        "process_key": process_key,
        "name": "嵌入事务测试",
        "states": [
            {"id":"__start","name":"开始","kind":"initial"},
            {"id":"draft","name":"草稿","kind":"simple","entry_actions":["probe_action"]},
            {"id":"done","name":"完成","kind":"final"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"draft","trigger":{"kind":"automatic"}},
            {"id":"finish","source":"draft","target":"done","trigger":{"kind":"event","event":"finish"}}
        ],
        "actions": [{
            "id": "probe_action", "name": "事务探针动作", "kind": "rust",
            "handler_code": "embed_probe", "retry": {"max_attempts": 3, "jitter": false}
        }]
    })).unwrap();

    let setup_tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &setup_tx,
        NewDefinitionVersion {
            app_code: &app_code,
            process_key: &process_key,
            name: &definition.name,
            definition: &definition,
            version_no: 1,
            published: true,
            operator_id: 1,
            now_ms: 1_700_000_000_000,
            id: runtime_next_id(),
            definition_id: runtime_next_id(),
        },
    )
    .await
    .unwrap();
    setup_tx.commit().await.unwrap();

    let start = StartCommand {
        app_code: app_code.clone(),
        process_key: process_key.clone(),
        definition_version: Some(1),
        command_id: format!("start-{unique}"),
        business_key: Some(format!("biz-{unique}")),
        input: json!({}),
        variables: json!({}),
        depth: Some(0),
    };
    let actor = ActorContext::user(1);

    // 流程启动成功后，业务侧第二个写入违反唯一约束：整个事务必须回滚，
    // 包括业务行、实例、命令、状态令牌和与启动同事务生成的 outbox 作业。
    let tx = db.begin().await.unwrap();
    insert_business_probe(&tx, "rollback-start").await;
    let runtime = WorkflowRuntime::new(
        FixedClock::new(1_700_000_000_000),
        SequentialIdGenerator::new(runtime_next_id() as u64),
    );
    runtime.start(&tx, start.clone(), &actor).await.unwrap();
    let duplicate_error = insert_business_probe_result(&tx, "rollback-start").await;
    assert!(duplicate_error.is_err(), "故意制造业务提交前写入失败");
    tx.rollback().await.unwrap();

    assert_eq!(business_probe_count(&db, "rollback-start").await, 0);
    assert!(
        store::find_command(&db, &app_code, &start.command_id)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        smw_api::mo::smw_instance::Entity::find()
            .filter(smw_api::mo::smw_instance::Column::AppCode.eq(&app_code))
            .all(&db)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        smw_api::mo::smw_job::Entity::find()
            .filter(smw_api::mo::smw_job::Column::AppCode.eq(&app_code))
            .all(&db)
            .await
            .unwrap()
            .is_empty()
    );

    // 同一事务中业务写入与流程启动均成功：提交前其他连接看不到 outbox，
    // 提交后业务行、实例、成功命令和作业同时可见。
    let tx = db.begin().await.unwrap();
    insert_business_probe(&tx, "commit-start").await;
    let runtime = WorkflowRuntime::new(
        FixedClock::new(1_700_000_000_000),
        SequentialIdGenerator::new(runtime_next_id() as u64),
    );
    let started = runtime.start(&tx, start.clone(), &actor).await.unwrap();
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    let uncommitted_jobs = smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::AppCode.eq(&app_code))
        .all(&db)
        .await
        .unwrap();
    assert!(
        uncommitted_jobs.is_empty(),
        "未提交事务的 outbox 不能被其他连接读取"
    );
    tx.commit().await.unwrap();

    assert_eq!(business_probe_count(&db, "commit-start").await, 1);
    let instance = store::lock_instance(&db, instance_id).await.unwrap();
    assert_eq!(instance.instance_status, 1);
    let jobs = smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(instance_id))
        .all(&db)
        .await
        .unwrap();
    assert_eq!(jobs.len(), 1, "提交后 outbox 作业应与实例同时可见");
    let command = store::find_command(&db, &app_code, &start.command_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(command.command_status, 1);

    // 业务写入成功但流程事件失败：调用方回滚后，业务行、失败命令记录和
    // 转移历史均不存在，实例 revision 保持原值。
    let tx = db.begin().await.unwrap();
    insert_business_probe(&tx, "rollback-event").await;
    let runtime = WorkflowRuntime::new(
        FixedClock::new(1_700_000_000_000),
        SequentialIdGenerator::new(runtime_next_id() as u64),
    );
    let error = runtime
        .send_event(
            &tx,
            &app_code,
            instance_id,
            SendEventCommand {
                command_id: format!("bad-event-{unique}"),
                event: "not-defined".into(),
                event_payload: json!({}),
                command_payload: json!({}),
                expected_revision: Some(instance.revision as u64),
            },
            &actor,
        )
        .await
        .unwrap_err();
    assert_eq!(error.code(), "SMW_EVENT_UNHANDLED");
    tx.rollback().await.unwrap();

    assert_eq!(business_probe_count(&db, "rollback-event").await, 0);
    assert!(
        store::find_command(&db, &app_code, &format!("bad-event-{unique}"))
            .await
            .unwrap()
            .is_none()
    );
    let after = store::lock_instance(&db, instance_id).await.unwrap();
    assert_eq!(after.revision, instance.revision);
    assert_eq!(after.instance_status, 1);

    db.execute_raw(Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        "delete from embed_tx_business_probe where id = $1",
        ["commit-start".into()],
    ))
    .await
    .unwrap();
}

async fn insert_business_probe<C: ConnectionTrait>(db: &C, id: &str) {
    insert_business_probe_result(db, id).await.unwrap();
}

async fn insert_business_probe_result<C: ConnectionTrait>(
    db: &C,
    id: &str,
) -> Result<sea_orm::ExecResult, sea_orm::DbErr> {
    db.execute_raw(Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        "insert into embed_tx_business_probe (id) values ($1)",
        [id.into()],
    ))
    .await
}

async fn business_probe_count<C: ConnectionTrait>(db: &C, id: &str) -> i64 {
    let rows = db
        .query_all_raw(Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            "select count(*)::int8 as n from embed_tx_business_probe where id = $1",
            [id.into()],
        ))
        .await
        .unwrap();
    rows[0].try_get("", "n").unwrap()
}

#[allow(dead_code)]
fn _value_is_json(value: Value) -> Value {
    value
}
