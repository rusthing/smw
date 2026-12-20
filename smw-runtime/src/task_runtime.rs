//! 人工任务的候选主体、签收与投票持久化。
//!
//! 任务完成条件由 `smw_core::tasks` 计算；满足条件后由命令服务注入
//! `complete_event` 或 `reject_event`，从而复用同一状态转移与幂等链路。

use sea_orm::sea_query::Expr;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder,
};
use serde_json::Value;
use smw_api::mo::{smw_task, smw_task_subject};
use smw_core::tasks::{Vote, VoteRecord};

use crate::actor::ActorContext;
use crate::error::WorkflowError;

pub const TASK_PENDING: i16 = 1;
pub const TASK_CLAIMED: i16 = 2;
pub const TASK_COMPLETED: i16 = 3;
pub const TASK_REJECTED: i16 = 4;
pub const TASK_CANCELLED: i16 = 5;
/// 实例终态「已取消」。`smw_instance.instance_status` 是 INT2，必须按 i16 绑定。
pub const INSTANCE_STATUS_CANCELLED: i16 = 5;
/// 任务主体状态终态「已失效」，`smw_task_subject.subject_status` 是 INT2。
pub const SUBJECT_STATUS_INVALID: i16 = 5;

#[derive(Debug, Clone)]
pub struct NewTask {
    pub id: i64,
    pub instance_id: i64,
    pub definition_version_id: i64,
    pub app_code: String,
    pub process_key: String,
    pub business_key: Option<String>,
    pub task_definition_id: String,
    pub state_id: String,
    pub task_name: String,
    pub task_mode: i16,
    pub round_no: i32,
    pub task_seq: i32,
    pub completion_rule_json: Value,
    pub due_ms: Option<i64>,
    pub reminder_ms: Option<i64>,
    pub now_ms: i64,
}

/// 同一实例里同一个任务定义的下一个轮次。
///
/// 状态被二次进入（退回、循环回退、绕回同一环节）时不能再从 1 开始：任务表上
/// `(instance_id, task_definition_id, round_no, task_seq)` 唯一，重复的轮次会撞键，
/// 也会让「第几轮办理」失去意义。
pub async fn next_round_no<C: ConnectionTrait>(
    db: &C,
    instance_id: i64,
    task_definition_id: &str,
) -> Result<i32, WorkflowError> {
    let last = smw_task::Entity::find()
        .filter(smw_task::Column::InstanceId.eq(instance_id))
        .filter(smw_task::Column::TaskDefinitionId.eq(task_definition_id))
        .order_by_desc(smw_task::Column::RoundNo)
        .one(db)
        .await?;
    Ok(last
        .map(|task| task.round_no.saturating_add(1))
        .unwrap_or(1))
}

pub async fn create_task<C: ConnectionTrait>(
    db: &C,
    input: NewTask,
) -> Result<smw_task::Model, WorkflowError> {
    smw_task::ActiveModel {
        id: sea_orm::ActiveValue::Set(input.id),
        instance_id: sea_orm::ActiveValue::Set(input.instance_id),
        definition_version_id: sea_orm::ActiveValue::Set(input.definition_version_id),
        parent_task_id: sea_orm::ActiveValue::Set(None),
        app_code: sea_orm::ActiveValue::Set(input.app_code),
        process_key: sea_orm::ActiveValue::Set(input.process_key),
        business_key: sea_orm::ActiveValue::Set(input.business_key),
        task_definition_id: sea_orm::ActiveValue::Set(input.task_definition_id),
        state_id: sea_orm::ActiveValue::Set(input.state_id),
        task_name: sea_orm::ActiveValue::Set(input.task_name),
        task_mode: sea_orm::ActiveValue::Set(input.task_mode),
        task_status: sea_orm::ActiveValue::Set(TASK_PENDING),
        round_no: sea_orm::ActiveValue::Set(input.round_no),
        task_seq: sea_orm::ActiveValue::Set(input.task_seq),
        completion_rule_json: sea_orm::ActiveValue::Set(Some(input.completion_rule_json)),
        assignee_id: sea_orm::ActiveValue::Set(None),
        claimed_ms: sea_orm::ActiveValue::Set(None),
        handled_by: sea_orm::ActiveValue::Set(None),
        handled_ms: sea_orm::ActiveValue::Set(None),
        handle_result: sea_orm::ActiveValue::Set(None),
        handle_comment: sea_orm::ActiveValue::Set(None),
        form_data_json: sea_orm::ActiveValue::Set(None),
        due_ms: sea_orm::ActiveValue::Set(input.due_ms),
        reminder_ms: sea_orm::ActiveValue::Set(input.reminder_ms),
        reminded_ms: sea_orm::ActiveValue::Set(None),
        expire_policy_json: sea_orm::ActiveValue::Set(None),
        revision: sea_orm::ActiveValue::Set(0),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(input.now_ms),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(input.now_ms),
    }
    .insert(db)
    .await
    .map_err(WorkflowError::from)
}

