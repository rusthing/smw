use axum::Json;
use axum::extract::Path;
use axum::http::HeaderMap;
use robotech::api::{Ro, U64};
use robotech::web::CtrlError;
use sea_orm::{DatabaseConnection, TransactionTrait};
use serde_json::Value;
use smw_api::dto::{SendEventDto, StartInstanceDto};
use smw_api::vo::CommandResultVo;
use smw_runtime::clock::{IdWorkerGenerator, SystemClock};
use smw_runtime::runtime::{SendEventCommand, StartCommand, WorkflowRuntime};

use crate::error::http_error;

#[utoipa::path(
    post,
    path = "/smw/instance/start",
    request_body = StartInstanceDto,
    responses((status = OK, body = Ro<CommandResultVo>))
)]
pub async fn start_instance(
    headers: HeaderMap,
    Json(dto): Json<StartInstanceDto>,
) -> Result<Json<Ro<CommandResultVo>>, CtrlError> {
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let runtime = WorkflowRuntime::new(SystemClock, IdWorkerGenerator);
    let request = StartCommand {
        app_code: dto.app_code,
        process_key: dto.process_key,
        definition_version: dto.definition_version.map(|v| v as i32),
        command_id: dto.command_id,
        business_key: dto.business_key,
        input: if dto.input.is_null() {
            Value::Object(Default::default())
        } else {
            dto.input
        },
        variables: if dto.variables.is_null() {
            Value::Object(Default::default())
        } else {
            dto.variables
        },
        depth: dto.expected_depth.map(|depth| depth as i32),
    };
    let tx = db
        .begin()
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let outcome = runtime.start(&tx, request, &actor).await;
    let outcome = match outcome {
        Ok(outcome) => {
            tx.commit()
                .await
                .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
            outcome
        }
        Err(error) => {
            if error.is_step_limit() {
                tx.commit()
                    .await
                    .map_err(|commit_error| CtrlError::Runtime(anyhow::anyhow!(commit_error)))?;
            } else {
                let _ = tx.rollback().await;
            }
            return Err(http_error(error));
        }
    };
    Ok(Json(
        Ro::success("命令处理完成".into()).extra(Some(to_vo(outcome)?)),
    ))
}

#[utoipa::path(
    post,
    path = "/smw/instance/{id}/event",
    params(("id" = String, Path, description = "实例 ID")),
    request_body = SendEventDto,
    responses((status = OK, body = Ro<CommandResultVo>))
)]
pub async fn send_event(
    headers: HeaderMap,
    Path(instance_id): Path<U64>,
    Json(dto): Json<SendEventDto>,
) -> Result<Json<Ro<CommandResultVo>>, CtrlError> {
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let runtime = WorkflowRuntime::new(SystemClock, IdWorkerGenerator);
    let app_code = dto.app_code.clone();
    let request = SendEventCommand {
        command_id: dto.command_id,
        event: dto.event,
        event_payload: if dto.event_payload.is_null() {
            Value::Object(Default::default())
        } else {
            dto.event_payload
        },
        command_payload: Value::Object(Default::default()),
        expected_revision: dto.expected_revision,
    };
    let tx = db
        .begin()
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let outcome = runtime
        .send_event(&tx, &app_code, instance_id.value() as i64, request, &actor)
        .await;
    let outcome = match outcome {
        Ok(outcome) => {
            tx.commit()
                .await
                .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
            outcome
        }
        Err(error) => {
            if error.is_step_limit() {
                tx.commit()
                    .await
                    .map_err(|commit_error| CtrlError::Runtime(anyhow::anyhow!(commit_error)))?;
            } else {
                let _ = tx.rollback().await;
            }
            return Err(http_error(error));
        }
    };
    Ok(Json(
        Ro::success("事件处理完成".into()).extra(Some(to_vo(outcome)?)),
    ))
}

fn to_vo(outcome: smw_runtime::runtime::CommandOutcome) -> Result<CommandResultVo, CtrlError> {
    let mut value = outcome.result;
    if let Some(object) = value.as_object_mut() {
        object.insert("replayed".into(), serde_json::Value::Bool(outcome.replayed));
    }
    serde_json::from_value(value).map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))
}

#[allow(dead_code)]
type Db = DatabaseConnection;
