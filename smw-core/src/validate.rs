//! 发布前静态校验。所有问题带稳定错误码、JSON 路径和可选节点/转移 ID。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

use crate::model::*;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ValidationIssue {
    pub code: String,
    pub path: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default)]
    pub severity: IssueSeverity,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum IssueSeverity {
    #[default]
    Error,
    Warning,
}

impl ValidationIssue {
    pub fn error(
        code: impl Into<String>,
        path: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            code: code.into(),
            path: path.into(),
            message: message.into(),
            node_id: None,
            severity: IssueSeverity::Error,
        }
    }

    pub fn with_node(mut self, id: impl Into<String>) -> Self {
        self.node_id = Some(id.into());
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ValidationReport {
    pub valid: bool,
    pub errors: Vec<ValidationIssue>,
    pub warnings: Vec<ValidationIssue>,
}

#[derive(Debug, thiserror::Error)]
#[error("流程定义校验失败，共 {0} 个错误")]
pub struct DefinitionValidationError(pub usize);

pub fn validate(definition: &ProcessDefinition) -> ValidationReport {
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    validate_basic(definition, &mut errors, &mut warnings);
    let valid = errors.is_empty();
    ValidationReport {
        valid,
        errors,
        warnings,
    }
}

fn push(errors: &mut Vec<ValidationIssue>, issue: ValidationIssue) {
    errors.push(issue);
}

fn validate_basic(
    definition: &ProcessDefinition,
    errors: &mut Vec<ValidationIssue>,
    warnings: &mut Vec<ValidationIssue>,
) {
    if definition.schema_version != crate::PROCESS_DEFINITION_SCHEMA_VERSION {
        push(
            errors,
            ValidationIssue::error(
                "UNSUPPORTED_SCHEMA_VERSION",
                "$.schema_version",
                format!(
                    "仅支持 schema_version={}，实际为 {}",
                    crate::PROCESS_DEFINITION_SCHEMA_VERSION,
                    definition.schema_version
                ),
            ),
        );
    }
    validate_identifier(&definition.app_code, "$.app_code", "app_code", errors);
    validate_identifier(
        &definition.process_key,
        "$.process_key",
        "process_key",
        errors,
    );
    validate_text(&definition.name, 1, 100, "$.name", "name", errors);
    if definition.states.is_empty() {
        push(
            errors,
            ValidationIssue::error("NO_STATES", "$.states", "流程至少需要一个状态"),
        );
        return;
    }
    if definition.states.len() > 2_000 {
        push(
            errors,
            ValidationIssue::error("TOO_MANY_STATES", "$.states", "单版本状态数不能超过 2000"),
        );
    }
    if definition.transitions.len() > 10_000 {
        push(
            errors,
            ValidationIssue::error(
                "TOO_MANY_TRANSITIONS",
                "$.transitions",
                "单版本转移数不能超过 10000",
            ),
        );
    }
    if definition.max_steps_per_command == 0 || definition.max_steps_per_command > 10_000 {
        push(
            errors,
            ValidationIssue::error(
                "INVALID_STEP_LIMIT",
                "$.max_steps_per_command",
                "单命令最大步数必须在 1..=10000",
            ),
        );
    }
    if definition.max_subprocess_depth == 0 || definition.max_subprocess_depth > 100 {
        push(
            errors,
            ValidationIssue::error(
                "INVALID_SUBPROCESS_DEPTH",
                "$.max_subprocess_depth",
                "子流程最大深度必须在 1..=100",
            ),
        );
    }
    if let Some(schema) = &definition.input_schema {
        crate::input::validate_schema_definition(schema, "$.input_schema", errors);
    }
    if definition.variables.max_bytes == 0 || definition.variables.max_bytes > 16 * 1024 * 1024 {
        push(
            errors,
            ValidationIssue::error(
                "INVALID_VARIABLE_LIMIT",
                "$.variables.max_bytes",
                "变量大小上限必须在 1..=16777216 字节",
            ),
        );
    }
    if definition.variables.max_array_len == 0 || definition.variables.max_array_len > 100_000 {
        push(
            errors,
            ValidationIssue::error(
                "INVALID_VARIABLE_LIMIT",
                "$.variables.max_array_len",
                "变量数组长度上限必须在 1..=100000",
            ),
        );
    }
    if definition.variables.max_depth == 0 || definition.variables.max_depth > 64 {
        push(
            errors,
            ValidationIssue::error(
                "INVALID_VARIABLE_LIMIT",
                "$.variables.max_depth",
                "变量深度上限必须在 1..=64",
            ),
        );
    }

    let mut states = HashMap::new();
    for (index, state) in definition.states.iter().enumerate() {
        let path = format!("$.states[{index}]");
        validate_id(&state.id, &format!("{path}.id"), "状态 ID", errors);
        validate_text(
            &state.name,
            1,
            100,
            &format!("{path}.name"),
            "状态名称",
            errors,
        );
        if states.insert(state.id.as_str(), state).is_some() {
            push(
                errors,
                ValidationIssue::error(
                    "DUPLICATE_STATE_ID",
                    format!("{path}.id"),
                    format!("状态 ID {} 重复", state.id),
                )
                .with_node(&state.id),
            );
        }
        if let Some(parent_id) = &state.parent_id {
            if parent_id == &state.id {
                push(
                    errors,
                    ValidationIssue::error(
                        "SELF_PARENT",
                        format!("{path}.parent_id"),
                        "状态不能以自身为父",
                    )
                    .with_node(&state.id),
                );
            }
        }
        if state.kind == StateKind::Initial && state.parent_id.is_none() {
            // 顶层初始节点合法；复合状态还应有自己的 initial 子节点。
        }
        if matches!(
            state.kind,
            StateKind::Compound | StateKind::Parallel | StateKind::Region
        ) {
            let children = definition.children_of(Some(&state.id));
            if children.is_empty() {
                push(
                    errors,
                    ValidationIssue::error(
                        "EMPTY_CONTAINER",
                        format!("{path}.kind"),
                        "复合/并行/区域状态必须包含子状态",
                    )
                    .with_node(&state.id),
                );
            }
            if state.kind == StateKind::Compound
                && !children
                    .iter()
                    .any(|child| child.kind == StateKind::Initial)
            {
                push(
                    errors,
                    ValidationIssue::error(
                        "MISSING_CHILD_INITIAL",
                        format!("{path}.id"),
                        "复合状态必须有一个 initial 子状态",
                    )
                    .with_node(&state.id),
                );
            }
            if state.kind == StateKind::Parallel {
                let regions = children
                    .iter()
                    .filter(|child| child.kind == StateKind::Region)
                    .count();
                if regions < 2 {
                    push(
                        errors,
                        ValidationIssue::error(
                            "PARALLEL_REGIONS",
                            format!("{path}.id"),
                            "并行状态至少需要两个 region 子状态",
                        )
                        .with_node(&state.id),
                    );
                }
            }
        }
        if state.kind == StateKind::Region && state.parent_id.is_none() {
            push(
                errors,
                ValidationIssue::error(
                    "ORPHAN_REGION",
                    format!("{path}.parent_id"),
                    "区域必须归属于 parallel 状态",
                )
                .with_node(&state.id),
            );
        }
        if state.kind == StateKind::History {
            let Some(parent_id) = &state.parent_id else {
                push(
                    errors,
                    ValidationIssue::error(
                        "HISTORY_WITHOUT_PARENT",
                        format!("{path}.parent_id"),
                        "历史状态必须位于复合状态内部",
                    )
                    .with_node(&state.id),
                );
                continue;
            };
            if state.default_history_target.is_none() {
                warnings.push(
                    ValidationIssue::error(
                        "HISTORY_NO_DEFAULT",
                        format!("{path}.default_history_target"),
                        "建议配置无历史快照时的默认目标",
                    )
                    .with_node(&state.id),
                );
            } else if let Some(target) =
                definition.state(state.default_history_target.as_ref().unwrap())
            {
                if target.parent_id.as_deref() != Some(parent_id.as_str()) {
                    push(
                        errors,
                        ValidationIssue::error(
                            "INVALID_HISTORY_TARGET",
                            format!("{path}.default_history_target"),
                            "历史默认目标必须是同一父状态的直接子节点",
                        )
                        .with_node(&state.id),
                    );
                }
            } else {
                push(
                    errors,
                    ValidationIssue::error(
                        "UNKNOWN_HISTORY_TARGET",
                        format!("{path}.default_history_target"),
                        "历史默认目标不存在",
                    )
                    .with_node(&state.id),
                );
            }
        }
    }

    // 父引用必须存在、类型允许包含子节点，且不能成环。
    for state in &definition.states {
        if let Some(parent_id) = &state.parent_id {
            match states.get(parent_id.as_str()) {
                None => push(
                    errors,
                    ValidationIssue::error(
                        "UNKNOWN_PARENT",
                        format!("$.states[{}].parent_id", state.id),
                        format!("父状态 {parent_id} 不存在"),
                    )
                    .with_node(&state.id),
                ),
                Some(parent)
                    if !matches!(
                        parent.kind,
                        StateKind::Compound | StateKind::Parallel | StateKind::Region
                    ) =>
                {
                    push(
                        errors,
                        ValidationIssue::error(
                            "INVALID_PARENT_KIND",
                            format!("$.states[{}].parent_id", state.id),
                            "只有 compound/parallel/region 可以包含子状态",
                        )
                        .with_node(&state.id),
                    );
                }
                _ => {}
            }
        }
        let mut seen = HashSet::new();
        let mut current = Some(state.id.as_str());
        while let Some(id) = current {
            if !seen.insert(id) {
                push(
                    errors,
                    ValidationIssue::error(
                        "STATE_PARENT_CYCLE",
                        format!("$.states[{}].parent_id", state.id),
                        "状态父子关系存在环",
                    )
                    .with_node(&state.id),
                );
                break;
            }
            current = states.get(id).and_then(|node| node.parent_id.as_deref());
        }
    }

    let top_initial: Vec<_> = definition
        .states
        .iter()
        .filter(|state| state.parent_id.is_none() && state.kind == StateKind::Initial)
        .collect();
    if top_initial.len() != 1 {
        push(
            errors,
            ValidationIssue::error(
                "TOP_INITIAL_COUNT",
                "$.states",
                format!(
                    "顶层必须且只能有一个 initial 状态，实际 {}",
                    top_initial.len()
                ),
            ),
        );
    }
    for parent in definition
        .states
        .iter()
        .filter(|state| state.kind == StateKind::Compound)
    {
        let count = definition
            .children_of(Some(&parent.id))
            .iter()
            .filter(|child| child.kind == StateKind::Initial)
            .count();
        if count > 1 {
            push(
                errors,
                ValidationIssue::error(
                    "MULTIPLE_CHILD_INITIAL",
                    format!("$.states[{}]", parent.id),
                    "复合状态只能有一个 initial 子状态",
                )
                .with_node(&parent.id),
            );
        }
    }

    let mut transitions = HashSet::new();
    for (index, transition) in definition.transitions.iter().enumerate() {
        let path = format!("$.transitions[{index}]");
        validate_id(&transition.id, &format!("{path}.id"), "转移 ID", errors);
        if !transitions.insert(transition.id.as_str()) {
            push(
                errors,
                ValidationIssue::error(
                    "DUPLICATE_TRANSITION_ID",
                    format!("{path}.id"),
                    format!("转移 ID {} 重复", transition.id),
                )
                .with_node(&transition.id),
            );
        }
        if !states.contains_key(transition.source.as_str()) {
            push(
                errors,
                ValidationIssue::error(
                    "UNKNOWN_SOURCE",
                    format!("{path}.source"),
                    format!("源状态 {} 不存在", transition.source),
                )
                .with_node(&transition.id),
            );
        }
        if !states.contains_key(transition.target.as_str()) {
            push(
                errors,
                ValidationIssue::error(
                    "UNKNOWN_TARGET",
                    format!("{path}.target"),
                    format!("目标状态 {} 不存在", transition.target),
                )
                .with_node(&transition.id),
            );
        }
        if transition.internal && transition.source != transition.target {
            push(
                errors,
                ValidationIssue::error(
                    "INVALID_INTERNAL_TRANSITION",
                    format!("{path}.internal"),
                    "内部转移的 source 与 target 必须相同",
                )
                .with_node(&transition.id),
            );
        }
        if transition.priority < -100_000 || transition.priority > 100_000 {
            push(
                errors,
                ValidationIssue::error(
                    "INVALID_PRIORITY",
                    format!("{path}.priority"),
                    "priority 必须在 -100000..=100000",
                )
                .with_node(&transition.id),
            );
        }
        if let Some(guard) = &transition.guard {
            let mut condition_issues = Vec::new();
            crate::condition::validate_condition_paths(guard, &mut condition_issues);
            for message in condition_issues {
                push(
                    errors,
                    ValidationIssue::error("INVALID_GUARD", format!("{path}.guard"), message)
                        .with_node(&transition.id),
                );
            }
        }
    }

    validate_actions(definition, errors);
    validate_tasks(definition, &states, errors);
    validate_initiator_task(definition, &states, errors);
    validate_timers(definition, &states, errors);
    validate_subprocesses(definition, &states, errors);
    validate_reachability(definition, &states, errors, warnings);
}

fn validate_actions(definition: &ProcessDefinition, errors: &mut Vec<ValidationIssue>) {
    let mut ids = HashSet::new();
    for (index, action) in definition.actions.iter().enumerate() {
        let path = format!("$.actions[{index}]");
        validate_id(&action.id, &format!("{path}.id"), "动作 ID", errors);
        if !ids.insert(action.id.as_str()) {
            push(
                errors,
                ValidationIssue::error(
                    "DUPLICATE_ACTION_ID",
                    format!("{path}.id"),
                    format!("动作 ID {} 重复", action.id),
                )
                .with_node(&action.id),
            );
        }
        if action.timeout_ms == 0 || action.timeout_ms > 3_600_000 {
            push(
                errors,
                ValidationIssue::error(
                    "INVALID_ACTION_TIMEOUT",
                    format!("{path}.timeout_ms"),
                    "动作超时必须在 1..=3600000ms",
                )
                .with_node(&action.id),
            );
        }
        if action.retry.max_attempts == 0 || action.retry.max_attempts > 100 {
            push(
                errors,
                ValidationIssue::error(
                    "INVALID_RETRY",
                    format!("{path}.retry.max_attempts"),
                    "最大尝试次数必须在 1..=100",
                )
                .with_node(&action.id),
            );
        }
        if !action.retry.multiplier.is_finite() || !(1.0..=10.0).contains(&action.retry.multiplier)
        {
            push(
                errors,
                ValidationIssue::error(
                    "INVALID_RETRY",
                    format!("{path}.retry.multiplier"),
                    "退避倍数必须在 1.0..=10.0",
                )
                .with_node(&action.id),
            );
        }
        match action.kind {
            ActionKind::Rust
                if action
                    .handler_code
                    .as_deref()
                    .unwrap_or("")
                    .trim()
                    .is_empty() =>
            {
                push(
                    errors,
                    ValidationIssue::error(
                        "MISSING_HANDLER",
                        format!("{path}.handler_code"),
                        "Rust 动作必须配置 handler_code",
                    )
                    .with_node(&action.id),
                );
            }
            ActionKind::Http if action.path.as_deref().unwrap_or("").trim().is_empty() => {
                push(
                    errors,
                    ValidationIssue::error(
                        "MISSING_HTTP_TARGET",
                        format!("{path}.path"),
                        "HTTP 动作必须配置 endpoint_id + path 或受控 path",
                    )
                    .with_node(&action.id),
                );
            }
            ActionKind::Event
                if action
                    .event_subject
                    .as_deref()
                    .unwrap_or("")
                    .trim()
                    .is_empty() =>
            {
                push(
                    errors,
                    ValidationIssue::error(
                        "MISSING_EVENT_SUBJECT",
                        format!("{path}.event_subject"),
                        "事件动作必须配置 event_subject",
                    )
                    .with_node(&action.id),
                );
            }
            _ => {}
        }
        for (header, _) in &action.headers {
            let lower = header.to_ascii_lowercase();
            if matches!(
                lower.as_str(),
                "authorization" | "cookie" | "host" | "content-length" | "x-user-id"
            ) {
                push(
                    errors,
                    ValidationIssue::error(
                        "FORBIDDEN_HEADER",
                        format!("{path}.headers.{header}"),
                        "密钥、身份和连接级 header 不允许写在流程定义中",
                    )
                    .with_node(&action.id),
                );
            }
        }
    }
    let action_ids: HashSet<_> = definition.actions.iter().map(|a| a.id.as_str()).collect();
    for state in &definition.states {
        for action_id in state.entry_actions.iter().chain(state.exit_actions.iter()) {
            if !action_ids.contains(action_id.as_str()) {
                push(
                    errors,
                    ValidationIssue::error(
                        "UNKNOWN_STATE_ACTION",
                        format!("$.states[{}]", state.id),
                        format!("引用的动作 {action_id} 不存在"),
                    )
                    .with_node(&state.id),
                );
            }
        }
    }
    for transition in &definition.transitions {
        for action_id in &transition.actions {
            if !action_ids.contains(action_id.as_str()) {
                push(
                    errors,
                    ValidationIssue::error(
                        "UNKNOWN_TRANSITION_ACTION",
                        format!("$.transitions[{}]", transition.id),
                        format!("引用的动作 {action_id} 不存在"),
                    )
                    .with_node(&transition.id),
                );
            }
        }
    }
    let mut compensated = HashSet::new();
    for (index, compensation) in definition.compensations.iter().enumerate() {
        let path = format!("$.compensations[{index}]");
        if !action_ids.contains(compensation.action_id.as_str()) {
            push(
                errors,
                ValidationIssue::error(
                    "UNKNOWN_COMPENSATED_ACTION",
                    format!("{path}.action_id"),
                    "被补偿动作不存在",
                )
                .with_node(&compensation.id),
            );
        }
        if !action_ids.contains(compensation.compensation_action_id.as_str()) {
            push(
                errors,
                ValidationIssue::error(
                    "UNKNOWN_COMPENSATION_ACTION",
                    format!("{path}.compensation_action_id"),
                    "补偿动作不存在",
                )
                .with_node(&compensation.id),
            );
        }
        if !compensated.insert(compensation.action_id.as_str()) {
            push(
                errors,
                ValidationIssue::error(
                    "DUPLICATE_COMPENSATION",
                    format!("{path}.action_id"),
                    "同一正向动作只能配置一个补偿动作",
                )
                .with_node(&compensation.id),
            );
        }
    }
}

fn validate_tasks(
    definition: &ProcessDefinition,
    states: &HashMap<&str, &StateNode>,
    errors: &mut Vec<ValidationIssue>,
) {
    let mut ids = HashSet::new();
    for (index, task) in definition.tasks.iter().enumerate() {
        let path = format!("$.tasks[{index}]");
        validate_id(&task.id, &format!("{path}.id"), "任务 ID", errors);
        if !ids.insert(task.id.as_str()) {
            push(
                errors,
                ValidationIssue::error(
                    "DUPLICATE_TASK_ID",
                    format!("{path}.id"),
                    format!("任务 ID {} 重复", task.id),
                )
                .with_node(&task.id),
            );
        }
        if !states.contains_key(task.state_id.as_str()) {
            push(
                errors,
                ValidationIssue::error(
                    "UNKNOWN_TASK_STATE",
                    format!("{path}.state_id"),
                    "任务所属状态不存在",
                )
                .with_node(&task.id),
            );
        }
        // 申请人任务由运行时绑到发起人本人，定义里不必写候选主体。
        if task.subjects.is_empty() && definition.initiator_task.as_deref() != Some(task.id.as_str())
        {
            push(
                errors,
                ValidationIssue::error(
                    "NO_TASK_SUBJECTS",
                    format!("{path}.subjects"),
                    "人工任务至少需要一个候选主体",
                )
                .with_node(&task.id),
            );
        }
        for subject in &task.subjects {
            let valid = match subject {
                SubjectRef::User(id)
                | SubjectRef::Role(id)
                | SubjectRef::Org(id)
                | SubjectRef::Provider(id) => !id.trim().is_empty(),
                SubjectRef::Expression(expr) => !expr.trim().is_empty(),
            };
            if !valid {
                push(
                    errors,
                    ValidationIssue::error(
                        "EMPTY_TASK_SUBJECT",
                        format!("{path}.subjects"),
                        "候选主体标识或表达式不能为空",
                    )
                    .with_node(&task.id),
                );
            }
        }
        if matches!(task.mode, TaskMode::Sequential) && task.subjects.len() < 2 {
            push(
                errors,
                ValidationIssue::error(
                    "SEQUENTIAL_SUBJECTS",
                    format!("{path}.subjects"),
                    "顺序审批至少需要两个主体轮次",
                )
                .with_node(&task.id),
            );
        }
        if let Some(schema) = &task.form_schema {
            crate::form::validate_form_definition(schema, &format!("{path}.form_schema"), errors);
        }
        if task.due_ms == Some(0) {
            push(
                errors,
                ValidationIssue::error(
                    "INVALID_TASK_DUE",
                    format!("{path}.due_ms"),
                    "任务相对到期时间必须大于 0",
                )
                .with_node(&task.id),
            );
        }
        if !task.return_states.is_empty() {
            if !task.allow_return {
                push(
                    errors,
                    ValidationIssue::error(
                        "RETURN_DISABLED_WITH_TARGETS",
                        format!("{path}.return_states"),
                        "已声明退回目标，但 allow_return 为 false",
                    )
                    .with_node(&task.id),
                );
            }
            let mut seen = HashSet::new();
            for (index, state_id) in task.return_states.iter().enumerate() {
                let state_path = format!("{path}.return_states[{index}]");
                if !seen.insert(state_id.as_str()) {
                    push(
                        errors,
                        ValidationIssue::error(
                            "DUPLICATE_RETURN_TARGET",
                            &state_path,
                            format!("退回目标 {state_id} 重复"),
                        )
                        .with_node(&task.id),
                    );
                    continue;
                }
                if !states.contains_key(state_id.as_str()) {
                    push(
                        errors,
                        ValidationIssue::error(
                            "UNKNOWN_RETURN_TARGET",
                            &state_path,
                            format!("退回目标状态 {state_id} 不存在"),
                        )
                        .with_node(&task.id),
                    );
                    continue;
                }
                if state_id == &task.state_id {
                    push(
                        errors,
                        ValidationIssue::error(
                            "RETURN_TARGET_SELF",
                            &state_path,
                            "退回目标不能是任务自身所在状态",
                        )
                        .with_node(&task.id),
                    );
                }
                // 退回只能落到有人工环节的位置，否则执行点会停在没人能办理的状态。
                if !definition
                    .tasks
                    .iter()
                    .any(|other| &other.state_id == state_id)
                {
                    push(
                        errors,
                        ValidationIssue::error(
                            "RETURN_TARGET_WITHOUT_TASK",
                            &state_path,
                            format!("退回目标状态 {state_id} 没有人工任务"),
                        )
                        .with_node(&task.id),
                    );
                }
            }
        }
    }
}

/// 「申请人」任务的校验。
///
/// 申请人任务是**流程入口唯一的人环节**：start 一进来就会把它办掉，
/// 所以它的状态必须就是 initial 的出边目标，且必须声明 `complete_event`
/// （start 内部按该事件继续流转）。它不是并行/会签环节，也不该要求签收。
fn validate_initiator_task(
    definition: &ProcessDefinition,
    states: &HashMap<&str, &StateNode>,
    errors: &mut Vec<ValidationIssue>,
) {
    let Some(task_id) = definition.initiator_task.as_deref() else {
        // OA 类流程（category=office）是「申请人填单 → 审批 → 归档」的单据语义：
        // 没有申请人环节就没人能补填、退回也没人接，属于定义缺陷而非风格问题，
        // 因此在定义期直接拦下。非 OA 类（事件驱动的技术流程）不受此约束。
        if is_office_category(definition) {
            push(
                errors,
                ValidationIssue::error(
                    "MISSING_INITIATOR_TASK",
                    "$.initiator_task",
                    "OA 类流程必须声明 initiator_task：申请人环节是补填与退回的落点",
                ),
            );
        }
        return;
    };
    let Some(task) = definition.tasks.iter().find(|task| task.id == task_id) else {
        push(
            errors,
            ValidationIssue::error(
                "UNKNOWN_INITIATOR_TASK",
                "$.initiator_task",
                format!("申请人任务 {task_id} 不存在"),
            ),
        );
        return;
    };
    if !matches!(task.mode, TaskMode::Single) {
        push(
            errors,
            ValidationIssue::error(
                "INITIATOR_TASK_MODE",
                "$.initiator_task",
                "申请人任务必须是单人办理（mode=single）",
            )
            .with_node(&task.id),
        );
    }
    if task.complete_event.is_none() {
        push(
            errors,
            ValidationIssue::error(
                "INITIATOR_TASK_WITHOUT_EVENT",
                "$.initiator_task",
                "申请人任务必须声明 complete_event：提交后按该事件进入下一环节",
            )
            .with_node(&task.id),
        );
    }
    if task.claim_required {
        push(
            errors,
            ValidationIssue::error(
                "INITIATOR_TASK_CLAIM",
                "$.initiator_task",
                "申请人任务由发起人当场提交，不能要求先签收",
            )
            .with_node(&task.id),
        );
    }
    // 必须是 initial 的出边目标：start 只走到这一步，再往里就不在入口了。
    let Some(initial) = definition
        .states
        .iter()
        .find(|state| state.parent_id.is_none() && state.kind == StateKind::Initial)
    else {
        return;
    };
    let entry_state = definition
        .transitions
        .iter()
        .find(|transition| transition.source == initial.id)
        .map(|transition| transition.target.clone());
    match entry_state {
        Some(entry) if entry == task.state_id => {}
        Some(entry) => push(
            errors,
            ValidationIssue::error(
                "INITIATOR_TASK_NOT_ENTRY",
                "$.initiator_task",
                format!(
                    "申请人任务必须位于流程入口状态（initial 的下一步是 {entry}，任务在 {}）",
                    task.state_id
                ),
            )
            .with_node(&task.id),
        ),
        None => push(
            errors,
            ValidationIssue::error(
                "INITIATOR_TASK_NOT_ENTRY",
                "$.initiator_task",
                "initial 没有出边，无法确定流程入口状态",
            )
            .with_node(&task.id),
        ),
    }
    if !states.contains_key(task.state_id.as_str()) {
        return;
    }
}

/// OA 类流程的判定口径：`category` 为 `office`（或 `office:*` 细分）。
/// 以显式类别为准，不去猜流程结构——事件驱动的技术流程允许没有申请人环节。
fn is_office_category(definition: &ProcessDefinition) -> bool {
    definition
        .category
        .as_deref()
        .map(str::trim)
        .is_some_and(|category| category == "office" || category.starts_with("office:"))
}

fn validate_timers(
    definition: &ProcessDefinition,
    states: &HashMap<&str, &StateNode>,
    errors: &mut Vec<ValidationIssue>,
) {    let task_ids: HashSet<_> = definition
        .tasks
        .iter()
        .map(|task| task.id.as_str())
        .collect();
    let mut ids = HashSet::new();
    for (index, timer) in definition.timers.iter().enumerate() {
        let path = format!("$.timers[{index}]");
        validate_id(&timer.id, &format!("{path}.id"), "计时器 ID", errors);
        if !ids.insert(timer.id.as_str()) {
            push(
                errors,
                ValidationIssue::error(
                    "DUPLICATE_TIMER_ID",
                    format!("{path}.id"),
                    format!("计时器 ID {} 重复", timer.id),
                )
                .with_node(&timer.id),
            );
        }
        if let Some(state_id) = &timer.state_id
            && !states.contains_key(state_id.as_str())
        {
            push(
                errors,
                ValidationIssue::error(
                    "UNKNOWN_TIMER_STATE",
                    format!("{path}.state_id"),
                    "计时器状态不存在",
                )
                .with_node(&timer.id),
            );
        }
        if let Some(task_id) = &timer.task_id
            && !task_ids.contains(task_id.as_str())
        {
            push(
                errors,
                ValidationIssue::error(
                    "UNKNOWN_TIMER_TASK",
                    format!("{path}.task_id"),
                    "计时器任务不存在",
                )
                .with_node(&timer.id),
            );
        }
        match timer.kind {
            TimerKind::StateTimeout | TimerKind::DelayEvent if timer.delay_ms.unwrap_or(0) == 0 => {
                push(
                    errors,
                    ValidationIssue::error(
                        "INVALID_TIMER_DELAY",
                        format!("{path}.delay_ms"),
                        "相对计时器必须配置大于 0 的 delay_ms",
                    )
                    .with_node(&timer.id),
                );
            }
            TimerKind::TaskDue if timer.task_id.is_none() => {
                push(
                    errors,
                    ValidationIssue::error(
                        "TIMER_TASK_REQUIRED",
                        format!("{path}.task_id"),
                        "任务到期计时器必须关联 task_id",
                    )
                    .with_node(&timer.id),
                );
            }
            TimerKind::Absolute if timer.absolute_ms.is_none() => {
                push(
                    errors,
                    ValidationIssue::error(
                        "TIMER_ABSOLUTE_REQUIRED",
                        format!("{path}.absolute_ms"),
                        "绝对时间计时器必须配置 absolute_ms",
                    )
                    .with_node(&timer.id),
                );
            }
            _ => {}
        }
    }
}

fn validate_subprocesses(
    definition: &ProcessDefinition,
    states: &HashMap<&str, &StateNode>,
    errors: &mut Vec<ValidationIssue>,
) {
    let mut ids = HashSet::new();
    for (index, subprocess) in definition.subprocesses.iter().enumerate() {
        let path = format!("$.subprocesses[{index}]");
        validate_id(&subprocess.id, &format!("{path}.id"), "子流程 ID", errors);
        if !ids.insert(subprocess.id.as_str()) {
            push(
                errors,
                ValidationIssue::error(
                    "DUPLICATE_SUBPROCESS_ID",
                    format!("{path}.id"),
                    "子流程配置 ID 重复",
                )
                .with_node(&subprocess.id),
            );
        }
        if states
            .get(subprocess.state_id.as_str())
            .is_none_or(|state| state.kind != StateKind::Subprocess)
        {
            push(
                errors,
                ValidationIssue::error(
                    "INVALID_SUBPROCESS_STATE",
                    format!("{path}.state_id"),
                    "子流程配置必须关联 subprocess 类型状态",
                )
                .with_node(&subprocess.id),
            );
        }
        validate_identifier(
            &subprocess.app_code,
            &format!("{path}.app_code"),
            "app_code",
            errors,
        );
        validate_identifier(
            &subprocess.process_key,
            &format!("{path}.process_key"),
            "process_key",
            errors,
        );
        if subprocess.version_policy == SubprocessVersionPolicy::Pinned
            && subprocess.pinned_version.unwrap_or(0) == 0
        {
            push(
                errors,
                ValidationIssue::error(
                    "PINNED_VERSION_REQUIRED",
                    format!("{path}.pinned_version"),
                    "固定版本策略必须提供大于 0 的 pinned_version",
                )
                .with_node(&subprocess.id),
            );
        }
        if subprocess.app_code == definition.app_code
            && subprocess.process_key == definition.process_key
        {
            push(
                errors,
                ValidationIssue::error(
                    "SELF_SUBPROCESS",
                    format!("{path}.process_key"),
                    "流程不能直接调用自身；如需递归必须由不同版本/显式深度策略支持",
                )
                .with_node(&subprocess.id),
            );
        }
    }
}

fn validate_reachability(
    definition: &ProcessDefinition,
    states: &HashMap<&str, &StateNode>,
    _errors: &mut Vec<ValidationIssue>,
    warnings: &mut Vec<ValidationIssue>,
) {
    let Some(initial) = definition
        .states
        .iter()
        .find(|state| state.parent_id.is_none() && state.kind == StateKind::Initial)
    else {
        return;
    };
    let mut adjacency: HashMap<&str, Vec<&str>> = HashMap::new();
    for transition in &definition.transitions {
        adjacency
            .entry(transition.source.as_str())
            .or_default()
            .push(transition.target.as_str());
    }
    let mut reachable = HashSet::new();
    let mut queue = vec![initial.id.as_str()];
    while let Some(id) = queue.pop() {
        if !reachable.insert(id) {
            continue;
        }
        if states.contains_key(id) {
            for child in definition.children_of(Some(id)) {
                if reachable.insert(child.id.as_str()) {
                    queue.push(child.id.as_str());
                }
            }
        }
        if let Some(targets) = adjacency.get(id) {
            queue.extend(targets.iter().copied());
        }
    }
    for state in &definition.states {
        if !reachable.contains(state.id.as_str()) {
            warnings.push(
                ValidationIssue::error(
                    "UNREACHABLE_STATE",
                    format!("$.states[{}]", state.id),
                    format!("状态 {} 从顶层初始状态不可达", state.id),
                )
                .with_node(&state.id),
            );
        }
    }
    if !definition
        .states
        .iter()
        .any(|state| state.kind == StateKind::Final)
    {
        warnings.push(ValidationIssue::error(
            "NO_FINAL_STATE",
            "$.states",
            "流程没有 final 状态；若由取消/外部事件结束可忽略",
        ));
    }
}

fn validate_identifier(value: &str, path: &str, label: &str, errors: &mut Vec<ValidationIssue>) {
    if value.is_empty()
        || value.len() > 100
        || !value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
    {
        push(
            errors,
            ValidationIssue::error(
                "INVALID_IDENTIFIER",
                path,
                format!("{label} 只能包含 ASCII 字母、数字、点、下划线和短横线，长度 1..=100"),
            ),
        );
    }
}

fn validate_id(value: &str, path: &str, label: &str, errors: &mut Vec<ValidationIssue>) {
    validate_identifier(value, path, label, errors);
}

fn validate_text(
    value: &str,
    min: usize,
    max: usize,
    path: &str,
    label: &str,
    errors: &mut Vec<ValidationIssue>,
) {
    let length = value.chars().count();
    if length < min || length > max {
        push(
            errors,
            ValidationIssue::error(
                "INVALID_TEXT_LENGTH",
                path,
                format!("{label}长度必须在 {min}..={max} 个字符"),
            ),
        );
    }
}

/// 版本差异只返回稳定 ID 级别的增删改，不比较画布坐标。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct DefinitionDiff {
    pub added: Vec<String>,
    pub removed: Vec<String>,
    pub changed: Vec<String>,
}

