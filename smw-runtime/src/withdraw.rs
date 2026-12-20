//! 发起人撤回：本人把还在流程里的单据整单作废。
//!
//! ## 与管理员「撤销」的分工
//!
//! `admin::InstanceAdminAction::Cancel` 是**管控动作**：权限点在管理组，能撤任何人的单子，
//! 用于代运营收拾错单。这里是**发起人自助动作**：权限点在办理组，但运行时会核
//! 「操作人 == 实例发起人」，越权一律 `Forbidden`。两条路径终态相同（实例状态 5），
//! 但命令类型、审计来源、原因文案分开记，事后能分清是本人撤回还是管理员撤销。
//!
//! ## 什么时候允许撤回
//!
//! 主流 OA 有两套口径：钉钉类「流程没结束就能撤」，飞书类「有人审过就只能退回到发起人」。
//! 两套的差别不是口味，而是审计责任：单据已经有人签过字，发起人单方面作废会抹掉
//! 一段真实发生过的审批事实。所以这里取交集：
//!
//! 1. 实例仍在流转（状态 1 运行 / 2 挂起 / 7 卡住）；
//! 2. **且** 满足其一：
//!    - 还没有任何人工环节给出过结论（没人签过字，撤回无人受损）；
//!    - 单据已经退回发起人本人手上（活跃任务里有本人待办）——此时撤回等价于
//!      「放弃重提」，是本人处置自己的单子，同样合理。
//!
//! 已有人审过且单据不在本人手上时不允许撤回：让审批人「退回到发起人」，或由管理员
//! 「终止」。错误文案直接给出这两条出路，不让调用方猜。
//!
//! ## 落地动作
//!
//! 实例置终态 → 取消在途计时器 → 递归取消子流程 → 在途任务置 5（已取消）→ 写审计。
//! 命令台账与实例更新同一事务，`command_id` 可安全重试。撤回后向在途办理人发一条
//! 「发起人已撤回」的通知（`smw.instance.withdraw`），让停在待办里的人知道不用再审了。

use sea_orm::sea_query::Expr;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder,
};
use serde_json::json;
use smw_api::mo::{smw_audit_log, smw_instance, smw_task, smw_task_subject};

use crate::actor::ActorContext;
use crate::clock::{Clock, IdGenerator};
use crate::command::{request_fingerprint, validate_command_id};
use crate::error::WorkflowError;
use crate::runtime::{CommandOutcome, WorkflowRuntime};
use crate::store::{self, NewCommand};

/// 命令类型：25 = 发起人撤回（20–24 已被实例管控占用）。
pub const WITHDRAW_COMMAND_TYPE: i16 = 25;

/// 撤回动作的审计编码。
pub const WITHDRAW_AUDIT_ACTION: &str = "WITHDRAW";

/// 实例终态、任务态统一取 task_runtime 的具名常量，避免同一语义出现第二份数字。
use crate::task_runtime::{
    INSTANCE_STATUS_CANCELLED as STATUS_CANCELLED, TASK_COMPLETED as TASK_STATUS_DONE,
    TASK_REJECTED as TASK_STATUS_REJECTED,
};

#[derive(Debug, Clone, serde::Serialize)]
pub struct WithdrawCommand {
    pub command_id: String,
    #[serde(default)]
    pub reason: String,
}

/// 一次扫描的结果：在途任务、收件主体、是否已有人签过字、单据是否在本人手上。
struct TaskScan {
    active: Vec<smw_task::Model>,
    targets: Vec<String>,
    pending_task_names: Vec<String>,
    handled: bool,
    initiator_holds_task: bool,
}

