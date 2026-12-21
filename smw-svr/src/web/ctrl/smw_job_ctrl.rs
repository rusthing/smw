use std::collections::HashMap;

use axum::Json;
use axum::extract::{Path, Query};
use axum::http::HeaderMap;
use robotech::api::{Ro, U64};
use robotech::web::CtrlError;
use sea_orm::{ActiveModelTrait, TransactionTrait};
use serde_json::{Value, json};
use smw_api::dto::{JobDetailQuery, JobOperationDto, JobPageQuery, ListSearchParams};
use smw_api::mo::smw_job;
use smw_runtime::error::WorkflowError;
use smw_runtime::{action_worker, job_query};

use crate::error::http_error;
use crate::web::ctrl::list_search::list_search;

#[utoipa::path(
    get,
    path = "/smw/job/search/page",
    params(ListSearchParams),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn search_jobs(
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let app_code = query.get("app_code").cloned().unwrap_or_default();
    if app_code.is_empty() {
        return Err(http_error(smw_runtime::error::WorkflowError::InvalidRequest(
            "app_code 不能为空".into(),
        )));
    }
    let search = list_search::<smw_job::Column>(
        &query,
        &[
            smw_job::Column::ActionId,
            smw_job::Column::IdempotencyKey,
        ],
    );
    let (page, size) = search.page_size();
    let result = job_query::job_page_filtered(
        db.as_ref(),
        &app_code,
        query.get("instance_id").and_then(|v| v.parse::<i64>().ok()),
        query.get("status").and_then(|v| v.parse::<i16>().ok()),
        Some(&search.condition),
        size,
        (page - 1) * size,
    )
    .await
    .map_err(http_error)?;
    Ok(Json(Ro::success("作业列表".into()).extra(Some(result))))
}

#[utoipa::path(
    get,
    path = "/smw/job/page",
    params(JobPageQuery),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn job_page(Query(query): Query<JobPageQuery>) -> Result<Json<Ro<Value>>, CtrlError> {
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let result = job_query::job_page(
        db.as_ref(),
        &query.app_code,
        query.instance_id.map(|id| id.value() as i64),
        query.status,
        query.limit,
        query.offset,
    )
    .await
    .map_err(http_error)?;
    Ok(Json(Ro::success("作业列表".into()).extra(Some(result))))
}

#[utoipa::path(
    get,
    path = "/smw/job/{id}",
    params(
        JobDetailQuery,
        ("id" = String, Path, description = "作业 ID")
    ),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn job_detail(
    Path(job_id): Path<U64>,
    Query(query): Query<JobDetailQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let result = job_query::job_detail(db.as_ref(), &query.app_code, job_id.value() as i64)
        .await
        .map_err(http_error)?;
    Ok(Json(Ro::success("作业详情".into()).extra(Some(result))))
}

#[utoipa::path(
    post,
    path = "/smw/job/{id}/retry",
    params(("id" = String, Path, description = "作业 ID")),
    request_body = JobOperationDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn retry_job(
    headers: HeaderMap,
    Path(job_id): Path<U64>,
    Json(dto): Json<JobOperationDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    operate(headers, job_id, dto, true).await
}

#[utoipa::path(
    post,
    path = "/smw/job/{id}/skip",
    params(("id" = String, Path, description = "作业 ID")),
    request_body = JobOperationDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn skip_job(
    headers: HeaderMap,
    Path(job_id): Path<U64>,
    Json(dto): Json<JobOperationDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    operate(headers, job_id, dto, false).await
}

