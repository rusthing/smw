//! 动作/子流程失败后的实例收敛策略。
//!
//! 失败事件优先交给流程定义处理；只有事件不存在、不可接收或被显式忽略时，
//! 才应用这里的终态/挂起兜底。所有调用都位于调用方事务内，不单独提交。

use sea_orm::sea_query::Expr;
use sea_orm::{ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter};
use serde_json::{Value, json};
use smw_api::mo::{smw_audit_log, smw_instance, smw_task};

use crate::actor::ActorContext;
use crate::clock::{Clock, IdGenerator};
use crate::error::WorkflowError;
use crate::runtime::{SendEventCommand, WorkflowRuntime};
use crate::store;
use smw_api::mo::smw_job;
use smw_core::model::FailurePolicy;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureDisposition {
    /// 定义已接收失败事件并完成状态推进。
    EventHandled,
    /// 定义选择忽略错误，实例保持运行。
    Ignored,
    /// 实例已进入失败终态。
    Failed,
    /// 实例已挂起，等待人工处理或补偿后恢复。
    Suspended,
    /// 实例已结束/挂起/卡住，本次不覆盖其生命周期。
    NotApplicable,
    /// 失败事件本身触发 StepLimit；stuck 与失败命令已由命令链路写入。
    StepLimit,
}

/// 动作达到永久失败/重试上限后的统一收敛入口。`job` 必须仍是本次领取的
/// 记录，调用方在同一事务内先写死信，再调用本函数。
#[allow(clippy::too_many_arguments)]
pub async fn handle_action_failure<C: Clock, I: IdGenerator>(
    db: &sea_orm::DatabaseTransaction,
    runtime: &WorkflowRuntime<C, I>,
    job: &smw_job::Model,
    failure: &crate::action_worker::ActionFailure,
    now_ms: i64,
) -> Result<FailureDisposition, WorkflowError> {
    // 补偿作业失败不能再次触发“补偿整个实例”，否则可能形成递归补偿计划。
    if job.job_kind == 4 {
        return Ok(FailureDisposition::NotApplicable);
    }
    let mut instance = store::lock_instance(db, job.instance_id).await?;
    if instance.instance_status != 1 {
        return Ok(FailureDisposition::NotApplicable);
    }
    let (_version, definition) =
        store::load_version_by_id(db, instance.definition_version_id).await?;
    let action = definition
        .actions
        .iter()
        .find(|action| Some(&action.id) == job.action_id.as_ref());
    let policy = action
        .map(|action| action.failure_policy.clone())
        .unwrap_or(FailurePolicy::FailState);
    let failure_event = action.and_then(|action| action.failure_event.clone());
    let detail = failure_result(
        "action",
        &failure.class,
        &failure.detail,
        json!({
            "job_id": job.id.to_string(),
            "action_id": job.action_id,
            "attempt_count": job.attempt_count,
            "response_status": failure.response_status,
            "response": failure.response_json,
            "failure_policy": format!("{policy:?}").to_lowercase(),
        }),
    );
    let reason = format!(
        "动作 {} 失败：{} {}",
        job.action_id.as_deref().unwrap_or("-"),
        failure.class,
        failure.detail
    );

    if let Some(event) = failure_event {
        let base_command_id = format!("job:{}:failure", job.id);
        let command_id =
            store::step_limit_recovery_command_id(db, &job.app_code, &base_command_id).await?;
        let result = runtime.send_event_with_source(
            db,
            &job.app_code,
            instance.id,
            SendEventCommand {
                command_id: command_id.clone(),
                event: event.clone(),
                event_payload: detail.clone(),
                command_payload: json!({"source": "action_failure", "job_id": job.id.to_string()}),
                expected_revision: None,
            },
            &ActorContext::user(0),
            "action_failure",
        ).await;
        match result {
            Ok(outcome) if outcome.result["ignored"].as_bool() == Some(true) => {
                // unhandled_event=ignore 会让命令成功返回，但事件并没有被定义
                // 接收。命令与 history 已推进 revision，兜底必须使用最新行，
                // 否则乐观锁冲突会回滚整个作业结果事务。
                instance = store::lock_instance(db, job.instance_id).await?;
                if instance.instance_status != 1 {
                    return Ok(FailureDisposition::NotApplicable);
                }
                tracing::warn!(
                    job_id = job.id,
                    event,
                    "动作失败事件被忽略，按 failure_policy 兜底"
                );
            }
            Ok(_) => return Ok(FailureDisposition::EventHandled),
            Err(error) if error.is_step_limit() => return Ok(FailureDisposition::StepLimit),
            Err(
                error @ (WorkflowError::UnhandledEvent(_) | WorkflowError::InvalidInstanceState(_)),
            ) => {
                reject_unhandled_failure_command(
                    db,
                    &job.app_code,
                    &command_id,
                    instance.id,
                    &error,
                    now_ms,
                )
                .await?;
                // 错误分支本身不改实例；仍重读以统一处理命令链路可能留下的
                // 诊断更新，避免用调用前的 revision 做终态更新。
                instance = store::lock_instance(db, job.instance_id).await?;
                if instance.instance_status != 1 {
                    return Ok(FailureDisposition::NotApplicable);
                }
                tracing::warn!(job_id = job.id, event, %error, "动作失败事件不可接收，按 failure_policy 兜底");
            }
            Err(error) => return Err(error),
        }
    }

    let compensation_job_ids = if matches!(policy, FailurePolicy::Compensate) {
        // 只有失败事件不存在、被拒绝或 ignored=true，才确认进入 compensate
        // 兜底。事件已接收会直接返回，StepLimit 也保持 stuck，不能提前计划。
        crate::compensation::create_for_instance(
            db,
            instance.id,
            || runtime.next_id_for_admin(),
            now_ms,
        )
        .await?
    } else {
        Vec::new()
    };

    match policy {
        FailurePolicy::Ignore => Ok(FailureDisposition::Ignored),
        FailurePolicy::Suspend | FailurePolicy::Compensate => {
            let suspended = suspend_instance(
                db, &instance, now_ms, &reason,
                json!({"failure": detail, "compensation_job_ids": compensation_job_ids.iter().map(|id| id.to_string()).collect::<Vec<_>>()}),
                job.command_record_id, Some(job.id), || runtime.next_id_for_admin(),
            ).await?;
            Ok(if suspended {
                FailureDisposition::Suspended
            } else {
                FailureDisposition::NotApplicable
            })
        }
        FailurePolicy::Retry | FailurePolicy::FailState => {
            let failed = fail_instance(
                db,
                &instance,
                now_ms,
                &reason,
                detail,
                job.command_record_id,
                Some(job.id),
                || runtime.next_id_for_admin(),
            )
            .await?;
            Ok(if failed {
                FailureDisposition::Failed
            } else {
                FailureDisposition::NotApplicable
            })
        }
    }
}

