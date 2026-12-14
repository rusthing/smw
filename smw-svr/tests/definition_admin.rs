//! 定义草稿/发布管理的真实 PostgreSQL 集成测试。
//! 未设置 SMW_TEST_DATABASE_URL 时跳过；所有数据使用唯一 app_code 并自行清理。

use std::panic::{AssertUnwindSafe, resume_unwind};
use std::sync::atomic::{AtomicU64, Ordering};

use futures_util::FutureExt;
use sea_orm::{
    ColumnTrait, ConnectionTrait, Database, DatabaseBackend, DatabaseConnection, EntityTrait,
    QueryFilter, Statement, TransactionTrait,
};
use serde_json::{Value, json};
use smw_api::dto::{DefinitionPageQuery, DefinitionVersionQuery};
use smw_api::mo::{smw_audit_log, smw_definition, smw_definition_version};
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::runtime::{StartCommand, WorkflowRuntime};
use smw_runtime::store;
use smw_svr::web::ctrl::smw_definition_admin_ctrl::{
    parse_definition, publish_snapshot, save_draft_snapshot,
};
use smw_svr::web::ctrl::smw_definition_admin_query_ctrl::{
    definition_page_data, definition_version_detail_data, definition_versions_data,
    delete_definition_in_tx, ensure_definition_deletable,
};

const OPERATOR: i64 = 990_001;
const NOW_MS: i64 = 1_765_000_000_000;

fn database_url() -> Option<String> {
    std::env::var("SMW_TEST_DATABASE_URL")
        .ok()
        .filter(|url| !url.is_empty())
}

fn unique_suffix() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("{}_{}", std::process::id(), nanos)
}

fn id_generator() -> SequentialIdGenerator {
    static START: AtomicU64 = AtomicU64::new(0);
    if START.load(Ordering::SeqCst) == 0 {
        let millis = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        START.store(
            8_000_000_000_000_000_000 + millis % 1_000_000_000_000u64 * 10_000,
            Ordering::SeqCst,
        );
    }
    SequentialIdGenerator::new(START.fetch_add(100, Ordering::SeqCst))
}

fn definition_json(app: &str, key: &str, name: &str, complete: bool) -> Value {
    if complete {
        json!({
            "schema_version": 1,
            "app_code": app,
            "process_key": key,
            "name": name,
            "states": [
                {"id":"__start","kind":"initial","name":"开始"},
                {"id":"waiting","kind":"simple","name":"等待"},
                {"id":"done","kind":"final","name":"完成"}
            ],
            "transitions": [
                {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
                {"id":"finish","source":"waiting","target":"done","trigger":{"kind":"event","event":"finish"}}
            ]
        })
    } else {
        // 结构可反序列化，但业务校验不通过；草稿允许保存这种未完成定义。
        json!({
            "schema_version": 1,
            "app_code": app,
            "process_key": key,
            "name": name,
            "states": [],
            "transitions": []
        })
    }
}

async fn root(db: &DatabaseConnection, app: &str, key: &str) -> smw_definition::Model {
    smw_definition::Entity::find()
        .filter(smw_definition::Column::AppCode.eq(app))
        .filter(smw_definition::Column::ProcessKey.eq(key))
        .one(db)
        .await
        .unwrap()
        .expect("定义根应存在")
}

async fn version(db: &DatabaseConnection, id: i64) -> smw_definition_version::Model {
    smw_definition_version::Entity::find_by_id(id)
        .one(db)
        .await
        .unwrap()
        .expect("定义版本应存在")
}

async fn cleanup(db: &DatabaseConnection, app: &str) -> Result<(), sea_orm::DbErr> {
    let definitions = smw_definition::Entity::find()
        .filter(smw_definition::Column::AppCode.eq(app))
        .all(db)
        .await?;
    for definition in definitions {
        smw_definition::Entity::update_many()
            .col_expr(
                smw_definition::Column::CurrentDraftVersionId,
                sea_orm::sea_query::Expr::value(None::<i64>),
            )
            .col_expr(
                smw_definition::Column::CurrentPublishedVersionId,
                sea_orm::sea_query::Expr::value(None::<i64>),
            )
            .filter(smw_definition::Column::Id.eq(definition.id))
            .exec(db)
            .await?;
        smw_definition_version::Entity::delete_many()
            .filter(smw_definition_version::Column::DefinitionId.eq(definition.id))
            .exec(db)
            .await?;
    }
    smw_definition::Entity::delete_many()
        .filter(smw_definition::Column::AppCode.eq(app))
        .exec(db)
        .await?;
    // 审计对定义仅为弱引用；本测试 app_code 唯一，可安全清理自身审计。
    smw_audit_log::Entity::delete_many()
        .filter(smw_audit_log::Column::AppCode.eq(app))
        .exec(db)
        .await?;
    Ok(())
}

struct CleanupGuard {
    db: DatabaseConnection,
    app: String,
    armed: bool,
}

impl Drop for CleanupGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let db = self.db.clone();
        let app = self.app.clone();
        tokio::spawn(async move {
            let _ = cleanup(&db, &app).await;
        });
    }
}

