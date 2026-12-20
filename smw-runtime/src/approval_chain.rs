//! 单据审批链：给"办这张单的人"看的业务视图，不是引擎轨迹。
//!
//! 引擎侧已经有了 `smw_transition`（每一次状态跳转，带守卫轨迹、变量差异，
//! 用于运维回放）。那份数据回答的是"引擎做了什么"，而业务用户要问的是
//! "这单现在走到哪一步、前面谁批了、说了什么、填了什么"。
//!
//! 所以这里另建一个只读读模型：以**已办理的任务**为主干（环节名、办理人、
//! 结论、意见、表单），把退回、催办、转办这类动作挂成旁支，两头分别是发起
//! 和结束。它不复制状态、不缓存，每次按库现算，和待办、实例详情口径一致。

use serde_json::{Value, json};
use smw_api::mo::{smw_audit_log, smw_instance, smw_task, smw_task_subject};

use crate::actor::ActorContext;
use crate::error::WorkflowError;
use crate::task_ops::subject_kind_name;
use crate::task_runtime::{TASK_CLAIMED, TASK_COMPLETED, TASK_PENDING, TASK_REJECTED};

/// 审计分类 3 = 人工任务动作。审批链只取这一类，避免把定义变更、作业重试
/// 之类与"这单怎么走"无关的记录混进时间线。
const AUDIT_TASK_CATEGORY: i16 = 3;

/// 单条旁支动作在时间线上的文案。`COMPLETE` 不在这里——办结本身已经由任务
/// 节点承载，再记一条会重复；`UNCLAIM` 属于误操作修正，不占时间线。
fn action_label(action: &str) -> Option<&'static str> {
    match action {
        "CLAIM" => Some("签收"),
        "RETURN" => Some("退回"),
        "ADMIN_RETURN" => Some("管理员强制退回"),
        "REMIND" => Some("催办"),
        "TRANSFER" => Some("转办"),
        "DELEGATE" => Some("委派"),
        "ADD_SIGN" => Some("加签"),
        "REMOVE_SIGN" => Some("减签"),
        "REASSIGN" => Some("管理员改派"),
        _ => None,
    }
}

fn task_status_text(status: i16) -> &'static str {
    match status {
        TASK_PENDING => "待签收",
        TASK_CLAIMED => "已签收",
        TASK_COMPLETED => "已通过",
        TASK_REJECTED => "已驳回",
        _ => "已取消/关闭",
    }
}

fn instance_status_text(status: i16) -> &'static str {
    match status {
        1 => "进行中",
        2 => "已挂起",
        3 => "已完成",
        4 => "已失败",
        5 => "已取消",
        6 => "已终止",
        7 => "卡住待处理",
        _ => "未知状态",
    }
}

/// 该任务在审批链上对外的样子：候选主体按轮次收敛成一行，办理结果与表单
/// 一并带出，前端不需要再为每个任务查一次详情。
fn task_node(
    task: &smw_task::Model,
    subjects: &[smw_task_subject::Model],
    sensitive_paths: &[String],
) -> Value {
    let current: Vec<String> = subjects
        .iter()
        .filter(|subject| subject.task_id == task.id && subject.round_no == task.round_no)
        .map(|subject| {
            format!(
                "{}:{}",
                subject_kind_name(subject.subject_kind),
                subject.subject_id
            )
        })
        .collect();
    // 审批链是业务视角：能打开这条链路的人（发起人、各环节办理人、当前主体、管理员）
    // 就是来审这张单子的人，节点表单必须原值呈现，否则审批无从判断。`sensitive_paths`
    // 只约束观测面（命令请求存档、审计 before/after/detail）。
    let form = task.form_data_json.clone().unwrap_or(Value::Null);
    let _ = sensitive_paths;
    let at_ms = task
        .handled_ms
        .or(task.claimed_ms)
        .unwrap_or(task.create_ms);
    json!({
        "kind": "task",
        "at_ms": at_ms,
        "task_id": task.id.to_string(),
        "task_definition_id": task.task_definition_id,
        "title": task.task_name,
        "state_id": task.state_id,
        "round_no": task.round_no,
        "status": task.task_status,
        "status_text": task_status_text(task.task_status),
        // 办理结论只在已办理时才有意义；1=通过 2=驳回，由任务表统一口径给出。
        "result": task.handle_result,
        "result_text": match task.handle_result {
            Some(1) => Some("通过"),
            Some(2) => Some("驳回"),
            _ => None,
        },
        "actor_id": task.handled_by.map(|id| id.to_string()),
        "claimed_ms": task.claimed_ms,
        "handled_ms": task.handled_ms,
        "comment": task.handle_comment,
        "form": form,
        "subjects": current,
    })
}

