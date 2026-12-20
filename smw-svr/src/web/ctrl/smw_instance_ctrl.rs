use axum::Json;
use axum::extract::Path;
use axum::http::HeaderMap;
use robotech::api::{Ro, U64};
use robotech::web::CtrlError;
use sea_orm::{DatabaseConnection, TransactionTrait};
use serde_json::Value;
use smw_api::dto::{SendEventDto, StartInstanceDto, WithdrawCommandDto};
use smw_api::vo::CommandResultVo;
use smw_runtime::clock::{IdWorkerGenerator, SystemClock};
use smw_runtime::runtime::{SendEventCommand, StartCommand, WorkflowRuntime};
use smw_runtime::withdraw::{WithdrawCommand, execute_withdraw};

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

/// 发起人撤回：本人把还在流程里的单据整单作废。
///
/// 权限点落在办理组，**本人校验在运行时**（`execute_withdraw` 核 `creater_id`），
/// 所以这条路由对全体登录用户开放也不会有人能撤别人的单子。管理员要撤别人的单子
/// 走 `/smw/instance/{id}/cancel`，两条路径的审计来源不同，事后可区分。
#[utoipa::path(
    post,
    path = "/smw/instance/{id}/withdraw",
    params(("id" = String, Path, description = "实例 ID")),
    request_body = WithdrawCommandDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn withdraw_instance(
    headers: HeaderMap,
    Path(id): Path<U64>,
    Json(dto): Json<WithdrawCommandDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let runtime = WorkflowRuntime::new(SystemClock, IdWorkerGenerator);
    let request = WithdrawCommand {
        command_id: dto.command_id.clone(),
        reason: dto.reason.unwrap_or_default(),
    };
    let tx = db
        .begin()
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let result = execute_withdraw(
        &runtime,
        &tx,
        &dto.app_code,
        id.value() as i64,
        request,
        &actor,
    )
    .await;
    let result = match result {
        Ok(result) => {
            tx.commit()
                .await
                .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
            result
        }
        Err(error) => {
            let _ = tx.rollback().await;
            return Err(http_error(error));
        }
    };
    // 投递在事务提交之后：撤回已经落库，投递失败只记录，不回滚、不报错。
    let notice_result = match result.notice.as_ref() {
        Some(notice) => Some(crate::notify::dispatch_withdraw(notice).await),
        None => None,
    };
    let mut value = result.outcome.result;
    if let Some(object) = value.as_object_mut() {
        object.insert(
            "replayed".into(),
            serde_json::Value::Bool(result.outcome.replayed),
        );
        if let Some(notice) = notice_result {
            object.insert(
                "notification".into(),
                serde_json::json!({
                    "dispatched": notice.dispatched,
                    "reason": notice.reason,
                    "subject": notice.subject,
                }),
            );
        }
    }
    Ok(Json(Ro::success("流程已撤回".into()).extra(Some(value))))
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
