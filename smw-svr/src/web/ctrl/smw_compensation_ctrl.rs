use axum::Json;
use axum::extract::{Path, Query};
use axum::http::HeaderMap;
use robotech::api::{Ro, U64};
use robotech::web::CtrlError;
use sea_orm::TransactionTrait;
use serde_json::{Value, json};
use smw_api::dto::{CompensationCreateDto, CompensationOperationDto, CompensationQuery};
use smw_runtime::clock::{Clock, IdGenerator, IdWorkerGenerator, SystemClock};
use smw_runtime::compensation::{
    CompensationAdminAction, CompensationCreateAudit, admin_compensation, compensation_page,
    create_for_instance_manual,
};
use smw_runtime::subprocess::links_for_parent;

use crate::error::http_error;

#[utoipa::path(
    get,
    path = "/smw/instance/{id}/compensations",
    params(
        CompensationQuery,
        ("id" = String, Path, description = "实例 ID")
    ),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn list_compensations(
    Path(instance_id): Path<U64>,
    Query(query): Query<CompensationQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let instance = smw_api::mo::smw_instance::Entity::find_by_id(instance_id.value() as i64)
        .one(db.as_ref())
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?
        .ok_or_else(|| {
            http_error(smw_runtime::error::WorkflowError::InstanceNotFound(
                instance_id.to_string(),
            ))
        })?;
    if instance.app_code != query.app_code {
        return Err(http_error(
            smw_runtime::error::WorkflowError::AppDomainForbidden(query.app_code),
        ));
    }
    let result = compensation_page(db.as_ref(), instance.id)
        .await
        .map_err(http_error)?;
    Ok(Json(Ro::success("补偿作业".into()).extra(Some(result))))
}

#[utoipa::path(
    get,
    path = "/smw/instance/{id}/links",
    params(
        CompensationQuery,
        ("id" = String, Path, description = "父实例 ID")
    ),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn list_instance_links(
    Path(instance_id): Path<U64>,
    Query(query): Query<CompensationQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let instance = smw_api::mo::smw_instance::Entity::find_by_id(instance_id.value() as i64)
        .one(db.as_ref())
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?
        .ok_or_else(|| {
            http_error(smw_runtime::error::WorkflowError::InstanceNotFound(
                instance_id.to_string(),
            ))
        })?;
    if instance.app_code != query.app_code {
        return Err(http_error(
            smw_runtime::error::WorkflowError::AppDomainForbidden(query.app_code),
        ));
    }
    let items = links_for_parent(db.as_ref(), instance.id)
        .await
        .map_err(http_error)?;
    Ok(Json(
        Ro::success("父子流程关联".into()).extra(Some(json!({"items": items}))),
    ))
}

#[utoipa::path(
    post,
    path = "/smw/compensation/{job_id}/pause",
    params(("job_id" = String, Path, description = "补偿作业 ID")),
    request_body = CompensationOperationDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn pause_compensation(
    headers: HeaderMap,
    Path(job_id): Path<U64>,
    Json(dto): Json<CompensationOperationDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    operate_compensation(headers, job_id, dto, CompensationAdminAction::Pause).await
}

#[utoipa::path(
    post,
    path = "/smw/compensation/{job_id}/confirm",
    params(("job_id" = String, Path, description = "补偿作业 ID")),
    request_body = CompensationOperationDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn confirm_compensation(
    headers: HeaderMap,
    Path(job_id): Path<U64>,
    Json(dto): Json<CompensationOperationDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    operate_compensation(headers, job_id, dto, CompensationAdminAction::Confirm).await
}

#[utoipa::path(
    post,
    path = "/smw/compensation/{job_id}/skip",
    params(("job_id" = String, Path, description = "补偿作业 ID")),
    request_body = CompensationOperationDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn skip_compensation(
    headers: HeaderMap,
    Path(job_id): Path<U64>,
    Json(dto): Json<CompensationOperationDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    operate_compensation(headers, job_id, dto, CompensationAdminAction::Skip).await
}

