use axum::Json;
use axum::extract::Query;
use axum::http::HeaderMap;
use robotech::api::Ro;
use robotech::web::CtrlError;
use serde_json::Value;
use smw_api::dto::RetentionReportQuery;
use smw_runtime::retention;

use crate::error::http_error;

#[utoipa::path(
    get,
    path = "/smw/audit/retention-report",
    params(RetentionReportQuery),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn retention_report(
    headers: HeaderMap,
    Query(query_params): Query<RetentionReportQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let _actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let app_code = query_params.app_code.trim();
    if app_code.is_empty() || app_code == "*" || app_code.len() > 64 {
        let mut validation = validator::ValidationError::new("invalid_app_code");
        validation.message = Some("app_code 必须为 1..=64 个字符，且不能为 *".into());
        return Err(CtrlError::Validation(validation));
    }
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let result = retention::retention_report(
        db.as_ref(),
        app_code,
        query_params.before_ms,
        query_params.before_id.map(|id| id.value() as i64),
        query_params.limit,
    )
    .await
    .map_err(http_error)?;
    Ok(Json(
        Ro::success("保留清理审计查询成功".into()).extra(Some(
            serde_json::to_value(result)
                .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?,
        )),
    ))
}