pub async fn add_subject<C: ConnectionTrait>(
    db: &C,
    id: i64,
    task_id: i64,
    kind: i16,
    subject_id: &str,
    round_no: i32,
    now_ms: i64,
) -> Result<(), WorkflowError> {
    add_subject_with_source(db, id, task_id, kind, subject_id, round_no, 1, 1, now_ms).await
}

#[allow(clippy::too_many_arguments)]
pub async fn add_subject_with_source<C: ConnectionTrait>(
    db: &C,
    id: i64,
    task_id: i64,
    kind: i16,
    subject_id: &str,
    round_no: i32,
    status: i16,
    resolution_source: i16,
    now_ms: i64,
) -> Result<(), WorkflowError> {
    smw_task_subject::ActiveModel {
        id: sea_orm::ActiveValue::Set(id),
        task_id: sea_orm::ActiveValue::Set(task_id),
        subject_kind: sea_orm::ActiveValue::Set(kind),
        subject_id: sea_orm::ActiveValue::Set(subject_id.into()),
        subject_name: sea_orm::ActiveValue::Set(None),
        round_no: sea_orm::ActiveValue::Set(round_no),
        subject_status: sea_orm::ActiveValue::Set(status),
        is_current: sea_orm::ActiveValue::Set(true),
        resolution_source: sea_orm::ActiveValue::Set(resolution_source),
        responded_by: sea_orm::ActiveValue::Set(None),
        responded_ms: sea_orm::ActiveValue::Set(None),
        response_result: sea_orm::ActiveValue::Set(None),
        remark: sea_orm::ActiveValue::Set(None),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(now_ms),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(now_ms),
    }
    .insert(db)
    .await?;
    Ok(())
}

pub async fn load_task<C: ConnectionTrait>(
    db: &C,
    task_id: i64,
) -> Result<smw_task::Model, WorkflowError> {
    smw_task::Entity::find_by_id(task_id)
        .one(db)
        .await?
        .ok_or_else(|| WorkflowError::TaskNotFound(task_id.to_string()))
}

pub async fn assert_can_handle<C: ConnectionTrait>(
    db: &C,
    task: &smw_task::Model,
    actor: &ActorContext,
) -> Result<(), WorkflowError> {
    if !matches!(task.task_status, TASK_PENDING | TASK_CLAIMED) {
        return Err(WorkflowError::TaskNotFound(format!("{} 已结束", task.id)));
    }
    if task
        .assignee_id
        .is_some_and(|assignee| assignee != actor.user_id as i64)
    {
        return Err(WorkflowError::Forbidden);
    }
    let subjects = smw_task_subject::Entity::find()
        .filter(smw_task_subject::Column::TaskId.eq(task.id))
        .filter(smw_task_subject::Column::RoundNo.eq(task.round_no))
        .filter(smw_task_subject::Column::IsCurrent.eq(true))
        .all(db)
        .await?;
    if subjects.is_empty() {
        return Err(WorkflowError::Forbidden);
    }
    let allowed = subjects.iter().any(|subject| {
        let kind = match subject.subject_kind {
            1 => "user",
            2 => "role",
            3 => "org",
            4 => "delegation",
            _ => "provider",
        };
        actor
            .subjects
            .contains(&format!("{kind}:{}", subject.subject_id))
    });
    if allowed {
        Ok(())
    } else {
        Err(WorkflowError::Forbidden)
    }
}

