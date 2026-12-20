//! 人工任务命令：签收、办理、转办、委派、加减签和管理员改派。
//!
//! 生命周期状态只能由本模块的明确命令改变；不提供通用实体更新接口。调用方
//! 必须传入事务，运行时不提交。任务行使用乐观 revision，实例行锁由命令服务
//! 先获取，从而与流程事件和计时器串行。

use sea_orm::sea_query::Expr;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder,
};
use serde_json::{Value, json};
use smw_api::mo::{smw_audit_log, smw_task, smw_task_subject};
use smw_core::tasks::{Vote, VoteRecord};

use crate::actor::ActorContext;
use crate::error::WorkflowError;
use crate::task_runtime::{self, TASK_CLAIMED, TASK_COMPLETED, TASK_PENDING, TASK_REJECTED};

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskOperation {
    Claim,
    Unclaim,
    Complete,
    Transfer,
    Delegate,
    AddSign,
    RemoveSign,
    Reassign,
    Remind,
    Return,
}

impl TaskOperation {
    pub fn code(self) -> &'static str {
        match self {
            Self::Claim => "CLAIM",
            Self::Unclaim => "UNCLAIM",
            Self::Complete => "COMPLETE",
            Self::Transfer => "TRANSFER",
            Self::Delegate => "DELEGATE",
            Self::AddSign => "ADD_SIGN",
            Self::RemoveSign => "REMOVE_SIGN",
            Self::Reassign => "REASSIGN",
            Self::Remind => "REMIND",
            Self::Return => "RETURN",
        }
    }

    pub fn command_type(self) -> i16 {
        match self {
            Self::Claim => 10,
            Self::Unclaim => 11,
            Self::Complete => 12,
            Self::Transfer => 13,
            Self::Delegate => 14,
            Self::AddSign => 15,
            Self::RemoveSign => 16,
            Self::Reassign => 17,
            Self::Remind => 18,
            Self::Return => 19,
        }
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct TaskCommand {
    pub command_id: String,
    pub operation: TaskOperation,
    pub targets: Vec<String>,
    pub reason: Option<String>,
    pub vote: Option<Vote>,
    pub comment: Option<String>,
    pub form_data: Value,
    pub expected_revision: Option<u64>,
    /// 退回操作的目标状态 ID；其他操作留空。
    #[serde(default)]
    pub return_to: Option<String>,
}

pub fn parse_subject(value: &str) -> Result<(i16, String), WorkflowError> {
    let (kind, id) = value.split_once(':').ok_or_else(|| {
        WorkflowError::TaskOperationInvalid(format!("主体必须使用 kind:id 格式: {value}"))
    })?;
    let kind = match kind.trim() {
        "user" => 1,
        "role" => 2,
        "org" => 3,
        "delegation" => 4,
        "provider" => 5,
        _ => {
            return Err(WorkflowError::TaskOperationInvalid(format!(
                "不支持的主体类型: {kind}"
            )));
        }
    };
    let id = id.trim();
    if id.is_empty() || id.len() > 128 {
        return Err(WorkflowError::TaskOperationInvalid(
            "主体 ID 长度必须在 1..=128".into(),
        ));
    }
    Ok((kind, id.to_string()))
}

pub async fn lock_task<C: ConnectionTrait>(
    db: &C,
    task_id: i64,
) -> Result<smw_task::Model, WorkflowError> {
    let sql = "SELECT * FROM smw_task WHERE id = $1 FOR UPDATE";
    let statement = sea_orm::Statement::from_sql_and_values(
        sea_orm::DatabaseBackend::Postgres,
        sql,
        [task_id.into()],
    );
    smw_task::Entity::find()
        .from_raw_sql(statement)
        .one(db)
        .await?
        .ok_or_else(|| WorkflowError::TaskNotFound(task_id.to_string()))
}

pub async fn current_subjects<C: ConnectionTrait>(
    db: &C,
    task: &smw_task::Model,
) -> Result<Vec<smw_task_subject::Model>, WorkflowError> {
    smw_task_subject::Entity::find()
        .filter(smw_task_subject::Column::TaskId.eq(task.id))
        .filter(smw_task_subject::Column::RoundNo.eq(task.round_no))
        .filter(smw_task_subject::Column::IsCurrent.eq(true))
        .order_by_asc(smw_task_subject::Column::Id)
        .all(db)
        .await
        .map_err(WorkflowError::from)
}

/// 催办专用判定：办理人身份或「实例发起人」都可以提醒当前办理人。
///
/// 与 [`assert_can_operate`] 分开，是因为催办不改变任何办理权：发起人只是代表
/// 本方催一句，既不能替办理人签收，也不能替它办理。OA 里的催办入口本来就在
/// 「我的申请」页——发起人看得到自己那张单子卡在哪个节点，看不到别人的收件箱。
///
/// `instance_creater_id` 取实例发起人而不是任务 `creater_id`：任务是引擎开的，
/// 创建人恒为系统主体，拿它判断等于谁都能催。
pub async fn assert_can_remind<C: ConnectionTrait>(
    db: &C,
    task: &smw_task::Model,
    actor: &ActorContext,
    instance_creater_id: i64,
    now_ms: i64,
) -> Result<Vec<smw_task_subject::Model>, WorkflowError> {
    if instance_creater_id == actor.user_id as i64 {
        // 发起人看到的是「我的单子卡在这一步」，收件人仍是这一轮的办理人。
        return current_subjects(db, task).await;
    }
    // 其余口径与办理完全一致：候选人、被委托人、管理员，交给同一份判定，
    // 免得两处规则各写一遍后慢慢漂移。
    assert_can_operate(db, task, actor, false, now_ms).await
}

pub async fn assert_can_operate<C: ConnectionTrait>(
    db: &C,
    task: &smw_task::Model,
    actor: &ActorContext,
    admin: bool,
    now_ms: i64,
) -> Result<Vec<smw_task_subject::Model>, WorkflowError> {
    if !matches!(task.task_status, TASK_PENDING | TASK_CLAIMED) {
        return Err(WorkflowError::TaskNotFound(format!("{} 已结束", task.id)));
    }
    if task
        .assignee_id
        .is_some_and(|id| id != actor.user_id as i64)
        && !admin
    {
        return Err(WorkflowError::Forbidden);
    }
    let subjects = current_subjects(db, task).await?;
    if admin {
        return Ok(subjects);
    }
    let allowed = subjects.iter().any(|subject| {
        let kind = subject_kind_name(subject.subject_kind);
        actor
            .subjects
            .contains(&format!("{kind}:{}", subject.subject_id))
            || subject.responded_by == Some(actor.user_id as i64)
    });
    // 长期委托：代理人在生效区间内可代被代理人办理，办理人由 responded_by
    // 记录，任务主体与候选人快照都不改写。
    if !allowed
        && crate::delegation::can_act_for_task(
            db,
            actor.user_id as i64,
            &task.app_code,
            &task.process_key,
            &subjects,
            now_ms,
        )
        .await?
        .is_some()
    {
        return Ok(subjects);
    }
    if allowed {
        Ok(subjects)
    } else {
        Err(WorkflowError::Forbidden)
    }
}

/// 主体的唯一文本形式 `kind:id`，与 `ActorContext::subjects` 同一套写法。
pub fn subject_text(subject: &smw_task_subject::Model) -> String {
    format!(
        "{}:{}",
        subject_kind_name(subject.subject_kind),
        subject.subject_id
    )
}

/// 催办发给谁：本轮**还没办**的人，返回 `(收件主体, 口径名)`。
///
/// 判定只看 `response_result` 是否为空：签收（claim）只把主体置为已签收并记下
/// `responded_by`，不写办理结论，所以签收人天然留在「没办」里；会签里已经给出
/// 结论的人被排除，不会重复打扰。角色/组织候选保留前缀交给消息中心按类别展开——
/// 会签含角色主体时，催办要的是让该角色下的人都看见，而不是只砸给第一个签收人。
///
/// 旧口径「签收后只催签收人」在多签场景下会漏人：一个任务被 A 签收、B 又加签
/// 进来，发起人点催办只有 A 收到。这版按「未办理主体」出清单，加签人一起收。
///
/// 回退：本轮没有任何未响应主体（只剩引擎派生的汇总环节）时退回当前签收人；
/// 连签收人都没有则返回空清单，调用方据此跳过投递。
pub fn remind_targets(
    task: &smw_task::Model,
    subjects: &[smw_task_subject::Model],
) -> (Vec<String>, &'static str) {
    let mut seen = std::collections::HashSet::new();
    let pending: Vec<String> = subjects
        .iter()
        .filter(|subject| subject.response_result.is_none())
        .map(subject_text)
        .filter(|text| seen.insert(text.clone()))
        .collect();
    if !pending.is_empty() {
        let source = if task.assignee_id.is_some() {
            "pending_assignees"
        } else {
            "candidates"
        };
        return (pending, source);
    }
    match task.assignee_id {
        Some(user_id) => (vec![format!("user:{user_id}")], "assignee"),
        None => (Vec::new(), "none"),
    }
}

/// 同一操作人对同一张任务重复催办的最小间隔。
pub const REMIND_WINDOW_MS: i64 = 60_000;

/// 管理员补催的放宽间隔。管理员不再是「无频控」：补催属于协作动作，
/// 保留一个最小间隔，避免一次误点把整条链路上的人连着轰炸两遍。
pub const REMIND_ADMIN_WINDOW_MS: i64 = 10_000;

/// 频控判定：按「任务 + 操作人」查最近一次 `REMIND` 审计，返回其发生时刻。
///
/// 不用 `smw_task.reminded_ms` 判窗口——那一列是全任务共用的最后催办时刻，发起人
/// 催过一次就会把办理人自己催的窗口一并吃掉，两个角色轮流操作时互相误伤。审计表
/// 每次 `REMIND` 都记了 `actor_id`，按 (task_id, actor_id) 取最近一条最准确，也不必
/// 为频控新增列和迁移。命令自己的审计行在操作完成后才写，所以不会自撞。
pub async fn remind_throttled<C: ConnectionTrait>(
    db: &C,
    task_id: i64,
    operator_id: i64,
    now_ms: i64,
    admin: bool,
) -> Result<Option<i64>, WorkflowError> {
    let window = remind_window_ms(admin);
    let last = smw_audit_log::Entity::find()
        .filter(smw_audit_log::Column::TaskId.eq(task_id))
        .filter(smw_audit_log::Column::ActorId.eq(operator_id))
        .filter(smw_audit_log::Column::AuditAction.eq(TaskOperation::Remind.code()))
        .filter(smw_audit_log::Column::OccurredMs.gt(now_ms - window))
        .order_by_desc(smw_audit_log::Column::OccurredMs)
        .one(db)
        .await?;
    Ok(last.map(|row| row.occurred_ms))
}

/// 当前操作人的催办窗口：管理员放宽，其余人走标准窗口。
pub fn remind_window_ms(admin: bool) -> i64 {
    if admin {
        REMIND_ADMIN_WINDOW_MS
    } else {
        REMIND_WINDOW_MS
    }
}

pub fn subject_kind_name(kind: i16) -> &'static str {
    match kind {
        1 => "user",
        2 => "role",
        3 => "org",
        4 => "delegation",
        _ => "provider",
    }
}

