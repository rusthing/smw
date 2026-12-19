//! 退回指定状态：执行点整体搬到目标环节，任务与计时器按进入/退出重算。

use serde_json::{Value, json};
use smw_core::engine::*;
use smw_core::model::ProcessDefinition;

const NO_SUBJECTS: &[String] = &[];

fn definition(value: Value) -> ProcessDefinition {
    serde_json::from_value(value).unwrap()
}

fn start(definition: &ProcessDefinition) -> Execution {
    smw_core::engine::start(
        definition,
        StartCommand {
            event: None,
            input: None,
            variables: None,
            task: None,
            actor_subjects: NO_SUBJECTS,
            now_ms: 0,
        },
    )
    .unwrap()
}

fn event(definition: &ProcessDefinition, snapshot: &MachineSnapshot, name: &str) -> Execution {
    send_event(
        definition,
        snapshot,
        EventCommand {
            event: name,
            event_payload: None,
            command_payload: None,
            variables: None,
            task: None,
            actor_subjects: NO_SUBJECTS,
            now_ms: 0,
        },
    )
    .unwrap()
}

fn back(definition: &ProcessDefinition, snapshot: &MachineSnapshot, target: &str) -> Result<Execution, EngineError> {
    return_to(
        definition,
        snapshot,
        ReturnCommand {
            target_state: target,
            variables: None,
            task: None,
            actor_subjects: NO_SUBJECTS,
            now_ms: 0,
        },
    )
}

/// 请假单：申请 → 主管审批 → 归档，审批环节带人工任务。
fn leave_definition() -> ProcessDefinition {
    definition(json!({
        "schema_version": 1, "app_code": "demo", "process_key": "leave", "name": "请假",
        "states": [
            {"id":"start","name":"开始","kind":"initial"},
            {"id":"apply","name":"申请","kind":"simple","entry_actions":["enter-apply"]},
            {"id":"review","name":"主管审批","kind":"simple","entry_actions":["enter-review"]},
            {"id":"archive","name":"归档","kind":"simple"},
            {"id":"done","name":"结束","kind":"final"}
        ],
        "transitions": [
            {"id":"t-apply","source":"start","target":"apply","trigger":{"kind":"automatic"}},
            {"id":"t-review","source":"apply","target":"review","trigger":{"kind":"event","event":"submit"}},
            {"id":"t-archive","source":"review","target":"archive","trigger":{"kind":"event","event":"approve"}},
            {"id":"t-done","source":"archive","target":"done","trigger":{"kind":"automatic"}}
        ],
        "tasks": [
            {"id":"task-apply","state_id":"apply","name":"填写申请"},
            {"id":"task-review","state_id":"review","name":"主管审批"}
        ]
    }))
}

#[test]
fn return_moves_execution_to_target_and_rebuilds_tasks() {
    let definition = leave_definition();
    let started = start(&definition);
    assert_eq!(started.snapshot.active.iter().cloned().collect::<Vec<_>>(), vec!["apply"]);

    let submitted = event(&definition, &started.snapshot, "submit");
    assert!(submitted.snapshot.is_active("review"));

    let returned = back(&definition, &submitted.snapshot, "apply").unwrap();
    assert!(returned.snapshot.is_active("apply"));
    assert!(!returned.snapshot.is_active("review"));
    assert!(!returned.finished);

    let mut exited = Vec::new();
    let mut created = Vec::new();
    let mut cancelled = Vec::new();
    for effect in &returned.effects {
        match effect {
            EngineEffect::Action { action_id, phase } => exited.push(format!("{phase:?}:{action_id}")),
            EngineEffect::CreateTask { task_id } => created.push(task_id.clone()),
            EngineEffect::CancelTasks { state_id } => cancelled.push(state_id.clone()),
            _ => {}
        }
    }
    // 退出审批、进入申请：进入侧的动作与任务按目标状态定义重建。
    assert_eq!(exited, vec!["Entry:enter-apply".to_string()]);
    assert_eq!(cancelled, vec!["review".to_string()]);
    assert_eq!(created, vec!["task-apply".to_string()]);

    // 退回本身也是一条可追溯的历史步骤，带专用前缀而不是伪造一个定义里的转移。
    let step = returned.steps.last().unwrap();
    assert_eq!(step.record.transition_id, format!("{RETURN_TRANSITION_PREFIX}apply"));
    assert_eq!(step.record.source, "review");
    assert_eq!(step.record.target, "apply");
    assert!(step.record.event.is_none());
}

#[test]
fn return_refuses_initial_history_and_final_targets() {
    let definition = definition(json!({
        "schema_version": 1, "app_code": "demo", "process_key": "guard", "name": "guard",
        "states": [
            {"id":"start","name":"开始","kind":"initial"},
            {"id":"work","name":"作业","kind":"simple"},
            {"id":"history","name":"历史","kind":"history","parent_id":"work"},
            {"id":"done","name":"结束","kind":"final"}
        ],
        "transitions": [
            {"id":"t-work","source":"start","target":"work","trigger":{"kind":"automatic"}},
            {"id":"t-done","source":"work","target":"done","trigger":{"kind":"event","event":"finish"}}
        ]
    }));
    let started = start(&definition);
    for target in ["start", "history", "done"] {
        match back(&definition, &started.snapshot, target) {
            Err(EngineError::InvalidReturnTarget(id)) => assert_eq!(id, target),
            other => panic!("目标 {target} 应被拒绝，实际 {:?}", other.map(|_| ())),
        }
    }
    match back(&definition, &started.snapshot, "missing") {
        Err(EngineError::UnknownState(id)) => assert_eq!(id, "missing"),
        other => panic!("未知状态应报 UnknownState，实际 {:?}", other.map(|_| ())),
    }
}

#[test]
fn return_refuses_parallel_multi_token_instance() {
    let definition = definition(json!({
        "schema_version": 1, "app_code": "demo", "process_key": "fork", "name": "fork",
        "states": [
            {"id":"start","name":"开始","kind":"initial"},
            {"id":"split","name":"并行","kind":"parallel"},
            {"id":"region-a","name":"分支甲","kind":"region","parent_id":"split"},
            {"id":"a-start","name":"甲起点","kind":"initial","parent_id":"region-a"},
            {"id":"a-work","name":"甲作业","kind":"simple","parent_id":"region-a"},
            {"id":"region-b","name":"分支乙","kind":"region","parent_id":"split"},
            {"id":"b-start","name":"乙起点","kind":"initial","parent_id":"region-b"},
            {"id":"b-work","name":"乙作业","kind":"simple","parent_id":"region-b"},
            {"id":"done","name":"结束","kind":"final"}
        ],
        "transitions": [
            {"id":"t-split","source":"start","target":"split","trigger":{"kind":"automatic"}},
            {"id":"a-enter","source":"a-start","target":"a-work","trigger":{"kind":"automatic"}},
            {"id":"b-enter","source":"b-start","target":"b-work","trigger":{"kind":"automatic"}},
            {"id":"a-out","source":"a-work","target":"done","trigger":{"kind":"event","event":"a-done"}},
            {"id":"b-out","source":"b-work","target":"done","trigger":{"kind":"event","event":"b-done"}}
        ]
    }));
    let started = start(&definition);
    let leaves = started.snapshot.active_leaves(&definition).count();
    assert!(leaves >= 2, "并行实例应有多个活动叶子，实际 {leaves}");
    match back(&definition, &started.snapshot, "a-work") {
        Err(EngineError::ReturnNeedsSingleToken { count }) => assert_eq!(count, leaves),
        other => panic!("并行实例应拒绝退回，实际 {:?}", other.map(|_| ())),
    }
}
