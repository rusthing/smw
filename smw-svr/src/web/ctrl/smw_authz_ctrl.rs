//! 应用域与跨应用子流程授权管理。功能权限由网关独立 URN 判定。

use axum::Json;
use axum::extract::{Path, Query};
use axum::http::HeaderMap;
use robotech::api::{Ro, U64};
use robotech::dao::{SearchParams, build_search_condition};
use robotech::web::CtrlError;
use sea_orm::sea_query::OnConflict;
use sea_orm::{ColumnTrait, EntityTrait, PaginatorTrait, QueryFilter, QueryOrder, QuerySelect};
use serde_json::{Value, json};
use std::collections::HashMap;
use smw_api::dto::{
    ListSearchParams, RevokeGrantDto, SaveAppGrantDto, SaveSubprocessGrantDto,
};
use smw_api::mo::{smw_app_grant, smw_subprocess_grant};
use smw_runtime::clock::{Clock, IdGenerator, IdWorkerGenerator, SystemClock};

use crate::error::http_error;

const MAX_LIMIT: u64 = 200;

/// # 应用域授权分页
///
/// 条件、`_keyword`、`_orderBy`、`_page` / `_size` 一律按 Bean Searcher 口径解析，
/// 与框架 `/{crud}/search/page` 一致：表头列筛选直接拼 `字段-op` / `字段-0…`。
/// 以前的 `app_code` / `subject` / `limit` / `offset` 业务参数不再受理 —— 它们只是
/// 这几个列筛选条件的另一种写法，两套并存会让「筛了但没筛」这种问题重新长出来。
#[utoipa::path(
    get,
    path = "/smw/authz/app/page",
    params(ListSearchParams),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn app_grant_page(
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db = db()?;
    let params = SearchParams::from_query(&query);
    let cond = build_search_condition(
        &params,
        &[
            smw_app_grant::Column::AppCode,
            smw_app_grant::Column::Subject,
            smw_app_grant::Column::Reason,
        ],
    );
    let page = params.page().value().max(1);
    let size = params.size().value().clamp(1, MAX_LIMIT);
    let total = smw_app_grant::Entity::find()
        .filter(cond.clone())
        .count(db.as_ref())
        .await
        .map_err(http_db)?;
    let rows = params
        .apply_order_by::<smw_app_grant::Column, _>(smw_app_grant::Entity::find().filter(cond))
        .order_by_desc(smw_app_grant::Column::UpdateMs)
        .limit(size)
        .offset((page - 1) * size)
        .all(db.as_ref())
        .await
        .map_err(http_db)?;
    let items = rows
        .into_iter()
        .map(|row| {
            json!({
                "id": row.id.to_string(), "app_code": row.app_code, "subject": row.subject,
                "grant_kind": row.grant_kind, "enabled": row.enabled,
                "expires_ms": row.expires_ms, "granted_by": row.granted_by.to_string(),
                "reason": row.reason, "update_ms": row.update_ms,
            })
        })
        .collect::<Vec<_>>();
    Ok(Json(Ro::success("应用域授权".into()).extra(Some(json!({
        "items": items, "total": total, "page": page, "size": size,
    })))))
}

