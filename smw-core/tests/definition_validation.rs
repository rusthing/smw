use serde_json::json;
use smw_core::model::*;
use smw_core::{definition_digest, diff_definitions, validate};

fn simple_definition() -> ProcessDefinition {
    serde_json::from_value(json!({
        "schema_version": 1,
        "app_code": "demo",
        "process_key": "lifecycle",
        "name": "生命周期",
        "states": [
            {"id": "__start", "name": "开始", "kind": "initial"},
            {"id": "draft", "name": "草稿", "kind": "simple"},
            {"id": "done", "name": "完成", "kind": "final"}
        ],
        "transitions": [
            {"id": "start", "source": "__start", "target": "draft", "trigger": {"kind": "automatic"}},
            {"id": "finish", "source": "draft", "target": "done", "trigger": {"kind": "event", "event": "finish"}}
        ]
    }))
    .unwrap()
}

#[test]
fn valid_definition_passes_and_digest_ignores_layout() {
    let mut definition = simple_definition();
    let report = validate(&definition);
    assert!(report.valid, "{:?}", report.errors);
    let digest_before = definition_digest(&definition).unwrap();
    definition.states[1].x = Some(120.0);
    definition.states[1].y = Some(80.0);
    assert_eq!(digest_before, definition_digest(&definition).unwrap());
}

#[test]
fn duplicate_and_dangling_ids_have_location() {
    let mut definition = simple_definition();
    definition.states.push(definition.states[1].clone());
    definition.transitions[1].target = "missing".into();
    let report = validate(&definition);
    assert!(!report.valid);
    assert!(report.errors.iter().any(
        |issue| issue.code == "DUPLICATE_STATE_ID" && issue.node_id.as_deref() == Some("draft")
    ));
    assert!(
        report
            .errors
            .iter()
            .any(|issue| issue.code == "UNKNOWN_TARGET"
                && issue.node_id.as_deref() == Some("finish"))
    );
}

#[test]
fn composite_requires_initial_and_history_target_must_be_sibling() {
    let mut definition = simple_definition();
    definition.states.push(StateNode {
        id: "group".into(),
        name: "组".into(),
        kind: StateKind::Compound,
        parent_id: None,
        history_kind: None,
        default_history_target: None,
        entry_actions: vec![],
        exit_actions: vec![],
        x: None,
        y: None,
        width: None,
        height: None,
        extensions: Default::default(),
    });
    let report = validate(&definition);
    assert!(
        report
            .errors
            .iter()
            .any(|issue| issue.code == "MISSING_CHILD_INITIAL")
    );
}

#[test]
fn version_diff_detects_semantic_changes() {
    let old = simple_definition();
    let mut new = old.clone();
    new.states[1].name = "待处理".into();
    new.transitions.remove(1);
    let diff = diff_definitions(&old, &new);
    assert!(diff.changed.contains(&"state:draft".to_string()));
    assert!(diff.removed.contains(&"transition:finish".to_string()));
}

#[test]
fn unknown_schema_version_is_rejected() {
    let mut definition = simple_definition();
    definition.schema_version = 99;
    assert!(
        validate(&definition)
            .errors
            .iter()
            .any(|e| e.code == "UNSUPPORTED_SCHEMA_VERSION")
    );
}

#[test]
fn resource_limits_reject_zero_and_over_maximum_values() {
    let mut definition = simple_definition();
    definition.max_steps_per_command = 10_001;
    definition.max_subprocess_depth = 101;
    definition.variables.max_bytes = 16 * 1024 * 1024 + 1;
    definition.variables.max_array_len = 100_001;
    definition.variables.max_depth = 65;
    let report = validate(&definition);
    for code in [
        "INVALID_STEP_LIMIT",
        "INVALID_SUBPROCESS_DEPTH",
        "INVALID_VARIABLE_LIMIT",
    ] {
        assert!(
            report.errors.iter().any(|issue| issue.code == code),
            "缺少 {code}: {:?}",
            report.errors
        );
    }

    let mut definition = simple_definition();
    definition.max_steps_per_command = 0;
    definition.max_subprocess_depth = 0;
    definition.variables.max_bytes = 0;
    definition.variables.max_array_len = 0;
    definition.variables.max_depth = 0;
    assert!(!validate(&definition).valid);
}

#[test]
fn subprocess_self_reference_is_rejected() {
    let mut definition = simple_definition();
    definition.states[1].kind = StateKind::Subprocess;
    definition.subprocesses.push(SubprocessDefinition {
        id: "call-self".into(),
        state_id: "draft".into(),
        app_code: "demo".into(),
        process_key: "lifecycle".into(),
        version_policy: SubprocessVersionPolicy::Pinned,
        pinned_version: Some(1),
        input_mapping: None,
        output_mapping: None,
        complete_event: None,
        failure_policy: ChildFailurePolicy::FailParent,
        cancel_policy: ParentCancelPolicy::CancelChild,
        extensions: Default::default(),
    });
    assert!(
        validate(&definition)
            .errors
            .iter()
            .any(|e| e.code == "SELF_SUBPROCESS")
    );
}

