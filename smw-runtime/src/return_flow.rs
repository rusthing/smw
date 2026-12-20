//! 退回环节：把单据退回此前办理过的某个环节。
//!
//! 「可退回」不是定义里的任意状态，而是**本实例真的流转过**的人工环节：
//! 退回到一个从未到达过的分支，等于凭空造出执行路径，单据的流转轨迹
//! 就不能自洽。判断依据是 `smw_task` 里该环节已经结束的办理记录
//! （已办理 3 / 已驳回 4）；因为退回被取消的任务（5）不算流转过。

use std::collections::HashSet;

use sea_orm::{ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter};
use serde::{Deserialize, Serialize};
use smw_api::mo::smw_task;
use smw_core::model::ProcessDefinition;

use crate::error::WorkflowError;
use crate::task_runtime::{TASK_COMPLETED, TASK_REJECTED};

/// 可退回目标的类别。
///
/// OA 里的退回通常分三类，前两类靠类别就能让界面把「退回发起人」
/// 单独摆出来，不必让前端自己猜哪个环节是申请环节。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReturnTargetKind {
    /// 流程入口的申请人环节（定义里的 `initiator_task`）：退回后由发起人重填。
    Initiator,
    /// 本实例已经办理过的人工环节。
    Handled,
}

/// 一个可退回的目标环节。
#[derive(Debug, Clone, Serialize)]
pub struct ReturnTarget {
    /// 目标状态 ID，退回命令的 `return_to` 取值。
    pub state_id: String,
    pub state_name: String,
    /// 该状态上的人工任务定义 ID 与名称，供前端展示「退回到哪个环节」。
    pub task_definition_id: String,
    pub task_name: String,
    /// 该环节最近一次办理结束的时间，用于把最近退过的环节排在前面。
    pub handled_ms: i64,
    /// 目标类别：发起人环节 / 其他已办环节。
    pub kind: ReturnTargetKind,
}

/// 本实例流转过的人工环节（状态 ID）。
pub async fn visited_states<C: ConnectionTrait>(
    db: &C,
    instance_id: i64,
    definition: &ProcessDefinition,
) -> Result<HashSet<String>, WorkflowError> {
    let rows = smw_task::Entity::find()
        .filter(smw_task::Column::InstanceId.eq(instance_id))
        .filter(smw_task::Column::TaskStatus.is_in([TASK_COMPLETED, TASK_REJECTED]))
        .all(db)
        .await?;
    let mut visited = HashSet::new();
    for row in rows {
        if let Some(task) = definition
            .tasks
            .iter()
            .find(|task| task.id == row.task_definition_id)
        {
            visited.insert(task.state_id.clone());
        }
    }
    Ok(visited)
}

/// 列出当前任务可以退回的环节，最近流转过的排在前面。
///
/// 过滤规则依次是：定义允许退回、目标在定义的 `return_states` 白名单内
/// （白名单为空表示不限）、目标不能是当前任务所在环节、目标必须流转过。
pub async fn targets<C: ConnectionTrait>(
    db: &C,
    instance_id: i64,
    definition: &ProcessDefinition,
    current_task: &smw_task::Model,
) -> Result<Vec<ReturnTarget>, WorkflowError> {
    let current_definition = definition
        .tasks
        .iter()
        .find(|task| task.id == current_task.task_definition_id)
        .ok_or_else(|| {
            WorkflowError::InvalidDefinition(format!(
                "任务定义 {} 不存在",
                current_task.task_definition_id
            ))
        })?;
    if !current_definition.allow_return {
        return Ok(Vec::new());
    }
    let visited = visited_states(db, instance_id, definition).await?;
    let rows = smw_task::Entity::find()
        .filter(smw_task::Column::InstanceId.eq(instance_id))
        .filter(smw_task::Column::TaskStatus.is_in([TASK_COMPLETED, TASK_REJECTED]))
        .all(db)
        .await?;
    let mut handled: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
    for row in rows {
        if let Some(task) = definition
            .tasks
            .iter()
            .find(|task| task.id == row.task_definition_id)
        {
            let entry = handled
                .entry(task.state_id.clone())
                .or_insert(row.update_ms);
            if row.update_ms > *entry {
                *entry = row.update_ms;
            }
        }
    }
    let mut targets = Vec::new();
    for state_id in &visited {
        if state_id == &current_task.state_id {
            continue;
        }
        if !current_definition.return_states.is_empty()
            && !current_definition
                .return_states
                .iter()
                .any(|allowed| allowed == state_id)
        {
            continue;
        }
        let Some(state) = definition.state(state_id) else {
            continue;
        };
        let Some(task) = definition
            .tasks
            .iter()
            .find(|task| &task.state_id == state_id)
        else {
            continue;
        };
        let kind = if definition.initiator_task.as_deref() == Some(task.id.as_str()) {
            ReturnTargetKind::Initiator
        } else {
            ReturnTargetKind::Handled
        };
        targets.push(ReturnTarget {
            state_id: state_id.clone(),
            state_name: state.name.clone(),
            task_definition_id: task.id.clone(),
            task_name: task.name.clone(),
            handled_ms: handled.get(state_id).copied().unwrap_or(0),
            kind,
        });
    }
    // 发起人环节固定排第一：它是「退回修改」这个最常用动作的落点，
    // 其余环节按最近办理时间倒序，最近退过的先出现。
    targets.sort_by(|left, right| {
        let rank = |kind: ReturnTargetKind| match kind {
            ReturnTargetKind::Initiator => 0,
            ReturnTargetKind::Handled => 1,
        };
        rank(left.kind)
            .cmp(&rank(right.kind))
            .then_with(|| right.handled_ms.cmp(&left.handled_ms))
            .then_with(|| left.state_id.cmp(&right.state_id))
    });
    Ok(targets)
}

/// 校验退回请求是否成立，返回目标状态名称。
///
/// 与 [`targets`] 共用同一套规则，避免「列表里能选、提交被拒」或反过来的错位。
pub async fn assert_can_return<C: ConnectionTrait>(
    db: &C,
    instance_id: i64,
    definition: &ProcessDefinition,
    current_task: &smw_task::Model,
    target_state: &str,
) -> Result<String, WorkflowError> {
    let available = targets(db, instance_id, definition, current_task).await?;
    match available
        .iter()
        .find(|target| target.state_id == target_state)
    {
        Some(target) => Ok(target.state_name.clone()),
        None => Err(WorkflowError::TaskOperationInvalid(format!(
            "环节 {target_state} 不能退回：只允许退回本实例流转过的申请人环节与已办人工环节"
        ))),
    }
}