pub async fn claim<C: ConnectionTrait>(
    db: &C,
    task: &smw_task::Model,
    actor: &ActorContext,
    now: i64,
) -> Result<smw_task::Model, WorkflowError> {
    if task.task_status != TASK_PENDING {
        return Err(WorkflowError::TaskOperationInvalid(
            "只有待签收任务可以签收".into(),
        ));
    }
    if task.assignee_id.is_some() {
        return Err(WorkflowError::TaskOperationInvalid("任务已被签收".into()));
    }
    update_task_status(db, task, TASK_CLAIMED, Some(actor.user_id as i64), now).await?;
    let subjects = current_subjects(db, task).await?;
    for subject in subjects
        .iter()
        .filter(|subject| subject_matches_actor(subject, actor))
    {
        smw_task_subject::Entity::update_many()
            .col_expr(smw_task_subject::Column::SubjectStatus, Expr::value(2i16))
            .col_expr(
                smw_task_subject::Column::RespondedBy,
                Expr::value(actor.user_id as i64),
            )
            .col_expr(smw_task_subject::Column::RespondedMs, Expr::value(now))
            .col_expr(
                smw_task_subject::Column::Remark,
                Expr::value(Option::<String>::None),
            )
            .filter(smw_task_subject::Column::Id.eq(subject.id))
            .exec(db)
            .await?;
    }
    lock_task(db, task.id).await
}