#[utoipa::path(post, path = "/smw/authz/app/save", request_body = SaveAppGrantDto, responses((status = OK, body = Ro<Value>)))]
pub async fn save_app_grant(
    headers: HeaderMap,
    Json(dto): Json<SaveAppGrantDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor_id = user_id(&headers)?;
    validate_subject(&dto.subject)?;
    validate_reason(&dto.reason)?;
    validate_app_code(&dto.app_code)?;
    if !matches!(dto.grant_kind, 1 | 2) {
        return Err(validation(
            "grant_kind 只能是 1（业务主体）或 2（服务主体）",
        ));
    }
    let db = db()?;
    let now = SystemClock.now_ms();
    let id = IdWorkerGenerator.next_id().map_err(http_error)? as i64;
    let model = smw_app_grant::ActiveModel {
        id: sea_orm::ActiveValue::Set(id),
        app_code: sea_orm::ActiveValue::Set(dto.app_code.trim().to_owned()),
        subject: sea_orm::ActiveValue::Set(dto.subject.trim().to_owned()),
        grant_kind: sea_orm::ActiveValue::Set(dto.grant_kind),
        enabled: sea_orm::ActiveValue::Set(true),
        expires_ms: sea_orm::ActiveValue::Set(dto.expires_ms),
        granted_by: sea_orm::ActiveValue::Set(actor_id as i64),
        reason: sea_orm::ActiveValue::Set(dto.reason.trim().to_owned()),
        creater_id: sea_orm::ActiveValue::Set(actor_id as i64),
        create_ms: sea_orm::ActiveValue::Set(now),
        updater_id: sea_orm::ActiveValue::Set(actor_id as i64),
        update_ms: sea_orm::ActiveValue::Set(now),
    };
    smw_app_grant::Entity::insert(model)
        .on_conflict(
            OnConflict::columns([
                smw_app_grant::Column::AppCode,
                smw_app_grant::Column::Subject,
            ])
            .update_columns([
                smw_app_grant::Column::GrantKind,
                smw_app_grant::Column::Enabled,
                smw_app_grant::Column::ExpiresMs,
                smw_app_grant::Column::GrantedBy,
                smw_app_grant::Column::Reason,
                smw_app_grant::Column::UpdaterId,
                smw_app_grant::Column::UpdateMs,
            ])
            .to_owned(),
        )
        .exec(db.as_ref())
        .await
        .map_err(http_db)?;
    Ok(Json(
        Ro::success("应用域授权已保存".into()).extra(Some(json!({"enabled": true}))),
    ))
}

#[utoipa::path(post, path = "/smw/authz/app/{id}/revoke", params(("id" = String, Path)), request_body = RevokeGrantDto, responses((status = OK, body = Ro<Value>)))]
pub async fn revoke_app_grant(
    headers: HeaderMap,
    Path(id): Path<U64>,
    Json(dto): Json<RevokeGrantDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor_id = user_id(&headers)?;
    validate_reason(&dto.reason)?;
    let db = db()?;
    let now = SystemClock.now_ms();
    smw_app_grant::Entity::update_many()
        .col_expr(
            smw_app_grant::Column::Enabled,
            sea_orm::sea_query::Expr::value(false),
        )
        .col_expr(
            smw_app_grant::Column::Reason,
            sea_orm::sea_query::Expr::value(dto.reason.trim()),
        )
        .col_expr(
            smw_app_grant::Column::UpdaterId,
            sea_orm::sea_query::Expr::value(actor_id as i64),
        )
        .col_expr(
            smw_app_grant::Column::UpdateMs,
            sea_orm::sea_query::Expr::value(now),
        )
        .filter(smw_app_grant::Column::Id.eq(id.value() as i64))
        .exec(db.as_ref())
        .await
        .map_err(http_db)?;
    Ok(Json(Ro::success("应用域授权已停用".into()).extra(Some(
        json!({"id": id.to_string(), "enabled": false}),
    ))))
}

