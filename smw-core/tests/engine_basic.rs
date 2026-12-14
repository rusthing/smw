use serde_json::{Value, json};
use smw_core::engine::*;
use smw_core::model::ProcessDefinition;
use std::collections::BTreeSet;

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

fn event(
    definition: &ProcessDefinition,
    snapshot: &MachineSnapshot,
    name: &str,
) -> Result<Execution, EngineError> {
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
}

fn base(states: Value, transitions: Value) -> ProcessDefinition {
    definition(json!({
        "schema_version": 1, "app_code": "demo", "process_key": "engine", "name": "engine",
        "states": states, "transitions": transitions
    }))
}

fn ids(execution: &Execution) -> Vec<String> {
    execution.snapshot.active.iter().cloned().collect()
}

#[test]
fn starts_and_finishes_with_entry_exit_and_transition_order() {
    let definition = base(
        json!([
            {"id":"start","name":"start","kind":"initial","entry_actions":["enter-start"],"exit_actions":["exit-start"]},
            {"id":"draft","name":"draft","kind":"simple","entry_actions":["enter-draft"],"exit_actions":["exit-draft"]},
            {"id":"done","name":"done","kind":"final","entry_actions":["enter-done"]}
        ]),
        json!([
            {"id":"s-draft","source":"start","target":"draft","trigger":{"kind":"automatic"},"actions":["t-start"]},
            {"id":"finish","source":"draft","target":"done","trigger":{"kind":"event","event":"finish"},"actions":["t-finish"]}
        ]),
    );
    let execution = start(&definition);
    assert_eq!(ids(&execution), vec!["draft"]);
    let execution = event(&definition, &execution.snapshot, "finish").unwrap();
    assert!(execution.finished);
    assert_eq!(ids(&execution), vec!["done"]);
    let effects: Vec<_> = execution
        .effects
        .iter()
        .filter_map(|effect| match effect {
            EngineEffect::Action { action_id, phase } => Some(format!("{phase:?}:{action_id}")),
            _ => None,
        })
        .collect();
    assert_eq!(
        effects,
        vec!["Exit:exit-draft", "Transition:t-finish", "Entry:enter-done"]
    );
}

#[test]
fn priority_and_guards_select_one_transition() {
    let definition = base(
        json!([
            {"id":"start","name":"start","kind":"initial"},
            {"id":"s1","name":"s1","kind":"simple"},
            {"id":"high","name":"high","kind":"simple"},
            {"id":"low","name":"low","kind":"simple"}
        ]),
        json!([
            {"id":"to-s1","source":"start","target":"s1","trigger":{"kind":"automatic"}},
            {"id":"low","source":"s1","target":"low","priority":1,"trigger":{"kind":"event","event":"go"}},
            {"id":"high","source":"s1","target":"high","priority":100,"trigger":{"kind":"event","event":"go"},"guard":{"op":"eq","path":"allow","value":true}}
        ]),
    );
    let mut execution = start(&definition);
    let payload = json!({"allow": true});
    execution = send_event(
        &definition,
        &execution.snapshot,
        EventCommand {
            event: "go",
            event_payload: Some(&payload),
            command_payload: None,
            variables: None,
            task: None,
            actor_subjects: NO_SUBJECTS,
            now_ms: 0,
        },
    )
    .unwrap();
    assert!(execution.snapshot.active.contains("high"));

    let execution = start(&definition);
    let payload = json!({"allow": false});
    let execution = send_event(
        &definition,
        &execution.snapshot,
        EventCommand {
            event: "go",
            event_payload: Some(&payload),
            command_payload: None,
            variables: None,
            task: None,
            actor_subjects: NO_SUBJECTS,
            now_ms: 0,
        },
    )
    .unwrap();
    assert!(execution.snapshot.active.contains("low"));
}

#[test]
fn unhandled_event_rejects_or_ignores_by_definition() {
    let mut definition = base(
        json!([
            {"id":"start","name":"start","kind":"initial"},
            {"id":"s1","name":"s1","kind":"simple"}
        ]),
        json!([
            {"id":"to-s1","source":"start","target":"s1","trigger":{"kind":"automatic"}}
        ]),
    );
    let execution = start(&definition);
    assert!(matches!(
        event(&definition, &execution.snapshot, "missing"),
        Err(EngineError::UnhandledEvent { .. })
    ));
    definition.unhandled_event = smw_core::model::UnhandledEventPolicy::Ignore;
    let ignored = event(&definition, &execution.snapshot, "missing").unwrap();
    assert!(ignored.ignored);
    assert_eq!(ignored.snapshot, execution.snapshot);
}