/// 组装审批链。入参都是已查好的行，保持纯函数以便单测。
pub fn build_chain(
    instance: &smw_instance::Model,
    tasks: &[smw_task::Model],
    subjects: &[smw_task_subject::Model],
    audits: &[smw_audit_log::Model],
    sensitive_paths: &[String],
) -> Value {
    let mut nodes: Vec<Value> = Vec::new();
    nodes.push(json!({
        "kind": "start",
        "at_ms": instance.started_ms,
        "title": "发起申请",
        "actor_id": instance.creater_id.to_string(),
        "business_key": instance.business_key,
        "process_key": instance.process_key,
    }));

    for task in tasks {
        let mut node = task_node(task, subjects, sensitive_paths);
        if !task.form_data_json.as_ref().is_some_and(Value::is_object) {
            node["form"] = Value::Null;
        }
        nodes.push(node);
    }

    for audit in audits {
        if audit.audit_category != AUDIT_TASK_CATEGORY {
            continue;
        }
        let Some(label) = action_label(&audit.audit_action) else {
            continue;
        };
        // 催办的目标人写在 detail.notification.notice.targets 里，属于下游
        // 消息中心的载荷；审批链只保留"谁催了、为什么"，目标人由消息中心追踪。
        nodes.push(json!({
            "kind": "action",
            "at_ms": audit.occurred_ms,
            "title": label,
            "action": audit.audit_action,
            "actor_id": audit.actor_id.to_string(),
            "reason": audit.reason,
            "task_id": audit.task_id.map(|id| id.to_string()),
        }));
    }

    if instance.ended_ms.is_some() || instance.instance_status >= 3 {
        nodes.push(json!({
            "kind": "end",
            "at_ms": instance.ended_ms.unwrap_or(instance.last_transition_ms.unwrap_or(instance.update_ms)),
            "title": instance_status_text(instance.instance_status),
            "status": instance.instance_status,
            "reason": instance.end_reason,
        }));
    }

    // 时间线按发生时间正序；同一毫秒内保持"发起 → 任务 → 动作 → 结束"的稳定次序，
    // 避免前端两次渲染顺序不同。
    let weight = |node: &Value| match node["kind"].as_str() {
        Some("start") => 0,
        Some("task") => 1,
        Some("action") => 2,
        _ => 3,
    };
    nodes.sort_by(|left, right| {
        let left_at = left["at_ms"].as_i64().unwrap_or(i64::MAX);
        let right_at = right["at_ms"].as_i64().unwrap_or(i64::MAX);
        left_at
            .cmp(&right_at)
            .then(weight(left).cmp(&weight(right)))
    });

    json!({
        "instance_id": instance.id.to_string(),
        "app_code": instance.app_code,
        "process_key": instance.process_key,
        "business_key": instance.business_key,
        "definition_version": instance.version_no,
        "status": instance.instance_status,
        "status_text": instance_status_text(instance.instance_status),
        "started_ms": instance.started_ms,
        "ended_ms": instance.ended_ms,
        "nodes": nodes,
    })
}

