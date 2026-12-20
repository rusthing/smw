//! 实例版本迁移 dry-run 与确认执行。
//!
//! dry-run 只读取实例、两版定义、运行任务/计时器、状态/history 令牌和子流程
//! link，不写任何数据。
//! 确认执行时锁定实例并重新校验，按显式映射更新活动快照、活动/history 令牌以及
//! 运行中任务/计时器的定义引用。转移历史和子流程 link 的发起版本不改写。

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use sea_orm::sea_query::Expr;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, EntityTrait, QueryFilter, TransactionSession, TransactionTrait,
};
use serde_json::{Value, json};
use smw_api::dto::MigrationMappings;
use smw_api::mo::{smw_instance, smw_instance_link, smw_state_token, smw_task, smw_timer};
use smw_core::engine::MachineSnapshot;
use smw_core::model::{ProcessDefinition, StateKind, TransitionTrigger};

use crate::actor::ActorContext;
use crate::error::WorkflowError;
use crate::store;

#[derive(Debug, Clone)]
pub struct MigrationReport {
    pub compatible: bool,
    pub issues: Vec<Value>,
    pub active_states: Vec<String>,
    pub task_count: usize,
    pub timer_count: usize,
}

/// 允许调用方传拥有的映射或映射引用，保持嵌入 API 调用方便。
pub trait IntoMigrationMappings {
    fn into_migration_mappings(self) -> MigrationMappings;
}

impl IntoMigrationMappings for MigrationMappings {
    fn into_migration_mappings(self) -> MigrationMappings {
        self
    }
}

impl IntoMigrationMappings for &MigrationMappings {
    fn into_migration_mappings(self) -> MigrationMappings {
        self.clone()
    }
}

pub async fn dry_run<C: sea_orm::ConnectionTrait>(
    db: &C,
    app_code: &str,
    instance_id: i64,
    target_version_no: i32,
) -> Result<MigrationReport, WorkflowError> {
    dry_run_with_mappings(
        db,
        app_code,
        instance_id,
        target_version_no,
        MigrationMappings::default(),
    )
    .await
}

pub async fn dry_run_with_mappings<C: sea_orm::ConnectionTrait, M: IntoMigrationMappings>(
    db: &C,
    app_code: &str,
    instance_id: i64,
    target_version_no: i32,
    mappings: M,
) -> Result<MigrationReport, WorkflowError> {
    let mappings = mappings.into_migration_mappings();
    let instance = smw_instance::Entity::find_by_id(instance_id)
        .one(db)
        .await?
        .ok_or_else(|| WorkflowError::InstanceNotFound(instance_id.to_string()))?;
    if instance.app_code != app_code {
        return Err(WorkflowError::AppDomainForbidden(app_code.into()));
    }
    Ok(
        prepare_migration(db, &instance, target_version_no, &mappings)
            .await?
            .report,
    )
}

struct TaskMigration {
    id: i64,
    definition_id: String,
    state_id: String,
}

struct TimerMigration {
    id: i64,
    definition_id: String,
    state_id: Option<String>,
}

struct TokenMigration {
    id: i64,
    old_state_id: String,
    state_id: String,
    parent_old_state_id: Option<String>,
    region_id: Option<String>,
    history_json: Option<Value>,
}

struct PreparedMigration {
    report: MigrationReport,
    target_version: smw_api::mo::smw_definition_version::Model,
    snapshot: MachineSnapshot,
    state_mappings: BTreeMap<String, String>,
    tasks: Vec<TaskMigration>,
    timers: Vec<TimerMigration>,
    tokens: Vec<TokenMigration>,
    history_tokens: Vec<TokenMigration>,
}

