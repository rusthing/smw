use axum::Json;
use axum::extract::Query;
use axum::http::HeaderMap;
use robotech::api::Ro;
use robotech::web::CtrlError;
use serde_json::Value;
use smw_api::dto::AuditPageQuery;
use smw_runtime::audit_query::{self, AuditFilter};

use crate::error::http_error;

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
