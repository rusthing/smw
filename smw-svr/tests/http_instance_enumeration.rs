//! 实例详情防枚举的真实 Axum 提取器 + 域授权 + 错误归一化测试。
//! 需要 SMW_TEST_DATABASE_URL；未设置时明确跳过。

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use axum::middleware;
use axum::routing::{get, post};
use futures_util::FutureExt;
use sea_orm::{ActiveModelTrait, ActiveValue::Set, Database, DatabaseConnection, EntityTrait};
use serde_json::{Value, json};
use smw_svr::web::app_authz::require_app_grant;
use smw_svr::web::ctrl::{get_instance, send_event};
use tower::ServiceExt;

const ACTOR: &str = "service:enumeration-test";
const TOKEN: &str = "enumeration-test-gateway-token-0123456789";

fn database_url() -> Option<String> {
    std::env::var("SMW_TEST_DATABASE_URL")
        .ok()
        .filter(|value| !value.is_empty())
}

#[tokio::test]
async fn missing_existing_mismatched_and_forbidden_instances_are_indistinguishable() {
    let Some(url) = database_url() else {
        eprintln!("SMW_TEST_DATABASE_URL 未设置：跳过 http_instance_enumeration 集成测试");
        return;
    };
    smw_svr::config::set_app_profile(Some("test"));
    smw_svr::web::auth::configure_trusted_services(["enumeration-test"]);
    smw_svr::web::auth::configure_gateway_service_token(Some(TOKEN.to_owned()));
    let db = Database::connect(url).await.unwrap();
    let config = serde_json::from_value(json!({
        "url": database_url().unwrap(),
        "sqlx-logging": false
    }))
    .unwrap();
    robotech::db::setup_db_conn(config, &None).await.unwrap();

    let suffix = std::process::id();
    let app = format!("app_enum_{suffix}");
    let other_app = format!("app_enum_other_{suffix}");
    let definition_id = 9_100_000_000_000_000_000 + i64::from(suffix);
    let version_id = definition_id + 1;
    let instance_id = definition_id + 2;
    let missing_id = definition_id + 3;
    insert_fixture(&db, &app, definition_id, version_id, instance_id).await;
    insert_grant(&db, &app, ACTOR).await;
    let result = std::panic::AssertUnwindSafe(async {
        // 1) 不存在且无 app_code；2) 已存在但缺少必填 app_code；
        // 3) 已存在但查询域与资源真实域不一致；4) 已存在但其他查询参数损坏。
        // 这些情况都必须得到相同的通用响应。
        let responses = [
            request("GET", &format!("/smw/instance/{missing_id}"), None, None).await,
            request("GET", &format!("/smw/instance/{instance_id}"), None, None).await,
            request(
                "GET",
                &format!("/smw/instance/{instance_id}?app_code={other_app}"),
                None,
                None,
            )
            .await,
            request(
                "GET",
                &format!("/smw/instance/{instance_id}?app_code={app}&before_ms=bad"),
                None,
                None,
            )
            .await,
        ];

        for (status, body, _) in &responses {
            assert_eq!(*status, StatusCode::FORBIDDEN, "{body}");
            assert_eq!(body["result"], -2, "{body}");
            assert_eq!(body["msg"], "应用域权限不足", "{body}");
            assert_eq!(body["detail"], "资源不存在或无权访问", "{body}");
            assert!(body.get("code").is_none(), "不得暴露内部域错误码: {body}");
        }
        assert_identical(&responses).await;

        // 5) 资源真实域未授权：移除授权后也必须是同一响应。
        smw_api::mo::smw_app_grant::Entity::delete_by_id(grant_id(definition_id))
            .exec(&db)
            .await
            .unwrap();
        let forbidden = request(
            "GET",
            &format!("/smw/instance/{instance_id}?app_code={app}"),
            None,
            None,
        )
        .await;
        assert_eq!(forbidden.0, StatusCode::FORBIDDEN);
        assert_eq!(
            without_timestamp(&forbidden.1),
            without_timestamp(&responses[0].1)
        );
        assert_eq!(forbidden.2, responses[0].2);

        // 重新授权，验证已存在资源在 JSON 提取阶段也不能与不存在 ID 区分。
        insert_grant(&db, &app, ACTOR).await;
        for (body, content_type) in [
            ("{not-json", "application/json"),
            ("{}", "application/json"),
            ("{}", "text/plain"),
        ] {
            let existing = request(
                "POST",
                &format!("/smw/instance/{instance_id}/event"),
                Some(body),
                Some(content_type),
            )
            .await;
            let missing = request(
                "POST",
                &format!("/smw/instance/{missing_id}/event"),
                Some(body),
                Some(content_type),
            )
            .await;
            assert_eq!(existing.0, StatusCode::FORBIDDEN, "{:?}", existing.1);
            assert_eq!(
                without_timestamp(&existing.1),
                without_timestamp(&missing.1)
            );
            assert_eq!(existing.2, missing.2);
        }
    })
    .catch_unwind()
    .await;

    cleanup(&db, &app, definition_id, version_id, instance_id).await;
    if let Err(payload) = result {
        std::panic::resume_unwind(payload);
    }
}