async fn prepare_migration<C: sea_orm::ConnectionTrait>(
    db: &C,
    instance: &smw_instance::Model,
    target_version_no: i32,
    mappings: &MigrationMappings,
) -> Result<PreparedMigration, WorkflowError> {
    let app_code = &instance.app_code;
    if instance.definition_version_id == 0 {
        return Err(WorkflowError::InvalidInstanceState(format!(
            "实例 {} 缺少定义版本",
            instance.id
        )));
    }
    let (current_version, current) =
        store::load_version_by_id(db, instance.definition_version_id).await?;
    if current_version.definition_id != instance.definition_id {
        return Err(WorkflowError::InvalidDefinition(
            "实例当前版本与流程定义关联不一致".into(),
        ));
    }
    let (_definition, target_version, target) = store::load_published_definition(
        db,
        app_code,
        &instance.process_key,
        Some(target_version_no),
    )
    .await?;
    if target_version.definition_id != instance.definition_id {
        return Err(WorkflowError::InvalidDefinition(
            "目标版本不属于同一流程定义".into(),
        ));
    }

    let snapshot: MachineSnapshot = serde_json::from_value(instance.current_state_json.clone())?;
    let original_active = snapshot.active.iter().cloned().collect::<Vec<_>>();
    let mut issues = Vec::new();
    validate_target_parent_region(&target, &mut issues);

    // 先确定所有活动状态的目标，再统一比较父级，允许父容器本身被显式改名。
    let mut state_mappings = BTreeMap::new();
    for old_state_id in &snapshot.active {
        let mapped = mappings.active_states.get(old_state_id);
        let target_state_id = mapped.cloned().unwrap_or_else(|| old_state_id.clone());
        let Some(old_state) = current.state(old_state_id) else {
            issues.push(issue(
                "MISSING_CURRENT_STATE",
                "active_state",
                old_state_id,
                format!("当前定义缺少活动状态 {old_state_id}，无法校验映射"),
            ));
            continue;
        };
        let Some(target_state) = target.state(&target_state_id) else {
            let (code, message) = if mapped.is_some() {
                (
                    "MAPPING_TARGET_NOT_FOUND",
                    format!("活动状态映射 {old_state_id} -> {target_state_id} 的目标不存在"),
                )
            } else {
                (
                    "MISSING_ACTIVE_STATE",
                    format!("活动状态 {old_state_id} 在目标版本中不存在，需要显式映射"),
                )
            };
            issues.push(issue(code, "active_state", old_state_id, message));
            continue;
        };
        if old_state.kind != target_state.kind {
            issues.push(mapping_issue(
                "STATE_KIND_MISMATCH",
                "active_state",
                old_state_id,
                format!(
                    "活动状态 {old_state_id} 映射到 {} 时 kind 不兼容：{:?} -> {:?}",
                    target_state.id, old_state.kind, target_state.kind
                ),
                old_state_id,
                &target_state.id,
            ));
        }
        state_mappings.insert(old_state_id.clone(), target_state_id);
    }

    let mut seen_targets = BTreeSet::new();
    for (old_state_id, target_state_id) in &state_mappings {
        if !seen_targets.insert(target_state_id.clone()) {
            issues.push(issue(
                "DUPLICATE_STATE_MAPPING",
                "active_state",
                old_state_id,
                format!("多个活动状态被映射到同一目标 {target_state_id}，会造成令牌合并"),
            ));
        }
        let Some(old_state) = current.state(old_state_id) else {
            continue;
        };
        let Some(target_state) = target.state(target_state_id) else {
            continue;
        };
        validate_state_parent_and_region(
            "active_state",
            old_state_id,
            old_state,
            target_state,
            &current,
            &target,
            mappings,
            &state_mappings,
            &snapshot.active,
            &mut issues,
        );
    }

    let tasks = smw_task::Entity::find()
        .filter(smw_task::Column::InstanceId.eq(instance.id))
        .filter(smw_task::Column::TaskStatus.is_in([1i16, 2i16]))
        .all(db)
        .await?;
    let mut task_migrations = Vec::with_capacity(tasks.len());
    for task in &tasks {
        let mapped = mappings.tasks.get(&task.task_definition_id);
        let target_task_id = mapped
            .cloned()
            .unwrap_or_else(|| task.task_definition_id.clone());
        let Some(target_task) = target.tasks.iter().find(|item| item.id == target_task_id) else {
            let (code, message) = if mapped.is_some() {
                (
                    "MAPPING_TARGET_NOT_FOUND",
                    format!(
                        "任务映射 {} -> {target_task_id} 的目标不存在（任务记录 {}）",
                        task.task_definition_id, task.id
                    ),
                )
            } else {
                (
                    "MISSING_TASK_DEFINITION",
                    format!(
                        "运行中任务 {} 的定义 {} 在目标版本不存在，需要显式映射",
                        task.id, task.task_definition_id
                    ),
                )
            };
            issues.push(issue(code, "task", &task.task_definition_id, message));
            continue;
        };
        let old_task = current
            .tasks
            .iter()
            .find(|item| item.id == task.task_definition_id);
        if let Some(old_task) = old_task
            && old_task.mode != target_task.mode
        {
            issues.push(mapping_issue(
                "TASK_MODE_MISMATCH",
                "task",
                &task.task_definition_id,
                format!(
                    "任务 {} 映射到 {} 时办理模式不兼容：{:?} -> {:?}",
                    task.task_definition_id, target_task.id, old_task.mode, target_task.mode
                ),
                &task.task_definition_id,
                &target_task.id,
            ));
        }
        let old_state_id = old_task
            .map(|item| item.state_id.as_str())
            .unwrap_or(task.state_id.as_str());
        validate_mapped_child_state(
            "task",
            &task.task_definition_id,
            old_state_id,
            &target_task.state_id,
            &current,
            &target,
            mappings,
            &state_mappings,
            &mut issues,
        );
        task_migrations.push(TaskMigration {
            id: task.id,
            definition_id: target_task.id.clone(),
            state_id: target_task.state_id.clone(),
        });
    }

    let timers = smw_timer::Entity::find()
        .filter(smw_timer::Column::InstanceId.eq(instance.id))
        .filter(smw_timer::Column::TimerStatus.is_in([1i16, 2i16, 5i16]))
        .all(db)
        .await?;
    let mut timer_migrations = Vec::with_capacity(timers.len());
    for timer in &timers {
        let mapped = mappings.timers.get(&timer.timer_definition_id);
        let resolved_mapping = mapped
            .cloned()
            .unwrap_or_else(|| timer.timer_definition_id.clone());
        let built_in_delayed = timer.timer_definition_id.starts_with("__delayed_");
        let mut target_timer_id = resolved_mapping.clone();
        let target_state_id;

        if built_in_delayed {
            if mapped.is_some() && !target_timer_id.starts_with("__delayed_") {
                target_timer_id = format!("__delayed_{target_timer_id}");
            }
            let old_transition_id = timer
                .timer_definition_id
                .strip_prefix("__delayed_")
                .unwrap_or_default();
            let target_transition_id = target_timer_id
                .strip_prefix("__delayed_")
                .unwrap_or(target_timer_id.as_str());
            let Some(target_transition) = target.transition(target_transition_id) else {
                let code = if mapped.is_some() {
                    "MAPPING_TARGET_NOT_FOUND"
                } else {
                    "MISSING_DELAYED_TRANSITION"
                };
                issues.push(issue(
                    code,
                    "timer",
                    &timer.timer_definition_id,
                    format!(
                        "延时转移 {target_transition_id} 在目标版本不存在（计时器记录 {}）",
                        timer.id
                    ),
                ));
                continue;
            };
            if !matches!(target_transition.trigger, TransitionTrigger::Delayed { .. }) {
                issues.push(mapping_issue(
                    "DELAYED_TRANSITION_KIND_MISMATCH",
                    "timer",
                    &timer.timer_definition_id,
                    format!("转移 {target_transition_id} 在目标版本不再是 delayed 触发器"),
                    &timer.timer_definition_id,
                    &target_timer_id,
                ));
            }
            if let Some(old_transition) = current.transition(old_transition_id) {
                validate_mapped_child_state(
                    "timer",
                    &timer.timer_definition_id,
                    &old_transition.source,
                    &target_transition.source,
                    &current,
                    &target,
                    mappings,
                    &state_mappings,
                    &mut issues,
                );
            }
            target_state_id = Some(target_transition.source.clone());
        } else {
            let Some(target_timer) = target.timers.iter().find(|item| item.id == target_timer_id)
            else {
                let code = if mapped.is_some() {
                    "MAPPING_TARGET_NOT_FOUND"
                } else {
                    "MISSING_TIMER_DEFINITION"
                };
                issues.push(issue(
                    code,
                    "timer",
                    &timer.timer_definition_id,
                    format!(
                        "运行中计时器 {} 的定义 {} 在目标版本不存在，需要显式映射",
                        timer.id, timer.timer_definition_id
                    ),
                ));
                continue;
            };
            let old_timer = current
                .timers
                .iter()
                .find(|item| item.id == timer.timer_definition_id);
            if let Some(old_timer) = old_timer
                && old_timer.kind != target_timer.kind
            {
                issues.push(mapping_issue(
                    "TIMER_KIND_MISMATCH",
                    "timer",
                    &timer.timer_definition_id,
                    format!(
                        "计时器 {} 映射到 {} 时 kind 不兼容：{:?} -> {:?}",
                        timer.timer_definition_id,
                        target_timer.id,
                        old_timer.kind,
                        target_timer.kind
                    ),
                    &timer.timer_definition_id,
                    &target_timer.id,
                ));
            }
            if let (Some(old_state_id), Some(new_state_id)) = (
                old_timer
                    .and_then(|item| item.state_id.as_deref())
                    .or(timer.state_id.as_deref()),
                target_timer.state_id.as_deref(),
            ) {
                validate_mapped_child_state(
                    "timer",
                    &timer.timer_definition_id,
                    old_state_id,
                    new_state_id,
                    &current,
                    &target,
                    mappings,
                    &state_mappings,
                    &mut issues,
                );
            }
            target_state_id = target_timer.state_id.clone().or_else(|| {
                target_timer
                    .task_id
                    .as_ref()
                    .and_then(|task_id| target.tasks.iter().find(|task| &task.id == task_id))
                    .map(|task| task.state_id.clone())
            });
        }

        if let Some(state_id) = &target_state_id
            && target.state(state_id).is_none()
        {
            issues.push(issue(
                "MAPPING_TARGET_STATE_NOT_FOUND",
                "timer",
                &timer.timer_definition_id,
                format!("计时器目标状态 {state_id} 在目标版本不存在"),
            ));
        }
        let effective_state_id = target_state_id.clone().or_else(|| {
            timer
                .state_id
                .as_ref()
                .map(|old_state| expected_state_id(mappings, &state_mappings, old_state))
        });
        timer_migrations.push(TimerMigration {
            id: timer.id,
            definition_id: target_timer_id,
            state_id: effective_state_id,
        });
    }

    let links = smw_instance_link::Entity::find()
        .filter(smw_instance_link::Column::ParentInstanceId.eq(instance.id))
        .filter(smw_instance_link::Column::LinkStatus.eq(1i16))
        .all(db)
        .await?;
    for link in &links {
        let Some(subprocess) = target
            .subprocesses
            .iter()
            .find(|item| item.id == link.call_node_id)
        else {
            issues.push(issue(
                "DANGLING_SUBPROCESS_LINK",
                "subprocess_link",
                &link.call_node_id,
                format!(
                    "运行中子流程 link {} 的 call_node {} 在目标 subprocesses 中不存在",
                    link.id, link.call_node_id
                ),
            ));
            continue;
        };
        let expected_call_state = expected_state_id(mappings, &state_mappings, &link.call_state_id);
        if subprocess.state_id != expected_call_state {
            issues.push(issue(
                "SUBPROCESS_CALL_STATE_MISMATCH",
                "subprocess_link",
                &link.call_node_id,
                format!(
                    "link {} 的调用状态 {} 映射后应为 {expected_call_state}，目标 subprocess 却关联 {}",
                    link.id, link.call_state_id, subprocess.state_id
                ),
            ));
        }
    }

    validate_variables(&target, &instance.variables_json, &mut issues);

    // 令牌以当前快照为准原地更新，保留令牌 ID、进入时间和历史令牌行。
    let tokens = smw_state_token::Entity::find()
        .filter(smw_state_token::Column::InstanceId.eq(instance.id))
        .filter(smw_state_token::Column::TokenKind.is_in([1i16, 2i16]))
        .all(db)
        .await?;
    let mut token_migrations = Vec::with_capacity(snapshot.active.len());
    for old_state_id in &snapshot.active {
        let Some(token) = tokens
            .iter()
            .find(|item| item.token_kind == 1 && item.state_id == *old_state_id)
        else {
            issues.push(issue(
                "MISSING_STATE_TOKEN",
                "state_token",
                old_state_id,
                format!("活动状态 {old_state_id} 缺少 token_kind=1 的状态令牌"),
            ));
            continue;
        };
        let Some(target_state_id) = state_mappings.get(old_state_id) else {
            continue;
        };
        let old_parent = current
            .state(old_state_id)
            .and_then(|state| state.parent_id.clone());
        if let Some(parent_id) = &old_parent
            && !snapshot.active.contains(parent_id)
        {
            issues.push(issue(
                "INVALID_ACTIVE_STATE_TREE",
                "active_state",
                old_state_id,
                format!("活动状态 {old_state_id} 的父状态 {parent_id} 不在活动快照中"),
            ));
        }
        token_migrations.push(TokenMigration {
            id: token.id,
            old_state_id: old_state_id.clone(),
            state_id: target_state_id.clone(),
            parent_old_state_id: old_parent,
            region_id: token
                .region_id
                .as_ref()
                .map(|region| expected_state_id(mappings, &state_mappings, region)),
            history_json: None,
        });
    }

    let mut next_snapshot = snapshot.clone();
    next_snapshot.active = state_mappings.values().cloned().collect();

    // snapshot.history 与 token_kind=2 的 history_json 都是后续 restore 的执行输入。
    // history 节点自身也可能改名，因此 key 和配置项都必须解析并校验；不能把它们
    // 与 smw_transition.before/after_state_json 这类不可变历史混为一谈。
    let history_token_rows = tokens
        .iter()
        .filter(|token| token.token_kind == 2)
        .collect::<Vec<_>>();
    let mut history_ids = snapshot.history.keys().cloned().collect::<BTreeSet<_>>();
    history_ids.extend(
        history_token_rows
            .iter()
            .map(|token| token.state_id.clone()),
    );
    let mut history_key_mappings = BTreeMap::new();
    let mut next_history = BTreeMap::new();
    let mut seen_history_targets = BTreeSet::new();

    for old_history_id in &history_ids {
        let target_history_id = expected_state_id(mappings, &state_mappings, old_history_id);
        let old_history = current.state(old_history_id);
        let target_history = target.state(&target_history_id);
        let mapped_history_key = mappings.active_states.contains_key(old_history_id);

        if old_history.is_none() {
            issues.push(issue(
                "MISSING_CURRENT_STATE",
                "history",
                old_history_id,
                format!("当前定义缺少 history 节点 {old_history_id}，无法校验迁移映射"),
            ));
        }
        if target_history.is_none() {
            let (code, message) = if mapped_history_key {
                (
                    "MAPPING_TARGET_NOT_FOUND",
                    format!(
                        "history 节点映射 {old_history_id} -> {target_history_id} 的目标不存在"
                    ),
                )
            } else {
                (
                    "MISSING_HISTORY_NODE",
                    format!("history 节点 {old_history_id} 在目标版本不存在，需要显式映射"),
                )
            };
            issues.push(issue(code, "history", old_history_id, message));
        }

        if let Some(old_history_state) = old_history
            && old_history_state.kind != StateKind::History
        {
            issues.push(issue(
                "INVALID_HISTORY_NODE",
                "history",
                old_history_id,
                format!("快照 history key {old_history_id} 在当前定义中不是 history 节点"),
            ));
        }
        if let Some(target_history_state) = target_history
            && target_history_state.kind != StateKind::History
        {
            issues.push(issue(
                "INVALID_HISTORY_NODE",
                "history",
                old_history_id,
                format!("history 映射目标 {target_history_id} 不是 history 节点"),
            ));
        }
        if let (Some(old_history_state), Some(target_history_state)) = (old_history, target_history)
        {
            if old_history_state.kind != target_history_state.kind {
                issues.push(mapping_issue(
                    "STATE_KIND_MISMATCH",
                    "history",
                    old_history_id,
                    format!(
                        "history 节点 {old_history_id} 映射到 {target_history_id} 时 kind 不兼容：{:?} -> {:?}",
                        old_history_state.kind, target_history_state.kind
                    ),
                    old_history_id,
                    &target_history_id,
                ));
            }
            if old_history_state.history_kind.unwrap_or_default()
                != target_history_state.history_kind.unwrap_or_default()
            {
                issues.push(mapping_issue(
                    "HISTORY_KIND_MISMATCH",
                    "history",
                    old_history_id,
                    format!(
                        "history 节点 {old_history_id} 的 shallow/deep 类型不能改变：{:?} -> {:?}",
                        old_history_state.history_kind.unwrap_or_default(),
                        target_history_state.history_kind.unwrap_or_default()
                    ),
                    old_history_id,
                    &target_history_id,
                ));
            }
            validate_state_parent_and_region(
                "history",
                old_history_id,
                old_history_state,
                target_history_state,
                &current,
                &target,
                mappings,
                &state_mappings,
                &BTreeSet::new(),
                &mut issues,
            );
        }
        if !seen_history_targets.insert(target_history_id.clone()) {
            issues.push(issue(
                "DUPLICATE_HISTORY_MAPPING",
                "history",
                old_history_id,
                format!(
                    "多个 history 节点被映射到同一目标 {target_history_id}，会覆盖恢复配置并造成令牌冲突"
                ),
            ));
        }
        history_key_mappings.insert(old_history_id.clone(), target_history_id.clone());

        if let Some(old_config) = snapshot.history.get(old_history_id) {
            let mut mapped_config = BTreeSet::new();
            let mut seen_config_targets = BTreeSet::new();
            for old_state_id in old_config {
                let Some(target_state_id) = resolve_history_config_state(
                    "history_state",
                    old_history_id,
                    old_history,
                    target_history,
                    old_state_id,
                    &current,
                    &target,
                    mappings,
                    &state_mappings,
                    &mut issues,
                ) else {
                    continue;
                };
                if !seen_config_targets.insert(target_state_id.clone()) {
                    issues.push(issue(
                        "DUPLICATE_HISTORY_STATE_MAPPING",
                        "history_state",
                        old_state_id,
                        format!(
                            "history {old_history_id} 的多个状态被映射到同一目标 {target_state_id}"
                        ),
                    ));
                }
                mapped_config.insert(target_state_id);
            }
            next_history.insert(target_history_id, mapped_config);
        }
    }
    next_snapshot.history = next_history;

    let mut history_token_migrations = Vec::with_capacity(history_token_rows.len());
    for token in history_token_rows {
        let old_history_id = &token.state_id;
        let Some(target_history_id) = history_key_mappings.get(old_history_id).cloned() else {
            continue;
        };
        let old_history = current.state(old_history_id);
        let target_history = target.state(&target_history_id);
        let mut mapped_history_json = None;

        if let Some(history_json) = &token.history_json {
            match serde_json::from_value::<BTreeSet<String>>(history_json.clone()) {
                Ok(old_config) => {
                    let mut mapped_config = BTreeSet::new();
                    let mut seen_config_targets = BTreeSet::new();
                    for old_state_id in &old_config {
                        let Some(target_state_id) = resolve_history_config_state(
                            "history_token",
                            old_history_id,
                            old_history,
                            target_history,
                            old_state_id,
                            &current,
                            &target,
                            mappings,
                            &state_mappings,
                            &mut issues,
                        ) else {
                            continue;
                        };
                        if !seen_config_targets.insert(target_state_id.clone()) {
                            issues.push(issue(
                                "DUPLICATE_HISTORY_STATE_MAPPING",
                                "history_token",
                                old_state_id,
                                format!(
                                    "history 令牌 {} 的多个状态被映射到同一目标 {target_state_id}",
                                    token.id
                                ),
                            ));
                        }
                        mapped_config.insert(target_state_id);
                    }
                    mapped_history_json = Some(serde_json::to_value(mapped_config)?);
                }
                Err(error) => issues.push(issue(
                    "INVALID_HISTORY_TOKEN_JSON",
                    "history_token",
                    old_history_id,
                    format!(
                        "history 令牌 {} 的 history_json 不是状态 ID 数组：{error}",
                        token.id
                    ),
                )),
            }
        }

        // history 行在父容器退出后仍会保留，此时 parent_token_id 本就为空；只有
        // 父容器仍活动时才通过活动令牌映射恢复 parent_token_id。
        let old_parent = old_history.and_then(|state| state.parent_id.clone());
        if token.parent_token_id.is_some()
            && !old_parent
                .as_ref()
                .is_some_and(|parent| snapshot.active.contains(parent))
        {
            issues.push(issue(
                "INVALID_HISTORY_PARENT",
                "history_token",
                old_history_id,
                format!(
                    "history 令牌 {} 仍引用父令牌，但父状态 {old_parent:?} 不在活动快照中",
                    token.id
                ),
            ));
        }
        let region_id = token
            .region_id
            .as_ref()
            .map(|region| expected_state_id(mappings, &state_mappings, region));
        if let Some(region) = &region_id {
            match target.state(region) {
                None => issues.push(issue(
                    "MISSING_HISTORY_REGION",
                    "history_token",
                    old_history_id,
                    format!(
                        "history 令牌 {} 的 region {region} 在目标版本不存在",
                        token.id
                    ),
                )),
                Some(target_region) => {
                    if target_region.kind != StateKind::Region {
                        issues.push(issue(
                            "INVALID_HISTORY_REGION",
                            "history_token",
                            old_history_id,
                            format!(
                                "history 令牌 {} 的 region {region} 不是 region 节点",
                                token.id
                            ),
                        ));
                    }
                    if let (Some(old_history), Some(target_history)) = (old_history, target_history)
                    {
                        let old_regions = region_path(&current, &old_history.id);
                        let target_regions = region_path(&target, &target_history.id);
                        if !target_regions.contains(region) {
                            issues.push(mapping_issue(
                                "REGION_MISMATCH",
                                "history_token",
                                old_history_id,
                                format!(
                                    "history 令牌 {} 的 region {region} 与目标 history 的区域链 {target_regions:?} 不兼容",
                                    token.id
                                ),
                                &old_regions.join("/"),
                                &target_regions.join("/"),
                            ));
                        }
                    }
                }
            }
        }
        history_token_migrations.push(TokenMigration {
            id: token.id,
            old_state_id: old_history_id.clone(),
            state_id: target_history_id,
            parent_old_state_id: old_parent,
            region_id,
            history_json: mapped_history_json,
        });
    }

    let mut mapped_regions = BTreeSet::new();
    for region in &snapshot.completed_regions {
        let target_region = expected_state_id(mappings, &state_mappings, region);
        if target.state(&target_region).is_none() {
            issues.push(issue(
                "MISSING_COMPLETED_REGION",
                "completed_region",
                region,
                format!("已完成区域/并行状态 {target_region} 在目标版本不存在"),
            ));
        }
        mapped_regions.insert(target_region);
    }
    next_snapshot.completed_regions = mapped_regions;

    Ok(PreparedMigration {
        report: MigrationReport {
            compatible: issues.is_empty(),
            issues,
            active_states: original_active,
            task_count: tasks.len(),
            timer_count: timers.len(),
        },
        target_version,
        snapshot: next_snapshot,
        state_mappings,
        tasks: task_migrations,
        timers: timer_migrations,
        tokens: token_migrations,
        history_tokens: history_token_migrations,
    })
}