#[utoipa::path(
    get,
    path = "/smw/authz/subprocess/page",
    params(ListSearchParams),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn subprocess_grant_page(
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db = db()?;
    let params = SearchParams::from_query(&query);
    let cond = build_search_condition(
        &params,
        &[
            smw_subprocess_grant::Column::SourceAppCode,
            smw_subprocess_grant::Column::TargetAppCode,
            smw_subprocess_grant::Column::CallerSubject,
            smw_subprocess_grant::Column::SourceProcessKey,
            smw_subprocess_grant::Column::TargetProcessKey,
            smw_subprocess_grant::Column::Reason,
        ],
    );
    let page = params.page().value().max(1);
    let size = params.size().value().clamp(1, MAX_LIMIT);
    let total = smw_subprocess_grant::Entity::find()
        .filter(cond.clone())
        .count(db.as_ref())
        .await
        .map_err(http_db)?;
    let rows = params
        .apply_order_by::<smw_subprocess_grant::Column, _>(
            smw_subprocess_grant::Entity::find().filter(cond),
        )
        .order_by_desc(smw_subprocess_grant::Column::UpdateMs)
        .limit(size)
        .offset((page - 1) * size)
        .all(db.as_ref())
        .await
        .map_err(http_db)?;
    let items = rows.into_iter().map(|row| json!({
        "id": row.id.to_string(), "caller_subject": row.caller_subject,
        "source_app_code": row.source_app_code, "source_process_key": row.source_process_key,
        "target_app_code": row.target_app_code, "target_process_key": row.target_process_key,
        "enabled": row.enabled, "expires_ms": row.expires_ms,
        "granted_by": row.granted_by.to_string(), "reason": row.reason,
        "update_ms": row.update_ms,
    })).collect::<Vec<_>>();
    Ok(Json(Ro::success("子流程授权".into()).extra(Some(json!({
        "items": items, "total": total, "page": page, "size": size,
    })))))
}

#[utoipa::path(post, path = "/smw/authz/subprocess/save", request_body = SaveSubprocessGrantDto, responses((status = OK, body = Ro<Value>)))]
pub async fn save_subprocess_grant(
    headers: HeaderMap,
    Json(dto): Json<SaveSubprocessGrantDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor_id = user_id(&headers)?;
    validate_subject(&dto.caller_subject)?;
    validate_reason(&dto.reason)?;
    validate_app_code(&dto.source_app_code)?;
    validate_app_code(&dto.target_app_code)?;
    validate_process_key(&dto.source_process_key)?;
    validate_process_key(&dto.target_process_key)?;
    if dto.source_app_code == dto.target_app_code {
        return Err(validation("同应用子流程不需要跨应用授权"));
    }
    let db = db()?;
    let now = SystemClock.now_ms();
    let id = IdWorkerGenerator.next_id().map_err(http_error)? as i64;
    let model = smw_subprocess_grant::ActiveModel {
        id: sea_orm::ActiveValue::Set(id),
        caller_subject: sea_orm::ActiveValue::Set(dto.caller_subject.trim().to_owned()),
        source_app_code: sea_orm::ActiveValue::Set(dto.source_app_code.trim().to_owned()),
        source_process_key: sea_orm::ActiveValue::Set(dto.source_process_key.trim().to_owned()),
        target_app_code: sea_orm::ActiveValue::Set(dto.target_app_code.trim().to_owned()),
        target_process_key: sea_orm::ActiveValue::Set(dto.target_process_key.trim().to_owned()),
        enabled: sea_orm::ActiveValue::Set(true),
        expires_ms: sea_orm::ActiveValue::Set(dto.expires_ms),
        granted_by: sea_orm::ActiveValue::Set(actor_id as i64),
        reason: sea_orm::ActiveValue::Set(dto.reason.trim().to_owned()),
        creater_id: sea_orm::ActiveValue::Set(actor_id as i64),
        create_ms: sea_orm::ActiveValue::Set(now),
        updater_id: sea_orm::ActiveValue::Set(actor_id as i64),
        update_ms: sea_orm::ActiveValue::Set(now),
    };
    smw_subprocess_grant::Entity::insert(model)
        .on_conflict(
            OnConflict::columns([
                smw_subprocess_grant::Column::CallerSubject,
                smw_subprocess_grant::Column::SourceAppCode,
                smw_subprocess_grant::Column::SourceProcessKey,
                smw_subprocess_grant::Column::TargetAppCode,
                smw_subprocess_grant::Column::TargetProcessKey,
            ])
            .update_columns([
                smw_subprocess_grant::Column::Enabled,
                smw_subprocess_grant::Column::ExpiresMs,
                smw_subprocess_grant::Column::GrantedBy,
                smw_subprocess_grant::Column::Reason,
                smw_subprocess_grant::Column::UpdaterId,
                smw_subprocess_grant::Column::UpdateMs,
            ])
            .to_owned(),
        )
        .exec(db.as_ref())
        .await
        .map_err(http_db)?;
    Ok(Json(
        Ro::success("子流程授权已保存".into()).extra(Some(json!({"enabled": true}))),
    ))
}