pub fn failure_result(source: &str, code: &str, detail: &str, extra: Value) -> Value {
    let mut result = json!({
        "failed": true,
        "source": source,
        "error_code": code,
        "error_detail": crate::redaction::redact_text(detail),
    });
    if let (Some(object), Some(extra_object)) = (result.as_object_mut(), extra.as_object()) {
        for (key, value) in extra_object {
            object.insert(key.clone(), value.clone());
        }
    }
    result
}

/// 将运行中的实例置为失败终态并释放业务键。已结束、已挂起或 stuck 的实例
/// 不被覆盖；调用方应先持有实例行锁。
pub async fn fail_instance<C: ConnectionTrait>(
    db: &C,
    instance: &smw_instance::Model,
    now_ms: i64,
    reason: &str,
    result_json: Value,
    command_record_id: Option<i64>,
    job_id: Option<i64>,
    mut next_id: impl FnMut() -> Result<i64, WorkflowError>,
) -> Result<bool, WorkflowError> {
    if instance.instance_status != 1 {
        return Ok(false);
    }
    let reason = truncate(&crate::redaction::redact_text(reason), 1_000);
    let changed = smw_instance::Entity::update_many()
        .col_expr(smw_instance::Column::InstanceStatus, Expr::value(4i16))
        .col_expr(
            smw_instance::Column::ActiveBusinessKey,
            Expr::value(Option::<String>::None),
        )
        .col_expr(smw_instance::Column::EndedMs, Expr::value(now_ms))
        .col_expr(
            smw_instance::Column::EndReason,
            Expr::value(Some(reason.clone())),
        )
        .col_expr(
            smw_instance::Column::ResultJson,
            Expr::value(Some(result_json.clone())),
        )
        .col_expr(
            smw_instance::Column::StuckSinceMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            smw_instance::Column::SuspendReason,
            Expr::value(Option::<String>::None),
        )
        .col_expr(smw_instance::Column::LastTransitionMs, Expr::value(now_ms))
        .col_expr(
            smw_instance::Column::Revision,
            Expr::value(instance.revision.saturating_add(1)),
        )
        .col_expr(smw_instance::Column::UpdateMs, Expr::value(now_ms))
        .filter(smw_instance::Column::Id.eq(instance.id))
        .filter(smw_instance::Column::Revision.eq(instance.revision))
        .filter(smw_instance::Column::InstanceStatus.eq(1i16))
        .exec(db)
        .await?;
    if changed.rows_affected != 1 {
        return Err(WorkflowError::RevisionConflict);
    }

    let snapshot: smw_core::engine::MachineSnapshot =
        serde_json::from_value(instance.current_state_json.clone())?;
    for state_id in &snapshot.active {
        crate::timers::cancel_state_timers(db, instance.id, state_id, now_ms).await?;
        smw_task::Entity::update_many()
            .col_expr(
                smw_task::Column::TaskStatus,
                Expr::value(crate::task_runtime::TASK_CANCELLED),
            )
            .col_expr(smw_task::Column::UpdateMs, Expr::value(now_ms))
            .filter(smw_task::Column::InstanceId.eq(instance.id))
            .filter(smw_task::Column::StateId.eq(state_id))
            .filter(smw_task::Column::TaskStatus.is_in([1i16, 2i16]))
            .exec(db)
            .await?;
    }
    // 失败与取消/终止一样不能留下失去父级等待的子流程；具体取消、补偿或
    // 保留由各 call node 的 cancel_policy 决定。
    crate::subprocess::propagate_parent_cancellation_with_policy(
        db,
        instance,
        now_ms,
        &mut next_id,
        &crate::subprocess::SubprocessPolicy::default(),
    )
    .await?;

    write_failure_audit(
        db,
        next_id()?,
        instance,
        now_ms,
        "INSTANCE_FAILED",
        reason,
        result_json,
        command_record_id,
        job_id,
        2,
    )
    .await?;
    Ok(true)
}