fn expected_state_id(
    mappings: &MigrationMappings,
    resolved: &BTreeMap<String, String>,
    old_state_id: &str,
) -> String {
    resolved
        .get(old_state_id)
        .cloned()
        .or_else(|| mappings.active_states.get(old_state_id).cloned())
        .unwrap_or_else(|| old_state_id.to_string())
}

/// 解析 history 配置中的一个旧状态。除通用 kind/父子/区域校验外，还按恢复语义
/// 校验它相对 history 父容器的位置，避免迁移成功却在 restore 时进入错误分支。
#[allow(clippy::too_many_arguments)]
fn resolve_history_config_state(
    kind: &str,
    history_id: &str,
    old_history: Option<&smw_core::model::StateNode>,
    target_history: Option<&smw_core::model::StateNode>,
    old_state_id: &str,
    current: &ProcessDefinition,
    target: &ProcessDefinition,
    mappings: &MigrationMappings,
    resolved: &BTreeMap<String, String>,
    issues: &mut Vec<Value>,
) -> Option<String> {
    let mapped = mappings.active_states.get(old_state_id);
    let target_state_id = expected_state_id(mappings, resolved, old_state_id);
    let old_state = match current.state(old_state_id) {
        Some(state) => state,
        None => {
            issues.push(issue(
                "MISSING_CURRENT_STATE",
                kind,
                old_state_id,
                format!(
                    "history {history_id} 的配置状态 {old_state_id} 在当前定义中不存在，无法校验映射"
                ),
            ));
            return None;
        }
    };
    let target_state = match target.state(&target_state_id) {
        Some(state) => state,
        None => {
            let (code, message) = if mapped.is_some() {
                (
                    "MAPPING_TARGET_NOT_FOUND",
                    format!(
                        "history {history_id} 的状态映射 {old_state_id} -> {target_state_id} 的目标不存在"
                    ),
                )
            } else {
                (
                    "MISSING_HISTORY_STATE",
                    format!(
                        "history {history_id} 保存的状态 {old_state_id} 在目标版本不存在，需要显式映射"
                    ),
                )
            };
            issues.push(issue(code, kind, old_state_id, message));
            return None;
        }
    };

    if old_state.kind != target_state.kind {
        issues.push(mapping_issue(
            "STATE_KIND_MISMATCH",
            kind,
            old_state_id,
            format!(
                "history {history_id} 的配置状态 {old_state_id} 映射到 {target_state_id} 时 kind 不兼容：{:?} -> {:?}",
                old_state.kind, target_state.kind
            ),
            old_state_id,
            &target_state.id,
        ));
    }
    if matches!(old_state.kind, StateKind::Initial | StateKind::History)
        || matches!(target_state.kind, StateKind::Initial | StateKind::History)
    {
        issues.push(issue(
            "INVALID_HISTORY_CONFIG_STATE",
            kind,
            old_state_id,
            format!("history {history_id} 不能保存 initial/history 伪状态 {old_state_id}"),
        ));
    }
    validate_state_parent_and_region(
        kind,
        history_id,
        old_state,
        target_state,
        current,
        target,
        mappings,
        resolved,
        &BTreeSet::new(),
        issues,
    );

    let deep = old_history.or(target_history).is_some_and(|history| {
        history.history_kind.unwrap_or_default() == smw_core::model::HistoryKind::Deep
    });
    if let Some(old_history) = old_history {
        let old_parent_id = old_history.parent_id.as_deref();
        if !old_parent_id.is_some_and(|parent| is_descendant_of(current, old_state_id, parent)) {
            issues.push(issue(
                "INVALID_HISTORY_CONFIG_STATE",
                kind,
                old_state_id,
                format!(
                    "history {history_id} 保存的状态 {old_state_id} 不属于其父状态 {:?}",
                    old_history.parent_id
                ),
            ));
        }
        if !deep && old_state.parent_id.as_deref() != old_parent_id {
            issues.push(issue(
                "INVALID_SHALLOW_HISTORY_STATE",
                kind,
                old_state_id,
                format!(
                    "shallow history {history_id} 应保存父状态 {:?} 的直接子状态，实际为 {old_state_id}",
                    old_history.parent_id
                ),
            ));
        }
    }
    if let Some(target_history) = target_history {
        let target_parent_id = target_history.parent_id.as_deref();
        if !target_parent_id
            .is_some_and(|parent| is_descendant_of(target, &target_state.id, parent))
        {
            issues.push(mapping_issue(
                "HISTORY_PARENT_MISMATCH",
                kind,
                old_state_id,
                format!(
                    "history {history_id} 的目标配置状态 {} 不属于目标父状态 {:?}，restore 会拒绝或过滤它",
                    target_state.id, target_history.parent_id
                ),
                old_state_id,
                &target_state.id,
            ));
        }
        if !deep && target_state.parent_id.as_deref() != target_parent_id {
            issues.push(mapping_issue(
                "INVALID_SHALLOW_HISTORY_STATE",
                kind,
                old_state_id,
                format!(
                    "shallow history {history_id} 的目标状态 {} 不是父状态 {:?} 的直接子状态，restore 会过滤它",
                    target_state.id, target_history.parent_id
                ),
                old_state_id,
                &target_state.id,
            ));
        }
    }

    Some(target_state.id.clone())
}

