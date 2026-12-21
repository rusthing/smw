//! HTTP action endpoint 管理。列表和详情永不返回明文密钥。

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Path, Query};
use axum::http::HeaderMap;
use robotech::api::{Ro, U64};
use robotech::web::CtrlError;
use sea_orm::sea_query::Expr;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, EntityTrait, PaginatorTrait, QueryFilter, QueryOrder, QuerySelect,
};
use serde_json::{Value, json};
use smw_api::dto::{EndpointEnabledDto, EndpointPageQuery, ListSearchParams, SaveEndpointDto};
use smw_api::mo::smw_endpoint;
use smw_runtime::clock::{Clock, IdGenerator, IdWorkerGenerator, SystemClock};

use crate::error::http_error;
use crate::web::ctrl::list_search::list_search;

#[utoipa::path(get, path = "/smw/endpoint/page", params(EndpointPageQuery), responses((status = OK, body = Ro<Value>)))]
pub async fn endpoint_page(
    Query(query): Query<EndpointPageQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db = db()?;
    let limit = query.limit.clamp(1, 200);
    let rows = smw_endpoint::Entity::find()
        .filter(smw_endpoint::Column::AppCode.eq(&query.app_code))
        .order_by_desc(smw_endpoint::Column::UpdateMs)
        .limit(limit)
        .offset(query.offset)
        .all(db.as_ref())
        .await
        .map_err(http_db)?;
    let items = rows
        .into_iter()
        .map(|row| {
            json!({
                "id": row.id.to_string(), "app_code": row.app_code,
                "endpoint_code": row.endpoint_code, "name": row.name,
                "base_url": redact_url(&row.base_url), "auth_type": row.auth_type,
                "secret_ref": row.secret_ref, "has_secret_ref": row.secret_ref.is_some(),
                "header_allowlist": row.header_allowlist_json,
                "network_policy": row.network_policy_json,
                "timeout_ms": row.timeout_ms, "max_response_bytes": row.max_response_bytes,
                "enabled": row.enabled, "remark": row.remark, "update_ms": row.update_ms,
            })
        })
        .collect::<Vec<_>>();
    Ok(Json(Ro::success("接入端点".into()).extra(Some(json!({
        "items": items, "limit": limit, "offset": query.offset,
    })))))
}

#[utoipa::path(
    get,
    path = "/smw/endpoint/search/page",
    params(ListSearchParams),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn search_endpoints(
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db = db()?;
    let app_code = query.get("app_code").cloned().unwrap_or_default();
    if app_code.trim().is_empty() {
        return Err(validation("app_code 不能为空"));
    }
    let search = list_search::<smw_endpoint::Column>(
        &query,
        &[
            smw_endpoint::Column::EndpointCode,
            smw_endpoint::Column::Name,
            smw_endpoint::Column::BaseUrl,
        ],
    );
    let (page, size) = search.page_size();
    let select = smw_endpoint::Entity::find()
        .filter(smw_endpoint::Column::AppCode.eq(app_code.trim()))
        .filter(search.condition.clone());
    let total = select.clone().count(db.as_ref()).await.map_err(http_db)?;
    let rows = select
        .order_by_desc(smw_endpoint::Column::UpdateMs)
        .limit(size)
        .offset((page - 1) * size)
        .all(db.as_ref())
        .await
        .map_err(http_db)?;
    let items = rows
        .into_iter()
        .map(|row| {
            json!({
                "id": row.id.to_string(), "app_code": row.app_code,
                "endpoint_code": row.endpoint_code, "name": row.name,
                "base_url": redact_url(&row.base_url), "auth_type": row.auth_type,
                "secret_ref": row.secret_ref, "has_secret_ref": row.secret_ref.is_some(),
                "header_allowlist": row.header_allowlist_json,
                "network_policy": row.network_policy_json,
                "timeout_ms": row.timeout_ms, "max_response_bytes": row.max_response_bytes,
                "enabled": row.enabled, "remark": row.remark, "update_ms": row.update_ms,
            })
        })
        .collect::<Vec<_>>();
    Ok(Json(Ro::success("端点列表".into()).extra(Some(json!({
        "items": items, "total": total, "limit": size, "offset": (page - 1) * size,
    })))))
}

