//! 计时器登记、取消、租约领取和代数校验。
//!
//! 待触发与重试记录使用 `(status, due_ms)` 扫描；领取和完成均使用条件更新。
//! `generation_no` 在同一实例、定义内单调递增，状态退出后即使旧领取者恢复，
//! 也不能把新一代计时器或已经取消的记录标记成功。

use sea_orm::ActiveModelTrait;
use sea_orm::sea_query::Expr;
use sea_orm::{ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, QuerySelect};
use smw_api::mo::smw_timer;

use crate::error::WorkflowError;

pub const TIMER_PENDING: i16 = 1;
pub const TIMER_CLAIMED: i16 = 2;
pub const TIMER_FIRED: i16 = 3;
pub const TIMER_CANCELLED: i16 = 4;
pub const TIMER_RETRY: i16 = 5;
pub const TIMER_DEAD_LETTER: i16 = 6;

#[derive(Debug, Clone)]
pub struct NewTimer {
    pub id: i64,
    pub instance_id: i64,
    pub definition_version_id: i64,
    pub task_record_id: Option<i64>,
    pub timer_definition_id: String,
    pub timer_kind: i16,
    pub state_id: Option<String>,
    pub due_ms: i64,
    pub max_attempts: i32,
    pub now_ms: i64,
}

pub async fn register_timer<C: ConnectionTrait>(
    db: &C,
    input: NewTimer,
) -> Result<(), WorkflowError> {
    let generation_no = next_generation(db, input.instance_id, &input.timer_definition_id).await?;
    smw_timer::ActiveModel {
        id: sea_orm::ActiveValue::Set(input.id),
        instance_id: sea_orm::ActiveValue::Set(input.instance_id),
        definition_version_id: sea_orm::ActiveValue::Set(input.definition_version_id),
        task_record_id: sea_orm::ActiveValue::Set(input.task_record_id),
        timer_definition_id: sea_orm::ActiveValue::Set(input.timer_definition_id),
        timer_kind: sea_orm::ActiveValue::Set(input.timer_kind),
        state_id: sea_orm::ActiveValue::Set(input.state_id),
        timer_status: sea_orm::ActiveValue::Set(TIMER_PENDING),
        due_ms: sea_orm::ActiveValue::Set(input.due_ms),
        generation_no: sea_orm::ActiveValue::Set(generation_no),
        attempt_count: sea_orm::ActiveValue::Set(0),
        max_attempts: sea_orm::ActiveValue::Set(input.max_attempts),
        lease_owner: sea_orm::ActiveValue::Set(None),
        lease_until_ms: sea_orm::ActiveValue::Set(None),
        last_error: sea_orm::ActiveValue::Set(None),
        payload_json: sea_orm::ActiveValue::Set(None),
        fired_command_id: sea_orm::ActiveValue::Set(None),
        fired_ms: sea_orm::ActiveValue::Set(None),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(input.now_ms),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(input.now_ms),
    }
    .insert(db)
    .await?;
    Ok(())
}

async fn next_generation<C: ConnectionTrait>(
    db: &C,
    instance_id: i64,
    timer_definition_id: &str,
) -> Result<i64, WorkflowError> {
    let previous = smw_timer::Entity::find()
        .filter(smw_timer::Column::InstanceId.eq(instance_id))
        .filter(smw_timer::Column::TimerDefinitionId.eq(timer_definition_id))
        .order_by_desc(smw_timer::Column::GenerationNo)
        .one(db)
        .await?;
    Ok(previous.map_or(1, |timer| timer.generation_no.saturating_add(1)))
}