async fn operate(
    headers: HeaderMap,
    job_id: U64,
    dto: JobOperationDto,
    retry: bool,
) -> Result<Json<Ro<Value>>, CtrlError> {
    // retry / skip 是两个独立 URN，分别对应「作业重试」「作业跳过」权限点；
    // 网关判决通过后才会到达这里，服务不再按 dev/prod 环境改变授权语义。
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let user_id = actor.user_id;
    if dto.reason.as_deref().unwrap_or("").trim().is_empty() {
        let mut validation = validator::ValidationError::new("reason_required");
        validation.message = Some("重试/跳过失败作业必须填写原因".into());
        return Err(CtrlError::Validation(validation));
    }
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let now = smw_runtime::clock::SystemClock.now_ms();
    let tx = db
        .begin()
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    // 先在运维事务内锁 job，再读取 before；后续 retry/skip 等待实例锁期间
    // worker 无法改变该作业，审计快照与实际更新前置状态一致。
    let job = action_worker::lock_job_for_admin(&tx, job_id.value() as i64)
        .await
        .map_err(http_error)?
        .ok_or_else(|| http_error(WorkflowError::Other(anyhow::anyhow!("作业不存在"))))?;
    if job.app_code != dto.app_code {
        return Err(http_error(WorkflowError::AppDomainForbidden(dto.app_code)));
    }
    let before = json!({
        "status": job.job_status,
        "attempt_count": job.attempt_count,
        "update_ms": job.update_ms,
        "finished_ms": job.finished_ms,
        "error_class": job.error_class,
    });
    let result = if retry {
        action_worker::retry_job(&tx, &dto.app_code, job.id, now)
            .await
            .map(|_| ())
    } else {
        action_worker::skip_job(&tx, &dto.app_code, job.id, now).await
    };
    if let Err(error) = result {
        let _ = tx.rollback().await;
        return Err(http_error(error));
    }
    let actual_job = smw_api::mo::smw_job::Entity::find_by_id(job.id)
        .one(&tx)
        .await
        .map_err(|error| http_error(WorkflowError::Database(error.to_string())))?
        .ok_or_else(|| http_error(WorkflowError::Other(anyhow::anyhow!("作业不存在"))))?;
    let audit_id = smw_runtime::clock::IdWorkerGenerator
        .next_id()
        .map_err(http_error)? as i64;
    smw_api::mo::smw_audit_log::ActiveModel {
        id: sea_orm::ActiveValue::Set(audit_id),
        app_code: sea_orm::ActiveValue::Set(dto.app_code.clone()),
        instance_id: sea_orm::ActiveValue::Set(Some(job.instance_id)),
        definition_id: sea_orm::ActiveValue::Set(None),
        definition_version_id: sea_orm::ActiveValue::Set(Some(job.definition_version_id)),
        task_id: sea_orm::ActiveValue::Set(None),
        job_id: sea_orm::ActiveValue::Set(Some(job.id)),
        command_record_id: sea_orm::ActiveValue::Set(job.command_record_id),
        audit_category: sea_orm::ActiveValue::Set(5i16),
        audit_action: sea_orm::ActiveValue::Set(if retry {
            "RETRY_JOB".into()
        } else {
            "SKIP_JOB".into()
        }),
        actor_id: sea_orm::ActiveValue::Set(user_id as i64),
        actor_subject: sea_orm::ActiveValue::Set(Some(actor.primary_subject())),
        source: sea_orm::ActiveValue::Set("job_admin".into()),
        reason: sea_orm::ActiveValue::Set(dto.reason.clone()),
        before_json: sea_orm::ActiveValue::Set(Some(before)),
        after_json: sea_orm::ActiveValue::Set(Some(json!({
            "status": actual_job.job_status,
            "attempt_count": actual_job.attempt_count,
            "update_ms": actual_job.update_ms,
            "result_event_recovery": actual_job.job_status == action_worker::JOB_RESULT_EVENT_PENDING,
        }))),
        detail_json: sea_orm::ActiveValue::Set(None),
        trace_id: sea_orm::ActiveValue::Set(job.trace_id.clone()),
        occurred_ms: sea_orm::ActiveValue::Set(now),
        creater_id: sea_orm::ActiveValue::Set(user_id as i64),
        create_ms: sea_orm::ActiveValue::Set(now),
        updater_id: sea_orm::ActiveValue::Set(user_id as i64),
        update_ms: sea_orm::ActiveValue::Set(now),
    }
    .insert(&tx)
    .await
    .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    tx.commit()
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    Ok(Json(Ro::success("作业操作完成".into()).extra(Some(
        json!({
            "job_id": job.id.to_string(), "operation": if retry { "retry" } else { "skip" }
        }),
    ))))
}

use sea_orm::EntityTrait;
use smw_runtime::clock::{Clock, IdGenerator};
