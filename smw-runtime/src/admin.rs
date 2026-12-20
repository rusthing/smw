//! 实例管控命令：挂起、恢复、取消、终止与卡住实例处理。
//!
//! 这些操作直接改变实例生命周期，但不伪造状态图转移历史；操作原因和前后
//! 状态写入审计。命令记录与实例更新在同一事务中，command_id 可安全重试。

use sea_orm::sea_query::Expr;
use sea_orm::{ActiveModelTrait, ColumnTrait, EntityTrait, QueryFilter};
use serde_json::json;
use smw_api::mo::smw_instance;

use crate::actor::ActorContext;
use crate::clock::{Clock, IdGenerator};
use crate::command::{request_fingerprint, validate_command_id};
use crate::error::WorkflowError;
use crate::runtime::{CommandOutcome, WorkflowRuntime};
use crate::store::{self, NewCommand};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstanceAdminAction {
    Suspend,
    Resume,
    Cancel,
    Terminate,
    Unstick,
}

impl InstanceAdminAction {
    pub fn code(self) -> &'static str {
        match self {
            Self::Suspend => "SUSPEND",
            Self::Resume => "RESUME",
            Self::Cancel => "CANCEL",
            Self::Terminate => "TERMINATE",
            Self::Unstick => "UNSTICK",
        }
    }

    fn command_type(self) -> i16 {
        match self {
            Self::Suspend => 20,
            Self::Resume => 21,
            Self::Cancel => 22,
            Self::Terminate => 23,
            Self::Unstick => 24,
        }
    }

    fn target_status(self) -> i16 {
        match self {
            Self::Suspend => 2,
            Self::Resume | Self::Unstick => 1,
            Self::Cancel => 5,
            Self::Terminate => 6,
        }
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct InstanceAdminCommand {
    pub command_id: String,
    pub reason: String,
    pub expected_revision: Option<u64>,
}

pub async fn execute_instance_admin<C: Clock, I: IdGenerator, DB: sea_orm::ConnectionTrait>(
    runtime: &WorkflowRuntime<C, I>,
    db: &DB,
    app_code: &str,
    instance_id: i64,
    action: InstanceAdminAction,
    command: InstanceAdminCommand,
    actor: &ActorContext,
) -> Result<CommandOutcome, WorkflowError> {
    validate_command_id(&command.command_id)
        .map_err(|error| WorkflowError::InvalidDefinition(error.to_string()))?;
    if command.reason.trim().is_empty() {
        return Err(WorkflowError::TaskOperationInvalid(
            "管控操作必须填写原因".into(),
        ));
    }
    let payload_hash = request_fingerprint(&command)?;
    if let Some(existing) = store::find_command(db, app_code, &command.command_id).await? {
        return replay_admin(existing, &payload_hash);
    }
    let now = runtime.now_ms_for_worker();
    let command_record = store::insert_command(
        db,
        NewCommand {
            id: runtime.next_id_for_admin()?,
            app_code,
            command_id: &command.command_id,
            command_type: action.command_type(),
            expected_revision: command.expected_revision.map(|v| v as i64),
            payload_hash: &payload_hash,
            request_json: serde_json::to_value(&command)?,
            operator_id: actor.user_id as i64,
            actor_subjects: &actor.subjects.iter().cloned().collect::<Vec<_>>(),
            source: "instance_admin",
            now_ms: now,
        },
    )
    .await?
    .ok_or(WorkflowError::CommandInProgress)?;

    let instance = store::lock_instance(db, instance_id).await?;
    if instance.app_code != app_code {
        return Err(WorkflowError::AppDomainForbidden(app_code.into()));
    }
    if let Some(expected) = command.expected_revision
        && expected != instance.revision as u64
    {
        return Err(WorkflowError::RevisionConflict);
    }
    let allowed = match action {
        InstanceAdminAction::Suspend => instance.instance_status == 1,
        InstanceAdminAction::Resume => instance.instance_status == 2,
        InstanceAdminAction::Cancel => matches!(instance.instance_status, 1 | 2 | 7),
        InstanceAdminAction::Terminate => !matches!(instance.instance_status, 3 | 5 | 6),
        InstanceAdminAction::Unstick => instance.instance_status == 7,
    };
    if !allowed {
        return Err(WorkflowError::InvalidInstanceState(format!(
            "实例状态 {} 不允许 {}，或操作与当前状态不匹配",
            instance.instance_status,
            action.code()
        )));
    }
    let target_status = action.target_status();
    let mut update = smw_instance::Entity::update_many()
        .col_expr(
            smw_instance::Column::InstanceStatus,
            Expr::value(target_status),
        )
        .col_expr(smw_instance::Column::UpdateMs, Expr::value(now))
        .col_expr(
            smw_instance::Column::UpdaterId,
            Expr::value(actor.user_id as i64),
        )
        .col_expr(
            smw_instance::Column::Revision,
            Expr::value(instance.revision + 1),
        )
        .filter(smw_instance::Column::Id.eq(instance.id))
        .filter(smw_instance::Column::Revision.eq(instance.revision));
    update = match action {
        InstanceAdminAction::Suspend => update
            .col_expr(
                smw_instance::Column::SuspendReason,
                Expr::value(Some(command.reason.clone())),
            )
            .col_expr(
                smw_instance::Column::StuckSinceMs,
                Expr::value(Option::<i64>::None),
            ),
        InstanceAdminAction::Resume | InstanceAdminAction::Unstick => update
            .col_expr(
                smw_instance::Column::SuspendReason,
                Expr::value(Option::<String>::None),
            )
            .col_expr(
                smw_instance::Column::StuckSinceMs,
                Expr::value(Option::<i64>::None),
            ),
        InstanceAdminAction::Cancel | InstanceAdminAction::Terminate => update
            .col_expr(
                smw_instance::Column::ActiveBusinessKey,
                Expr::value(Option::<String>::None),
            )
            .col_expr(smw_instance::Column::EndedMs, Expr::value(now))
            .col_expr(
                smw_instance::Column::EndReason,
                Expr::value(Some(command.reason.clone())),
            )
            .col_expr(
                smw_instance::Column::StuckSinceMs,
                Expr::value(Option::<i64>::None),
            ),
    };
    let changed = update.exec(db).await?;
    if changed.rows_affected != 1 {
        return Err(WorkflowError::RevisionConflict);
    }

    if matches!(
        action,
        InstanceAdminAction::Cancel | InstanceAdminAction::Terminate
    ) {
        let active_states: Vec<String> = serde_json::from_value::<
            crate::smw_core::engine::MachineSnapshot,
        >(instance.current_state_json.clone())?
        .active
        .into_iter()
        .collect();
        crate::subprocess::propagate_parent_cancellation(db, &instance, now, || {
            runtime.next_id_for_admin()
        })
        .await?;
        for state_id in active_states {
            crate::timers::cancel_state_timers(db, instance.id, &state_id, now).await?;
            smw_api::mo::smw_task::Entity::update_many()
                .col_expr(
                    smw_api::mo::smw_task::Column::TaskStatus,
                    Expr::value(crate::task_runtime::TASK_CANCELLED),
                )
                .col_expr(smw_api::mo::smw_task::Column::UpdateMs, Expr::value(now))
                .filter(smw_api::mo::smw_task::Column::InstanceId.eq(instance.id))
                .filter(smw_api::mo::smw_task::Column::StateId.eq(state_id))
                .filter(smw_api::mo::smw_task::Column::TaskStatus.is_in([1i16, 2i16]))
                .exec(db)
                .await?;
        }
    }

    let after = json!({"status": target_status, "reason": command.reason});
    let audit_id = runtime.next_id_for_admin()?;
    smw_api::mo::smw_audit_log::ActiveModel {
        id: sea_orm::ActiveValue::Set(audit_id),
        app_code: sea_orm::ActiveValue::Set(app_code.into()),
        instance_id: sea_orm::ActiveValue::Set(Some(instance.id)),
        definition_id: sea_orm::ActiveValue::Set(Some(instance.definition_id)),
        definition_version_id: sea_orm::ActiveValue::Set(Some(instance.definition_version_id)),
        task_id: sea_orm::ActiveValue::Set(None),
        job_id: sea_orm::ActiveValue::Set(None),
        command_record_id: sea_orm::ActiveValue::Set(Some(command_record.id)),
        audit_category: sea_orm::ActiveValue::Set(2i16),
        audit_action: sea_orm::ActiveValue::Set(action.code().into()),
        actor_id: sea_orm::ActiveValue::Set(actor.user_id as i64),
        actor_subject: sea_orm::ActiveValue::Set(Some(actor.primary_subject())),
        source: sea_orm::ActiveValue::Set("instance_admin".into()),
        reason: sea_orm::ActiveValue::Set(Some(command.reason.clone())),
        before_json: sea_orm::ActiveValue::Set(Some(json!({
            "status": instance.instance_status,
            "revision": instance.revision,
            "suspend_reason": instance.suspend_reason,
            "end_reason": instance.end_reason,
        }))),
        after_json: sea_orm::ActiveValue::Set(Some(after.clone())),
        detail_json: sea_orm::ActiveValue::Set(None),
        trace_id: sea_orm::ActiveValue::Set(None),
        occurred_ms: sea_orm::ActiveValue::Set(now),
        creater_id: sea_orm::ActiveValue::Set(actor.user_id as i64),
        create_ms: sea_orm::ActiveValue::Set(now),
        updater_id: sea_orm::ActiveValue::Set(actor.user_id as i64),
        update_ms: sea_orm::ActiveValue::Set(now),
    }
    .insert(db)
    .await?;

    let result = json!({
        "command_id": command.command_id,
        "replayed": false,
        "instance_id": instance.id.to_string(),
        "status": target_status,
        "audit_action": action.code(),
    });
    store::finish_command(db, &command_record, instance.id, result.clone(), now).await?;
    Ok(CommandOutcome {
        result,
        replayed: false,
    })
}

fn replay_admin(
    existing: smw_api::mo::smw_command::Model,
    hash: &str,
) -> Result<CommandOutcome, WorkflowError> {
    crate::command::ensure_same_request(&existing.payload_hash, hash)
        .map_err(|_| WorkflowError::CommandPayloadMismatch)?;
    if existing.command_status == 1 {
        Ok(CommandOutcome {
            result: existing
                .result_json
                .ok_or_else(|| WorkflowError::Serialization("命令缺少结果".into()))?,
            replayed: true,
        })
    } else {
        Err(WorkflowError::CommandInProgress)
    }
}