/// 挂起等待人工处理；不释放业务键，因为实例仍可恢复并继续执行。
pub async fn suspend_instance<C: ConnectionTrait>(
    db: &C,
    instance: &smw_instance::Model,
    now_ms: i64,
    reason: &str,
    detail: Value,
    command_record_id: Option<i64>,
    job_id: Option<i64>,
    mut next_id: impl FnMut() -> Result<i64, WorkflowError>,
) -> Result<bool, WorkflowError> {
    if instance.instance_status != 1 {
        return Ok(false);
    }
    let reason = truncate(&crate::redaction::redact_text(reason), 1_000);
    let changed = smw_instance::Entity::update_many()
        .col_expr(smw_instance::Column::InstanceStatus, Expr::value(2i16))
        .col_expr(
            smw_instance::Column::SuspendReason,
            Expr::value(Some(reason.clone())),
        )
        .col_expr(
            smw_instance::Column::StuckSinceMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(smw_instance::Column::LastTransitionMs, Expr::value(now_ms))
        .col_expr(
            smw_instance::Column::Revision,
            Expr::value(instance.revision.saturating_add(1)),
        )
        .col_expr(smw_instance::Column::UpdateMs, Expr::value(now_ms))
        .filter(smw_instance::Column::Id.eq(instance.id))
        .filter(smw_instance::Column::Revision.eq(instance.revision))
        .filter(smw_instance::Column::InstanceStatus.eq(1i16))
        .exec(db)
        .await?;
    if changed.rows_affected != 1 {
        return Err(WorkflowError::RevisionConflict);
    }
    write_failure_audit(
        db,
        next_id()?,
        instance,
        now_ms,
        "INSTANCE_SUSPENDED_FOR_FAILURE",
        reason,
        detail,
        command_record_id,
        job_id,
        2,
    )
    .await?;
    Ok(true)
}

#[allow(clippy::too_many_arguments)]
async fn write_failure_audit<C: ConnectionTrait>(
    db: &C,
    id: i64,
    instance: &smw_instance::Model,
    now_ms: i64,
    action: &str,
    reason: String,
    detail_json: Value,
    command_record_id: Option<i64>,
    job_id: Option<i64>,
    category: i16,
) -> Result<(), WorkflowError> {
    smw_audit_log::ActiveModel {
        id: sea_orm::ActiveValue::Set(id),
        app_code: sea_orm::ActiveValue::Set(instance.app_code.clone()),
        instance_id: sea_orm::ActiveValue::Set(Some(instance.id)),
        definition_id: sea_orm::ActiveValue::Set(Some(instance.definition_id)),
        definition_version_id: sea_orm::ActiveValue::Set(Some(instance.definition_version_id)),
        task_id: sea_orm::ActiveValue::Set(None),
        job_id: sea_orm::ActiveValue::Set(job_id),
        command_record_id: sea_orm::ActiveValue::Set(command_record_id),
        audit_category: sea_orm::ActiveValue::Set(category),
        audit_action: sea_orm::ActiveValue::Set(action.into()),
        actor_id: sea_orm::ActiveValue::Set(0),
        actor_subject: sea_orm::ActiveValue::Set(Some("system:failure-policy".into())),
        source: sea_orm::ActiveValue::Set("failure_policy".into()),
        reason: sea_orm::ActiveValue::Set(Some(reason)),
        before_json: sea_orm::ActiveValue::Set(Some(json!({
            "instance_status": instance.instance_status,
            "revision": instance.revision,
        }))),
        after_json: sea_orm::ActiveValue::Set(Some(detail_json.clone())),
        detail_json: sea_orm::ActiveValue::Set(Some(detail_json)),
        trace_id: sea_orm::ActiveValue::Set(None),
        occurred_ms: sea_orm::ActiveValue::Set(now_ms),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(now_ms),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(now_ms),
    }
    .insert(db)
    .await?;
    Ok(())
}

/// 供命令链路在失败事件不可接收时结束遗留的 pending 命令，避免重放一直
/// 停留在“处理中”。命令 ID 由调用方确定且已存在。
fn truncate(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &value[..end])
}

pub async fn reject_unhandled_failure_command<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    command_id: &str,
    instance_id: i64,
    error: &WorkflowError,
    now_ms: i64,
) -> Result<(), WorkflowError> {
    if let Some(command) = store::find_command(db, app_code, command_id).await? {
        if command.command_status == 0 {
            store::fail_command(db, command.id, Some(instance_id), error, now_ms).await?;
        }
    }
    Ok(())
}