#[test]
fn structurally_invalid_definition_is_a_validation_error() {
    let error = parse_definition(json!({
        "app_code": "app_invalid",
        "process_key": "p_invalid"
    }))
    .unwrap_err();
    assert!(matches!(error, robotech::web::CtrlError::Validation(_)));
}

#[tokio::test]
async fn deletion_is_blocked_by_current_subprocess_reference_until_new_published_version() {
    let Some(url) = database_url() else {
        return;
    };
    let db = Database::connect(url).await.unwrap();
    let suffix = unique_suffix();
    let app = format!("app_delref_{suffix}");
    let child_key = format!("child_{suffix}");
    let parent_key = format!("parent_{suffix}");
    let ids = id_generator();
    let mut guard = CleanupGuard {
        db: db.clone(),
        app: app.clone(),
        armed: true,
    };

    let result = AssertUnwindSafe(async {
        let child = parse_definition(definition_json(&app, &child_key, "待删除子流程", true)).unwrap();
        let parent_with_call = parse_definition(json!({
            "schema_version":1, "app_code":app, "process_key":parent_key, "name":"父流程",
            "states":[
                {"id":"__start","kind":"initial","name":"开始"},
                {"id":"call","kind":"subprocess","name":"调用"},
                {"id":"done","kind":"final","name":"完成"}
            ],
            "transitions":[
                {"id":"start","source":"__start","target":"call","trigger":{"kind":"automatic"}},
                {"id":"child_done","source":"call","target":"done","trigger":{"kind":"event","event":"child_finished"}}
            ],
            "subprocesses":[{
                "id":"child_call","state_id":"call","app_code":app,"process_key":child_key,
                "version_policy":"latest_published","complete_event":"child_finished",
                "failure_policy":"fail_parent","cancel_policy":"cancel_child"
            }]
        })).unwrap();
        let parent_without_call = parse_definition(json!({
            "schema_version":1, "app_code":app, "process_key":parent_key, "name":"父流程无调用",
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

        let tx = db.begin().await.unwrap();
        publish_snapshot(&tx, &child, None, OPERATOR, NOW_MS, &ids).await.unwrap();
        publish_snapshot(&tx, &parent_with_call, None, OPERATOR, NOW_MS + 1, &ids).await.unwrap();
        tx.commit().await.unwrap();
        let child_root = root(&db, &app, &child_key).await;
        let error = ensure_definition_deletable(&db, &child_root).await.unwrap_err();
        assert!(error.to_string().contains("subprocess_definitions=1"), "{error}");
        assert!(error.to_string().contains("child_call"), "{error}");

        // 发布解除引用的 v2 后，当前发布指针不再包含子流程；旧 v1 只是
        // 历史快照，且无实例/link，因此不再阻止删除。
        let tx = db.begin().await.unwrap();
        publish_snapshot(&tx, &parent_without_call, Some("解除子流程引用".into()), OPERATOR, NOW_MS + 2, &ids).await.unwrap();
        tx.commit().await.unwrap();
        ensure_definition_deletable(&db, &child_root).await.unwrap();

        // 再保存一个重新引用子流程的 v3 草稿：即使尚未发布，也必须阻止删除。
        let tx = db.begin().await.unwrap();
        save_draft_snapshot(&tx, &parent_with_call, None, OPERATOR, NOW_MS + 3, &ids).await.unwrap();
        tx.commit().await.unwrap();
        let error = ensure_definition_deletable(&db, &child_root).await.unwrap_err();
        assert!(error.to_string().contains("v3 (draft)"), "{error}");

        // 发布不包含引用的 v4 后恢复可删除。
        let tx = db.begin().await.unwrap();
        publish_snapshot(&tx, &parent_without_call, Some("再次解除".into()), OPERATOR, NOW_MS + 4, &ids).await.unwrap();
        tx.commit().await.unwrap();
        ensure_definition_deletable(&db, &child_root).await.unwrap();
    }).catch_unwind().await;

    let cleanup_result = cleanup(&db, &app).await;
    if cleanup_result.is_ok() {
        guard.armed = false;
    }
    if let Err(payload) = result {
        resume_unwind(payload);
    }
    cleanup_result.unwrap();
}

fn parent_with_subprocess_json(app: &str, parent_key: &str, child_key: &str) -> Value {
    json!({
        "schema_version": 1, "app_code": app, "process_key": parent_key, "name": "父流程",
        "states": [
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"call","kind":"subprocess","name":"调用"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"call","trigger":{"kind":"automatic"}},
            {"id":"child_done","source":"call","target":"done","trigger":{"kind":"event","event":"child_finished"}}
        ],
        "subprocesses": [{
            "id":"child_call","state_id":"call","app_code":app,"process_key":child_key,
            "version_policy":"latest_published","complete_event":"child_finished",
            "failure_policy":"fail_parent","cancel_policy":"cancel_child"
        }]
    })
}

async fn backend_pid<C: ConnectionTrait>(db: &C) -> i32 {
    let row = db
        .query_one_raw(Statement::from_string(
            DatabaseBackend::Postgres,
            "SELECT pg_backend_pid() AS pid",
        ))
        .await
        .unwrap()
        .expect("pg_backend_pid 应返回一行");
    row.try_get::<i32>("", "pid").unwrap()
}

async fn wait_for_lock_waiter<C: ConnectionTrait>(
    db: &C,
    waiter_pid: i32,
    blocker_pid: i32,
    stage: &str,
) {
    let statement = Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        r#"SELECT count(*)::int8 AS n
           FROM pg_stat_activity
           WHERE pid = $1
             AND $2 = ANY(pg_blocking_pids(pid))"#,
        [waiter_pid.into(), blocker_pid.into()],
    );
    for _ in 0..200 {
        let row = db.query_one_raw(statement.clone()).await.unwrap().unwrap();
        let count: i64 = row.try_get("", "n").unwrap();
        if count == 1 {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    let rows = db
        .query_all_raw(Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            r#"SELECT pid, state, wait_event_type, wait_event,
                  pg_blocking_pids(pid)::text AS blockers, left(query, 160) AS query
           FROM pg_stat_activity WHERE pid = $1 OR pid = $2"#,
            [waiter_pid.into(), blocker_pid.into()],
        ))
        .await
        .unwrap();
    let details = rows
        .into_iter()
        .map(|row| {
            format!(
                "pid={:?} state={:?} wait={:?}/{:?} blockers={:?} query={:?}",
                row.try_get::<i32>("", "pid"),
                row.try_get::<String>("", "state"),
                row.try_get::<String>("", "wait_event_type"),
                row.try_get::<String>("", "wait_event"),
                row.try_get::<String>("", "blockers"),
                row.try_get::<String>("", "query"),
            )
        })
        .collect::<Vec<_>>()
        .join(" | ");
    panic!("{stage}: 等待者 {waiter_pid} 未被 {blocker_pid} 阻塞；{details}");
}

#[tokio::test]
async fn concurrent_publish_or_draft_reference_is_seen_by_locked_delete() {
    let Some(url) = database_url() else {
        return;
    };
    let db = Database::connect(url).await.unwrap();
    let suffix = unique_suffix();
    let app = format!("app_delrace_{suffix}");
    let ids = id_generator();
    let mut guard = CleanupGuard {
        db: db.clone(),
        app: app.clone(),
        armed: true,
    };

    let result = AssertUnwindSafe(async {
        for published in [false, true] {
            let mode = if published { "publish" } else { "draft" };
            let child_key = format!("child_{mode}_{suffix}");
            let parent_key = format!("parent_{mode}_{suffix}");
            let child =
                parse_definition(definition_json(&app, &child_key, "待删除子流程", true)).unwrap();
            let parent_without_call =
                parse_definition(definition_json(&app, &parent_key, "父流程无调用", true)).unwrap();
            let parent_with_call =
                parse_definition(parent_with_subprocess_json(&app, &parent_key, &child_key))
                    .unwrap();

            let tx = db.begin().await.unwrap();
            publish_snapshot(&tx, &child, None, OPERATOR, NOW_MS, &ids)
                .await
                .unwrap();
            publish_snapshot(&tx, &parent_without_call, None, OPERATOR, NOW_MS + 1, &ids)
                .await
                .unwrap();
            tx.commit().await.unwrap();
            let child_root = root(&db, &app, &child_key).await;
            let initial_parent = root(&db, &app, &parent_key).await;
            let initial_published_id = initial_parent.current_published_version_id.unwrap();

            let publish_tx = db.begin().await.unwrap();
            if published {
                publish_snapshot(
                    &publish_tx,
                    &parent_with_call,
                    None,
                    OPERATOR,
                    NOW_MS + 2,
                    &ids,
                )
                .await
                .unwrap();
            } else {
                save_draft_snapshot(
                    &publish_tx,
                    &parent_with_call,
                    None,
                    OPERATOR,
                    NOW_MS + 2,
                    &ids,
                )
                .await
                .unwrap();
            }
            let publisher_pid = backend_pid(&publish_tx).await;

            let delete_tx = db.begin().await.unwrap();
            let delete_pid = backend_pid(&delete_tx).await;
            let delete_app = app.clone();
            let delete_ids = id_generator();
            let deletion = tokio::spawn(async move {
                let result = delete_definition_in_tx(
                    &delete_tx,
                    &delete_app,
                    child_root.id,
                    format!("并发{mode}删除"),
                    OPERATOR,
                    &delete_ids,
                )
                .await;
                (delete_tx, result)
            });
            wait_for_lock_waiter(&db, delete_pid, publisher_pid, "forward-delete").await;
            publish_tx.commit().await.unwrap();

            let (delete_tx, delete_result) =
                tokio::time::timeout(std::time::Duration::from_secs(10), deletion)
                    .await
                    .expect("删除应在发布提交后继续")
                    .unwrap();
            let error = delete_result.unwrap_err();
            assert!(
                error.to_string().contains("subprocess_definitions=1"),
                "{error}"
            );
            assert!(error.to_string().contains("child_call"), "{error}");
            assert!(error.to_string().contains("v2"), "{error}");
            assert!(
                error
                    .to_string()
                    .contains(if published { "published" } else { "draft" }),
                "{error}"
            );
            delete_tx.rollback().await.unwrap();
            assert!(
                smw_definition::Entity::find_by_id(child_root.id)
                    .one(&db)
                    .await
                    .unwrap()
                    .is_some()
            );

            // 先解除正向阶段留在当前发布/草稿中的引用，使反向删除能走到
            // 审计写入阶段；历史 v2 仍保留，但不是当前编排意图。
            let tx = db.begin().await.unwrap();
            publish_snapshot(
                &tx,
                &parent_without_call,
                Some("反向竞争前解除引用".into()),
                OPERATOR,
                NOW_MS + 3,
                &ids,
            )
            .await
            .unwrap();
            tx.commit().await.unwrap();
            let parent_before_reverse = root(&db, &app, &parent_key).await;
            let reverse_published_id = parent_before_reverse.current_published_version_id.unwrap();
            let reverse_version_count = smw_definition_version::Entity::find()
                .filter(smw_definition_version::Column::DefinitionId.eq(parent_before_reverse.id))
                .all(&db)
                .await
                .unwrap()
                .len();

            // 反向时序：删除已持锁并完成检查后，父发布/草稿才开始；它必须在
            // 拿到锁后发现目标已删除并回滚，不能留下指向不存在 key 的当前引用。
            let audit_blocker = db.begin().await.unwrap();
            audit_blocker
                .execute_unprepared("LOCK TABLE smw_audit_log IN ACCESS EXCLUSIVE MODE")
                .await
                .unwrap();
            let delete_tx = db.begin().await.unwrap();
            let delete_pid = backend_pid(&delete_tx).await;
            let delete_app = app.clone();
            let delete_ids = id_generator();
            let deletion = tokio::spawn(async move {
                let result = delete_definition_in_tx(
                    &delete_tx,
                    &delete_app,
                    child_root.id,
                    format!("反向并发删除{mode}"),
                    OPERATOR,
                    &delete_ids,
                )
                .await;
                (delete_tx, result)
            });
            wait_for_lock_waiter(
                &db,
                delete_pid,
                backend_pid(&audit_blocker).await,
                "reverse-delete-audit",
            )
            .await;

            let publish_tx = db.begin().await.unwrap();
            let publisher_pid = backend_pid(&publish_tx).await;
            let race_definition = parent_with_call.clone();
            let publish_ids = id_generator();
            let publishing = tokio::spawn(async move {
                let result = if published {
                    publish_snapshot(
                        &publish_tx,
                        &race_definition,
                        None,
                        OPERATOR,
                        NOW_MS + 3,
                        &publish_ids,
                    )
                    .await
                } else {
                    save_draft_snapshot(
                        &publish_tx,
                        &race_definition,
                        None,
                        OPERATOR,
                        NOW_MS + 3,
                        &publish_ids,
                    )
                    .await
                };
                (publish_tx, result)
            });
            wait_for_lock_waiter(&db, publisher_pid, delete_pid, "reverse-publish").await;
            audit_blocker.commit().await.unwrap();
            let (delete_tx, delete_result) =
                tokio::time::timeout(std::time::Duration::from_secs(10), deletion)
                    .await
                    .unwrap()
                    .unwrap();
            delete_result.unwrap();
            delete_tx.commit().await.unwrap();

            let (publish_tx, publish_result) =
                tokio::time::timeout(std::time::Duration::from_secs(10), publishing)
                    .await
                    .unwrap()
                    .unwrap();
            let error = publish_result.unwrap_err();
            assert!(
                error.to_string().contains("在等待定义锁期间已被删除"),
                "{error}"
            );
            publish_tx.rollback().await.unwrap();
            assert!(
                smw_definition::Entity::find_by_id(child_root.id)
                    .one(&db)
                    .await
                    .unwrap()
                    .is_none()
            );
            let parent_after = root(&db, &app, &parent_key).await;
            assert_eq!(
                parent_after.current_published_version_id,
                Some(reverse_published_id)
            );
            assert_eq!(parent_after.current_draft_version_id, None);
            assert_eq!(
                smw_definition_version::Entity::find()
                    .filter(smw_definition_version::Column::DefinitionId.eq(parent_after.id))
                    .all(&db)
                    .await
                    .unwrap()
                    .len(),
                reverse_version_count,
                "失败的并发写入不得新增版本"
            );
            assert_ne!(initial_published_id, reverse_published_id);
        }
    })
    .catch_unwind()
    .await;

    let cleanup_result = cleanup(&db, &app).await;
    if cleanup_result.is_ok() {
        guard.armed = false;
    }
    if let Err(payload) = result {
        resume_unwind(payload);
    }
    cleanup_result.unwrap();
}

#[tokio::test]
async fn start_cannot_slip_between_delete_reference_check_and_commit() {
    let Some(url) = database_url() else {
        return;
    };
    let db = Database::connect(url).await.unwrap();
    let suffix = unique_suffix();
    let app = format!("app_delstart_{suffix}");
    let key = format!("p_delstart_{suffix}");
    let ids = id_generator();
    let mut guard = CleanupGuard {
        db: db.clone(),
        app: app.clone(),
        armed: true,
    };

    let result = AssertUnwindSafe(async {
        let definition =
            parse_definition(definition_json(&app, &key, "并发启动删除", true)).unwrap();
        let tx = db.begin().await.unwrap();
        publish_snapshot(&tx, &definition, None, OPERATOR, NOW_MS, &ids)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        let target = root(&db, &app, &key).await;

        // 用审计表锁让删除停在“检查、解除版本指针并删除根”之后、审计插入时。
        // 此时删除事务仍持有目录排他锁和目标根删除状态。
        let audit_blocker = db.begin().await.unwrap();
        audit_blocker
            .execute_unprepared("LOCK TABLE smw_audit_log IN ACCESS EXCLUSIVE MODE")
            .await
            .unwrap();

        let delete_tx = db.begin().await.unwrap();
        let delete_pid = backend_pid(&delete_tx).await;
        let delete_app = app.clone();
        let delete_ids = id_generator();
        let deletion = tokio::spawn(async move {
            let result = delete_definition_in_tx(
                &delete_tx,
                &delete_app,
                target.id,
                "无引用删除".into(),
                OPERATOR,
                &delete_ids,
            )
            .await;
            (delete_tx, result)
        });
        let audit_blocker_pid = backend_pid(&audit_blocker).await;
        wait_for_lock_waiter(&db, delete_pid, audit_blocker_pid, "start-delete-audit").await;

        let start_tx = db.begin().await.unwrap();
        let start_pid = backend_pid(&start_tx).await;
        let runtime = WorkflowRuntime::new(FixedClock::new(NOW_MS + 10), id_generator());
        let start_app = app.clone();
        let start_key = key.clone();
        let command_id = format!("del-race-{suffix}");
        let starting = tokio::spawn(async move {
            let result = runtime
                .start(
                    &start_tx,
                    StartCommand {
                        app_code: start_app,
                        process_key: start_key,
                        definition_version: None,
                        command_id,
                        business_key: None,
                        input: json!({}),
                        variables: json!({}),
                        depth: None,
                    },
                    &ActorContext::user(OPERATOR as u64),
                )
                .await;
            (start_tx, result)
        });
        wait_for_lock_waiter(&db, start_pid, delete_pid, "start-after-delete-check").await;

        audit_blocker.commit().await.unwrap();
        let (delete_tx, delete_result) =
            tokio::time::timeout(std::time::Duration::from_secs(10), deletion)
                .await
                .expect("删除应在审计锁释放后完成")
                .unwrap();
        delete_result.unwrap();
        delete_tx.commit().await.unwrap();

        let (start_tx, start_result) =
            tokio::time::timeout(std::time::Duration::from_secs(10), starting)
                .await
                .expect("启动应在删除提交后结束")
                .unwrap();
        let start_error = start_result.unwrap_err();
        start_tx.rollback().await.unwrap();
        assert!(
            matches!(
                start_error,
                smw_runtime::error::WorkflowError::DefinitionNotFound(_)
            ),
            "删除提交后的启动必须失败: {start_error}"
        );

        let instances = smw_api::mo::smw_instance::Entity::find()
            .filter(smw_api::mo::smw_instance::Column::DefinitionId.eq(target.id))
            .all(&db)
            .await
            .unwrap();
        assert!(instances.is_empty(), "等待中的启动不得在删除后补建实例");
        assert!(
            smw_definition::Entity::find_by_id(target.id)
                .one(&db)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            smw_definition_version::Entity::find()
                .filter(smw_definition_version::Column::DefinitionId.eq(target.id))
                .all(&db)
                .await
                .unwrap()
                .is_empty()
        );

        let audits = smw_audit_log::Entity::find()
            .filter(smw_audit_log::Column::AppCode.eq(&app))
            .filter(smw_audit_log::Column::AuditAction.eq("DELETE_DEFINITION"))
            .all(&db)
            .await
            .unwrap();
        assert_eq!(audits.len(), 1);
        assert_eq!(audits[0].actor_id, OPERATOR);
        assert_eq!(audits[0].reason.as_deref(), Some("无引用删除"));
        let detail = audits[0].detail_json.as_ref().expect("删除审计快照应存在");
        assert_eq!(detail["definition_id"], json!(target.id.to_string()));
        assert_eq!(detail["process_key"], json!(target.process_key));
    })
    .catch_unwind()
    .await;

    let cleanup_result = cleanup(&db, &app).await;
    if cleanup_result.is_ok() {
        guard.armed = false;
    }
    if let Err(payload) = result {
        resume_unwind(payload);
    }
    cleanup_result.unwrap();
}

#[tokio::test]
async fn draft_publish_lifecycle_and_page_totals_use_postgres() {
    let Some(url) = database_url() else {
        eprintln!("SMW_TEST_DATABASE_URL 未设置：跳过 definition_admin PostgreSQL 集成测试");
        return;
    };
    let db = Database::connect(url)
        .await
        .expect("连接 SMW_TEST_DATABASE_URL 失败");
    let suffix = unique_suffix();
    let app = format!("app_defadm_{suffix}");
    let key = format!("p_defadm_{suffix}");
    let other_key = format!("p_other_{suffix}");
    let ids = id_generator();
    let mut guard = CleanupGuard {
        db: db.clone(),
        app: app.clone(),
        armed: true,
    };

    let result = AssertUnwindSafe(async {
        // 1) 未完成定义可保存为 v1 草稿，但不能作为已发布版本读取。
        let draft_value = definition_json(&app, &key, "未完成流程", false);
        let draft_definition = parse_definition(draft_value).unwrap();
        let tx = db.begin().await.unwrap();
        let first = save_draft_snapshot(
            &tx,
            &draft_definition,
            Some("首次草稿".into()),
            OPERATOR,
            NOW_MS,
            &ids,
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(first.version.version_no, 1);
        assert_eq!(first.version.version_status, 0);
        let definition_id = first.definition_id;
        let first_version_id = first.version.id;

        let root_row = root(&db, &app, &key).await;
        assert_eq!(root_row.current_draft_version_id, Some(first_version_id));
        assert_eq!(root_row.current_published_version_id, None);
        let first_row = version(&db, first_version_id).await;
        assert_eq!(first_row.version_status, 0);
        assert_eq!(first_row.published_ms, None);
        assert_eq!(first_row.change_summary.as_deref(), Some("首次草稿"));
        assert_eq!(first_row.validation_json.as_ref().unwrap()["valid"], false);
        assert!(
            store::load_published_definition(&db, &app, &key, None)
                .await
                .is_err()
        );
        assert!(
            store::load_published_definition(&db, &app, &key, Some(1))
                .await
                .is_err()
        );
        let audits = smw_audit_log::Entity::find()
            .filter(smw_audit_log::Column::AppCode.eq(&app))
            .filter(smw_audit_log::Column::AuditAction.eq("DRAFT_DEFINITION"))
            .all(&db)
            .await
            .unwrap();
        assert_eq!(audits.len(), 1);
        assert_eq!(audits[0].audit_category, 1);
        assert_eq!(audits[0].definition_id, Some(definition_id));
        assert_eq!(audits[0].definition_version_id, Some(first_version_id));
        assert_eq!(audits[0].reason.as_deref(), Some("首次草稿"));

        // 2) 发布 v2：指向新版本、清空草稿、保存报告与发布备注；v1 JSON 不变。
        let first_json_before = first_row.definition_json.clone();
        let published_definition =
            parse_definition(definition_json(&app, &key, "已发布流程 V2", true)).unwrap();
        let tx = db.begin().await.unwrap();
        let second = publish_snapshot(
            &tx,
            &published_definition,
            Some("发布 V2".into()),
            OPERATOR,
            NOW_MS + 1,
            &ids,
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(second.version.version_no, 2);
        assert_eq!(second.version.version_status, 1);
        let second_version_id = second.version.id;

        let root_row = root(&db, &app, &key).await;
        assert_eq!(
            root_row.current_published_version_id,
            Some(second_version_id)
        );
        assert_eq!(root_row.current_draft_version_id, None);
        let second_row = version(&db, second_version_id).await;
        assert_eq!(second_row.version_status, 1);
        assert!(second_row.published_ms.is_some());
        assert_eq!(second_row.change_summary.as_deref(), Some("发布 V2"));
        assert_eq!(second_row.validation_json.as_ref().unwrap()["valid"], true);
        let first_json_after = version(&db, first_version_id).await.definition_json;
        assert_eq!(first_json_after, first_json_before);
        let (_, published_version, published_json) =
            store::load_published_definition(&db, &app, &key, None)
                .await
                .unwrap();
        assert_eq!(published_version.id, second_version_id);
        assert_eq!(published_json.name, "已发布流程 V2");
        assert!(
            store::load_published_definition(&db, &app, &key, Some(1))
                .await
                .is_err()
        );
        let publish_audits = smw_audit_log::Entity::find()
            .filter(smw_audit_log::Column::AppCode.eq(&app))
            .filter(smw_audit_log::Column::AuditAction.eq("PUBLISH_DEFINITION"))
            .all(&db)
            .await
            .unwrap();
        assert_eq!(publish_audits.len(), 1);
        assert_eq!(publish_audits[0].reason.as_deref(), Some("发布 V2"));

        // 3) 发布后再保存 v3 草稿：published 指针和执行语义保持 v2。
        let second_json_before = second_row.definition_json.clone();
        let draft_v3 = parse_definition(definition_json(&app, &key, "新草稿 V3", true)).unwrap();
        let tx = db.begin().await.unwrap();
        let third = save_draft_snapshot(&tx, &draft_v3, None, OPERATOR, NOW_MS + 2, &ids)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(third.version.version_no, 3);
        let third_version_id = third.version.id;
        assert_eq!(
            version(&db, third_version_id).await.change_summary,
            None,
            "草稿备注可空"
        );
        let root_row = root(&db, &app, &key).await;
        assert_eq!(root_row.current_draft_version_id, Some(third_version_id));
        assert_eq!(
            root_row.current_published_version_id,
            Some(second_version_id)
        );
        let (_, still_published, still_published_json) =
            store::load_published_definition(&db, &app, &key, None)
                .await
                .unwrap();
        assert_eq!(still_published.id, second_version_id);
        assert_eq!(still_published_json.name, "已发布流程 V2");
        assert_eq!(
            version(&db, second_version_id).await.definition_json,
            second_json_before
        );

        // 4) 版本列表 total 不受分页 limit 影响；详情返回 app_code 和原始快照。
        let version_query = DefinitionVersionQuery {
            app_code: app.clone(),
            limit: 2,
            offset: 0,
        };
        let versions_extra = definition_versions_data(&db, definition_id, &version_query)
            .await
            .unwrap();
        assert_eq!(versions_extra["total"].as_u64(), Some(3));
        assert!(versions_extra["total"].is_number());
        assert_eq!(versions_extra["items"].as_array().unwrap().len(), 2);
        assert_eq!(versions_extra["items"][0]["version_no"], 3);
        let version_query = DefinitionVersionQuery {
            app_code: app.clone(),
            limit: 2,
            offset: 2,
        };
        let versions_extra = definition_versions_data(&db, definition_id, &version_query)
            .await
            .unwrap();
        assert_eq!(versions_extra["total"].as_u64(), Some(3));
        assert_eq!(versions_extra["items"].as_array().unwrap().len(), 1);

        let detail = definition_version_detail_data(&db, second_version_id, &app)
            .await
            .unwrap();
        assert_eq!(detail["app_code"], json!(app));
        assert_eq!(detail["definition_id"], json!(definition_id.to_string()));
        assert_eq!(detail["version_id"], json!(second_version_id.to_string()));
        assert_eq!(
            detail["definition"],
            serde_json::to_value(&published_definition).unwrap()
        );
        assert_eq!(detail["change_summary"], json!("发布 V2"));

        // 5) 同 app 下再建一个定义，验证 page total 与 process_key/enabled 筛选。
        let other_definition =
            parse_definition(definition_json(&app, &other_key, "另一个测试流程", false)).unwrap();
        let tx = db.begin().await.unwrap();
        save_draft_snapshot(&tx, &other_definition, None, OPERATOR, NOW_MS + 3, &ids)
            .await
            .unwrap();
        tx.commit().await.unwrap();

        let page_query = DefinitionPageQuery {
            app_code: app.clone(),
            process_key: None,
            category: None,
            enabled: None,
            limit: 1,
            offset: 0,
        };
        let page = definition_page_data(&db, &page_query).await.unwrap();
        assert_eq!(page["total"].as_u64(), Some(2));
        assert!(page["total"].is_number());
        assert_eq!(page["items"].as_array().unwrap().len(), 1);

        let page_query = DefinitionPageQuery {
            process_key: Some(key.clone()),
            ..page_query.clone()
        };
        let page = definition_page_data(&db, &page_query).await.unwrap();
        assert_eq!(page["total"].as_u64(), Some(1));
        assert_eq!(page["items"][0]["process_key"], json!(key));

        let mut enabled_query = DefinitionPageQuery {
            enabled: Some(true),
            ..page_query.clone()
        };
        let page = definition_page_data(&db, &enabled_query).await.unwrap();
        assert_eq!(page["total"].as_u64(), Some(1));
        enabled_query.enabled = Some(false);
        let page = definition_page_data(&db, &enabled_query).await.unwrap();
        assert_eq!(page["total"].as_u64(), Some(0));
        assert!(page["items"].as_array().unwrap().is_empty());

        smw_definition::Entity::update_many()
            .col_expr(
                smw_definition::Column::Enabled,
                sea_orm::sea_query::Expr::value(false),
            )
            .filter(smw_definition::Column::Id.eq(definition_id))
            .exec(&db)
            .await
            .unwrap();
        enabled_query.enabled = Some(false);
        let page = definition_page_data(&db, &enabled_query).await.unwrap();
        assert_eq!(page["total"].as_u64(), Some(1));
        assert_eq!(page["items"][0]["id"], json!(definition_id.to_string()));
        enabled_query.enabled = Some(true);
        let page = definition_page_data(&db, &enabled_query).await.unwrap();
        assert_eq!(page["total"].as_u64(), Some(0));
    })
    .catch_unwind()
    .await;

    let cleanup_result = cleanup(&db, &app).await;
    if cleanup_result.is_ok() {
        guard.armed = false;
    }
    if let Err(payload) = result {
        resume_unwind(payload);
    }
    cleanup_result.unwrap();
}