#[utoipa::path(post, path = "/smw/endpoint/save", request_body = SaveEndpointDto, responses((status = OK, body = Ro<Value>)))]
pub async fn save_endpoint(
    headers: HeaderMap,
    Json(dto): Json<SaveEndpointDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let user_id = actor.user_id;
    validate(&dto)?;
    let db = db()?;
    let now = SystemClock.now_ms();
    let existing = smw_endpoint::Entity::find()
        .filter(smw_endpoint::Column::AppCode.eq(&dto.app_code))
        .filter(smw_endpoint::Column::EndpointCode.eq(&dto.endpoint_code))
        .one(db.as_ref())
        .await
        .map_err(http_db)?;
    let id = existing
        .as_ref()
        .map(|row| row.id)
        .unwrap_or_else(|| IdWorkerGenerator.next_id().unwrap_or(0) as i64);
    if id == 0 {
        return Err(CtrlError::Runtime(anyhow::anyhow!("endpoint ID 生成失败")));
    }
    let active = smw_endpoint::ActiveModel {
        id: sea_orm::ActiveValue::Set(id),
        app_code: sea_orm::ActiveValue::Set(dto.app_code.trim().to_owned()),
        endpoint_code: sea_orm::ActiveValue::Set(dto.endpoint_code.trim().to_owned()),
        name: sea_orm::ActiveValue::Set(dto.name.trim().to_owned()),
        base_url: sea_orm::ActiveValue::Set(dto.base_url.trim().to_owned()),
        auth_type: sea_orm::ActiveValue::Set(dto.auth_type),
        secret_ref: sea_orm::ActiveValue::Set(
            dto.secret_ref.clone().filter(|v| !v.trim().is_empty()),
        ),
        header_allowlist_json: sea_orm::ActiveValue::Set(json!(dto.header_allowlist)),
        network_policy_json: sea_orm::ActiveValue::Set(dto.network_policy_json()),
        timeout_ms: sea_orm::ActiveValue::Set(dto.timeout_ms),
        max_response_bytes: sea_orm::ActiveValue::Set(dto.max_response_bytes),
        enabled: sea_orm::ActiveValue::Set(
            existing.as_ref().map(|row| row.enabled).unwrap_or(true),
        ),
        remark: sea_orm::ActiveValue::Set(dto.remark),
        creater_id: sea_orm::ActiveValue::Set(
            existing
                .as_ref()
                .map(|row| row.creater_id)
                .unwrap_or(user_id as i64),
        ),
        create_ms: sea_orm::ActiveValue::Set(
            existing.as_ref().map(|row| row.create_ms).unwrap_or(now),
        ),
        updater_id: sea_orm::ActiveValue::Set(user_id as i64),
        update_ms: sea_orm::ActiveValue::Set(now),
    };
    if existing.is_some() {
        active.update(db.as_ref()).await.map_err(http_db)?;
    } else {
        active.insert(db.as_ref()).await.map_err(http_db)?;
    }
    Ok(Json(Ro::success("端点已保存".into()).extra(Some(json!({
        "id": id.to_string(), "secret_ref_saved": dto.secret_ref.as_ref().is_some_and(|v| !v.trim().is_empty()),
    })))))
}