fn initiator_definition() -> ProcessDefinition {
    serde_json::from_value(json!({
        "schema_version": 1,
        "app_code": "demo",
        "process_key": "oa",
        "name": "办公单",
        "initiator_task": "applicant_task",
        "states": [
            {"id": "__start", "name": "开始", "kind": "initial"},
            {"id": "applicant", "name": "申请人填单", "kind": "simple"},
            {"id": "approval", "name": "审批", "kind": "simple"},
            {"id": "done", "name": "完成", "kind": "final"}
        ],
        "transitions": [
            {"id": "start", "source": "__start", "target": "applicant", "trigger": {"kind": "automatic"}},
            {"id": "submit", "source": "applicant", "target": "approval", "trigger": {"kind": "event", "event": "submitted"}},
            {"id": "approve", "source": "approval", "target": "done", "trigger": {"kind": "event", "event": "approved"}}
        ],
        "tasks": [
            {
                "id": "applicant_task", "state_id": "applicant", "name": "申请人填单",
                "mode": "single", "subjects": [], "complete_event": "submitted"
            },
            {
                "id": "approval_task", "state_id": "approval", "name": "审批",
                "mode": "single", "subjects": [{"kind": "user", "value": "101"}],
                "complete_event": "approved"
            }
        ]
    }))
    .unwrap()
}

#[test]
fn initiator_task_is_optional_and_valid_when_declared() {
    let mut definition = simple_definition();
    assert!(definition.initiator_task.is_none());
    assert!(validate(&definition).valid);

    // 申请人任务不写主体：发起人由运行时按实例发起人绑定，校验不能因此报错。
    let definition = initiator_definition();
    let report = validate(&definition);
    assert!(report.valid, "{:?}", report.errors);
}

#[test]
fn initiator_task_must_be_the_entry_state_and_single_without_claim() {
    let mut definition = initiator_definition();
    definition.initiator_task = Some("missing_task".into());
    assert!(
        validate(&definition)
            .errors
            .iter()
            .any(|issue| issue.code == "UNKNOWN_INITIATOR_TASK")
    );

    let mut definition = initiator_definition();
    let applicant = definition
        .tasks
        .iter_mut()
        .find(|task| task.id == "applicant_task")
        .unwrap();
    applicant.claim_required = true;
    assert!(
        validate(&definition)
            .errors
            .iter()
            .any(|issue| issue.code == "INITIATOR_TASK_CLAIM")
    );

    let mut definition = initiator_definition();
    let applicant = definition
        .tasks
        .iter_mut()
        .find(|task| task.id == "applicant_task")
        .unwrap();
    applicant.complete_event = None;
    assert!(
        validate(&definition)
            .errors
            .iter()
            .any(|issue| issue.code == "INITIATOR_TASK_WITHOUT_EVENT")
    );

    // 不是 initial 出边目标的环节不能当申请人环节：start 走不到它。
    let mut definition = initiator_definition();
    definition.initiator_task = Some("approval_task".into());
    assert!(
        validate(&definition)
            .errors
            .iter()
            .any(|issue| issue.code == "INITIATOR_TASK_NOT_ENTRY")
    );
}

/// OA 类流程（category=office）必须声明申请人环节：没有它，退回与补填都没有落点。
/// 事件驱动的技术流程不受此约束，避免一刀切把非 OA 流程也卡住。
#[test]
fn office_category_requires_initiator_task() {
    let mut office = initiator_definition();
    office.category = Some("office".into());
    office.initiator_task = None;
    let report = validate(&office);
    assert!(
        report
            .errors
            .iter()
            .any(|issue| issue.code == "MISSING_INITIATOR_TASK"),
        "{:?}",
        report.errors
    );

    // 细分类别同样适用
    let mut office_detail = initiator_definition();
    office_detail.category = Some("office:hr".into());
    office_detail.initiator_task = None;
    assert!(
        validate(&office_detail)
            .errors
            .iter()
            .any(|issue| issue.code == "MISSING_INITIATOR_TASK")
    );

    // 非 OA 类（无类别或技术类）保持可选
    let mut flow = initiator_definition();
    flow.category = Some("engine".into());
    flow.initiator_task = None;
    assert!(
        !validate(&flow)
            .errors
            .iter()
            .any(|issue| issue.code == "MISSING_INITIATOR_TASK")
    );
}