pub async fn record_vote<C: ConnectionTrait>(
    db: &C,
    task: &smw_task::Model,
    actor: &ActorContext,
    vote: Vote,
    comment: Option<&str>,
    form_data: Value,
    now_ms: i64,
) -> Result<Vec<VoteRecord>, WorkflowError> {
    let response_result = if vote == Vote::Approve { 1 } else { 2 };
    smw_task_subject::Entity::update_many()
        .col_expr(smw_task_subject::Column::SubjectStatus, Expr::value(3i16))
        .col_expr(
            smw_task_subject::Column::RespondedBy,
            Expr::value(actor.user_id as i64),
        )
        .col_expr(smw_task_subject::Column::RespondedMs, Expr::value(now_ms))
        .col_expr(
            smw_task_subject::Column::ResponseResult,
            Expr::value(response_result),
        )
        .filter(smw_task_subject::Column::TaskId.eq(task.id))
        .filter(smw_task_subject::Column::RoundNo.eq(task.round_no))
        .filter(smw_task_subject::Column::IsCurrent.eq(true))
        .filter(smw_task_subject::Column::SubjectId.eq(actor.user_id.to_string()))
        .exec(db)
        .await?;

    smw_task::Entity::update_many()
        .col_expr(
            smw_task::Column::HandledBy,
            Expr::value(actor.user_id as i64),
        )
        .col_expr(smw_task::Column::HandledMs, Expr::value(now_ms))
        .col_expr(smw_task::Column::HandleResult, Expr::value(response_result))
        .col_expr(smw_task::Column::HandleComment, Expr::value(comment))
        .col_expr(smw_task::Column::FormDataJson, Expr::value(form_data))
        .col_expr(smw_task::Column::Revision, Expr::value(task.revision + 1))
        .col_expr(smw_task::Column::UpdateMs, Expr::value(now_ms))
        .filter(smw_task::Column::Id.eq(task.id))
        .filter(smw_task::Column::Revision.eq(task.revision))
        .exec(db)
        .await?;

    let rows = smw_task_subject::Entity::find()
        .filter(smw_task_subject::Column::TaskId.eq(task.id))
        .filter(smw_task_subject::Column::ResponseResult.is_not_null())
        .all(db)
        .await?;
    Ok(rows
        .into_iter()
        .filter_map(|row| {
            let vote = match row.response_result? {
                1 => Vote::Approve,
                2 => Vote::Reject,
                _ => return None,
            };
            Some(VoteRecord {
                subject: format!("{}:{}", row.subject_kind, row.subject_id),
                round: row.round_no as u32,
                vote,
            })
        })
        .collect())
}

pub async fn finish_task<C: ConnectionTrait>(
    db: &C,
    task_id: i64,
    rejected: bool,
    now_ms: i64,
) -> Result<(), WorkflowError> {
    smw_task::Entity::update_many()
        .col_expr(
            smw_task::Column::TaskStatus,
            Expr::value(if rejected {
                TASK_REJECTED
            } else {
                TASK_COMPLETED
            }),
        )
        .col_expr(smw_task::Column::UpdateMs, Expr::value(now_ms))
        .filter(smw_task::Column::Id.eq(task_id))
        .exec(db)
        .await?;
    Ok(())
}

pub fn task_mode_code(mode: &smw_core::model::TaskMode) -> i16 {
    match mode {
        smw_core::model::TaskMode::Single => 1,
        smw_core::model::TaskMode::Or => 2,
        smw_core::model::TaskMode::All => 3,
        smw_core::model::TaskMode::Sequential => 4,
    }
}

/// 把某个状态里还在途的任务统一置为「已取消」。
///
/// 单独立函数是为了让「撤回」和「状态出边」共用同一份绑定：
/// `smw_task.task_status` 是 INT2，参数必须按 `i16` 绑定（见 `TASK_CANCELLED`）。
/// 曾经这里散着两处同 SQL 的调用，一处绑 `i16`、一处绑字面量 `i32`，
/// sqlx 按 SQL 文本复用预编译语句，后一次在 PostgreSQL 上报
/// `incorrect binary data format in bind parameter 1`，并把该语句钉死在连接上。
pub async fn cancel_state_tasks<C: sea_orm::ConnectionTrait>(
    db: &C,
    instance_id: i64,
    state_id: &str,
    now_ms: i64,
) -> Result<u64, WorkflowError> {
    let outcome = smw_task::Entity::update_many()
        .col_expr(smw_task::Column::TaskStatus, Expr::value(TASK_CANCELLED))
        .col_expr(smw_task::Column::UpdateMs, Expr::value(now_ms))
        .filter(smw_task::Column::InstanceId.eq(instance_id))
        .filter(smw_task::Column::StateId.eq(state_id))
        .filter(smw_task::Column::TaskStatus.is_in([TASK_PENDING, TASK_CLAIMED]))
        .exec(db)
        .await?;
    Ok(outcome.rows_affected)
}