/// 扫一遍实例的任务：撤回判定与撤回通知的收件人都需要这份事实，避免两处各写一遍。
async fn scan_tasks<DB: ConnectionTrait>(
    db: &DB,
    instance: &smw_instance::Model,
    initiator_id: i64,
) -> Result<TaskScan, WorkflowError> {
    let tasks = smw_task::Entity::find()
        .filter(smw_task::Column::InstanceId.eq(instance.id))
        .order_by_asc(smw_task::Column::Id)
        .all(db)
        .await?;
    let active: Vec<smw_task::Model> = tasks
        .iter()
        .filter(|task| matches!(task.task_status, 1 | 2))
        .cloned()
        .collect();
    let handled = tasks
        .iter()
        .any(|task| is_third_party_decision(task.task_status, task.handled_by, initiator_id));

    let mut targets: Vec<String> = Vec::new();
    let mut pending_task_names: Vec<String> = Vec::new();
    let mut initiator_holds_task = false;
    for task in &active {
        if task.assignee_id == Some(initiator_id) {
            initiator_holds_task = true;
        }
        let subjects = smw_task_subject::Entity::find()
            .filter(smw_task_subject::Column::TaskId.eq(task.id))
            .all(db)
            .await?;
        // 本人待办也算「单据在本人手上」：申请人环节被退回后，主体就是发起人自己。
        if subjects.iter().any(|subject| {
            subject.subject_kind == 1 && subject.subject_id == initiator_id.to_string()
        }) {
            initiator_holds_task = true;
        }
        pending_task_names.push(task.task_name.clone());
        for subject in subjects
            .iter()
            .filter(|subject| subject.response_result.is_none())
        {
            let text = crate::task_ops::subject_text(subject);
            if !targets.contains(&text) {
                targets.push(text);
            }
        }
    }
    Ok(TaskScan {
        active,
        targets,
        pending_task_names,
        handled,
        initiator_holds_task,
    })
}

/// 撤回收件人：去掉发起人本人，其余原样保留。
///
/// 单据退回发起人手上时，在途任务的主体就是本人，此时不该给本人发「流程已撤回」；
/// 但如果并行分支上还有别人在办，那条通知仍然要发，所以按主体过滤而不是整单丢弃。
fn notice_targets(targets: &[String], initiator_id: i64) -> Vec<String> {
    let self_target = format!("user:{initiator_id}");
    targets
        .iter()
        .filter(|target| target.as_str() != self_target)
        .cloned()
        .collect()
}

/// 撤回闸门的只读版：详情页据此显示「能不能撤、不能撤为什么」。
///
/// 判定的唯一事实源仍然是 `check_withdraw_allowed`；这里只是把它连同状态、身份
/// 一起翻译成一句给人看的话，避免前端自己拼条件拼出第三套口径。
pub async fn inspect_withdrawable<DB: ConnectionTrait>(
    db: &DB,
    instance: &smw_instance::Model,
    actor: &ActorContext,
) -> Result<serde_json::Value, WorkflowError> {
    let is_initiator = instance.creater_id == actor.user_id as i64;
    let blocked = if !is_initiator {
        Some("只有发起人本人可以撤回".to_string())
    } else if !matches!(instance.instance_status, 1 | 2 | 7) {
        Some(format!(
            "流程已结束（状态 {}），无需撤回",
            instance.instance_status
        ))
    } else {
        let scan = scan_tasks(db, instance, instance.creater_id).await?;
        check_withdraw_allowed(scan.handled, scan.initiator_holds_task)
            .err()
            .map(str::to_string)
    };
    Ok(json!({
        "initiator_id": instance.creater_id.to_string(),
        "is_initiator": is_initiator,
        "allowed": blocked.is_none(),
        "blocked_reason": blocked,
    }))
}

/// 一条已完成任务是否算「有第三方签过字」。
///
/// 发起人提交申请时，引擎会给发起环节落一条 `status=3, handled_by=发起人本人` 的任务；
/// 那是**本人提交动作**，不是审批意见，不能算进「有人审过」——否则任何单据一提交就
/// 永远撤不回来。系统自动完成的任务（`handled_by=None`）同理不算。
fn is_third_party_decision(task_status: i16, handled_by: Option<i64>, initiator_id: i64) -> bool {
    // 审批人「驳回」也是一次人工结论：单据若被退到别的节点继续流转，
    // 发起人单方面作废同样会抹掉那段事实，因此和「通过」一样算签字。
    matches!(task_status, TASK_STATUS_DONE | TASK_STATUS_REJECTED)
        && matches!(handled_by, Some(handled) if handled != initiator_id)
}