/// 谁能看这单的审批链：发起人，或任何一轮任务的候选/签收/办理过的人。
///
/// 与任务详情用同一把尺子（`task_query::task_detail` 的可见性判定），避免
/// "列表点得开、审批链打不开"这种割裂。运维视角看全量走实例详情与流转轨迹，
/// 那条路挂的是流程实例管理权限，不该成为业务用户读审批链的旁路。
fn visible_to(
    instance: &smw_instance::Model,
    tasks: &[smw_task::Model],
    subjects: &[smw_task_subject::Model],
    actor: &ActorContext,
) -> bool {
    let user_id = actor.user_id as i64;
    if instance.creater_id == user_id {
        return true;
    }
    tasks.iter().any(|task| {
        task.assignee_id == Some(user_id)
            || task.handled_by == Some(user_id)
            || subjects.iter().any(|subject| {
                subject.task_id == task.id
                    && (subject.responded_by == Some(user_id)
                        || actor.subjects.contains(&format!(
                            "{}:{}",
                            subject_kind_name(subject.subject_kind),
                            subject.subject_id
                        )))
            })
    })
}

/// 读库入口：查快照、做可见性校验、组装审批链。
pub async fn approval_chain<C: sea_orm::ConnectionTrait>(
    db: &C,
    app_code: &str,
    instance_id: i64,
    actor: &ActorContext,
) -> Result<Value, WorkflowError> {
    use sea_orm::{ColumnTrait, EntityTrait, QueryFilter, QueryOrder};

    let instance = smw_instance::Entity::find_by_id(instance_id)
        .one(db)
        .await?
        .ok_or_else(|| WorkflowError::InstanceNotFound(instance_id.to_string()))?;
    if instance.app_code != app_code {
        return Err(WorkflowError::AppDomainForbidden(app_code.into()));
    }
    let tasks = smw_task::Entity::find()
        .filter(smw_task::Column::InstanceId.eq(instance_id))
        .order_by_asc(smw_task::Column::CreateMs)
        .order_by_asc(smw_task::Column::Id)
        .all(db)
        .await?;
    let task_ids: Vec<i64> = tasks.iter().map(|task| task.id).collect();
    let subjects = if task_ids.is_empty() {
        Vec::new()
    } else {
        smw_task_subject::Entity::find()
            .filter(smw_task_subject::Column::TaskId.is_in(task_ids))
            .order_by_asc(smw_task_subject::Column::Id)
            .all(db)
            .await?
    };
    if !visible_to(&instance, &tasks, &subjects, actor) {
        return Err(WorkflowError::Forbidden);
    }
    let audits = smw_audit_log::Entity::find()
        .filter(smw_audit_log::Column::InstanceId.eq(instance_id))
        .filter(smw_audit_log::Column::AuditCategory.eq(AUDIT_TASK_CATEGORY))
        .order_by_asc(smw_audit_log::Column::OccurredMs)
        .order_by_asc(smw_audit_log::Column::Id)
        .all(db)
        .await?;
    let sensitive_paths = crate::store::load_version_by_id(db, instance.definition_version_id)
        .await
        .map(|(_model, definition)| definition.variables.sensitive_paths)
        .unwrap_or_default();
    Ok(build_chain(
        &instance,
        &tasks,
        &subjects,
        &audits,
        &sensitive_paths,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn instance() -> smw_instance::Model {
        smw_instance::Model {
            id: 100,
            app_code: "smw_test".into(),
            process_key: "leave-request".into(),
            version_no: 6,
            business_key: Some("V6-1".into()),
            instance_status: 1,
            started_ms: 1_000,
            creater_id: 2,
            ..Default::default()
        }
    }

    fn task(id: i64, def: &str, status: i16, at: Option<i64>) -> smw_task::Model {
        smw_task::Model {
            id,
            instance_id: 100,
            app_code: "smw_test".into(),
            task_definition_id: def.into(),
            task_name: def.into(),
            task_status: status,
            round_no: 1,
            handle_result: if status == TASK_COMPLETED {
                Some(1)
            } else {
                None
            },
            handled_by: if status == TASK_COMPLETED {
                Some(3)
            } else {
                None
            },
            handled_ms: at,
            create_ms: at.unwrap_or(1_000),
            handle_comment: if status == TASK_COMPLETED {
                Some("同意".into())
            } else {
                None
            },
            form_data_json: if status == TASK_COMPLETED {
                Some(json!({"opinion": "同意", "days_confirmed": 5}))
            } else {
                None
            },
            ..Default::default()
        }
    }

    fn audit(action: &str, at: i64) -> smw_audit_log::Model {
        smw_audit_log::Model {
            id: at,
            app_code: "smw_test".into(),
            instance_id: Some(100),
            audit_category: AUDIT_TASK_CATEGORY,
            audit_action: action.into(),
            actor_id: 2,
            occurred_ms: at,
            ..Default::default()
        }
    }

    #[test]
    fn chain_orders_start_task_action_end() {
        let chain = build_chain(
            &instance(),
            &[
                task(1, "applicant_task", TASK_COMPLETED, Some(1_100)),
                task(2, "manager_approval_task", TASK_COMPLETED, Some(2_000)),
            ],
            &[],
            &[audit("REMIND", 1_500), audit("COMPLETE", 2_000)],
            &[],
        );
        let kinds: Vec<&str> = chain["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|node| node["kind"].as_str().unwrap())
            .collect();
        // COMPLETE 已由任务节点承载，不重复成旁支；REMIND 落在发起与主管之间。
        assert_eq!(kinds, vec!["start", "task", "action", "task"]);
        let action = &chain["nodes"][2];
        assert_eq!(action["title"], "催办");
    }

    #[test]
    fn finished_instance_gets_end_node_with_status_text() {
        let mut instance = instance();
        instance.instance_status = 3;
        instance.ended_ms = Some(5_000);
        let chain = build_chain(&instance, &[], &[], &[], &[]);
        let nodes = chain["nodes"].as_array().unwrap();
        assert_eq!(nodes.last().unwrap()["kind"], "end");
        assert_eq!(nodes.last().unwrap()["title"], "已完成");
        assert_eq!(chain["status_text"], "已完成");
    }

    #[test]
    fn sensitive_paths_do_not_mask_business_forms() {
        // 审批链给的是业务事实：脱敏只留在观测面（命令存档、审计），
        // 否则审批人打开链路看到的是星号，等于无法审批。
        let chain = build_chain(
            &instance(),
            &[task(1, "applicant_task", TASK_COMPLETED, Some(1_100))],
            &[],
            &[],
            &["days_confirmed".to_string()],
        );
        let node = &chain["nodes"][1];
        assert_eq!(node["form"]["days_confirmed"], 5);
        assert_eq!(node["form"]["opinion"], "同意");
    }

    #[test]
    fn visibility_accepts_initiator_and_participants_only() {
        let instance = instance();
        let tasks = vec![task(
            2,
            "manager_approval_task",
            TASK_COMPLETED,
            Some(2_000),
        )];
        let subjects = vec![smw_task_subject::Model {
            id: 1,
            task_id: 2,
            round_no: 1,
            subject_kind: 1,
            subject_id: "3".into(),
            is_current: true,
            ..Default::default()
        }];
        let initiator = ActorContext {
            user_id: 2,
            subjects: Default::default(),
        };
        assert!(visible_to(&instance, &tasks, &subjects, &initiator));
        let approver = ActorContext {
            user_id: 3,
            subjects: Default::default(),
        };
        assert!(visible_to(&instance, &tasks, &subjects, &approver));
        let outsider = ActorContext {
            user_id: 9,
            subjects: Default::default(),
        };
        assert!(!visible_to(&instance, &tasks, &subjects, &outsider));
    }
}
