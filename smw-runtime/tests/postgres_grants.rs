//! 应用域和跨应用子流程授权的真实 PostgreSQL 测试。

use sea_orm::{ActiveModelTrait, Database, DatabaseConnection};
use smw_runtime::actor::ActorContext;
use smw_runtime::grants::{authorize_app, authorize_subprocess};

const NOW: i64 = 1_760_100_000_000;

fn next_id() -> i64 {
    use std::sync::atomic::{AtomicI64, Ordering};
    static ID: AtomicI64 = AtomicI64::new(0);
    if ID.load(Ordering::Relaxed) == 0 {
        ID.store(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis() as i64
                * 1000,
            Ordering::Relaxed,
        );
    }
    ID.fetch_add(1, Ordering::Relaxed)
}

#[tokio::test]
async fn app_grants_require_active_unexpired_matching_trusted_subject() {
    let Some(db) = connect().await else {
        return;
    };
    let unique = format!("grant_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let mut actor = ActorContext::user(7);
    actor.subjects.insert("role:auditor".into());

    assert_eq!(
        authorize_app(&db, &actor, &app, NOW)
            .await
            .unwrap_err()
            .code(),
        "SMW_APP_DOMAIN_FORBIDDEN"
    );
    insert_app_grant(&db, &app, "user:7", true, None, 1).await;
    authorize_app(&db, &actor, &app, NOW).await.unwrap();

    // 角色授权可与用户授权取并集；移除用户记录后仍可凭可信角色访问。
    disable_app_grant(&db, &app, "user:7").await;
    assert_eq!(
        authorize_app(&db, &actor, &app, NOW)
            .await
            .unwrap_err()
            .code(),
        "SMW_APP_DOMAIN_FORBIDDEN"
    );
    insert_app_grant(&db, &app, "role:auditor", true, Some(NOW + 1_000), 1).await;
    authorize_app(&db, &actor, &app, NOW).await.unwrap();
    assert_eq!(
        authorize_app(&db, &actor, &app, NOW + 1_000)
            .await
            .unwrap_err()
            .code(),
        "SMW_APP_DOMAIN_FORBIDDEN"
    );

    disable_app_grant(&db, &app, "role:auditor").await;
    assert_eq!(
        authorize_app(&db, &actor, &app, NOW)
            .await
            .unwrap_err()
            .code(),
        "SMW_APP_DOMAIN_FORBIDDEN"
    );
}

#[tokio::test]
async fn subprocess_grants_match_caller_source_target_and_expiry() {
    let Some(db) = connect().await else {
        return;
    };
    let unique = format!("subgrant_{}_{}", std::process::id(), NOW);
    let source_app = format!("source_{unique}");
    let target_app = format!("target_{unique}");
    let other_target = format!("other_{unique}");
    let caller = vec!["service:order-worker".to_string()];

    // 同应用始终不需要跨域白名单。
    authorize_subprocess(
        &db,
        &caller,
        &source_app,
        "parent",
        &source_app,
        "child",
        NOW,
    )
    .await
    .unwrap();
    assert_eq!(
        authorize_subprocess(
            &db,
            &caller,
            &source_app,
            "parent",
            &target_app,
            "child",
            NOW
        )
        .await
        .unwrap_err()
        .code(),
        "SMW_APP_DOMAIN_FORBIDDEN"
    );

    insert_subprocess_grant(
        &db,
        "service:order-worker",
        &source_app,
        "parent",
        &target_app,
        "*",
        true,
        None,
    )
    .await;
    authorize_subprocess(
        &db,
        &caller,
        &source_app,
        "parent",
        &target_app,
        "any-child",
        NOW,
    )
    .await
    .unwrap();
    assert_eq!(
        authorize_subprocess(
            &db,
            &caller,
            &source_app,
            "other-parent",
            &target_app,
            "child",
            NOW
        )
        .await
        .unwrap_err()
        .code(),
        "SMW_APP_DOMAIN_FORBIDDEN",
        "源流程不匹配必须拒绝"
    );
    assert_eq!(
        authorize_subprocess(
            &db,
            &caller,
            &source_app,
            "parent",
            &other_target,
            "child",
            NOW
        )
        .await
        .unwrap_err()
        .code(),
        "SMW_APP_DOMAIN_FORBIDDEN",
        "目标应用不匹配必须拒绝"
    );
    assert_eq!(
        authorize_subprocess(
            &db,
            &["service:other".into()],
            &source_app,
            "parent",
            &target_app,
            "child",
            NOW
        )
        .await
        .unwrap_err()
        .code(),
        "SMW_APP_DOMAIN_FORBIDDEN",
        "调用方不匹配必须拒绝"
    );

    disable_subprocess_grant(&db, &source_app, &target_app).await;
    assert_eq!(
        authorize_subprocess(
            &db,
            &caller,
            &source_app,
            "parent",
            &target_app,
            "child",
            NOW
        )
        .await
        .unwrap_err()
        .code(),
        "SMW_APP_DOMAIN_FORBIDDEN"
    );
}

async fn connect() -> Option<DatabaseConnection> {
    let url = std::env::var("SMW_TEST_DATABASE_URL")
        .ok()
        .filter(|url| !url.is_empty())?;
    Some(Database::connect(url).await.unwrap())
}

async fn insert_app_grant(
    db: &DatabaseConnection,
    app: &str,
    subject: &str,
    enabled: bool,
    expires: Option<i64>,
    _seq: i64,
) {
    smw_api::mo::smw_app_grant::ActiveModel {
        id: sea_orm::ActiveValue::Set(next_id()),
        app_code: sea_orm::ActiveValue::Set(app.into()),
        subject: sea_orm::ActiveValue::Set(subject.into()),
        grant_kind: sea_orm::ActiveValue::Set(1),
        enabled: sea_orm::ActiveValue::Set(enabled),
        expires_ms: sea_orm::ActiveValue::Set(expires),
        granted_by: sea_orm::ActiveValue::Set(0),
        reason: sea_orm::ActiveValue::Set("授权测试".into()),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(NOW),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(NOW),
    }
    .insert(db)
    .await
    .unwrap();
}

async fn disable_app_grant(db: &DatabaseConnection, app: &str, subject: &str) {
    use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};
    smw_api::mo::smw_app_grant::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_app_grant::Column::Enabled,
            sea_orm::sea_query::Expr::value(false),
        )
        .filter(smw_api::mo::smw_app_grant::Column::AppCode.eq(app))
        .filter(smw_api::mo::smw_app_grant::Column::Subject.eq(subject))
        .exec(db)
        .await
        .unwrap();
}