/// 撤回闸门：已有人签过字、单据又不在本人手上时不许撤回。
///
/// 抽成纯函数是为了能单测——库里造「有人审过但单子已流转走」的状态很啰嗦，
/// 而这两种输入的组合才是口径本身。
pub fn check_withdraw_allowed(
    handled: bool,
    initiator_holds_task: bool,
) -> Result<(), &'static str> {
    if handled && !initiator_holds_task {
        return Err("已有审批人处理过该单据，撤回会作废已完成的审批记录：\
             请让审批人「退回到发起人」，或由管理员「终止」该流程");
    }
    Ok(())
}

/// 撤回结果：命令结果 + 给消息中心的载荷（投递在事务提交后由服务层做）。
pub struct WithdrawOutcome {
    pub outcome: CommandOutcome,
    /// `None` 表示没有在途办理人可通知（例如单据停在发起人自己手上）。
    pub notice: Option<serde_json::Value>,
}

/// 撤回载荷：字段与 `smw.instance.withdraw` 模板的 labels 一一对应。
#[derive(Debug, Clone, serde::Serialize)]
struct WithdrawNotice {
    app_code: String,
    instance_id: String,
    process_key: String,
    business_key: Option<String>,
    reason: String,
    withdraw_ms: i64,
    operator_id: String,
    /// 在途办理主体（`user:1` / `role:7` / `org:1001`）：撤回后不该再审单的人。
    targets: Vec<String>,
    /// 在途任务名，合并成一句话给文案用。
    pending_task_names: Vec<String>,
}

