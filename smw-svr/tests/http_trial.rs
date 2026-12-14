//! I-5 trial 真实 HTTP 与应用域授权测试。需要 SMW_TEST_DATABASE_URL；
//! 使用 axum Router + 实际 require_app_grant 中间件，不启动长期端口服务。

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use axum::middleware;
use axum::routing::post;
use sea_orm::{
    ActiveModelTrait, ActiveValue::Set, ColumnTrait, Database, DatabaseConnection, EntityTrait,
    PaginatorTrait, QueryFilter,
};
use serde_json::{Value, json};
use smw_svr::web::app_authz::require_app_grant;
use smw_svr::web::ctrl::trial_definition;
use tower::ServiceExt;

const NOW: i64 = 1_760_012_000_000;

#[tokio::test]
async fn trial_http_uses_trusted_actor_checks_app_grant_and_writes_nothing() {
    let Ok(database_url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if database_url.is_empty() {
        return;
    }
    smw_svr::config::set_app_profile(Some("test"));
    let db = Database::connect(&database_url).await.unwrap();
    let config =
        serde_json::from_value(json!({"url": database_url, "sqlx-logging": false})).unwrap();
    robotech::db::setup_db_conn(config, &None).await.unwrap();

    let unique = format!("trial_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let forbidden_app = format!("app_forbidden_{unique}");
    insert_grant(&db, &app, "user:0").await;
    let allowed_definition = definition(&app, &unique);
    let body = json!({
        "definition": allowed_definition,
        "active_states": ["waiting"],
        "variables": {"card_number": "before-card", "order_id": "o-1"},
        "event": "go",
        "event_payload": {"amount": 1, "event_secret": "payload-secret"},
        // 未知字段必须被忽略，不能成为 actor/role 来源。
        "actor_subjects": ["role:forged"],
        "roles": ["admin"]
    });
    let before = counts(&db, &app).await;

    let response = router()
        .oneshot(
            Request::post("/smw/definition/trial")
                .header("content-type", "application/json")
                .header("X-User-Id", "0")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        response.status(),
        StatusCode::OK,
        "{}",
        response_text(response).await
    );
    let body: Value = serde_json::from_slice(
        &to_bytes(response.into_body(), 2 * 1024 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(body["result"], 1, "{body}");
    let extra = &body["extra"];
    assert_eq!(extra["matched"], true, "{extra}");
    assert_eq!(extra["ignored"], false);
    assert_eq!(extra["finished"], true);
    assert!(
        extra["active_states"]
            .as_array()
            .unwrap()
            .contains(&json!("done"))
    );
    let step = &extra["steps"][0];
    assert_eq!(step["transition_id"], "go");
    assert!(
        step["guard_results"]
            .as_array()
            .unwrap()
            .iter()
            .any(|trace| trace["matched"] == true)
    );
    assert_eq!(extra["variable_preview"]["preview"], "ok");
    assert_eq!(extra["variable_preview"]["card_number"], "***");
    assert!(!extra["planned_effects"].as_array().unwrap().is_empty());
    assert_eq!(extra["side_effects"]["persisted"], false);
    assert_eq!(extra["side_effects"]["instance_created"], false);
    assert_eq!(extra["side_effects"]["command_created"], false);
    assert_eq!(extra["side_effects"]["task_created"], false);
    assert_eq!(extra["side_effects"]["job_created"], false);
    assert!(!body.to_string().contains("before-card"));
    assert!(!body.to_string().contains("payload-secret"));
    let after = counts(&db, &app).await;
    assert_eq!(before, after, "trial 前后实例/命令/任务/作业数量必须不变");

    let forbidden = router()
        .oneshot(
            Request::post("/smw/definition/trial")
                .header("content-type", "application/json")
                .header("X-User-Id", "0")
                .body(Body::from(
                    json!({
                        "definition": definition(&forbidden_app, &unique),
                        "active_states": ["waiting"], "event": "go", "event_payload": {"amount": 1}
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);
}

fn router() -> Router {
    Router::new()
        .route("/smw/definition/trial", post(trial_definition))
        .route_layer(middleware::from_fn(require_app_grant))
}

fn definition(app: &str, unique: &str) -> Value {
    json!({
        "schema_version": 1, "app_code": app, "process_key": format!("p_{unique}"),
        "name": "未发布试跑",
        "states": [
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
            {"id":"go","source":"waiting","target":"done","trigger":{"kind":"event","event":"go"},
             "guard":{"op":"all","conditions":[
                {"op":"eq","path":"event.amount","value":1},
                {"op":"contains","path":"actor.subjects","value":"user:0"}
             ]},
             "actions":["notify"],
             "variable_changes":[
                {"op":"set","path":"preview","value":"ok"},
                {"op":"set","path":"card_number","value":"after-card"}
             ]}
        ],
        "actions":[{"id":"notify","name":"通知","kind":"event","event_subject":"smw.trial.only"}],
        "variables":{"sensitive_paths":["card_number","event_secret"]}
    })
}

async fn counts(db: &DatabaseConnection, app: &str) -> [u64; 4] {
    use smw_api::mo::{smw_command, smw_instance, smw_job, smw_task};
    [
        smw_instance::Entity::find()
            .filter(smw_instance::Column::AppCode.eq(app))
            .count(db)
            .await
            .unwrap(),
        smw_command::Entity::find()
            .filter(smw_command::Column::AppCode.eq(app))
            .count(db)
            .await
            .unwrap(),
        smw_task::Entity::find()
            .filter(smw_task::Column::AppCode.eq(app))
            .count(db)
            .await
            .unwrap(),
        smw_job::Entity::find()
            .filter(smw_job::Column::AppCode.eq(app))
            .count(db)
            .await
            .unwrap(),
    ]
}

async fn insert_grant(db: &DatabaseConnection, app: &str, subject: &str) {
    smw_api::mo::smw_app_grant::ActiveModel {
        id: Set(runtime_id()),
        app_code: Set(app.into()),
        subject: Set(subject.into()),
        grant_kind: Set(2),
        enabled: Set(true),
        expires_ms: Set(None),
        granted_by: Set(0),
        reason: Set("I-5 trial HTTP 测试".into()),
        creater_id: Set(0),
        create_ms: Set(NOW),
        updater_id: Set(0),
        update_ms: Set(NOW),
    }
    .insert(db)
    .await
    .unwrap();
}

fn runtime_id() -> i64 {
    use std::sync::atomic::{AtomicI64, Ordering};
    static ID: AtomicI64 = AtomicI64::new(0);
    if ID.load(Ordering::Relaxed) == 0 {
        let base = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
            * 1000
            + 900_000;
        ID.store(base, Ordering::Relaxed);
    }
    ID.fetch_add(1, Ordering::Relaxed)
}

async fn response_text(response: axum::response::Response) -> String {
    let bytes = to_bytes(response.into_body(), 2 * 1024 * 1024)
        .await
        .unwrap();
    String::from_utf8_lossy(&bytes).to_string()
}
