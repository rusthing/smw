use axum::Json;
use axum::extract::Path;
use axum::http::HeaderMap;
use robotech::api::{Ro, U64};
use robotech::web::CtrlError;
use sea_orm::TransactionTrait;
use serde_json::Value;
use smw_api::dto::RetrySubprocessResultDto;
use smw_runtime::clock::{IdWorkerGenerator, SystemClock};
use smw_runtime::runtime::WorkflowRuntime;
use smw_runtime::subprocess::{RetrySubprocessResultCommand, retry_subprocess_result};

use crate::error::http_error;

#[utoipa::path(
    post,
    path = "/smw/subprocess/link/{id}/retry-result",
    params(("id" = String, Path, description = "子流程 link ID")),
    request_body = RetrySubprocessResultDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn retry_link_result(
    headers: HeaderMap,
    Path(link_id): Path<U64>,
    Json(dto): Json<RetrySubprocessResultDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    if dto.reason.trim().is_empty() {
        let mut validation = validator::ValidationError::new("reason_required");
        validation.message = Some("重投子流程结果必须填写原因".into());
        return Err(CtrlError::Validation(validation));
    }
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let runtime = WorkflowRuntime::new(SystemClock, IdWorkerGenerator);
    let tx = db
        .begin()
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let command = RetrySubprocessResultCommand {
        link_id: link_id.value() as i64,
        command_id: dto.command_id,
        reason: dto.reason,
        expected_revision: dto.expected_revision,
    };
    let result = retry_subprocess_result(
        &runtime,
        &tx,
        &dto.app_code,
        link_id.value() as i64,
        command,
        &actor,
    )
    .await;
    match result {
        Ok(outcome) => {
            tx.commit()
                .await
                .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
            Ok(Json(
                Ro::success("子流程结果重投完成".into()).extra(Some(outcome.result)),
            ))
        }
        Err(error) => {
            if error.is_step_limit() {
                // runtime 已在事务内提交前写入 stuck、失败结果命令、失败运维
                // 命令和审计；与普通 event HTTP 边界一致，必须提交诊断。
                tx.commit()
                    .await
                    .map_err(|commit_error| CtrlError::Runtime(anyhow::anyhow!(commit_error)))?;
            } else {
                let _ = tx.rollback().await;
            }
            Err(http_error(error))
        }
    }
}