fn is_descendant_of(definition: &ProcessDefinition, state_id: &str, ancestor_id: &str) -> bool {
    let mut current = definition
        .state(state_id)
        .and_then(|state| state.parent_id.as_deref());
    let mut seen = HashSet::new();
    while let Some(parent_id) = current {
        if parent_id == ancestor_id {
            return true;
        }
        if !seen.insert(parent_id) {
            break;
        }
        current = definition
            .state(parent_id)
            .and_then(|state| state.parent_id.as_deref());
    }
    false
}

fn validate_mapped_child_state(
    kind: &str,
    definition_id: &str,
    old_state_id: &str,
    target_state_id: &str,
    current: &ProcessDefinition,
    target: &ProcessDefinition,
    mappings: &MigrationMappings,
    resolved: &BTreeMap<String, String>,
    issues: &mut Vec<Value>,
) {
    let expected_state_id = expected_state_id(mappings, resolved, old_state_id);
    if target_state_id != expected_state_id {
        issues.push(mapping_issue(
            "MAPPED_STATE_MISMATCH",
            kind,
            definition_id,
            format!(
                "定义 {definition_id} 的目标状态 {target_state_id} 与状态映射 {old_state_id} -> {expected_state_id} 不一致"
            ),
            old_state_id,
            target_state_id,
        ));
    }
    let Some(old_state) = current.state(old_state_id) else {
        return;
    };
    let Some(target_state) = target.state(target_state_id) else {
        return;
    };
    validate_state_parent_and_region(
        kind,
        definition_id,
        old_state,
        target_state,
        current,
        target,
        mappings,
        resolved,
        &BTreeSet::new(),
        issues,
    );
}