#[utoipa::path(post, path = "/smw/endpoint/{id}/enabled", params(("id" = String, Path)), request_body = EndpointEnabledDto, responses((status = OK, body = Ro<Value>)))]
pub async fn set_endpoint_enabled(
    headers: HeaderMap,
    Path(id): Path<U64>,
    Json(dto): Json<EndpointEnabledDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    if dto.reason.trim().is_empty() {
        return Err(validation("启用/停用端点必须填写原因"));
    }
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let user_id = actor.user_id;
    let db = db()?;
    let endpoint = smw_endpoint::Entity::find_by_id(id.value() as i64)
        .filter(smw_endpoint::Column::AppCode.eq(&dto.app_code))
        .one(db.as_ref())
        .await
        .map_err(http_db)?
        .ok_or_else(|| validation("端点不存在或 app_code 不匹配"))?;
    smw_endpoint::Entity::update_many()
        .col_expr(smw_endpoint::Column::Enabled, Expr::value(dto.enabled))
        .col_expr(smw_endpoint::Column::UpdaterId, Expr::value(user_id as i64))
        .col_expr(
            smw_endpoint::Column::UpdateMs,
            Expr::value(SystemClock.now_ms()),
        )
        .filter(smw_endpoint::Column::Id.eq(endpoint.id))
        .exec(db.as_ref())
        .await
        .map_err(http_db)?;
    Ok(Json(Ro::success("端点状态已更新".into()).extra(Some(
        json!({
            "id": id.to_string(), "enabled": dto.enabled,
        }),
    ))))
}

fn validate(dto: &SaveEndpointDto) -> Result<(), CtrlError> {
    if dto.app_code.trim().is_empty()
        || dto.endpoint_code.trim().is_empty()
        || dto.name.trim().is_empty()
    {
        return Err(validation("app_code、endpoint_code、name 不能为空"));
    }
    let url = reqwest::Url::parse(dto.base_url.trim())
        .map_err(|_| validation("base_url 必须是绝对 URL"))?;
    if !matches!(url.scheme(), "http" | "https") || url.username() != "" || url.password().is_some()
    {
        return Err(validation("base_url 仅允许不带用户信息的 http/https URL"));
    }
    if !(1..=120_000).contains(&dto.timeout_ms)
        || !(1024..=16 * 1024 * 1024).contains(&dto.max_response_bytes)
    {
        return Err(validation("timeout_ms 或 max_response_bytes 超出允许范围"));
    }
    if !matches!(dto.auth_type, 0 | 1) {
        return Err(validation("auth_type 仅支持 0（无认证）或 1（密钥引用）"));
    }
    if dto.auth_type == 1 && dto.secret_ref.as_deref().unwrap_or("").trim().is_empty() {
        return Err(validation(
            "auth_type=1 时必须提供 secret_ref；不得提交明文密钥",
        ));
    }
    if dto.header_allowlist.iter().any(|header| {
        header.trim().is_empty()
            || header.to_ascii_lowercase().contains("authorization")
            || header.to_ascii_lowercase().contains("cookie")
    }) {
        return Err(validation(
            "header_allowlist 不得包含 Authorization/Cookie 或空名称",
        ));
    }
    if !dto.network_policy_json().is_object() {
        return Err(validation("network_policy 必须是 JSON 对象"));
    }
    Ok(())
}

fn redact_url(value: &str) -> String {
    // 保存时已禁止 userinfo；这里仍对查询参数中的疑似密钥做输出脱敏。
    let Ok(mut url) = reqwest::Url::parse(value) else {
        return "******".into();
    };
    let pairs = url
        .query_pairs()
        .into_owned()
        .map(|(key, value)| {
            let sensitive = [
                "token",
                "secret",
                "key",
                "password",
                "signature",
                "credential",
            ]
            .iter()
            .any(|part| key.to_ascii_lowercase().contains(part));
            (key, if sensitive { "******".into() } else { value })
        })
        .collect::<Vec<_>>();
    url.query_pairs_mut().clear().extend_pairs(pairs);
    url.to_string()
}

fn db() -> Result<std::sync::Arc<sea_orm::DatabaseConnection>, CtrlError> {
    robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))
}

fn http_db(error: sea_orm::DbErr) -> CtrlError {
    http_error(smw_runtime::error::WorkflowError::Database(
        error.to_string(),
    ))
}

fn validation(message: &str) -> CtrlError {
    let mut error = validator::ValidationError::new("endpoint_invalid");
    error.message = Some(message.to_owned().into());
    CtrlError::Validation(error)
}