#[test]
fn automatic_cycle_hits_step_limit_instead_of_looping() {
    let mut definition = base(
        json!([
            {"id":"start","name":"start","kind":"initial"},
            {"id":"a","name":"a","kind":"simple"},
            {"id":"b","name":"b","kind":"simple"}
        ]),
        json!([
            {"id":"to-a","source":"start","target":"a","trigger":{"kind":"automatic"}},
            {"id":"a-b","source":"a","target":"b","trigger":{"kind":"automatic"}},
            {"id":"b-a","source":"b","target":"a","trigger":{"kind":"automatic"}}
        ]),
    );
    definition.max_steps_per_command = 10;
    let error = smw_core::engine::start(
        &definition,
        StartCommand {
            event: None,
            input: None,
            variables: None,
            task: None,
            actor_subjects: NO_SUBJECTS,
            now_ms: 0,
        },
    )
    .unwrap_err();
    assert!(
        matches!(error, EngineError::StepLimitExceeded(10)),
        "{error:?}"
    );
}

#[test]
fn composite_entry_initial_and_cross_level_exit() {
    let definition = base(
        json!([
            {"id":"start","name":"start","kind":"initial"},
            {"id":"group","name":"group","kind":"compound","entry_actions":["enter-group"],"exit_actions":["exit-group"]},
            {"id":"g-start","name":"g-start","kind":"initial","parent_id":"group"},
            {"id":"a","name":"a","kind":"simple","parent_id":"group","entry_actions":["enter-a"],"exit_actions":["exit-a"]},
            {"id":"outside","name":"outside","kind":"simple"}
        ]),
        json!([
            {"id":"to-group","source":"start","target":"group","trigger":{"kind":"automatic"}},
            {"id":"g-start-a","source":"g-start","target":"a","trigger":{"kind":"automatic"}},
            {"id":"leave","source":"a","target":"outside","trigger":{"kind":"event","event":"leave"}}
        ]),
    );
    let execution = start(&definition);
    assert!(execution.snapshot.active.contains("group"));
    assert!(execution.snapshot.active.contains("a"));
    let execution = event(&definition, &execution.snapshot, "leave").unwrap();
    assert!(!execution.snapshot.active.contains("group"));
    assert!(!execution.snapshot.active.contains("a"));
    assert!(execution.snapshot.active.contains("outside"));
    assert_eq!(execution.steps.last().unwrap().exited, vec!["a", "group"]);
}

#[test]
fn self_transition_reenters_only_source_subtree() {
    let definition = base(
        json!([
            {"id":"start","name":"start","kind":"initial"},
            {"id":"group","name":"group","kind":"compound"},
            {"id":"g-start","name":"g-start","kind":"initial","parent_id":"group"},
            {"id":"a","name":"a","kind":"simple","parent_id":"group","entry_actions":["enter-a"],"exit_actions":["exit-a"]}
        ]),
        json!([
            {"id":"to-group","source":"start","target":"group","trigger":{"kind":"automatic"}},
            {"id":"g-start-a","source":"g-start","target":"a","trigger":{"kind":"automatic"}},
            {"id":"self","source":"a","target":"a","trigger":{"kind":"event","event":"refresh"}}
        ]),
    );
    let execution = start(&definition);
    let execution = event(&definition, &execution.snapshot, "refresh").unwrap();
    assert!(execution.snapshot.active.contains("group"));
    assert_eq!(execution.steps.last().unwrap().exited, vec!["a"]);
    assert!(
        execution
            .steps
            .last()
            .unwrap()
            .entered
            .contains(&"a".to_string())
    );
}