#[allow(clippy::too_many_arguments)]
async fn insert_subprocess_grant(
    db: &DatabaseConnection,
    caller: &str,
    source_app: &str,
    source_key: &str,
    target_app: &str,
    target_key: &str,
    enabled: bool,
    expires: Option<i64>,
) {
    use sea_orm::ActiveModelTrait;
    let id = next_id();
    smw_api::mo::smw_subprocess_grant::ActiveModel {
        id: sea_orm::ActiveValue::Set(id),
        caller_subject: sea_orm::ActiveValue::Set(caller.into()),
        source_app_code: sea_orm::ActiveValue::Set(source_app.into()),
        source_process_key: sea_orm::ActiveValue::Set(source_key.into()),
        target_app_code: sea_orm::ActiveValue::Set(target_app.into()),
        target_process_key: sea_orm::ActiveValue::Set(target_key.into()),
        enabled: sea_orm::ActiveValue::Set(enabled),
        expires_ms: sea_orm::ActiveValue::Set(expires),
        granted_by: sea_orm::ActiveValue::Set(0),
        reason: sea_orm::ActiveValue::Set("子流程授权测试".into()),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(NOW),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(NOW),
    }
    .insert(db)
    .await
    .unwrap();
}

async fn disable_subprocess_grant(db: &DatabaseConnection, source_app: &str, target_app: &str) {
    use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};
    smw_api::mo::smw_subprocess_grant::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_subprocess_grant::Column::Enabled,
            sea_orm::sea_query::Expr::value(false),
        )
        .filter(smw_api::mo::smw_subprocess_grant::Column::SourceAppCode.eq(source_app))
        .filter(smw_api::mo::smw_subprocess_grant::Column::TargetAppCode.eq(target_app))
        .exec(db)
        .await
        .unwrap();
}
