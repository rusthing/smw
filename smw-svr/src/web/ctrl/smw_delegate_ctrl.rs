//! 长期委托规则自助管理。
//!
//! 委托只托管“待办是否可见、是否可办”，不修改任务主体，也不产生任务。
//! 因此这里既没有管理员代设入口，也没有批量生效接口：被代理人本人发起，
//! 代理人可主动退回，其余人只能看到与自己相关的规则。

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Path, Query};
use axum::http::HeaderMap;
use robotech::api::{Ro, U64};
use robotech::web::CtrlError;
use sea_orm::sea_query::Expr;
use sea_orm::{
    ColumnTrait, Condition, EntityTrait, PaginatorTrait, QueryFilter, QueryOrder, QuerySelect,
};
use serde_json::{Value, json};
use smw_api::dto::{DelegateRulePageQuery, ListSearchParams, RevokeDelegateRuleDto, SaveDelegateRuleDto};
use smw_api::mo::smw_delegate_rule;
use smw_runtime::clock::{Clock, IdGenerator, IdWorkerGenerator, SystemClock};

use crate::error::http_error;
use crate::web::ctrl::list_search::list_search;

const MAX_LIMIT: u64 = 200;
const MAX_RANGE_MS: i64 = 366 * 24 * 60 * 60 * 1000;

#[utoipa::path(get, path = "/smw/delegate/page", params(DelegateRulePageQuery), responses((status = OK, body = Ro<Value>)))]
pub async fn delegate_page(
    headers: HeaderMap,
    Query(query): Query<DelegateRulePageQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor_id = user_id(&headers)? as i64;
    let limit = query.limit.clamp(1, MAX_LIMIT);
    let as_delegator = query.as_delegator || !query.as_delegatee;
    let as_delegatee = query.as_delegatee || !query.as_delegator;
    let mut mine = Condition::any();
    if as_delegator {
        mine = mine.add(smw_delegate_rule::Column::DelegatorId.eq(actor_id));
    }
    if as_delegatee {
        mine = mine.add(smw_delegate_rule::Column::DelegateeId.eq(actor_id));
    }
    let mut select = smw_delegate_rule::Entity::find().filter(mine);
    if query.enabled_only {
        select = select.filter(smw_delegate_rule::Column::Enabled.eq(true));
    }
    if let Some(app_code) = query
        .app_code
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        select = select.filter(smw_delegate_rule::Column::AppCode.eq(app_code));
    }
    let db = db()?;
    let total = select.clone().count(db.as_ref()).await.map_err(http_db)?;
    let rows = select
        .order_by_desc(smw_delegate_rule::Column::Enabled)
        .order_by_asc(smw_delegate_rule::Column::StartMs)
        .limit(limit)
        .offset(query.offset)
        .all(db.as_ref())
        .await
        .map_err(http_db)?;
    let now = SystemClock.now_ms();
    let items = rows
        .into_iter()
        .map(|row| {
            json!({
                "id": row.id.to_string(),
                "delegator_id": row.delegator_id.to_string(),
                "delegatee_id": row.delegatee_id.to_string(),
                "app_code": row.app_code,
                "process_key": row.process_key,
                "start_ms": row.start_ms,
                "end_ms": row.end_ms,
                "enabled": row.enabled,
                // 前端直接据此显示“生效中/未开始/已失效”，不必自己算时刻。
                "active": row.enabled && now >= row.start_ms && now < row.end_ms,
                "reason": row.reason,
                "update_ms": row.update_ms,
                "mine": if row.delegator_id == actor_id { "delegator" } else { "delegatee" },
            })
        })
        .collect::<Vec<_>>();
    Ok(Json(Ro::success("委托规则".into()).extra(Some(json!({
        "items": items, "total": total, "limit": limit, "offset": query.offset, "now_ms": now,
    })))))
}