#[test]
fn parallel_regions_are_independent_and_complete_once() {
    let definition = base(
        json!([
            {"id":"start","name":"start","kind":"initial"},
            {"id":"p","name":"p","kind":"parallel"},
            {"id":"r1","name":"r1","kind":"region","parent_id":"p"},
            {"id":"r1-start","name":"r1-start","kind":"initial","parent_id":"r1"},
            {"id":"a1","name":"a1","kind":"simple","parent_id":"r1"},
            {"id":"f1","name":"f1","kind":"final","parent_id":"r1"},
            {"id":"r2","name":"r2","kind":"region","parent_id":"p"},
            {"id":"r2-start","name":"r2-start","kind":"initial","parent_id":"r2"},
            {"id":"a2","name":"a2","kind":"simple","parent_id":"r2"},
            {"id":"f2","name":"f2","kind":"final","parent_id":"r2"},
            {"id":"after","name":"after","kind":"final"}
        ]),
        json!([
            {"id":"to-p","source":"start","target":"p","trigger":{"kind":"automatic"}},
            {"id":"r1-start-a1","source":"r1-start","target":"a1","trigger":{"kind":"automatic"}},
            {"id":"r2-start-a2","source":"r2-start","target":"a2","trigger":{"kind":"automatic"}},
            {"id":"finish1","source":"a1","target":"f1","trigger":{"kind":"event","event":"f1"}},
            {"id":"finish2","source":"a2","target":"f2","trigger":{"kind":"event","event":"f2"}},
            {"id":"p-done","source":"p","target":"after","trigger":{"kind":"event","event":"done.p"}}
        ]),
    );
    let execution = start(&definition);
    assert!(execution.snapshot.active.contains("a1"));
    assert!(execution.snapshot.active.contains("a2"));
    let execution = event(&definition, &execution.snapshot, "f1").unwrap();
    assert!(execution.snapshot.active.contains("a2"));
    assert!(execution.snapshot.completed_regions.contains("r1"));
    let execution = event(&definition, &execution.snapshot, "f2").unwrap();
    assert!(execution.snapshot.active.contains("after"));
    assert!(execution.finished);
}

#[test]
fn internal_transition_does_not_exit_or_reenter_state_and_replays_deterministically() {
    let definition = base(
        json!([
            {"id":"start","name":"start","kind":"initial"},
            {"id":"s1","name":"s1","kind":"simple","entry_actions":["enter"],"exit_actions":["exit"]}
        ]),
        json!([
            {"id":"to-s1","source":"start","target":"s1","trigger":{"kind":"automatic"}},
            {"id":"internal","source":"s1","target":"s1","internal":true,"trigger":{"kind":"event","event":"ping"},"actions":["audit"]}
        ]),
    );
    let execution = start(&definition);
    let first = event(&definition, &execution.snapshot, "ping").unwrap();
    assert!(first.steps.last().unwrap().exited.is_empty());
    assert!(first.steps.last().unwrap().entered.is_empty());
    assert_eq!(first.snapshot, execution.snapshot);
    let second = event(&definition, &execution.snapshot, "ping").unwrap();
    assert_eq!(
        serde_json::to_value(&first).unwrap(),
        serde_json::to_value(&second).unwrap()
    );
}

#[test]
fn shallow_history_restores_only_direct_child() {
    let definition = base(
        json!([
            {"id":"start","name":"start","kind":"initial"},
            {"id":"group","name":"group","kind":"compound"},
            {"id":"g-start","name":"g-start","kind":"initial","parent_id":"group"},
            {"id":"a","name":"a","kind":"simple","parent_id":"group"},
            {"id":"b","name":"b","kind":"simple","parent_id":"group"},
            {"id":"h","name":"h","kind":"history","parent_id":"group","history_kind":"shallow","default_history_target":"a"},
            {"id":"outside","name":"outside","kind":"simple"}
        ]),
        json!([
            {"id":"to-group","source":"start","target":"group","trigger":{"kind":"automatic"}},
            {"id":"g-start-a","source":"g-start","target":"a","trigger":{"kind":"automatic"}},
            {"id":"choose-b","source":"a","target":"b","trigger":{"kind":"event","event":"b"}},
            {"id":"choose-a","source":"b","target":"a","trigger":{"kind":"event","event":"to-a"}},
            {"id":"leave-a","source":"a","target":"outside","trigger":{"kind":"event","event":"leave"}},
            {"id":"leave-b","source":"b","target":"outside","trigger":{"kind":"event","event":"leave"}},
            {"id":"restore","source":"outside","target":"h","trigger":{"kind":"event","event":"restore"}}
        ]),
    );
    let execution = start(&definition);
    let execution = event(&definition, &execution.snapshot, "b").unwrap();
    let execution = event(&definition, &execution.snapshot, "leave").unwrap();
    let execution = event(&definition, &execution.snapshot, "restore").unwrap();
    assert_eq!(
        execution.snapshot.active,
        BTreeSet::from(["group".to_string(), "b".to_string()])
    );
    assert_eq!(
        execution.snapshot.history["h"],
        BTreeSet::from(["b".to_string()])
    );

    let execution = event(&definition, &execution.snapshot, "to-a").unwrap();
    let execution = event(&definition, &execution.snapshot, "leave").unwrap();
    let execution = event(&definition, &execution.snapshot, "restore").unwrap();
    assert_eq!(
        execution.snapshot.active,
        BTreeSet::from(["group".to_string(), "a".to_string()])
    );
    assert_eq!(
        execution.snapshot.history["h"],
        BTreeSet::from(["a".to_string()])
    );
    assert!(!execution.snapshot.active.contains("h"));
    assert!(!execution.snapshot.active.contains("b"));
    assert!(!execution.snapshot.active.contains("g-start"));
}