#[utoipa::path(post, path = "/smw/authz/subprocess/{id}/revoke", params(("id" = String, Path)), request_body = RevokeGrantDto, responses((status = OK, body = Ro<Value>)))]
pub async fn revoke_subprocess_grant(
    headers: HeaderMap,
    Path(id): Path<U64>,
    Json(dto): Json<RevokeGrantDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor_id = user_id(&headers)?;
    validate_reason(&dto.reason)?;
    let db = db()?;
    let now = SystemClock.now_ms();
    smw_subprocess_grant::Entity::update_many()
        .col_expr(
            smw_subprocess_grant::Column::Enabled,
            sea_orm::sea_query::Expr::value(false),
        )
        .col_expr(
            smw_subprocess_grant::Column::Reason,
            sea_orm::sea_query::Expr::value(dto.reason.trim()),
        )
        .col_expr(
            smw_subprocess_grant::Column::UpdaterId,
            sea_orm::sea_query::Expr::value(actor_id as i64),
        )
        .col_expr(
            smw_subprocess_grant::Column::UpdateMs,
            sea_orm::sea_query::Expr::value(now),
        )
        .filter(smw_subprocess_grant::Column::Id.eq(id.value() as i64))
        .exec(db.as_ref())
        .await
        .map_err(http_db)?;
    Ok(Json(Ro::success("子流程授权已停用".into()).extra(Some(
        json!({"id": id.to_string(), "enabled": false}),
    ))))
}

fn db() -> Result<std::sync::Arc<sea_orm::DatabaseConnection>, CtrlError> {
    robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))
}

fn user_id(headers: &HeaderMap) -> Result<u64, CtrlError> {
    crate::web::auth::verified_identity(headers)
        .map(|identity| identity.user_id)
        .map_err(|detail| {
            let mut error = validator::ValidationError::new("invalid_identity");
            error.message = Some(detail.into());
            CtrlError::Validation(error)
        })
}

fn http_db(error: sea_orm::DbErr) -> CtrlError {
    CtrlError::Runtime(anyhow::anyhow!(
        smw_runtime::error::WorkflowError::Database(error.to_string())
    ))
}

fn validate_reason(reason: &str) -> Result<(), CtrlError> {
    if reason.trim().is_empty() || reason.len() > 500 {
        return Err(validation("授权原因必填且不能超过 500 字符"));
    }
    Ok(())
}

fn validate_app_code(value: &str) -> Result<(), CtrlError> {
    let value = value.trim();
    if value.is_empty() || value.len() > 64 {
        return Err(validation("app_code 长度必须在 1..=64"));
    }
    Ok(())
}

fn validate_process_key(value: &str) -> Result<(), CtrlError> {
    let value = value.trim();
    if value.is_empty() || value.len() > 128 {
        return Err(validation("process_key 长度必须在 1..=128"));
    }
    Ok(())
}

fn validate_subject(subject: &str) -> Result<(), CtrlError> {
    let Some((kind, id)) = subject.trim().split_once(':') else {
        return Err(validation(
            "主体必须为 user:<id>、role:<code>、org:<id> 或 service:<code>",
        ));
    };
    if !matches!(kind, "user" | "role" | "org" | "delegation" | "service")
        || id.is_empty()
        || subject.len() > 160
    {
        return Err(validation("主体格式或长度不合法"));
    }
    Ok(())
}

fn validation(message: &str) -> CtrlError {
    let mut error = validator::ValidationError::new("invalid_grant");
    error.message = Some(message.to_owned().into());
    CtrlError::Validation(error)
}