#[allow(clippy::too_many_arguments)]
fn validate_state_parent_and_region(
    kind: &str,
    definition_id: &str,
    old_state: &smw_core::model::StateNode,
    target_state: &smw_core::model::StateNode,
    current: &ProcessDefinition,
    target: &ProcessDefinition,
    mappings: &MigrationMappings,
    resolved: &BTreeMap<String, String>,
    active: &BTreeSet<String>,
    issues: &mut Vec<Value>,
) {
    let expected_parent = old_state
        .parent_id
        .as_ref()
        .map(|parent| expected_state_id(mappings, resolved, parent));
    if old_state.parent_id != target_state.parent_id && expected_parent != target_state.parent_id {
        issues.push(mapping_issue(
            "STATE_PARENT_MISMATCH",
            kind,
            definition_id,
            format!(
                "状态 {} 的父级不兼容：{:?} -> {:?}，按映射应为 {expected_parent:?}",
                old_state.id, old_state.parent_id, target_state.parent_id
            ),
            old_state.parent_id.as_deref().unwrap_or("<root>"),
            target_state.parent_id.as_deref().unwrap_or("<root>"),
        ));
    }
    if let Some(parent_id) = &target_state.parent_id {
        match target.state(parent_id) {
            None => issues.push(issue(
                "TARGET_PARENT_NOT_FOUND",
                kind,
                definition_id,
                format!("目标状态 {} 的父状态 {parent_id} 不存在", target_state.id),
            )),
            Some(parent)
                if !matches!(
                    parent.kind,
                    StateKind::Compound | StateKind::Parallel | StateKind::Region
                ) =>
            {
                issues.push(issue(
                    "TARGET_PARENT_KIND_INVALID",
                    kind,
                    definition_id,
                    format!("目标父状态 {parent_id} 的 kind 不能包含子状态"),
                ));
            }
            _ => {}
        }
    }

    let old_regions = region_path(current, &old_state.id);
    let target_regions = region_path(target, &target_state.id);
    let expected_regions = old_regions
        .iter()
        .map(|region| expected_state_id(mappings, resolved, region))
        .collect::<Vec<_>>();
    if expected_regions != target_regions {
        issues.push(mapping_issue(
            "REGION_MISMATCH",
            kind,
            definition_id,
            format!(
                "状态 {} 跨越了不兼容的区域：{old_regions:?} -> {target_regions:?}，按映射应为 {expected_regions:?}",
                old_state.id
            ),
            &old_regions.join("/"),
            &target_regions.join("/"),
        ));
    }

    // 活动状态的所有祖先应在同一快照中；任务/计时器的状态校验没有该快照集合。
    if !active.is_empty()
        && let Some(parent_id) = &old_state.parent_id
        && !active.contains(parent_id)
    {
        issues.push(issue(
            "MISSING_ACTIVE_PARENT",
            kind,
            definition_id,
            format!("状态 {} 的父状态 {parent_id} 不在活动快照中", old_state.id),
        ));
    }
}

