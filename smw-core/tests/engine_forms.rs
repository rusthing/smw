//! 守卫的 `forms` 根路径：办理环节之后按"上一环节填了什么"分流。
//!
//! 真实场景是请假单：主管审批通过后，若 `days_confirmed > 3` 再走总经理，
//! 否则直接归档。旧守卫读不到上一环节表单，只能复制一个同构状态硬编码顺序。

use serde_json::{Value, json};
use smw_core::condition::{Condition, EvalContext};
use smw_core::engine::*;
use smw_core::model::ProcessDefinition;

const NO_SUBJECTS: &[String] = &[];

fn definition(value: Value) -> ProcessDefinition {
    serde_json::from_value(value).unwrap()
}

/// 引擎起点没有"已办环节"，表单快照只在事件推进时才有意义。
fn begin(definition: &ProcessDefinition) -> Execution {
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

/// 审批通过：按 `forms.review_task.days` 分流到总经理或直接归档。
fn leave_definition() -> ProcessDefinition {
    definition(json!({
        "schema_version": 1,
        "app_code": "demo",
        "process_key": "leave_forms",
        "name": "leave_forms",
        "states": [
            {"id": "start", "name": "发起", "kind": "initial"},
            {"id": "review", "name": "主管审批", "kind": "simple"},
            {"id": "gm", "name": "总经理审批", "kind": "simple"},
            {"id": "approved", "name": "通过", "kind": "final"}
        ],
        "transitions": [
            {"id": "to-review", "source": "start", "target": "review",
             "trigger": {"kind": "automatic"}},
            {"id": "long", "source": "review", "target": "gm",
             "trigger": {"kind": "event", "event": "submitted"},
             "guard": {"op": "gt", "path": "forms.review_task.days", "value": 3}},
            {"id": "short", "source": "review", "target": "approved",
             "trigger": {"kind": "event", "event": "submitted"},
             "guard": {"op": "lte", "path": "forms.review_task.days", "value": 3}},
            {"id": "gm-pass", "source": "gm", "target": "approved",
             "trigger": {"kind": "event", "event": "submitted"}}
        ]
    }))
}

fn submit(
    definition: &ProcessDefinition,
    snapshot: &MachineSnapshot,
    forms: Option<&Value>,
) -> Result<Execution, EngineError> {
    send_event_forms(
        definition,
        snapshot,
        EventCommand {
            event: "submitted",
            event_payload: None,
            command_payload: None,
            variables: None,
            task: None,
            actor_subjects: NO_SUBJECTS,
            now_ms: 0,
        },
        forms,
        None,
    )
}

#[test]
fn form_value_routes_long_request_to_general_manager() {
    let definition = leave_definition();
    let started = begin(&definition);
    assert_eq!(started.snapshot.active.iter().next().unwrap(), "review");

    let forms = json!({"review_task": {"days": 5, "opinion": "同意"}});
    let routed = submit(&definition, &started.snapshot, Some(&forms)).unwrap();
    assert_eq!(routed.snapshot.active.iter().next().unwrap(), "gm");
    let used = routed
        .steps
        .iter()
        .map(|step| step.record.transition_id.as_str())
        .collect::<Vec<_>>();
    assert_eq!(used, vec!["long"]);

    let done = submit(&definition, &routed.snapshot, Some(&forms)).unwrap();
    assert!(done.finished);
}

#[test]
fn form_value_routes_short_request_straight_to_archive() {
    let definition = leave_definition();
    let started = begin(&definition);
    let forms = json!({"review_task": {"days": 2, "opinion": "同意"}});
    let routed = submit(&definition, &started.snapshot, Some(&forms)).unwrap();
    assert_eq!(routed.snapshot.active.iter().next().unwrap(), "approved");
    assert!(routed.finished);
}

/// 没有表单快照时必须维持旧行为：两条分支的守卫都取不到值，事件不被接管，
/// 引擎如实报"事件无人处理"，而不是静默走错分支。
#[test]
fn without_forms_snapshot_the_event_is_unhandled() {
    let definition = leave_definition();
    let started = begin(&definition);
    let error = submit(&definition, &started.snapshot, None).unwrap_err();
    assert!(
        matches!(error, EngineError::UnhandledEvent { .. }),
        "缺少表单快照时不应命中任何分支：{error:?}"
    );
}

#[test]
fn empty_forms_snapshot_behaves_like_missing_one() {
    let definition = leave_definition();
    let started = begin(&definition);
    let forms = json!({});
    let error = submit(&definition, &started.snapshot, Some(&forms)).unwrap_err();
    assert!(matches!(error, EngineError::UnhandledEvent { .. }));
}

#[test]
fn guard_trace_reports_missing_form_path_without_leaking_values() {
    let forms = json!({"review_task": {"days": 5}});
    let guard: Condition = serde_json::from_value(json!({
        "op": "gt",
        "path": "forms.review_task.days_confirmed",
        "value": 3
    }))
    .unwrap();
    let mut traces = Vec::new();
    let ctx = EvalContext {
        event: None,
        forms: Some(&forms),
        ..Default::default()
    };
    let result = smw_core::condition::evaluate_with_trace(&guard, &ctx, &mut traces, 0).unwrap();
    assert!(!result.matched);
    assert_eq!(traces[0].detail.as_deref(), Some("路径不存在"));
    assert_eq!(traces[0].path, "forms.review_task.days_confirmed");
}

/// `forms_history` 回答的是「被驳回过没有 / 上一版报了多少」，与 `forms`
/// 「每环节最近一轮」互补；两者同一套 EvalContext，路径前缀不同。
#[test]
fn forms_history_exposes_rounds_and_rejections() {
    let history = json!({
        "review_task": {
            "count": 2,
            "rejected": true,
            "rounds": [
                {"round_no": 1, "task_id": "11", "result": "rejected", "form": {"days": 2}},
                {"round_no": 2, "task_id": "12", "result": "completed", "form": {"days": 5}}
            ],
            "last": {"round_no": 2, "task_id": "12", "result": "completed", "form": {"days": 5}}
        }
    });
    let ctx = EvalContext {
        forms_history: Some(&history),
        ..Default::default()
    };
    for (guard, expected) in [
        (
            json!({"op": "eq", "path": "forms_history.review_task.rejected", "value": true}),
            true,
        ),
        (
            json!({"op": "gte", "path": "forms_history.review_task.count", "value": 2}),
            true,
        ),
        (
            json!({"op": "eq", "path": "forms_history.review_task.rounds[0].result", "value": "rejected"}),
            true,
        ),
        (
            json!({"op": "gt", "path": "forms_history.review_task.last.form.days", "value": 4}),
            true,
        ),
        (
            json!({"op": "eq", "path": "forms_history.review_task.rounds[0].form.days", "value": 5}),
            false,
        ),
    ] {
        let guard: Condition = serde_json::from_value(guard).unwrap();
        let mut traces = Vec::new();
        let result =
            smw_core::condition::evaluate_with_trace(&guard, &ctx, &mut traces, 0).unwrap();
        assert_eq!(result.matched, expected, "traces: {traces:?}");
    }
}