pub async fn execute_withdraw<C: Clock, I: IdGenerator, DB: ConnectionTrait>(
    runtime: &WorkflowRuntime<C, I>,
    db: &DB,
    app_code: &str,
    instance_id: i64,
    command: WithdrawCommand,
    actor: &ActorContext,
) -> Result<WithdrawOutcome, WorkflowError> {
    validate_command_id(&command.command_id)
        .map_err(|error| WorkflowError::InvalidDefinition(error.to_string()))?;
    let payload_hash = request_fingerprint(&command)?;
    if let Some(existing) = store::find_command(db, app_code, &command.command_id).await? {
        return replay(existing, &payload_hash);
    }
    let now = runtime.now_ms_for_worker();
    let command_record = store::insert_command(
        db,
        NewCommand {
            id: runtime.next_id_for_admin()?,
            app_code,
            command_id: &command.command_id,
            command_type: WITHDRAW_COMMAND_TYPE,
            expected_revision: None,
            payload_hash: &payload_hash,
            request_json: serde_json::to_value(&command)?,
            operator_id: actor.user_id as i64,
            actor_subjects: &actor.subjects.iter().cloned().collect::<Vec<_>>(),
            source: "initiator_withdraw",
            now_ms: now,
        },
    )
    .await?
    .ok_or(WorkflowError::CommandInProgress)?;

    let instance = store::lock_instance(db, instance_id).await?;
    if instance.app_code != app_code {
        return Err(WorkflowError::AppDomainForbidden(app_code.into()));
    }
    // 只有发起人本人。管理员走 `/smw/instance/{id}/cancel`，两条路径不互相兜底。
    if instance.creater_id != actor.user_id as i64 {
        return Err(WorkflowError::Forbidden);
    }
    if !matches!(instance.instance_status, 1 | 2 | 7) {
        return Err(WorkflowError::InvalidInstanceState(format!(
            "实例状态 {} 已结束，无法撤回",
            instance.instance_status
        )));
    }

    let scan = scan_tasks(db, &instance, actor.user_id as i64).await?;
    let active = &scan.active;

    // 已有人签过字、单据又不在本人手上 → 不允许撤回，指明两条出路。
    if let Err(detail) = check_withdraw_allowed(scan.handled, scan.initiator_holds_task) {
        return Err(WorkflowError::TaskOperationInvalid(detail.into()));
    }

    let reason = if command.reason.trim().is_empty() {
        "发起人撤回".to_string()
    } else {
        command.reason.trim().to_string()
    };

    let active_states: Vec<String> = serde_json::from_value::<
        crate::smw_core::engine::MachineSnapshot,
    >(instance.current_state_json.clone())?
    .active
    .into_iter()
    .collect();

    let changed = smw_instance::Entity::update_many()
        .col_expr(
            smw_instance::Column::InstanceStatus,
            Expr::value(STATUS_CANCELLED),
        )
        .col_expr(
            smw_instance::Column::ActiveBusinessKey,
            Expr::value(Option::<String>::None),
        )
        .col_expr(smw_instance::Column::EndedMs, Expr::value(Some(now)))
        .col_expr(
            smw_instance::Column::EndReason,
            Expr::value(Some(reason.clone())),
        )
        .col_expr(
            smw_instance::Column::StuckSinceMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            smw_instance::Column::SuspendReason,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            smw_instance::Column::Revision,
            Expr::value(instance.revision + 1),
        )
        .col_expr(smw_instance::Column::UpdateMs, Expr::value(now))
        .col_expr(
            smw_instance::Column::UpdaterId,
            Expr::value(actor.user_id as i64),
        )
        .filter(smw_instance::Column::Id.eq(instance.id))
        .filter(smw_instance::Column::Revision.eq(instance.revision))
        .exec(db)
        .await?;
    if changed.rows_affected != 1 {
        return Err(WorkflowError::RevisionConflict);
    }

    crate::subprocess::propagate_parent_cancellation(db, &instance, now, || {
        runtime.next_id_for_admin()
    })
    .await?;
    for state_id in &active_states {
        crate::timers::cancel_state_timers(db, instance.id, state_id, now).await?;
        // 与「状态出边」共用同一份绑定（i16），否则同一条 SQL 两处参数宽度不一致，
        // 预编译语句会被写成 int4 而列是 INT2，见 task_runtime::cancel_state_tasks。
        crate::task_runtime::cancel_state_tasks(db, instance.id, state_id, now).await?;
    }

    let after = json!({
        "status": STATUS_CANCELLED,
        "reason": reason,
        "cancelled_tasks": active.iter().map(|task| task.id.to_string()).collect::<Vec<_>>(),
    });
    smw_audit_log::ActiveModel {
        id: sea_orm::ActiveValue::Set(runtime.next_id_for_admin()?),
        app_code: sea_orm::ActiveValue::Set(app_code.into()),
        instance_id: sea_orm::ActiveValue::Set(Some(instance.id)),
        definition_id: sea_orm::ActiveValue::Set(Some(instance.definition_id)),
        definition_version_id: sea_orm::ActiveValue::Set(Some(instance.definition_version_id)),
        task_id: sea_orm::ActiveValue::Set(None),
        job_id: sea_orm::ActiveValue::Set(None),
        command_record_id: sea_orm::ActiveValue::Set(Some(command_record.id)),
        audit_category: sea_orm::ActiveValue::Set(2i16),
        audit_action: sea_orm::ActiveValue::Set(WITHDRAW_AUDIT_ACTION.into()),
        actor_id: sea_orm::ActiveValue::Set(actor.user_id as i64),
        actor_subject: sea_orm::ActiveValue::Set(Some(actor.primary_subject())),
        source: sea_orm::ActiveValue::Set("initiator_withdraw".into()),
        reason: sea_orm::ActiveValue::Set(Some(reason.clone())),
        before_json: sea_orm::ActiveValue::Set(Some(json!({
            "status": instance.instance_status,
            "revision": instance.revision,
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
        "status": STATUS_CANCELLED,
        "audit_action": WITHDRAW_AUDIT_ACTION,
        "cancelled_task_ids": active.iter().map(|task| task.id.to_string()).collect::<Vec<_>>(),
    });
    store::finish_command(db, &command_record, instance.id, result.clone(), now).await?;

    // 撤回通知只发给「别人」：单据退回本人手上时不该收到「你的流程被撤回」。
    // 过滤掉本人主体后再判断有没有收件人——并行的另一条分支还有人办，就只通知那些人。
    let notice_targets = notice_targets(&scan.targets, actor.user_id as i64);
    let notice = if notice_targets.is_empty() {
        None
    } else {
        Some(serde_json::to_value(WithdrawNotice {
            app_code: app_code.to_string(),
            instance_id: instance.id.to_string(),
            process_key: instance.process_key.clone(),
            business_key: instance.business_key.clone(),
            reason,
            withdraw_ms: now,
            operator_id: actor.user_id.to_string(),
            targets: notice_targets,
            pending_task_names: scan.pending_task_names,
        })?)
    };

    Ok(WithdrawOutcome {
        outcome: CommandOutcome {
            result,
            replayed: false,
        },
        notice,
    })
}

fn replay(
    existing: smw_api::mo::smw_command::Model,
    hash: &str,
) -> Result<WithdrawOutcome, WorkflowError> {
    crate::command::ensure_same_request(&existing.payload_hash, hash)
        .map_err(|_| WorkflowError::CommandPayloadMismatch)?;
    if existing.command_status == 1 {
        Ok(WithdrawOutcome {
            outcome: CommandOutcome {
                result: existing
                    .result_json
                    .ok_or_else(|| WorkflowError::Serialization("命令缺少结果".into()))?,
                replayed: true,
            },
            // 重放不重发通知：首次执行的投递已经做过，再发就是重复打扰。
            notice: None,
        })
    } else {
        Err(WorkflowError::CommandInProgress)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notice_never_targets_the_initiator_alone() {
        // 单据退回本人手上：唯一收件人就是本人 → 不发通知
        assert!(notice_targets(&["user:2".into()], 2).is_empty());
        // 并行分支还有别人在办 → 只发给别人，个人收件人里不含本人
        let targets = vec!["user:2".into(), "user:1".into(), "role:7".into()];
        assert_eq!(
            notice_targets(&targets, 2),
            vec!["user:1".to_string(), "role:7".to_string()]
        );
        // 别人的单据不受影响
        assert_eq!(notice_targets(&["user:9".into()], 2), vec!["user:9".to_string()]);
    }

    #[test]
    fn withdraw_allowed_when_nobody_has_signed() {
        assert!(check_withdraw_allowed(false, false).is_ok());
        assert!(check_withdraw_allowed(false, true).is_ok());
    }

    #[test]
    fn withdraw_allowed_when_document_is_back_on_initiator() {
        // 审批人审过、又退回发起人：撤回等价「放弃重提」，是本人处置自己的单子。
        assert!(check_withdraw_allowed(true, true).is_ok());
    }

    #[test]
    fn withdraw_refused_when_signed_and_moved_on() {
        let error = check_withdraw_allowed(true, false).expect_err("有人签过字且单子已流转");
        // 错误文案必须给出两条出路，否则调用方只能猜。
        assert!(error.contains("退回到发起人"));
        assert!(error.contains("终止"));
    }

    #[test]
    fn initiator_self_submit_is_not_a_signature() {
        // 发起人自己提交申请落的那条 task（status=3、handled_by=本人）不算别人签过字。
        assert!(!is_third_party_decision(3, Some(2), 2));
        // 别人审过才算。
        assert!(is_third_party_decision(3, Some(7), 2));
        // 未完成、系统自动完成（handled_by=None）都不算。
        assert!(!is_third_party_decision(1, None, 2));
        assert!(!is_third_party_decision(3, None, 2));
        // 审批人驳回（status=4）也是一次人工结论，算别人签过字。
        assert!(is_third_party_decision(4, Some(7), 2));
        assert!(!is_third_party_decision(4, Some(2), 2));
    }
}
