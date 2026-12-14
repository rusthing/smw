//! 无副作用的定义试跑：只执行内核求值，不生成 ID、不写库、不发动作。

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::engine::{self, EngineError, Execution, MachineSnapshot};
use crate::model::ProcessDefinition;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrialInput {
    pub event: String,
    #[serde(default = "default_object")]
    pub event_payload: Value,
    #[serde(default = "default_object")]
    pub command_payload: Value,
    #[serde(default = "default_object")]
    pub variables: Value,
    #[serde(default)]
    pub snapshot: Option<MachineSnapshot>,
    #[serde(default)]
    pub actor_subjects: Vec<String>,
    #[serde(default)]
    pub now_ms: i64,
}

fn default_object() -> Value {
    Value::Object(Default::default())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrialResult {
    pub matched: bool,
    pub ignored: bool,
    pub finished: bool,
    pub active_states: Vec<String>,
    pub steps: Vec<TrialStep>,
    pub variable_preview: Value,
    /// 仅列出将产生的效果类型和目标；试跑本身不会执行这些效果。
    pub planned_effects: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrialStep {
    pub transition_id: String,
    pub source: String,
    pub target: String,
    pub entered: Vec<String>,
    pub exited: Vec<String>,
    pub guard_results: Vec<crate::GuardTrace>,
}

/// 从显式活动快照试跑事件；未提供快照时从初始状态启动。
/// 返回实际选中的转移和守卫轨迹，变量只存在于返回值中。
pub fn trial_event(
    definition: &ProcessDefinition,
    input: &TrialInput,
) -> Result<TrialResult, EngineError> {
    if input.snapshot.is_none() {
        let execution = engine::start(
            definition,
            engine::StartCommand {
                event: None,
                input: Some(&input.event_payload),
                variables: Some(&input.variables),
                task: None,
                actor_subjects: &input.actor_subjects,
                now_ms: input.now_ms,
            },
        )?;
        // 试跑输入若未给快照，先完成启动，再把启动结果作为事件基线。
        return trial_from_execution(definition, input, execution);
    }
    let snapshot = input.snapshot.as_ref().expect("checked above");
    let execution = engine::send_event(
        definition,
        snapshot,
        engine::EventCommand {
            event: &input.event,
            event_payload: Some(&input.event_payload),
            command_payload: Some(&input.command_payload),
            variables: Some(&input.variables),
            task: None,
            actor_subjects: &input.actor_subjects,
            now_ms: input.now_ms,
        },
    )?;
    Ok(summarize(execution))
}

fn trial_from_execution(
    definition: &ProcessDefinition,
    input: &TrialInput,
    started: Execution,
) -> Result<TrialResult, EngineError> {
    let execution = engine::send_event(
        definition,
        &started.snapshot,
        engine::EventCommand {
            event: &input.event,
            event_payload: Some(&input.event_payload),
            command_payload: Some(&input.command_payload),
            variables: Some(&started.variables),
            task: None,
            actor_subjects: &input.actor_subjects,
            now_ms: input.now_ms,
        },
    )?;
    Ok(summarize(execution))
}

fn summarize(execution: Execution) -> TrialResult {
    let matched = !execution.ignored
        && execution.steps.iter().any(|step| {
            step.record.event.as_deref().is_some() || !step.record.guard_traces.is_empty()
        });
    TrialResult {
        matched,
        ignored: execution.ignored,
        finished: execution.finished,
        active_states: execution.snapshot.active.into_iter().collect(),
        steps: execution
            .steps
            .into_iter()
            .map(|step| TrialStep {
                transition_id: step.record.transition_id,
                source: step.record.source,
                target: step.record.target,
                entered: step.entered,
                exited: step.exited,
                guard_results: step.record.guard_traces,
            })
            .collect(),
        variable_preview: execution.variables,
        planned_effects: execution
            .effects
            .iter()
            .map(|effect| format!("{effect:?}"))
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn definition() -> ProcessDefinition {
        serde_json::from_value(json!({
            "schema_version": 1, "app_code": "trial", "process_key": "guard", "name": "trial",
            "states": [
                {"id":"__start","name":"start","kind":"initial"},
                {"id":"waiting","name":"waiting","kind":"simple"},
                {"id":"done","name":"done","kind":"final"}
            ],
            "transitions": [
                {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
                {"id":"go","source":"waiting","target":"done","trigger":{"kind":"event","event":"go"},
                 "guard":{"op":"eq","path":"event.amount","value":1},
                 "variable_changes":[{"op":"set","path":"preview","value":"ok"}]}
            ]
        })).unwrap()
    }

    #[test]
    fn trial_reports_selected_guard_and_variable_preview_without_mutation() {
        let definition = definition();
        let input = TrialInput {
            event: "go".into(),
            event_payload: json!({"amount": 1}),
            command_payload: json!({}),
            variables: json!({}),
            snapshot: None,
            actor_subjects: vec!["user:1".into()],
            now_ms: 100,
        };
        let result = trial_event(&definition, &input).unwrap();
        assert!(result.finished);
        assert!(result.active_states.contains(&"done".to_string()));
        assert_eq!(result.variable_preview["preview"], "ok");
        assert!(result.steps.iter().any(|step| step.transition_id == "go"
            && step.guard_results.iter().any(|trace| trace.matched)));
        assert!(input.snapshot.is_none(), "输入快照不可被修改");
    }

    #[test]
    fn rejected_guard_returns_error_and_does_not_execute_effects() {
        let definition = definition();
        let snapshot = MachineSnapshot {
            active: ["waiting".to_string()].into_iter().collect(),
            ..Default::default()
        };
        let error = trial_event(
            &definition,
            &TrialInput {
                event: "go".into(),
                event_payload: json!({"amount": 2}),
                variables: json!({}),
                snapshot: Some(snapshot),
                ..TrialInput::default()
            },
        )
        .unwrap_err();
        assert!(matches!(error, EngineError::UnhandledEvent { .. }));
    }
}

impl Default for TrialInput {
    fn default() -> Self {
        Self {
            event: String::new(),
            event_payload: json!({}),
            command_payload: json!({}),
            variables: json!({}),
            snapshot: None,
            actor_subjects: Vec::new(),
            now_ms: 0,
        }
    }
}