#[test]
fn deep_history_restores_nested_configuration() {
    let definition = base(
        json!([
            {"id":"start","name":"start","kind":"initial"},
            {"id":"group","name":"group","kind":"compound"},
            {"id":"g-start","name":"g-start","kind":"initial","parent_id":"group"},
            {"id":"nested","name":"nested","kind":"compound","parent_id":"group"},
            {"id":"n-start","name":"n-start","kind":"initial","parent_id":"nested"},
            {"id":"leaf","name":"leaf","kind":"simple","parent_id":"nested"},
            {"id":"leaf2","name":"leaf2","kind":"simple","parent_id":"nested"},
            {"id":"h","name":"h","kind":"history","parent_id":"group","history_kind":"deep","default_history_target":"nested"},
            {"id":"outside","name":"outside","kind":"simple"},
            {"id":"back","name":"back","kind":"simple"}
        ]),
        json!([
            {"id":"to-group","source":"start","target":"group","trigger":{"kind":"automatic"}},
            {"id":"g-start-nested","source":"g-start","target":"nested","trigger":{"kind":"automatic"}},
            {"id":"n-start-leaf","source":"n-start","target":"leaf","trigger":{"kind":"automatic"}},
            {"id":"choose-leaf2","source":"leaf","target":"leaf2","trigger":{"kind":"event","event":"next"}},
            {"id":"choose-leaf","source":"leaf2","target":"leaf","trigger":{"kind":"event","event":"prev"}},
            {"id":"leave-leaf","source":"leaf","target":"outside","trigger":{"kind":"event","event":"leave"}},
            {"id":"leave-leaf2","source":"leaf2","target":"outside","trigger":{"kind":"event","event":"leave"}},
            {"id":"to-back","source":"outside","target":"back","trigger":{"kind":"event","event":"back"}},
            {"id":"restore","source":"back","target":"h","trigger":{"kind":"event","event":"restore"}}
        ]),
    );
    let execution = start(&definition);
    assert!(execution.snapshot.active.contains("leaf"));
    let execution = event(&definition, &execution.snapshot, "next").unwrap();
    let execution = event(&definition, &execution.snapshot, "leave").unwrap();
    let execution = event(&definition, &execution.snapshot, "back").unwrap();
    let execution = event(&definition, &execution.snapshot, "restore").unwrap();
    assert_eq!(
        execution.snapshot.active,
        BTreeSet::from([
            "group".to_string(),
            "nested".to_string(),
            "leaf2".to_string(),
        ])
    );
    assert_eq!(
        execution.snapshot.history["h"],
        BTreeSet::from(["nested".to_string(), "leaf2".to_string(),])
    );

    let execution = event(&definition, &execution.snapshot, "prev").unwrap();
    let execution = event(&definition, &execution.snapshot, "leave").unwrap();
    let execution = event(&definition, &execution.snapshot, "back").unwrap();
    let execution = event(&definition, &execution.snapshot, "restore").unwrap();
    assert_eq!(
        execution.snapshot.active,
        BTreeSet::from([
            "group".to_string(),
            "nested".to_string(),
            "leaf".to_string(),
        ])
    );
    assert_eq!(
        execution.snapshot.history["h"],
        BTreeSet::from(["nested".to_string(), "leaf".to_string(),])
    );
    assert!(!execution.snapshot.active.contains("h"));
    assert!(execution.snapshot.active.contains("leaf"));
    assert!(!execution.snapshot.active.contains("leaf2"));
    assert!(!execution.snapshot.active.contains("n-start"));
}
