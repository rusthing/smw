//! 动作作业、attempt 与死信的只读查询。

use sea_orm::{ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, QuerySelect};
use serde_json::{Value, json};
use smw_api::mo::{smw_job, smw_job_attempt};

use crate::error::WorkflowError;
use crate::query::MAX_PAGE_SIZE;
use crate::store;

pub async fn job_page<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    instance_id: Option<i64>,
    status: Option<i16>,
    limit: u64,
    offset: u64,
) -> Result<Value, WorkflowError> {
    job_page_filtered(db, app_code, instance_id, status, None, limit, offset).await
}

/// 表头列筛选版作业分页。
pub async fn job_page_filtered<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    instance_id: Option<i64>,
    status: Option<i16>,
    extra: Option<&sea_orm::Condition>,
    limit: u64,
    offset: u64,
) -> Result<Value, WorkflowError> {
    let limit = limit.clamp(1, MAX_PAGE_SIZE);
    let mut query = smw_job::Entity::find().filter(smw_job::Column::AppCode.eq(app_code));
    if let Some(extra) = extra {
        query = query.filter(extra.clone());
    }
    if let Some(instance_id) = instance_id {
        query = query.filter(smw_job::Column::InstanceId.eq(instance_id));
    }
    if let Some(status) = status {
        query = query.filter(smw_job::Column::JobStatus.eq(status));
    }
    let rows = query
        .order_by_desc(smw_job::Column::CreateMs)
        .limit(limit)
        .offset(offset)
        .all(db)
        .await?;
    let items = rows
        .into_iter()
        .map(|job| {
            json!({
                "id": job.id.to_string(),
                "instance_id": job.instance_id.to_string(),
                "action_id": job.action_id,
                "kind": job.job_kind,
                "status": job.job_status,
                "attempt_count": job.attempt_count,
                "max_attempts": job.max_attempts,
                "next_attempt_ms": job.next_attempt_ms,
                "lease_owner": job.lease_owner,
                "lease_until_ms": job.lease_until_ms,
                "error_class": job.error_class,
                "error_detail": job.error_detail,
                "idempotency_key": job.idempotency_key,
                "result_event": job.result_event,
                "started_ms": job.started_ms,
                "finished_ms": job.finished_ms,
                "create_ms": job.create_ms,
            })
        })
        .collect::<Vec<_>>();
    Ok(json!({ "items": items, "limit": limit, "offset": offset }))
}

pub async fn job_detail<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    job_id: i64,
) -> Result<Value, WorkflowError> {
    let job = smw_job::Entity::find_by_id(job_id)
        .one(db)
        .await?
        .ok_or_else(|| WorkflowError::Other(anyhow::anyhow!("作业不存在: {job_id}")))?;
    if job.app_code != app_code {
        return Err(WorkflowError::AppDomainForbidden(app_code.into()));
    }
    let attempts = smw_job_attempt::Entity::find()
        .filter(smw_job_attempt::Column::JobId.eq(job_id))
        .order_by_asc(smw_job_attempt::Column::AttemptNo)
        .all(db)
        .await?;
    let sensitive_paths = store::load_version_by_id(db, job.definition_version_id)
        .await
        .map(|(_model, definition)| definition.variables.sensitive_paths)
        .unwrap_or_default();
    let redact = |mut value: Value| {
        crate::redaction::redact_json(&mut value, &sensitive_paths);
        value
    };
    Ok(json!({
        "job": {
            "id": job.id.to_string(),
            "instance_id": job.instance_id.to_string(),
            "action_id": job.action_id,
            "kind": job.job_kind,
            "status": job.job_status,
            "request_url": job.request_url.as_deref().map(crate::redaction::redact_text),
            "method": job.method,
            "request": job.request_json.map(&redact),
            "response": job.response_json.map(&redact),
            "response_status": job.response_status,
            "error_class": job.error_class,
            "error_detail": job.error_detail.as_deref().map(crate::redaction::redact_text),
            "attempt_count": job.attempt_count,
            "max_attempts": job.max_attempts,
            "next_attempt_ms": job.next_attempt_ms,
            "idempotency_key": job.idempotency_key,
            "result_event": job.result_event,
            "trace_id": job.trace_id,
            "command_record_id": job.command_record_id.map(|id| id.to_string()),
            "transition_record_id": job.transition_record_id.map(|id| id.to_string()),
            "compensation_for_job_id": job.compensation_for_job_id.map(|id| id.to_string()),
            "lease_owner": job.lease_owner,
            "lease_until_ms": job.lease_until_ms,
            "started_ms": job.started_ms,
            "finished_ms": job.finished_ms,
            "create_ms": job.create_ms,
        },
        "attempts": attempts.into_iter().map(|attempt| json!({
            "id": attempt.id.to_string(),
            "attempt_no": attempt.attempt_no,
            "status": attempt.attempt_status,
            "worker_id": attempt.worker_id,
            "started_ms": attempt.started_ms,
            "ended_ms": attempt.ended_ms,
            "duration_ms": attempt.duration_ms,
            "http_status": attempt.http_status,
            "error_class": attempt.error_class,
            "error_detail": attempt.error_detail.as_deref().map(crate::redaction::redact_text),
            "request": attempt.request_json.map(&redact),
            "response": attempt.response_json.map(&redact),
        })).collect::<Vec<_>>(),
    }))
}