impl DefinitionDiff {
    pub fn is_empty(&self) -> bool {
        self.added.is_empty() && self.removed.is_empty() && self.changed.is_empty()
    }
}

pub fn diff_definitions(old: &ProcessDefinition, new: &ProcessDefinition) -> DefinitionDiff {
    let mut result = DefinitionDiff::default();
    diff_group(
        "state",
        &old.states,
        &new.states,
        |v| v.id.clone(),
        &mut result,
    );
    diff_group(
        "transition",
        &old.transitions,
        &new.transitions,
        |v| v.id.clone(),
        &mut result,
    );
    diff_group(
        "task",
        &old.tasks,
        &new.tasks,
        |v| v.id.clone(),
        &mut result,
    );
    diff_group(
        "timer",
        &old.timers,
        &new.timers,
        |v| v.id.clone(),
        &mut result,
    );
    diff_group(
        "action",
        &old.actions,
        &new.actions,
        |v| v.id.clone(),
        &mut result,
    );
    diff_group(
        "subprocess",
        &old.subprocesses,
        &new.subprocesses,
        |v| v.id.clone(),
        &mut result,
    );
    result.added.sort();
    result.removed.sort();
    result.changed.sort();
    result
}

fn diff_group<T: PartialEq, F: Fn(&T) -> String>(
    kind: &str,
    old: &[T],
    new: &[T],
    id: F,
    diff: &mut DefinitionDiff,
) {
    let old: HashMap<String, &T> = old.iter().map(|item| (id(item), item)).collect();
    let new: HashMap<String, &T> = new.iter().map(|item| (id(item), item)).collect();
    for (key, value) in &new {
        match old.get(key) {
            None => diff.added.push(format!("{kind}:{key}")),
            Some(old_value) if *old_value != *value => diff.changed.push(format!("{kind}:{key}")),
            _ => {}
        }
    }
    for key in old.keys() {
        if !new.contains_key(key) {
            diff.removed.push(format!("{kind}:{key}"));
        }
    }
}

