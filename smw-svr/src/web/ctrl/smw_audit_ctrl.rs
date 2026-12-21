use std::collections::HashMap;

use axum::Json;
use axum::extract::Query;
use axum::http::HeaderMap;
use robotech::api::Ro;
use robotech::web::CtrlError;
use serde_json::Value;
use smw_api::dto::{AuditPageQuery, ListSearchParams};
use smw_api::mo::smw_audit_log;
use smw_runtime::audit_query::{self, AuditFilter};

use crate::error::http_error;
use crate::web::ctrl::list_search::list_search;

#[utoipa::path(
    get,
    path = "/smw/audit/page",
    params(AuditPageQuery),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn audit_page(
    headers: HeaderMap,
    Query(query): Query<AuditPageQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let _actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let result = audit_query::audit_page(
        db.as_ref(),
        &query.app_code,
        AuditFilter {
            instance_id: query.instance_id.map(|id| id.value() as i64),
            task_id: query.task_id.map(|id| id.value() as i64),
            job_id: query.job_id.map(|id| id.value() as i64),
            category: query.category,
            action: query.action.as_deref(),
            before_id: query.before_id.map(|id| id.value() as i64),
        },
        query.before_ms,
        query.limit,
    )
    .await
    .map_err(http_error)?;
    Ok(Json(Ro::success("审计查询成功".into()).extra(Some(result))))
}

#[utoipa::path(
    get,
    path = "/smw/audit/search/page",
    params(ListSearchParams),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn search_audit(
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let _actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let app_code = query.get("app_code").cloned().unwrap_or_default();
    if app_code.is_empty() {
        return Err(http_error(smw_runtime::error::WorkflowError::InvalidRequest(
            "app_code 不能为空".into(),
        )));
    }
    let search = list_search::<smw_audit_log::Column>(
        &query,
        &[
            smw_audit_log::Column::AuditAction,
            smw_audit_log::Column::ActorSubject,
            smw_audit_log::Column::Source,
            smw_audit_log::Column::Reason,
        ],
    );
    let before_ms = query.get("before_ms").and_then(|v| v.parse::<i64>().ok());
    // 老调用方仍按 `limit` 传页长；新口径用 `_size`
    let limit = query
        .get("limit")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(search.page_size().1);
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    // 审计表只追加，翻页保持游标语义，列筛选条件并入同一个游标查询
    let result = audit_query::audit_page_filtered(
        db.as_ref(),
        &app_code,
        AuditFilter {
            before_id: query.get("before_id").and_then(|v| v.parse::<i64>().ok()),
            ..Default::default()
        },
        Some(&search.condition),
        before_ms,
        limit,
    )
    .await
    .map_err(http_error)?;
    Ok(Json(Ro::success("审计查询成功".into()).extra(Some(result))))
}