async fn operate_compensation(
    headers: HeaderMap,
    job_id: U64,
    dto: CompensationOperationDto,
    action: CompensationAdminAction,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let user_id = actor.user_id;
    let reason = dto.reason.unwrap_or_default();
    if reason.trim().is_empty() {
        let mut validation = validator::ValidationError::new("reason_required");
        validation.message = Some("补偿暂停、确认和跳过必须填写原因".into());
        return Err(CtrlError::Validation(validation));
    }
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let ids = IdWorkerGenerator;
    let audit_id = ids.next_id().map_err(http_error)? as i64;
    let now = SystemClock.now_ms();
    let tx = db
        .begin()
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let result = admin_compensation(
        &tx,
        &dto.app_code,
        job_id.value() as i64,
        action,
        &reason,
        user_id as i64,
        audit_id,
        now,
    )
    .await;
    match result {
        Ok(value) => {
            tx.commit()
                .await
                .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
            Ok(Json(
                Ro::success("补偿操作已完成".into()).extra(Some(value)),
            ))
        }
        Err(error) => {
            let _ = tx.rollback().await;
            Err(http_error(error))
        }
    }
}

#[utoipa::path(
    post,
    path = "/smw/instance/{id}/compensate",
    params(("id" = String, Path, description = "实例 ID")),
    request_body = CompensationCreateDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn create_compensations(
    headers: HeaderMap,
    Path(instance_id): Path<U64>,
    Json(dto): Json<CompensationCreateDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    // 网关按「补偿管理 / modify」独立权限点授权，原因与真实操作人写入同事务审计。
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let reason = smw_runtime::compensation::normalize_compensation_reason(
        dto.reason.as_deref().unwrap_or(""),
    );
    if reason.is_empty() {
        let mut validation = validator::ValidationError::new("reason_required");
        validation.message = Some("生成补偿必须填写原因".into());
        return Err(CtrlError::Validation(validation));
    }
    if reason.chars().count() > smw_runtime::compensation::COMPENSATION_CREATE_REASON_MAX {
        let mut validation = validator::ValidationError::new("reason_too_long");
        validation.message = Some(
            format!(
                "生成补偿原因不能超过 {} 字",
                smw_runtime::compensation::COMPENSATION_CREATE_REASON_MAX
            )
            .into(),
        );
        return Err(CtrlError::Validation(validation));
    }
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let runtime = smw_runtime::runtime::WorkflowRuntime::new(SystemClock, IdWorkerGenerator);
    let now = runtime.now_ms_for_worker();
    let tx = db
        .begin()
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let ids = IdWorkerGenerator;
    let audit_id = ids.next_id().map_err(http_error)? as i64;
    let actor_subject = actor.subjects.iter().next().cloned().unwrap_or_else(|| {
        if actor.user_id == 0 {
            "user:0".into()
        } else {
            format!("user:{}", actor.user_id)
        }
    });
    let result = create_for_instance_manual(
        &tx,
        &dto.app_code,
        instance_id.value() as i64,
        CompensationCreateAudit {
            audit_id,
            actor_id: actor.user_id as i64,
            actor_subject: &actor_subject,
            reason: dto.reason.as_deref().unwrap_or_default(),
        },
        || {
            use smw_runtime::clock::IdGenerator;
            ids.next_id().map(|id| id as i64)
        },
        now,
    )
    .await;
    match result {
        Ok(created) => {
            tx.commit()
                .await
                .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
            let job_ids = created
                .job_ids
                .into_iter()
                .map(|id| id.to_string())
                .collect::<Vec<_>>();
            let existing_job_ids = created
                .existing_job_ids
                .into_iter()
                .map(|id| id.to_string())
                .collect::<Vec<_>>();
            Ok(Json(Ro::success("补偿计划请求已完成".into()).extra(Some(
                json!({
                    "job_ids": job_ids,
                    "created_count": job_ids.len(),
                    "existing_job_ids": existing_job_ids,
                    "existing_count": existing_job_ids.len(),
                }),
            ))))
        }
        Err(error) => {
            let _ = tx.rollback().await;
            Err(http_error(error))
        }
    }
}

use sea_orm::EntityTrait;