/// 返回从外到内的 region 祖先链；若节点自身是 region，则包含自身。
fn region_path(definition: &ProcessDefinition, state_id: &str) -> Vec<String> {
    let mut path = Vec::new();
    let mut current_id = Some(state_id);
    let mut seen = HashSet::new();
    while let Some(id) = current_id {
        if !seen.insert(id.to_string()) {
            break;
        }
        let Some(state) = definition.state(id) else {
            break;
        };
        if state.kind == StateKind::Region {
            path.push(id.to_string());
        }
        current_id = state.parent_id.as_deref();
    }
    path.reverse();
    path
}

/// 已发布版本通常已通过完整校验；测试/历史数据仍可能绕过发布校验，迁移前
/// 额外检查目标图的父引用、环以及 parallel/region 关系。
fn validate_target_parent_region(target: &ProcessDefinition, issues: &mut Vec<Value>) {
    for state in &target.states {
        if let Some(parent_id) = &state.parent_id {
            let Some(parent) = target.state(parent_id) else {
                issues.push(issue(
                    "TARGET_UNKNOWN_PARENT",
                    "target_state",
                    &state.id,
                    format!("目标状态 {} 的父状态 {parent_id} 不存在", state.id),
                ));
                continue;
            };
            if !matches!(
                parent.kind,
                StateKind::Compound | StateKind::Parallel | StateKind::Region
            ) {
                issues.push(issue(
                    "TARGET_INVALID_PARENT_KIND",
                    "target_state",
                    &state.id,
                    format!("目标状态 {} 的父状态 {parent_id} 不是容器节点", state.id),
                ));
            }
            if state.kind == StateKind::Region && parent.kind != StateKind::Parallel {
                issues.push(issue(
                    "INVALID_TARGET_REGION",
                    "target_state",
                    &state.id,
                    format!(
                        "目标 region {} 的父状态 {parent_id} 必须是 parallel",
                        state.id
                    ),
                ));
            }
            if parent.kind == StateKind::Parallel && state.kind != StateKind::Region {
                issues.push(issue(
                    "INVALID_PARALLEL_CHILD",
                    "target_state",
                    &state.id,
                    format!(
                        "parallel 状态 {parent_id} 的直接子节点 {} 必须是 region",
                        state.id
                    ),
                ));
            }
        } else if state.kind == StateKind::Region {
            issues.push(issue(
                "INVALID_TARGET_REGION",
                "target_state",
                &state.id,
                format!("目标 region {} 缺少 parallel 父状态", state.id),
            ));
        }

        let mut seen = HashSet::new();
        let mut current = Some(state.id.as_str());
        while let Some(id) = current {
            if !seen.insert(id) {
                issues.push(issue(
                    "TARGET_STATE_PARENT_CYCLE",
                    "target_state",
                    &state.id,
                    format!("目标状态 {} 的父级链存在环", state.id),
                ));
                break;
            }
            current = target.state(id).and_then(|node| node.parent_id.as_deref());
        }
    }
}