pub async fn unclaim<C: ConnectionTrait>(
    db: &C,
    task: &smw_task::Model,
    actor: &ActorContext,
    now: i64,
) -> Result<smw_task::Model, WorkflowError> {
    if task.task_status != TASK_CLAIMED || task.assignee_id != Some(actor.user_id as i64) {
        return Err(WorkflowError::TaskOperationInvalid(
            "只有当前签收人可以取消签收".into(),
        ));
    }
    let result = smw_task::Entity::update_many()
        .col_expr(smw_task::Column::TaskStatus, Expr::value(TASK_PENDING))
        .col_expr(
            smw_task::Column::AssigneeId,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            smw_task::Column::ClaimedMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(smw_task::Column::Revision, Expr::value(task.revision + 1))
        .col_expr(smw_task::Column::UpdateMs, Expr::value(now))
        .filter(smw_task::Column::Id.eq(task.id))
        .filter(smw_task::Column::Revision.eq(task.revision))
        .exec(db)
        .await?;
    ensure_revision(result.rows_affected)?;
    smw_task_subject::Entity::update_many()
        .col_expr(smw_task_subject::Column::SubjectStatus, Expr::value(1i16))
        .col_expr(
            smw_task_subject::Column::RespondedBy,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            smw_task_subject::Column::RespondedMs,
            Expr::value(Option::<i64>::None),
        )
        .filter(smw_task_subject::Column::TaskId.eq(task.id))
        .filter(smw_task_subject::Column::RoundNo.eq(task.round_no))
        .filter(smw_task_subject::Column::RespondedBy.eq(actor.user_id as i64))
        .filter(smw_task_subject::Column::ResponseResult.is_null())
        .exec(db)
        .await?;
    lock_task(db, task.id).await
}

pub async fn record_vote<C: ConnectionTrait>(
    db: &C,
    task: &smw_task::Model,
    actor: &ActorContext,
    subjects: &[smw_task_subject::Model],
    vote: Vote,
    comment: Option<&str>,
    form_data: Value,
    now: i64,
) -> Result<(Vec<VoteRecord>, bool), WorkflowError> {
    let response_result = if vote == Vote::Approve { 1 } else { 2 };
    let matching: Vec<_> = subjects
        .iter()
        .filter(|subject| {
            subject.is_current
                && subject.round_no == task.round_no
                && subject.response_result.is_none()
                && subject_matches_actor(subject, actor)
        })
        .collect();
    if matching.is_empty() {
        let already = subjects.iter().any(|subject| {
            subject_matches_actor(subject, actor) && subject.response_result.is_some()
        });
        return if already {
            Err(WorkflowError::TaskAlreadyResponded(task.id.to_string()))
        } else {
            Err(WorkflowError::Forbidden)
        };
    }
    if task
        .assignee_id
        .is_some_and(|id| id != actor.user_id as i64)
    {
        return Err(WorkflowError::Forbidden);
    }

    // 同一用户通过多个角色候选时只投一票；更新所有匹配候选，保证待办状态一致。
    for subject in &matching {
        let result = smw_task_subject::Entity::update_many()
            .col_expr(smw_task_subject::Column::SubjectStatus, Expr::value(3i16))
            .col_expr(
                smw_task_subject::Column::RespondedBy,
                Expr::value(actor.user_id as i64),
            )
            .col_expr(smw_task_subject::Column::RespondedMs, Expr::value(now))
            .col_expr(
                smw_task_subject::Column::ResponseResult,
                Expr::value(response_result),
            )
            .filter(smw_task_subject::Column::Id.eq(subject.id))
            .filter(smw_task_subject::Column::ResponseResult.is_null())
            .exec(db)
            .await?;
        ensure_revision(result.rows_affected)?;
    }

    let result = smw_task::Entity::update_many()
        .col_expr(
            smw_task::Column::HandledBy,
            Expr::value(actor.user_id as i64),
        )
        .col_expr(smw_task::Column::HandledMs, Expr::value(now))
        .col_expr(smw_task::Column::HandleResult, Expr::value(response_result))
        .col_expr(smw_task::Column::HandleComment, Expr::value(comment))
        .col_expr(smw_task::Column::FormDataJson, Expr::value(form_data))
        .col_expr(smw_task::Column::Revision, Expr::value(task.revision + 1))
        .col_expr(smw_task::Column::UpdateMs, Expr::value(now))
        .filter(smw_task::Column::Id.eq(task.id))
        .filter(smw_task::Column::Revision.eq(task.revision))
        .exec(db)
        .await?;
    ensure_revision(result.rows_affected)?;

    let rows = smw_task_subject::Entity::find()
        .filter(smw_task_subject::Column::TaskId.eq(task.id))
        .filter(smw_task_subject::Column::ResponseResult.is_not_null())
        .all(db)
        .await?;
    let votes = rows
        .into_iter()
        .filter_map(|row| {
            let vote = match row.response_result? {
                1 => Vote::Approve,
                2 => Vote::Reject,
                _ => return None,
            };
            Some(VoteRecord {
                // 完成条件按候选主体计数；真实办理人单独保存在 responded_by，
                // 因而同一角色的多个用户不会重复计算多个候选票数。
                subject: format!("{}:{}", subject_kind_name(row.subject_kind), row.subject_id),
                round: row.round_no as u32,
                vote,
            })
        })
        .collect();
    Ok((votes, matching.len() > 1))
}

pub async fn finish_task<C: ConnectionTrait>(
    db: &C,
    task: &smw_task::Model,
    rejected: bool,
    result_code: i16,
    now: i64,
) -> Result<(), WorkflowError> {
    let status = if rejected {
        TASK_REJECTED
    } else {
        TASK_COMPLETED
    };
    smw_task::Entity::update_many()
        .col_expr(smw_task::Column::TaskStatus, Expr::value(status))
        .col_expr(smw_task::Column::HandleResult, Expr::value(result_code))
        .col_expr(smw_task::Column::UpdateMs, Expr::value(now))
        .filter(smw_task::Column::Id.eq(task.id))
        .filter(smw_task::Column::TaskStatus.is_in([TASK_PENDING, TASK_CLAIMED]))
        .exec(db)
        .await?;
    smw_task_subject::Entity::update_many()
        .col_expr(smw_task_subject::Column::IsCurrent, Expr::value(false))
        .filter(smw_task_subject::Column::TaskId.eq(task.id))
        .filter(smw_task_subject::Column::IsCurrent.eq(true))
        .filter(smw_task_subject::Column::ResponseResult.is_null())
        .exec(db)
        .await?;
    Ok(())
}

pub async fn advance_round<C: ConnectionTrait>(
    db: &C,
    task: &smw_task::Model,
    next_round: i32,
    targets: &[(i16, String)],
    id_for_subject: impl FnMut() -> Result<i64, WorkflowError>,
    now: i64,
) -> Result<(), WorkflowError> {
    smw_task_subject::Entity::update_many()
        .col_expr(smw_task_subject::Column::IsCurrent, Expr::value(false))
        .filter(smw_task_subject::Column::TaskId.eq(task.id))
        .filter(smw_task_subject::Column::RoundNo.eq(task.round_no))
        .filter(smw_task_subject::Column::IsCurrent.eq(true))
        .exec(db)
        .await?;
    smw_task::Entity::update_many()
        .col_expr(smw_task::Column::RoundNo, Expr::value(next_round))
        .col_expr(smw_task::Column::TaskStatus, Expr::value(TASK_PENDING))
        .col_expr(
            smw_task::Column::AssigneeId,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            smw_task::Column::ClaimedMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            smw_task::Column::HandledBy,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            smw_task::Column::HandledMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            smw_task::Column::HandleResult,
            Expr::value(Option::<i16>::None),
        )
        .col_expr(
            smw_task::Column::HandleComment,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            smw_task::Column::FormDataJson,
            Expr::value(Option::<Value>::None),
        )
        .col_expr(smw_task::Column::Revision, Expr::value(task.revision + 2))
        .col_expr(smw_task::Column::UpdateMs, Expr::value(now))
        .filter(smw_task::Column::Id.eq(task.id))
        .exec(db)
        .await?;
    let mut ids = id_for_subject;
    for (kind, subject_id) in targets {
        task_runtime::add_subject_with_source(
            db,
            ids()?,
            task.id,
            *kind,
            subject_id,
            next_round,
            1,
            1,
            now,
        )
        .await?;
    }
    Ok(())
}

pub async fn replace_candidates<C: ConnectionTrait>(
    db: &C,
    task: &smw_task::Model,
    targets: &[(i16, String)],
    source: i16,
    remark: Option<&str>,
    id_for_subject: impl FnMut() -> Result<i64, WorkflowError>,
    now: i64,
) -> Result<(), WorkflowError> {
    smw_task_subject::Entity::update_many()
        .col_expr(smw_task_subject::Column::IsCurrent, Expr::value(false))
        .col_expr(
            smw_task_subject::Column::SubjectStatus,
            Expr::value(task_runtime::SUBJECT_STATUS_INVALID),
        )
        .col_expr(smw_task_subject::Column::Remark, Expr::value(remark))
        .filter(smw_task_subject::Column::TaskId.eq(task.id))
        .filter(smw_task_subject::Column::RoundNo.eq(task.round_no))
        .filter(smw_task_subject::Column::IsCurrent.eq(true))
        .exec(db)
        .await?;
    smw_task::Entity::update_many()
        .col_expr(smw_task::Column::TaskStatus, Expr::value(TASK_PENDING))
        .col_expr(
            smw_task::Column::AssigneeId,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            smw_task::Column::ClaimedMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(smw_task::Column::Revision, Expr::value(task.revision + 1))
        .col_expr(smw_task::Column::UpdateMs, Expr::value(now))
        .filter(smw_task::Column::Id.eq(task.id))
        .exec(db)
        .await?;
    let mut ids = id_for_subject;
    for (kind, subject_id) in targets {
        task_runtime::add_subject_with_source(
            db,
            ids()?,
            task.id,
            *kind,
            subject_id,
            task.round_no,
            1,
            source,
            now,
        )
        .await?;
    }
    Ok(())
}

pub async fn append_candidates<C: ConnectionTrait>(
    db: &C,
    task: &smw_task::Model,
    targets: &[(i16, String)],
    source: i16,
    now: i64,
    id_for_subject: impl FnMut() -> Result<i64, WorkflowError>,
) -> Result<u64, WorkflowError> {
    let mut added = 0;
    let mut ids = id_for_subject;
    for (kind, subject_id) in targets {
        let exists = smw_task_subject::Entity::find()
            .filter(smw_task_subject::Column::TaskId.eq(task.id))
            .filter(smw_task_subject::Column::RoundNo.eq(task.round_no))
            .filter(smw_task_subject::Column::SubjectKind.eq(*kind))
            .filter(smw_task_subject::Column::SubjectId.eq(subject_id))
            .one(db)
            .await?;
        if exists.is_some() {
            continue;
        }
        task_runtime::add_subject_with_source(
            db,
            ids()?,
            task.id,
            *kind,
            subject_id,
            task.round_no,
            1,
            source,
            now,
        )
        .await?;
        added += 1;
    }
    Ok(added)
}

pub async fn remove_candidates<C: ConnectionTrait>(
    db: &C,
    task: &smw_task::Model,
    targets: &[(i16, String)],
    now: i64,
) -> Result<u64, WorkflowError> {
    if targets.is_empty() {
        return Err(WorkflowError::TaskOperationInvalid(
            "减签至少指定一个主体".into(),
        ));
    }
    let mut removed = 0;
    for (kind, subject_id) in targets {
        let result = smw_task_subject::Entity::update_many()
            .col_expr(smw_task_subject::Column::IsCurrent, Expr::value(false))
            .col_expr(smw_task_subject::Column::SubjectStatus, Expr::value(4i16))
            .col_expr(smw_task_subject::Column::UpdateMs, Expr::value(now))
            .filter(smw_task_subject::Column::TaskId.eq(task.id))
            .filter(smw_task_subject::Column::RoundNo.eq(task.round_no))
            .filter(smw_task_subject::Column::SubjectKind.eq(*kind))
            .filter(smw_task_subject::Column::SubjectId.eq(subject_id))
            .filter(smw_task_subject::Column::IsCurrent.eq(true))
            .filter(smw_task_subject::Column::ResponseResult.is_null())
            .exec(db)
            .await?;
        removed += result.rows_affected;
    }
    if removed == 0 {
        return Err(WorkflowError::TaskOperationInvalid(
            "没有可移除的未响应候选".into(),
        ));
    }
    let remaining = current_subjects(db, task).await?;
    if remaining
        .iter()
        .filter(|subject| subject.response_result.is_none())
        .count()
        == 0
    {
        return Err(WorkflowError::TaskOperationInvalid(
            "减签后不能没有有效候选".into(),
        ));
    }
    Ok(removed)
}

pub async fn audit<C: ConnectionTrait>(
    db: &C,
    id: i64,
    app_code: &str,
    instance_id: i64,
    task: &smw_task::Model,
    command_record_id: i64,
    operation: TaskOperation,
    actor: &ActorContext,
    reason: Option<&str>,
    before: Value,
    after: Value,
    detail: Value,
    now: i64,
) -> Result<(), WorkflowError> {
    smw_audit_log::ActiveModel {
        id: sea_orm::ActiveValue::Set(id),
        app_code: sea_orm::ActiveValue::Set(app_code.into()),
        instance_id: sea_orm::ActiveValue::Set(Some(instance_id)),
        definition_id: sea_orm::ActiveValue::Set(None),
        definition_version_id: sea_orm::ActiveValue::Set(Some(task.definition_version_id)),
        task_id: sea_orm::ActiveValue::Set(Some(task.id)),
        job_id: sea_orm::ActiveValue::Set(None),
        command_record_id: sea_orm::ActiveValue::Set(Some(command_record_id)),
        audit_category: sea_orm::ActiveValue::Set(3i16),
        audit_action: sea_orm::ActiveValue::Set(operation.code().into()),
        actor_id: sea_orm::ActiveValue::Set(actor.user_id as i64),
        actor_subject: sea_orm::ActiveValue::Set(Some(actor.primary_subject())),
        source: sea_orm::ActiveValue::Set("task_command".into()),
        reason: sea_orm::ActiveValue::Set(reason.map(str::to_string)),
        before_json: sea_orm::ActiveValue::Set(Some(before)),
        after_json: sea_orm::ActiveValue::Set(Some(after)),
        detail_json: sea_orm::ActiveValue::Set(Some(detail)),
        trace_id: sea_orm::ActiveValue::Set(None),
        occurred_ms: sea_orm::ActiveValue::Set(now),
        creater_id: sea_orm::ActiveValue::Set(actor.user_id as i64),
        create_ms: sea_orm::ActiveValue::Set(now),
        updater_id: sea_orm::ActiveValue::Set(actor.user_id as i64),
        update_ms: sea_orm::ActiveValue::Set(now),
    }
    .insert(db)
    .await?;
    Ok(())
}

pub fn subject_snapshots(subjects: &[smw_task_subject::Model]) -> Vec<Value> {
    subjects.iter().map(|subject| json!({
        "subject": format!("{}:{}", subject_kind_name(subject.subject_kind), subject.subject_id),
        "round_no": subject.round_no,
        "status": subject.subject_status,
        "is_current": subject.is_current,
        "responded_by": subject.responded_by.map(|id| id.to_string()),
        "response_result": subject.response_result,
        "remark": subject.remark,
    })).collect()
}

pub fn task_snapshot(task: &smw_task::Model) -> Value {
    json!({
        "id": task.id.to_string(),
        "status": task.task_status,
        "round_no": task.round_no,
        "assignee_id": task.assignee_id.map(|id| id.to_string()),
        "handled_by": task.handled_by.map(|id| id.to_string()),
        "handle_result": task.handle_result,
        "revision": task.revision,
    })
}

pub fn subject_matches_actor(subject: &smw_task_subject::Model, actor: &ActorContext) -> bool {
    actor.subjects.contains(&format!(
        "{}:{}",
        subject_kind_name(subject.subject_kind),
        subject.subject_id
    ))
}

async fn update_task_status<C: ConnectionTrait>(
    db: &C,
    task: &smw_task::Model,
    status: i16,
    assignee: Option<i64>,
    now: i64,
) -> Result<(), WorkflowError> {
    let result = smw_task::Entity::update_many()
        .col_expr(smw_task::Column::TaskStatus, Expr::value(status))
        .col_expr(smw_task::Column::AssigneeId, Expr::value(assignee))
        .col_expr(smw_task::Column::ClaimedMs, Expr::value(now))
        .col_expr(smw_task::Column::Revision, Expr::value(task.revision + 1))
        .col_expr(smw_task::Column::UpdateMs, Expr::value(now))
        .filter(smw_task::Column::Id.eq(task.id))
        .filter(smw_task::Column::Revision.eq(task.revision))
        .exec(db)
        .await?;
    ensure_revision(result.rows_affected)
}

fn ensure_revision(rows: u64) -> Result<(), WorkflowError> {
    if rows == 1 {
        Ok(())
    } else {
        Err(WorkflowError::RevisionConflict)
    }
}

#[cfg(test)]
mod remind_tests {
    use super::remind_targets;
    use smw_api::mo::{smw_task, smw_task_subject};

    fn task_with_assignee(assignee_id: Option<i64>) -> smw_task::Model {
        smw_task::Model {
            assignee_id,
            ..Default::default()
        }
    }

    fn subject(kind: i16, id: &str) -> smw_task_subject::Model {
        smw_task_subject::Model {
            subject_kind: kind,
            subject_id: id.to_string(),
            ..Default::default()
        }
    }

    fn responded(mut subject: smw_task_subject::Model) -> smw_task_subject::Model {
        subject.response_result = Some(1);
        subject
    }

    /// 签收前广播候选池；签收后按「还没给出结论的人」出清单，签收人自己在内
    /// ——签收不等于办理，`response_result` 仍为空。
    #[test]
    fn remind_targets_follow_pending_subjects() {
        let subjects = vec![subject(2, "7"), subject(3, "1001")];
        assert_eq!(
            remind_targets(&task_with_assignee(None), &subjects),
            (
                vec!["role:7".to_string(), "org:1001".to_string()],
                "candidates"
            )
        );
        assert_eq!(
            remind_targets(&task_with_assignee(Some(88)), &subjects),
            (
                vec!["role:7".to_string(), "org:1001".to_string()],
                "pending_assignees"
            )
        );
    }

    /// 会签/加签：已办理的人被排除，未办理的签收人全部收到；不再只剩一个人。
    #[test]
    fn remind_targets_cover_every_pending_assignee() {
        let subjects = vec![
            responded(subject(1, "88")),
            subject(1, "89"),
            subject(1, "90"),
        ];
        assert_eq!(
            remind_targets(&task_with_assignee(Some(88)), &subjects),
            (
                vec!["user:89".to_string(), "user:90".to_string()],
                "pending_assignees"
            )
        );
    }

    /// 没有可催的主体时退回签收人；连签收人都没有就返回空，调用方跳过投递。
    #[test]
    fn remind_targets_fall_back_to_assignee() {
        let subjects = vec![responded(subject(1, "88"))];
        assert_eq!(
            remind_targets(&task_with_assignee(Some(88)), &subjects),
            (vec!["user:88".to_string()], "assignee")
        );
        assert_eq!(
            remind_targets(&task_with_assignee(None), &subjects),
            (Vec::new(), "none")
        );
    }
}
