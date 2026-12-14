use axum::Json;
use axum::extract::Path;
use axum::http::HeaderMap;
use robotech::api::{Ro, U64};
use robotech::web::CtrlError;
use sea_orm::TransactionTrait;
use serde_json::Value;
use smw_api::dto::AdminCommandDto;
use smw_runtime::admin::{InstanceAdminAction, InstanceAdminCommand, execute_instance_admin};
use smw_runtime::clock::{IdWorkerGenerator, SystemClock};
use smw_runtime::runtime::WorkflowRuntime;

use crate::error::http_error;

#[utoipa::path(
    post,
    path = "/smw/instance/{id}/suspend",
    params(("id" = String, Path, description = "实例 ID")),
    request_body = AdminCommandDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn suspend_instance(
    headers: HeaderMap,
    Path(id): Path<U64>,
    Json(dto): Json<AdminCommandDto>,
) -> Result<Json<Ro<serde_json::Value>>, CtrlError> {
    operate(headers, id, dto, InstanceAdminAction::Suspend).await
}
#[utoipa::path(
    post,
    path = "/smw/instance/{id}/resume",
    params(("id" = String, Path, description = "实例 ID")),
    request_body = AdminCommandDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn resume_instance(
    headers: HeaderMap,
    Path(id): Path<U64>,
    Json(dto): Json<AdminCommandDto>,
) -> Result<Json<Ro<serde_json::Value>>, CtrlError> {
    operate(headers, id, dto, InstanceAdminAction::Resume).await
}
#[utoipa::path(
    post,
    path = "/smw/instance/{id}/cancel",
    params(("id" = String, Path, description = "实例 ID")),
    request_body = AdminCommandDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn cancel_instance(
    headers: HeaderMap,
    Path(id): Path<U64>,
    Json(dto): Json<AdminCommandDto>,
) -> Result<Json<Ro<serde_json::Value>>, CtrlError> {
    operate(headers, id, dto, InstanceAdminAction::Cancel).await
}
#[utoipa::path(
    post,
    path = "/smw/instance/{id}/terminate",
    params(("id" = String, Path, description = "实例 ID")),
    request_body = AdminCommandDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn terminate_instance(
    headers: HeaderMap,
    Path(id): Path<U64>,
    Json(dto): Json<AdminCommandDto>,
) -> Result<Json<Ro<serde_json::Value>>, CtrlError> {
    operate(headers, id, dto, InstanceAdminAction::Terminate).await
}
#[utoipa::path(
    post,
    path = "/smw/instance/{id}/unstick",
    params(("id" = String, Path, description = "实例 ID")),
    request_body = AdminCommandDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn unstick_instance(
    headers: HeaderMap,
    Path(id): Path<U64>,
    Json(dto): Json<AdminCommandDto>,
) -> Result<Json<Ro<serde_json::Value>>, CtrlError> {
    operate(headers, id, dto, InstanceAdminAction::Unstick).await
}

async fn operate(
    headers: HeaderMap,
    instance_id: U64,
    dto: AdminCommandDto,
    action: InstanceAdminAction,
) -> Result<Json<Ro<serde_json::Value>>, CtrlError> {
    // 功能授权由网关按 POST URN 对应的「实例管控」权限点判决；服务只接受
    // 网关注入的身份头，因此 smw 端口不得绕过网关直接暴露给客户端。
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let reason = dto.reason.unwrap_or_default();
    if reason.trim().is_empty() {
        let mut validation = validator::ValidationError::new("reason_required");
        validation.message = Some("管控操作必须填写原因".into());
        return Err(CtrlError::Validation(validation));
    }
    // app_code 从实例读取后由运行时再次校验；DTO 不提供可伪造的数据范围。
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let preliminary = smw_api::mo::smw_instance::Entity::find_by_id(instance_id.value() as i64)
        .one(db.as_ref())
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?
        .ok_or_else(|| {
            http_error(smw_runtime::error::WorkflowError::InstanceNotFound(
                instance_id.to_string(),
            ))
        })?;
    let app_code = preliminary.app_code;
    let runtime = WorkflowRuntime::new(SystemClock, IdWorkerGenerator);
    let tx = db
        .begin()
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let command = InstanceAdminCommand {
        command_id: dto.command_id,
        reason,
        expected_revision: dto.expected_revision,
    };
    let result = execute_instance_admin(
        &runtime,
        &tx,
        &app_code,
        instance_id.value() as i64,
        action,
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
                Ro::success("实例管控命令完成".into()).extra(Some(outcome.result)),
            ))
        }
        Err(error) => {
            let _ = tx.rollback().await;
            Err(http_error(error))
        }
    }
}

use sea_orm::EntityTrait;