fn validate_variables(target: &ProcessDefinition, variables: &Value, issues: &mut Vec<Value>) {
    // dry-run 只读：报告目标策略下不兼容的现有值，不修改变量。
    let allowed = &target.variables.writable_top_level;
    if !allowed.is_empty()
        && let Some(object) = variables.as_object()
    {
        for key in object.keys() {
            if !allowed.contains(key) {
                issues.push(issue(
                    "VARIABLE_NOT_WRITABLE",
                    "variables",
                    key,
                    format!("变量 {key} 不在目标版本可写顶层集合中；请确认是否需要映射或移除"),
                ));
            }
        }
    }
    let bytes = serde_json::to_vec(variables)
        .map(|value| value.len())
        .unwrap_or(usize::MAX);
    if bytes > target.variables.max_bytes {
        issues.push(issue(
            "VARIABLE_TOO_LARGE",
            "variables",
            "$",
            format!(
                "变量序列化后 {bytes} 字节，超过目标上限 {}",
                target.variables.max_bytes
            ),
        ));
    }
    collect_variable_shape_issues(variables, &target.variables, 0, issues);
}

fn collect_variable_shape_issues(
    value: &Value,
    policy: &smw_core::model::VariablePolicy,
    depth: usize,
    issues: &mut Vec<Value>,
) {
    if depth > policy.max_depth {
        issues.push(issue(
            "VARIABLE_DEPTH_EXCEEDED",
            "variables",
            "$",
            format!("变量嵌套深度超过目标上限 {}", policy.max_depth),
        ));
        return;
    }
    match value {
        Value::Array(items) => {
            if items.len() > policy.max_array_len {
                issues.push(issue(
                    "VARIABLE_ARRAY_TOO_LONG",
                    "variables",
                    "$",
                    format!(
                        "数组长度 {} 超过目标上限 {}",
                        items.len(),
                        policy.max_array_len
                    ),
                ));
            }
            for item in items {
                collect_variable_shape_issues(item, policy, depth + 1, issues);
            }
        }
        Value::Object(map) => {
            for child in map.values() {
                collect_variable_shape_issues(child, policy, depth + 1, issues);
            }
        }
        _ => {}
    }
}

fn issue(code: &str, kind: &str, id: &str, message: String) -> Value {
    json!({"code": code, "kind": kind, "id": id, "message": message})
}

fn mapping_issue(code: &str, kind: &str, id: &str, message: String, from: &str, to: &str) -> Value {
    json!({
        "code": code, "kind": kind, "id": id, "message": message,
        "from": from, "to": to,
    })
}

/// 确认迁移。仅在预检兼容时执行；调用方负责事务提交和权限校验。
pub async fn execute_migration<DB: sea_orm::ConnectionTrait>(
    db: &DB,
    app_code: &str,
    instance_id: i64,
    target_version_no: i32,
    actor: &ActorContext,
    command_record_id: Option<i64>,
    audit_id: i64,
) -> Result<Value, WorkflowError> {
    execute_migration_with_mappings(
        db,
        app_code,
        instance_id,
        target_version_no,
        MigrationMappings::default(),
        actor,
        command_record_id,
        audit_id,
    )
    .await
}

/// 按显式映射确认迁移。调用方必须提供事务，以便实例行锁和全部更新原子提交。
#[allow(clippy::too_many_arguments)]
pub async fn execute_migration_with_mappings<
    DB: sea_orm::ConnectionTrait,
    M: IntoMigrationMappings,