/// 规范化 JSON：递归排序对象键并去掉纯画布字段，得到稳定摘要输入。
pub fn canonical_json(definition: &ProcessDefinition) -> Result<Vec<u8>, serde_json::Error> {
    let mut value = serde_json::to_value(definition)?;
    if let Some(states) = value.get_mut("states").and_then(Value::as_array_mut) {
        for state in states {
            if let Some(object) = state.as_object_mut() {
                object.remove("x");
                object.remove("y");
                object.remove("width");
                object.remove("height");
            }
        }
    }
    if let Some(transitions) = value.get_mut("transitions").and_then(Value::as_array_mut) {
        for transition in transitions {
            if let Some(object) = transition.as_object_mut() {
                object.remove("x");
                object.remove("y");
            }
        }
    }
    canonicalize_value(&mut value);
    serde_json::to_vec(&value)
}

/// 定义内容 SHA-256；画布坐标不参与摘要，便于判断语义是否变化。
pub fn definition_digest(definition: &ProcessDefinition) -> Result<String, serde_json::Error> {
    use sha2::{Digest, Sha256};
    let bytes = canonical_json(definition)?;
    let digest = Sha256::digest(bytes);
    Ok(digest.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// 检查多个待发布定义之间的直接/间接子流程循环。
///
/// key 使用 `app_code + '\0' + process_key`；版本固定不改变流程节点身份，
/// 因此环检测按流程 key 而不是版本号。缺失的外部依赖由发布服务另行校验。
pub fn validate_subprocess_graph(definitions: &[ProcessDefinition]) -> Vec<ValidationIssue> {
    let mut graph: HashMap<(&str, &str), Vec<(&str, &str)>> = HashMap::new();
    for definition in definitions {
        let source = (
            definition.app_code.as_str(),
            definition.process_key.as_str(),
        );
        graph.entry(source).or_default().extend(
            definition
                .subprocesses
                .iter()
                .map(|child| (child.app_code.as_str(), child.process_key.as_str())),
        );
    }
    let mut issues = Vec::new();
    for start in graph.keys().copied() {
        let mut path = Vec::new();
        let mut visiting = HashSet::new();
        if let Some(cycle) = find_cycle(start, &graph, &mut visiting, &mut path) {
            issues.push(ValidationIssue::error(
                "SUBPROCESS_CYCLE",
                "$.subprocesses",
                format!("子流程依赖存在循环: {}", cycle.join(" -> ")),
            ));
        }
    }
    issues
}

fn find_cycle<'a>(
    current: (&'a str, &'a str),
    graph: &HashMap<(&'a str, &'a str), Vec<(&'a str, &'a str)>>,
    visiting: &mut HashSet<(&'a str, &'a str)>,
    path: &mut Vec<String>,
) -> Option<Vec<String>> {
    if !visiting.insert(current) {
        let mut cycle = path.clone();
        cycle.push(format!("{}/{}", current.0, current.1));
        return Some(cycle);
    }
    path.push(format!("{}/{}", current.0, current.1));
    for child in graph.get(&current).into_iter().flatten() {
        if let Some(cycle) = find_cycle(*child, graph, visiting, path) {
            return Some(cycle);
        }
    }
    path.pop();
    visiting.remove(&current);
    None
}

fn canonicalize_value(value: &mut Value) {
    match value {
        Value::Object(map) => {
            let sorted = std::mem::take(map);
            let mut sorted: Vec<_> = sorted.into_iter().collect();
            sorted.sort_by(|a, b| a.0.cmp(&b.0));
            for (_, child) in &mut sorted {
                canonicalize_value(child);
            }
            map.extend(sorted);
        }
        Value::Array(items) => items.iter_mut().for_each(canonicalize_value),
        _ => {}
    }
}