#[utoipa::path(
    get,
    path = "/smw/delegate/search/page",
    params(ListSearchParams),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn search_delegates(
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor_id = user_id(&headers)? as i64;
    let search = list_search::<smw_delegate_rule::Column>(
        &query,
        &[
            smw_delegate_rule::Column::ProcessKey,
            smw_delegate_rule::Column::Reason,
        ],
    );
    let (page, size) = search.page_size();
    let as_delegatee = query.get("as_delegatee").map(|v| v == "true").unwrap_or(false);
    let as_delegator = !as_delegatee;
    let mut mine = Condition::any();
    if as_delegator {
        mine = mine.add(smw_delegate_rule::Column::DelegatorId.eq(actor_id));
    }
    if as_delegatee {
        mine = mine.add(smw_delegate_rule::Column::DelegateeId.eq(actor_id));
    }
    let mut select = smw_delegate_rule::Entity::find().filter(mine);
    if query.get("enabled_only").map(|v| v == "true").unwrap_or(false) {
        select = select.filter(smw_delegate_rule::Column::Enabled.eq(true));
    }
    let db = db()?;
    let total = select
        .clone()
        .filter(search.condition.clone())
        .count(db.as_ref())
        .await
        .map_err(http_db)?;
    let rows = select
        .filter(search.condition.clone())
        .order_by_desc(smw_delegate_rule::Column::Enabled)
        .order_by_asc(smw_delegate_rule::Column::StartMs)
        .limit(size)
        .offset((page - 1) * size)
        .all(db.as_ref())
        .await
        .map_err(http_db)?;
    let now = SystemClock.now_ms();
    let items = rows
        .into_iter()
        .map(|row| {
            json!({
                "id": row.id.to_string(),
                "delegator_id": row.delegator_id.to_string(),
                "delegatee_id": row.delegatee_id.to_string(),
                "app_code": row.app_code,
                "process_key": row.process_key,
                "start_ms": row.start_ms,
                "end_ms": row.end_ms,
                "enabled": row.enabled,
                "active": row.enabled && now >= row.start_ms && now < row.end_ms,
                "reason": row.reason,
                "update_ms": row.update_ms,
                "mine": if row.delegator_id == actor_id { "delegator" } else { "delegatee" },
            })
        })
        .collect::<Vec<_>>();
    Ok(Json(Ro::success("委托规则".into()).extra(Some(json!({
        "items": items, "total": total, "limit": size, "offset": (page - 1) * size, "now_ms": now,
    })))))
}

#[utoipa::path(post, path = "/smw/delegate/save", request_body = SaveDelegateRuleDto, responses((status = OK, body = Ro<Value>)))]
pub async fn save_delegate_rule(
    headers: HeaderMap,
    Json(dto): Json<SaveDelegateRuleDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor_id = user_id(&headers)? as i64;
    let delegator_id = dto.delegator_id.value() as i64;
    let delegatee_id = dto.delegatee_id.value() as i64;
    // 只能把自己的待办委托出去；代他人发起等于替别人做授权决定。
    if delegator_id != actor_id {
        return Err(http_error(smw_runtime::error::WorkflowError::Forbidden));
    }
    if delegator_id == delegatee_id {
        return Err(validation("不能委托给自己"));
    }
    if dto.end_ms <= dto.start_ms {
        return Err(validation("结束时间必须晚于开始时间"));
    }
    if dto.end_ms - dto.start_ms > MAX_RANGE_MS {
        return Err(validation("单条委托区间不能超过 366 天，请分段设置"));
    }
    validate_reason(&dto.reason)?;
    let app_code = normalize_scope(dto.app_code.as_deref());
    let process_key = normalize_scope(dto.process_key.as_deref());
    if let Some(value) = &app_code {
        validate_code(value, 64, "app_code")?;
    }
    if let Some(value) = &process_key {
        validate_code(value, 128, "process_key")?;
    }
    let db = db()?;
    let now = SystemClock.now_ms();
    let existing = find_scoped(
        db.as_ref(),
        delegator_id,
        delegatee_id,
        app_code.as_deref(),
        process_key.as_deref(),
    )
    .await?;
    match existing {
        Some(rule) => {
            smw_delegate_rule::Entity::update_many()
                .col_expr(
                    smw_delegate_rule::Column::StartMs,
                    Expr::value(dto.start_ms),
                )
                .col_expr(smw_delegate_rule::Column::EndMs, Expr::value(dto.end_ms))
                .col_expr(smw_delegate_rule::Column::Enabled, Expr::value(true))
                .col_expr(
                    smw_delegate_rule::Column::Reason,
                    Expr::value(dto.reason.trim()),
                )
                .col_expr(smw_delegate_rule::Column::UpdaterId, Expr::value(actor_id))
                .col_expr(smw_delegate_rule::Column::UpdateMs, Expr::value(now))
                .filter(smw_delegate_rule::Column::Id.eq(rule.id))
                .exec(db.as_ref())
                .await
                .map_err(http_db)?;
            Ok(Json(Ro::success("委托规则已更新".into()).extra(Some(
                json!({"id": rule.id.to_string(), "enabled": true}),
            ))))
        }
        None => {
            let id = IdWorkerGenerator.next_id().map_err(http_error)? as i64;
            let model = smw_delegate_rule::ActiveModel {
                id: sea_orm::ActiveValue::Set(id),
                delegator_id: sea_orm::ActiveValue::Set(delegator_id),
                delegatee_id: sea_orm::ActiveValue::Set(delegatee_id),
                app_code: sea_orm::ActiveValue::Set(app_code),
                process_key: sea_orm::ActiveValue::Set(process_key),
                start_ms: sea_orm::ActiveValue::Set(dto.start_ms),
                end_ms: sea_orm::ActiveValue::Set(dto.end_ms),
                enabled: sea_orm::ActiveValue::Set(true),
                reason: sea_orm::ActiveValue::Set(dto.reason.trim().to_owned()),
                creater_id: sea_orm::ActiveValue::Set(actor_id),
                create_ms: sea_orm::ActiveValue::Set(now),
                updater_id: sea_orm::ActiveValue::Set(actor_id),
                update_ms: sea_orm::ActiveValue::Set(now),
            };
            smw_delegate_rule::Entity::insert(model)
                .exec(db.as_ref())
                .await
                .map_err(http_db)?;
            Ok(Json(Ro::success("委托规则已保存".into()).extra(Some(
                json!({"id": id.to_string(), "enabled": true}),
            ))))
        }
    }
}