>(
    db: &DB,
    app_code: &str,
    instance_id: i64,
    target_version_no: i32,
    mappings: M,
    actor: &ActorContext,
    command_record_id: Option<i64>,
    audit_id: i64,
) -> Result<Value, WorkflowError> {
    let mappings = mappings.into_migration_mappings();
    let instance = store::lock_instance(db, instance_id).await?;
    if instance.app_code != app_code {
        return Err(WorkflowError::AppDomainForbidden(app_code.into()));
    }
    let plan = prepare_migration(db, &instance, target_version_no, &mappings).await?;
    if !plan.report.compatible {
        return Err(WorkflowError::InvalidDefinition(format!(
            "迁移预检存在 {} 个不兼容项：{}",
            plan.report.issues.len(),
            plan.report
                .issues
                .iter()
                .filter_map(|item| item["code"].as_str())
                .collect::<Vec<_>>()
                .join(",")
        )));
    }
    let target_version = &plan.target_version;
    let now = crate::clock::SystemClock.now_ms();
    let update_result = smw_instance::Entity::update_many()
        .col_expr(
            smw_instance::Column::DefinitionVersionId,
            Expr::value(target_version.id),
        )
        .col_expr(
            smw_instance::Column::VersionNo,
            Expr::value(target_version.version_no),
        )
        .col_expr(
            smw_instance::Column::CurrentStateJson,
            Expr::value(serde_json::to_value(&plan.snapshot)?),
        )
        .col_expr(
            smw_instance::Column::Revision,
            Expr::value(instance.revision + 1),
        )
        .col_expr(smw_instance::Column::UpdateMs, Expr::value(now))
        .filter(smw_instance::Column::Id.eq(instance_id))
        .filter(smw_instance::Column::Revision.eq(instance.revision))
        .exec(db)
        .await?;
    if update_result.rows_affected != 1 {
        return Err(WorkflowError::RevisionConflict);
    }

    for task in &plan.tasks {
        smw_task::Entity::update_many()
            .col_expr(
                smw_task::Column::DefinitionVersionId,
                Expr::value(target_version.id),
            )
            .col_expr(
                smw_task::Column::TaskDefinitionId,
                Expr::value(task.definition_id.clone()),
            )
            .col_expr(
                smw_task::Column::StateId,
                Expr::value(task.state_id.clone()),
            )
            .filter(smw_task::Column::Id.eq(task.id))
            .exec(db)
            .await?;
    }
    for timer in &plan.timers {
        smw_timer::Entity::update_many()
            .col_expr(
                smw_timer::Column::DefinitionVersionId,
                Expr::value(target_version.id),
            )
            .col_expr(
                smw_timer::Column::TimerDefinitionId,
                Expr::value(timer.definition_id.clone()),
            )
            .col_expr(
                smw_timer::Column::StateId,
                Expr::value(timer.state_id.clone()),
            )
            .filter(smw_timer::Column::Id.eq(timer.id))
            .exec(db)
            .await?;
    }

    // 改名可能形成 A->B、B->A。先在同一事务内把活动令牌状态改为临时唯一值并
    // 断开父引用，再写最终状态，避免唯一约束和逐行更新时的短暂父引用错误。
    let all_token_migrations = plan.tokens.iter().chain(plan.history_tokens.iter());
    for token in all_token_migrations.clone() {
        smw_state_token::Entity::update_many()
            .col_expr(
                smw_state_token::Column::StateId,
                Expr::value(format!("__smw_migration_tmp_{}", token.id)),
            )
            .col_expr(
                smw_state_token::Column::ParentTokenId,
                Expr::value(Option::<i64>::None),
            )
            .filter(smw_state_token::Column::Id.eq(token.id))
            .exec(db)
            .await?;
    }
    let token_ids = plan
        .tokens
        .iter()
        .map(|token| (token.old_state_id.as_str(), token.id))
        .collect::<HashMap<_, _>>();
    for token in all_token_migrations {
        let parent_token_id = token
            .parent_old_state_id
            .as_deref()
            .and_then(|parent| token_ids.get(parent).copied());
        let mut update = smw_state_token::Entity::update_many()
            .col_expr(
                smw_state_token::Column::StateId,
                Expr::value(token.state_id.clone()),
            )
            .col_expr(
                smw_state_token::Column::ParentTokenId,
                Expr::value(parent_token_id),
            )
            .col_expr(
                smw_state_token::Column::RegionId,
                Expr::value(token.region_id.clone()),
            )
            .col_expr(
                smw_state_token::Column::UpdaterId,
                Expr::value(actor.user_id as i64),
            )
            .col_expr(smw_state_token::Column::UpdateMs, Expr::value(now));
        if let Some(history_json) = &token.history_json {
            update = update.col_expr(
                smw_state_token::Column::HistoryJson,
                Expr::value(history_json.clone()),
            );
        }
        update
            .filter(smw_state_token::Column::Id.eq(token.id))
            .exec(db)
            .await?;
    }

    smw_api::mo::smw_audit_log::ActiveModel {
        id: sea_orm::ActiveValue::Set(audit_id),
        app_code: sea_orm::ActiveValue::Set(app_code.into()),
        instance_id: sea_orm::ActiveValue::Set(Some(instance_id)),
        definition_id: sea_orm::ActiveValue::Set(Some(instance.definition_id)),
        definition_version_id: sea_orm::ActiveValue::Set(Some(target_version.id)),
        task_id: sea_orm::ActiveValue::Set(None),
        job_id: sea_orm::ActiveValue::Set(None),
        command_record_id: sea_orm::ActiveValue::Set(command_record_id),
        audit_category: sea_orm::ActiveValue::Set(6i16),
        audit_action: sea_orm::ActiveValue::Set("MIGRATE_VERSION".into()),
        actor_id: sea_orm::ActiveValue::Set(actor.user_id as i64),
        actor_subject: sea_orm::ActiveValue::Set(Some(actor.primary_subject())),
        source: sea_orm::ActiveValue::Set("version_migration".into()),
        reason: sea_orm::ActiveValue::Set(Some("实例版本迁移确认执行".into())),
        before_json: sea_orm::ActiveValue::Set(Some(json!({
            "version_no": instance.version_no,
            "revision": instance.revision,
            "active_states": plan.report.active_states,
        }))),
        after_json: sea_orm::ActiveValue::Set(Some(json!({
            "version_no": target_version.version_no,
            "revision": instance.revision + 1,
            "active_states": plan.snapshot.active.iter().collect::<Vec<_>>(),
        }))),
        detail_json: sea_orm::ActiveValue::Set(Some(json!({
            "tasks": plan.report.task_count,
            "timers": plan.report.timer_count,
            "mappings": mappings,
            "resolved_active_states": plan.state_mappings,
        }))),
        trace_id: sea_orm::ActiveValue::Set(None),
        occurred_ms: sea_orm::ActiveValue::Set(now),
        creater_id: sea_orm::ActiveValue::Set(actor.user_id as i64),
        create_ms: sea_orm::ActiveValue::Set(now),
        updater_id: sea_orm::ActiveValue::Set(actor.user_id as i64),
        update_ms: sea_orm::ActiveValue::Set(now),
    }
    .insert(db)
    .await?;

    Ok(json!({
        "instance_id": instance_id.to_string(),
        "from_version": instance.version_no,
        "to_version": target_version.version_no,
        "migrated_tasks": plan.report.task_count,
        "migrated_timers": plan.report.timer_count,
    }))
}

/// 便捷事务包装，供 HTTP 层使用；运行时本身仍提供不提交事务的版本。
pub async fn migrate_in_transaction<DB: TransactionTrait>(
    db: &DB,
    app_code: &str,
    instance_id: i64,
    target_version_no: i32,
    actor: &ActorContext,
) -> Result<Value, WorkflowError> {
    migrate_in_transaction_with_mappings(
        db,
        app_code,
        instance_id,
        target_version_no,
        MigrationMappings::default(),
        actor,
    )
    .await
}

pub async fn migrate_in_transaction_with_mappings<
    DB: TransactionTrait,
    M: IntoMigrationMappings,
>(
    db: &DB,
    app_code: &str,
    instance_id: i64,
    target_version_no: i32,
    mappings: M,
    actor: &ActorContext,
) -> Result<Value, WorkflowError> {
    let tx = db.begin().await?;
    let audit_id = crate::clock::IdWorkerGenerator
        .next_id()
        .map_err(crate::error::WorkflowError::from)? as i64;
    match execute_migration_with_mappings(
        &tx,
        app_code,
        instance_id,
        target_version_no,
        mappings,
        actor,
        None,
        audit_id,
    )
    .await
    {
        Ok(result) => {
            tx.commit().await?;
            Ok(result)
        }
        Err(error) => {
            let _ = tx.rollback().await;
            Err(error)
        }
    }
}

use crate::clock::{Clock, IdGenerator};
