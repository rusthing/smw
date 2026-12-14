use axum::Json;
use axum::extract::Query;
use axum::http::HeaderMap;
use robotech::api::Ro;
use robotech::web::CtrlError;
use serde_json::Value;
use smw_api::dto::InspectionQuery;
use smw_runtime::clock::{Clock, SystemClock};
use smw_runtime::query;

use crate::error::http_error;
use crate::worker::worker_config;

#[utoipa::path(
    get,
    path = "/smw/inspection/page",
    params(InspectionQuery),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn inspection_page(
    headers: HeaderMap,
    Query(query_params): Query<InspectionQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let _actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    if query_params.app_code.trim().is_empty() || query_params.app_code.len() > 64 {
        let mut validation = validator::ValidationError::new("invalid_app_code");
        validation.message = Some("app_code 长度必须在 1..=64".into());
        return Err(CtrlError::Validation(validation));
    }
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let now = SystemClock.now_ms();
    let heartbeat_timeout = query_params
        .heartbeat_timeout_ms
        .unwrap_or(5 * 60_000)
        .max(1_000);
    let config = worker_config();
    let result = query::inspection_page(
        db.as_ref(),
        &query_params.app_code,
        now,
        now.saturating_sub(heartbeat_timeout),
        now.saturating_sub(config.stuck_instance_ms.max(1_000)),
        query_params.limit,
    )
    .await
    .map_err(http_error)?;
    Ok(Json(Ro::success("巡检结果".into()).extra(Some(result))))
}
