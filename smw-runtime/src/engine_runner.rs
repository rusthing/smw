//! 共享的内核执行入口：只负责把数据库快照转换成内核输入，不开启事务。

use serde_json::Value;
use smw_core::engine::{
    EventCommand, Execution, MachineSnapshot, StartCommand, send_event_forms, start,
};
use smw_core::model::ProcessDefinition;

use crate::error::WorkflowError;

#[derive(Debug, Clone)]
pub struct ActorInput<'a> {
    pub subjects: &'a [String],
    pub now_ms: i64,
}

pub fn start_instance(
    definition: &ProcessDefinition,
    input: &Value,
    variables: &Value,
    actor: ActorInput<'_>,
) -> Result<Execution, WorkflowError> {
    Ok(start(
        definition,
        StartCommand {
            event: None,
            input: Some(input),
            variables: Some(variables),
            task: None,
            actor_subjects: actor.subjects,
            now_ms: actor.now_ms,
        },
    )?)
}

pub fn start_instance_detailed(
    definition: &ProcessDefinition,
    input: &Value,
    variables: &Value,
    actor: ActorInput<'_>,
) -> Result<Execution, (WorkflowError, Option<Execution>)> {
    smw_core::engine::start_detailed(
        definition,
        StartCommand {
            event: None,
            input: Some(input),
            variables: Some(variables),
            task: None,
            actor_subjects: actor.subjects,
            now_ms: actor.now_ms,
        },
    )
    .map_err(|(error, partial)| (WorkflowError::from(error), partial))
}

pub fn dispatch_event(
    definition: &ProcessDefinition,
    snapshot: &MachineSnapshot,
    event: &str,
    payload: &Value,
    command_payload: &Value,
    variables: &Value,
    forms: Option<&Value>,
    forms_history: Option<&Value>,
    actor: ActorInput<'_>,
) -> Result<Execution, WorkflowError> {
    Ok(send_event_forms(
        definition,
        snapshot,
        EventCommand {
            event,
            event_payload: Some(payload),
            command_payload: Some(command_payload),
            variables: Some(variables),
            task: None,
            actor_subjects: actor.subjects,
            now_ms: actor.now_ms,
        },
        forms,
        forms_history,
    )?)
}

/// 退回指定状态：运行时不查转移，直接让内核把执行点搬过去。
pub fn return_to(
    definition: &ProcessDefinition,
    snapshot: &MachineSnapshot,
    target_state: &str,
    variables: &Value,
    actor: ActorInput<'_>,
) -> Result<Execution, WorkflowError> {
    Ok(smw_core::engine::return_to(
        definition,
        snapshot,
        smw_core::engine::ReturnCommand {
            target_state,
            variables: Some(variables),
            task: None,
            actor_subjects: actor.subjects,
            now_ms: actor.now_ms,
        },
    )?)
}