async fn assert_identical(responses: &[(StatusCode, Value, usize)]) {
    let serialized: Vec<Value> = responses
        .iter()
        .map(|(_, body, _)| without_timestamp(body))
        .collect();
    assert!(serialized.windows(2).all(|pair| pair[0] == pair[1]));
    let lengths: Vec<usize> = responses.iter().map(|(_, _, len)| *len).collect();
    assert!(
        lengths.windows(2).all(|pair| pair[0] == pair[1]),
        "{lengths:?}"
    );
}

fn without_timestamp(body: &Value) -> Value {
    let mut normalized = body.clone();
    if let Some(object) = normalized.as_object_mut() {
        object.remove("timestamp");
    }
    normalized
}

async fn request(
    method: &str,
    uri: &str,
    body: Option<&str>,
    content_type: Option<&str>,
) -> (StatusCode, Value, usize) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("X-User-Id", "service:enumeration-test")
        .header("X-SMW-Gateway-Token", TOKEN);
    if let Some(content_type) = content_type {
        builder = builder.header(header::CONTENT_TYPE, content_type);
    }
    let request = builder
        .body(Body::from(body.unwrap_or_default().to_owned()))
        .unwrap();
    let response = router().oneshot(request).await.unwrap();
    assert_eq!(
        response.headers().get(header::CONTENT_TYPE).unwrap(),
        "application/json"
    );
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
    let len = bytes.len();
    (status, serde_json::from_slice(&bytes).unwrap(), len)
}

fn router() -> Router {
    Router::new()
        .route("/smw/instance/{id}", get(get_instance))
        .route("/smw/instance/{id}/event", post(send_event))
        .route_layer(middleware::from_fn(require_app_grant))
}

fn grant_id(definition_id: i64) -> i64 {
    definition_id + 4
}

async fn insert_grant(db: &DatabaseConnection, app: &str, subject: &str) {
    let id = grant_id(9_100_000_000_000_000_000 + i64::from(std::process::id()));
    smw_api::mo::smw_app_grant::ActiveModel {
        id: Set(id),
        app_code: Set(app.into()),
        subject: Set(subject.into()),
        grant_kind: Set(2),
        enabled: Set(true),
        expires_ms: Set(None),
        granted_by: Set(0),
        reason: Set("enumeration route regression".into()),
        creater_id: Set(0),
        create_ms: Set(1),
        updater_id: Set(0),
        update_ms: Set(1),
    }
    .insert(db)
    .await
    .unwrap();
}

async fn insert_fixture(
    db: &DatabaseConnection,
    app: &str,
    definition_id: i64,
    version_id: i64,
    instance_id: i64,
) {
    let definition = smw_api::mo::smw_definition::ActiveModel {
        id: Set(definition_id),
        app_code: Set(app.into()),
        process_key: Set("enumeration_route".into()),
        name: Set("enumeration route".into()),
        current_draft_version_id: Set(None),
        current_published_version_id: Set(None),
        enabled: Set(false),
        business_key_required: Set(false),
        allow_multiple_active: Set(true),
        creater_id: Set(0),
        create_ms: Set(1),
        updater_id: Set(0),
        update_ms: Set(1),
        ..Default::default()
    };
    definition.insert(db).await.unwrap();
    let version = smw_api::mo::smw_definition_version::ActiveModel {
        id: Set(version_id),
        definition_id: Set(definition_id),
        version_no: Set(1),
        version_status: Set(1),
        schema_version: Set(1),
        definition_json: Set(json!({"schema_version": 1})),
        normalized_hash: Set(format!("enum-{version_id}")),
        creater_id: Set(0),
        create_ms: Set(1),
        updater_id: Set(0),
        update_ms: Set(1),
        ..Default::default()
    };
    version.insert(db).await.unwrap();
    let instance = smw_api::mo::smw_instance::ActiveModel {
        id: Set(instance_id),
        app_code: Set(app.into()),
        process_key: Set("enumeration_route".into()),
        definition_id: Set(definition_id),
        definition_version_id: Set(version_id),
        version_no: Set(1),
        instance_status: Set(3),
        variables_json: Set(json!({})),
        context_json: Set(json!({})),
        current_state_json: Set(json!({"active": [], "history": {}})),
        revision: Set(0),
        started_ms: Set(1),
        creater_id: Set(0),
        create_ms: Set(1),
        updater_id: Set(0),
        update_ms: Set(1),
        ..Default::default()
    };
    instance.insert(db).await.unwrap();
}

async fn cleanup(
    db: &DatabaseConnection,
    app: &str,
    definition_id: i64,
    version_id: i64,
    instance_id: i64,
) {
    use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};
    smw_api::mo::smw_app_grant::Entity::delete_many()
        .filter(smw_api::mo::smw_app_grant::Column::AppCode.eq(app))
        .exec(db)
        .await
        .unwrap();
    smw_api::mo::smw_instance::Entity::delete_by_id(instance_id)
        .exec(db)
        .await
        .unwrap();
    smw_api::mo::smw_definition_version::Entity::delete_by_id(version_id)
        .exec(db)
        .await
        .unwrap();
    smw_api::mo::smw_definition::Entity::delete_by_id(definition_id)
        .exec(db)
        .await
        .unwrap();
}
