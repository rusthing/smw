//! 真实 HTTP 服务主体身份与授权测试。需要 SMW_TEST_DATABASE_URL 和 19018 测试服务。

use sea_orm::{
    ColumnTrait, Database, DatabaseConnection, EntityTrait, QueryFilter, TransactionTrait,
};
use serde_json::{Value, json};
use smw_runtime::store::{self, NewDefinitionVersion};

const NOW: i64 = 1_700_000_950_000;
const TOKEN: &str = "service-gateway-test-token-0123456789abcdef";

#[tokio::test]
async fn service_identity_requires_gateway_token_and_is_audited_as_service() {
    let Ok(database_url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if database_url.is_empty() {
        return;
    }
    let Ok(base) = std::env::var("SMW_TEST_SERVICE_HTTP_URL") else {
        eprintln!("SMW_TEST_SERVICE_HTTP_URL 未设置：跳过真实 HTTP 服务身份测试");
        return;
    };
    if base.is_empty() {
        return;
    }
    let db = Database::connect(database_url).await.unwrap();
    let unique = format!("http_svc_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let definition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"服务身份",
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
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &key,
            name: "服务身份",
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
    insert_grant(&db, &app, "service:order-worker").await;

    let http = reqwest::Client::new();
    let start_body = || {
        json!({
            "app_code":app, "process_key":key, "definition_version":1,
            "command_id":format!("start-{unique}"), "input":{}, "variables":{}
        })
    };

    let unauthorized = http
        .post(format!("{base}/smw/instance/start"))
        .header("content-type", "application/json")
        .header("X-User-Id", "service:order-worker")
        .json(&start_body())
        .send()
        .await
        .unwrap();
    assert_eq!(unauthorized.status(), 401, "缺少网关密钥必须拒绝");

    let wrong_token = http
        .post(format!("{base}/smw/instance/start"))
        .header("content-type", "application/json")
        .header("X-User-Id", "service:order-worker")
        .header("X-SMW-Gateway-Token", "wrong")
        .json(&start_body())
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_token.status(), 401, "错误密钥必须拒绝");

    let forged = http
        .post(format!("{base}/smw/instance/start"))
        .header("content-type", "application/json")
        .header("X-User-Id", "service:other-worker")
        .header("X-SMW-Gateway-Token", TOKEN)
        .header("X-SMW-Actor-Subject", "service:order-worker")
        .json(&start_body())
        .send()
        .await
        .unwrap();
    assert_eq!(
        forged.status(),
        401,
        "未列入白名单的服务及伪造内部主体头必须拒绝"
    );

    let allowed = http
        .post(format!("{base}/smw/instance/start"))
        .header("content-type", "application/json")
        .header("X-User-Id", "service:order-worker")
        .header("X-SMW-Gateway-Token", TOKEN)
        .header("X-SMW-Actor-Subject", "service:other-worker")
        .json(&start_body())
        .send()
        .await
        .unwrap();
    assert!(
        allowed.status().is_success(),
        "合法服务身份应通过: {}",
        allowed.status()
    );
    let body: Value = allowed.json().await.unwrap();
    assert_eq!(body["result"], 1, "{body}");
    let instance_id = body["extra"]["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    let command = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(format!("start-{unique}")))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(command.operator_id, 0);
    assert_eq!(
        command.actor_json["subjects"],
        json!(["service:order-worker"])
    );
    assert_eq!(command.actor_json["operator_id"], 0);

    let cancel = http.post(format!("{base}/smw/instance/{instance_id}/cancel"))
        .header("content-type", "application/json")
        .header("X-User-Id", "service:order-worker")
        .header("X-SMW-Gateway-Token", TOKEN)
        .json(&json!({"app_code":app, "command_id":format!("cancel-{unique}"), "reason":"服务身份审计测试"}))
        .send().await.unwrap();
    assert!(
        cancel.status().is_success(),
        "cancel failed: {}",
        cancel.status()
    );
    let audit = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq("CANCEL"))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(audit.actor_subject.as_deref(), Some("service:order-worker"));
    assert_eq!(audit.actor_id, 0);
}

async fn insert_grant(db: &DatabaseConnection, app: &str, subject: &str) {
    use sea_orm::ActiveModelTrait;
    smw_api::mo::smw_app_grant::ActiveModel {
        id: sea_orm::ActiveValue::Set(runtime_ids()),
        app_code: sea_orm::ActiveValue::Set(app.into()),
        subject: sea_orm::ActiveValue::Set(subject.into()),
        grant_kind: sea_orm::ActiveValue::Set(2),
        enabled: sea_orm::ActiveValue::Set(true),
        expires_ms: sea_orm::ActiveValue::Set(None),
        granted_by: sea_orm::ActiveValue::Set(0),
        reason: sea_orm::ActiveValue::Set("HTTP 服务身份测试".into()),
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
            * 1000
            + 800_000;
        NEXT.store(base, Ordering::Relaxed);
    }
    NEXT.fetch_add(100, Ordering::Relaxed)
}