#[utoipa::path(post, path = "/smw/delegate/{id}/revoke", params(("id" = String, Path)), request_body = RevokeDelegateRuleDto, responses((status = OK, body = Ro<Value>)))]
pub async fn revoke_delegate_rule(
    headers: HeaderMap,
    Path(id): Path<U64>,
    Json(dto): Json<RevokeDelegateRuleDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor_id = user_id(&headers)? as i64;
    validate_reason(&dto.reason)?;
    let db = db()?;
    let rule = smw_delegate_rule::Entity::find_by_id(id.value() as i64)
        .one(db.as_ref())
        .await
        .map_err(http_db)?
        .ok_or_else(|| validation("委托规则不存在"))?;
    // 双方都可停用：被代理人收回，代理人主动退回。
    if rule.delegator_id != actor_id && rule.delegatee_id != actor_id {
        return Err(http_error(smw_runtime::error::WorkflowError::Forbidden));
    }
    let now = SystemClock.now_ms();
    smw_delegate_rule::Entity::update_many()
        .col_expr(smw_delegate_rule::Column::Enabled, Expr::value(false))
        .col_expr(
            smw_delegate_rule::Column::Reason,
            Expr::value(dto.reason.trim()),
        )
        .col_expr(smw_delegate_rule::Column::UpdaterId, Expr::value(actor_id))
        .col_expr(smw_delegate_rule::Column::UpdateMs, Expr::value(now))
        .filter(smw_delegate_rule::Column::Id.eq(id.value() as i64))
        .exec(db.as_ref())
        .await
        .map_err(http_db)?;
    Ok(Json(Ro::success("委托规则已停用".into()).extra(Some(
        json!({"id": id.to_string(), "enabled": false}),
    ))))
}

async fn find_scoped(
    db: &sea_orm::DatabaseConnection,
    delegator_id: i64,
    delegatee_id: i64,
    app_code: Option<&str>,
    process_key: Option<&str>,
) -> Result<Option<smw_delegate_rule::Model>, CtrlError> {
    let mut select = smw_delegate_rule::Entity::find()
        .filter(smw_delegate_rule::Column::DelegatorId.eq(delegator_id))
        .filter(smw_delegate_rule::Column::DelegateeId.eq(delegatee_id));
    select = match app_code {
        Some(value) => select.filter(smw_delegate_rule::Column::AppCode.eq(value)),
        None => select.filter(smw_delegate_rule::Column::AppCode.is_null()),
    };
    select = match process_key {
        Some(value) => select.filter(smw_delegate_rule::Column::ProcessKey.eq(value)),
        None => select.filter(smw_delegate_rule::Column::ProcessKey.is_null()),
    };
    select.one(db).await.map_err(http_db)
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

fn validation(detail: &str) -> CtrlError {
    let mut error = validator::ValidationError::new("invalid_request");
    error.message = Some(detail.to_string().into());
    CtrlError::Validation(error)
}

/// 空串按“不限”处理：前端清空输入框不应等价于限定到空应用域。
fn normalize_scope(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

fn validate_reason(reason: &str) -> Result<(), CtrlError> {
    let reason = reason.trim();
    if reason.is_empty() || reason.chars().count() > 500 {
        return Err(validation("委托原因必填且不能超过 500 字符"));
    }
    Ok(())
}

fn validate_code(value: &str, max: usize, field: &str) -> Result<(), CtrlError> {
    if value.is_empty() || value.len() > max {
        return Err(validation(&format!("{field} 长度必须在 1..={max}")));
    }
    Ok(())
}