/// 状态退出时取消该状态所有尚未终结的计时器，包括已被 worker 领取的记录。
///
/// 已领取记录可能正在执行。取消会清除租约；执行者最后一步条件更新失败，
/// 其所在事务会回滚事件和状态推进。已触发/死信记录保留供审计。
pub async fn cancel_state_timers<C: ConnectionTrait>(
    db: &C,
    instance_id: i64,
    state_id: &str,
    now_ms: i64,
) -> Result<u64, WorkflowError> {
    let result = smw_timer::Entity::update_many()
        .col_expr(smw_timer::Column::TimerStatus, Expr::value(TIMER_CANCELLED))
        .col_expr(
            smw_timer::Column::LeaseOwner,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            smw_timer::Column::LeaseUntilMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(smw_timer::Column::UpdateMs, Expr::value(now_ms))
        .filter(smw_timer::Column::InstanceId.eq(instance_id))
        .filter(smw_timer::Column::StateId.eq(state_id))
        .filter(smw_timer::Column::TimerStatus.is_in([TIMER_PENDING, TIMER_CLAIMED, TIMER_RETRY]))
        .exec(db)
        .await?;
    Ok(result.rows_affected)
}

/// 人工任务完成、驳回或取消时，终止其尚未触发的到期计时器。
pub async fn cancel_task_timers<C: ConnectionTrait>(
    db: &C,
    task_record_id: i64,
    now_ms: i64,
) -> Result<u64, WorkflowError> {
    let result = smw_timer::Entity::update_many()
        .col_expr(smw_timer::Column::TimerStatus, Expr::value(TIMER_CANCELLED))
        .col_expr(
            smw_timer::Column::LeaseOwner,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            smw_timer::Column::LeaseUntilMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(smw_timer::Column::UpdateMs, Expr::value(now_ms))
        .filter(smw_timer::Column::TaskRecordId.eq(task_record_id))
        .filter(smw_timer::Column::TimerStatus.is_in([TIMER_PENDING, TIMER_CLAIMED, TIMER_RETRY]))
        .exec(db)
        .await?;
    Ok(result.rows_affected)
}

/// 只有仍处于待触发/重试且已到期的记录才能被领取。
///
/// 条件更新同时检查 ID、generation、状态和到期时间。多个副本即使读到同一批
/// 候选，也只有一个副本的影响行数为 1。
pub async fn claim_due_timers<C: ConnectionTrait>(
    db: &C,
    now_ms: i64,
    lease_until_ms: i64,
    owner: &str,
    limit: u64,
) -> Result<Vec<smw_timer::Model>, WorkflowError> {
    let candidates = smw_timer::Entity::find()
        .filter(smw_timer::Column::TimerStatus.is_in([TIMER_PENDING, TIMER_RETRY]))
        .filter(smw_timer::Column::DueMs.lte(now_ms))
        .order_by_asc(smw_timer::Column::DueMs)
        .order_by_asc(smw_timer::Column::Id)
        .limit(limit)
        .all(db)
        .await?;
    let mut claimed = Vec::new();
    for timer in candidates {
        let result = smw_timer::Entity::update_many()
            .col_expr(smw_timer::Column::TimerStatus, Expr::value(TIMER_CLAIMED))
            .col_expr(smw_timer::Column::LeaseOwner, Expr::value(owner))
            .col_expr(smw_timer::Column::LeaseUntilMs, Expr::value(lease_until_ms))
            .col_expr(
                smw_timer::Column::AttemptCount,
                Expr::value(timer.attempt_count.saturating_add(1)),
            )
            .col_expr(smw_timer::Column::UpdateMs, Expr::value(now_ms))
            .filter(smw_timer::Column::Id.eq(timer.id))
            .filter(smw_timer::Column::GenerationNo.eq(timer.generation_no))
            .filter(smw_timer::Column::TimerStatus.is_in([TIMER_PENDING, TIMER_RETRY]))
            .filter(smw_timer::Column::DueMs.lte(now_ms))
            .exec(db)
            .await?;
        if result.rows_affected == 1
            && let Some(model) = smw_timer::Entity::find_by_id(timer.id).one(db).await?
        {
            claimed.push(model);
        }
    }
    Ok(claimed)
}

/// 过期租约可被接管。达到最大尝试次数的记录直接进入死信，避免无限恢复。
/// 只处理一个有界批次，防止启动时一次性更新大量历史租约。
pub async fn reclaim_expired_leases<C: ConnectionTrait>(
    db: &C,
    now_ms: i64,
    limit: u64,
) -> Result<u64, WorkflowError> {
    let candidates = smw_timer::Entity::find()
        .filter(smw_timer::Column::TimerStatus.eq(TIMER_CLAIMED))
        .filter(smw_timer::Column::LeaseUntilMs.lt(now_ms))
        .order_by_asc(smw_timer::Column::LeaseUntilMs)
        .limit(limit)
        .all(db)
        .await?;
    let mut recovered = 0;
    for timer in candidates {
        let next_status = if timer.attempt_count >= timer.max_attempts {
            TIMER_DEAD_LETTER
        } else {
            TIMER_RETRY
        };
        let result = smw_timer::Entity::update_many()
            .col_expr(smw_timer::Column::TimerStatus, Expr::value(next_status))
            .col_expr(
                smw_timer::Column::LeaseOwner,
                Expr::value(Option::<String>::None),
            )
            .col_expr(
                smw_timer::Column::LeaseUntilMs,
                Expr::value(Option::<i64>::None),
            )
            .col_expr(smw_timer::Column::UpdateMs, Expr::value(now_ms))
            .filter(smw_timer::Column::Id.eq(timer.id))
            .filter(smw_timer::Column::GenerationNo.eq(timer.generation_no))
            .filter(smw_timer::Column::TimerStatus.eq(TIMER_CLAIMED))
            .filter(smw_timer::Column::LeaseUntilMs.lt(now_ms))
            .exec(db)
            .await?;
        recovered += result.rows_affected;
    }
    Ok(recovered)
}

/// 执行者失败后释放自己的租约。若租约已被其他 worker 接管或计时器已取消，
/// 条件更新影响 0 行，本函数不会覆盖新持有者的状态。
pub async fn release_timer_for_retry<C: ConnectionTrait>(
    db: &C,
    timer: &smw_timer::Model,
    now_ms: i64,
    error: &str,
    retry_delay_ms: i64,
    retryable: bool,
) -> Result<bool, WorkflowError> {
    let dead_letter = !retryable || timer.attempt_count >= timer.max_attempts;
    let next_status = if dead_letter {
        TIMER_DEAD_LETTER
    } else {
        TIMER_RETRY
    };
    let next_due_ms = if dead_letter {
        timer.due_ms
    } else {
        now_ms.saturating_add(retry_delay_ms.max(0))
    };
    let result = smw_timer::Entity::update_many()
        .col_expr(smw_timer::Column::TimerStatus, Expr::value(next_status))
        .col_expr(smw_timer::Column::DueMs, Expr::value(next_due_ms))
        .col_expr(
            smw_timer::Column::LeaseOwner,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            smw_timer::Column::LeaseUntilMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            smw_timer::Column::LastError,
            Expr::value(truncate_error(error)),
        )
        .col_expr(smw_timer::Column::UpdateMs, Expr::value(now_ms))
        .filter(smw_timer::Column::Id.eq(timer.id))
        .filter(smw_timer::Column::GenerationNo.eq(timer.generation_no))
        .filter(smw_timer::Column::TimerStatus.eq(TIMER_CLAIMED))
        .filter(smw_timer::Column::LeaseOwner.eq(timer.lease_owner.clone()))
        .exec(db)
        .await?;
    Ok(result.rows_affected == 1)
}

/// 只有当前租约所有者、当前 generation 且仍在触发中的记录才能标记成功。
pub async fn mark_timer_fired<C: ConnectionTrait>(
    db: &C,
    timer: &smw_timer::Model,
    command_id: &str,
    now_ms: i64,
) -> Result<(), WorkflowError> {
    let result = smw_timer::Entity::update_many()
        .col_expr(smw_timer::Column::TimerStatus, Expr::value(TIMER_FIRED))
        .col_expr(smw_timer::Column::FiredCommandId, Expr::value(command_id))
        .col_expr(smw_timer::Column::FiredMs, Expr::value(now_ms))
        .col_expr(
            smw_timer::Column::LeaseOwner,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            smw_timer::Column::LeaseUntilMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            smw_timer::Column::LastError,
            Expr::value(Option::<String>::None),
        )
        .col_expr(smw_timer::Column::UpdateMs, Expr::value(now_ms))
        .filter(smw_timer::Column::Id.eq(timer.id))
        .filter(smw_timer::Column::GenerationNo.eq(timer.generation_no))
        .filter(smw_timer::Column::TimerStatus.eq(TIMER_CLAIMED))
        .filter(smw_timer::Column::LeaseOwner.eq(timer.lease_owner.clone()))
        .exec(db)
        .await?;
    if result.rows_affected != 1 {
        return Err(WorkflowError::RevisionConflict);
    }
    Ok(())
}

fn truncate_error(error: &str) -> String {
    const MAX_BYTES: usize = 2_000;
    if error.len() <= MAX_BYTES {
        return error.to_string();
    }
    let mut end = MAX_BYTES;
    while end > 0 && !error.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &error[..end])
}
