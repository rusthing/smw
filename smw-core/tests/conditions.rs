use serde_json::json;
use smw_core::condition::{Condition, EvalContext, evaluate};
use std::sync::OnceLock;

static SUBJECTS: OnceLock<Vec<String>> = OnceLock::new();
static ACTIVE_STATES: OnceLock<Vec<String>> = OnceLock::new();

fn context<'a>(
    event: Option<&'a serde_json::Value>,
    variables: Option<&'a serde_json::Value>,
) -> EvalContext<'a> {
    EvalContext {
        event,
        variables,
        actor_subjects: SUBJECTS.get_or_init(|| vec!["user:1".into(), "role:approver".into()]),
        active_states: ACTIVE_STATES.get_or_init(|| vec!["draft".into()]),
        now_ms: 1_700_000_000_000,
        ..Default::default()
    }
}

#[test]
fn all_any_not_and_numeric_equality() {
    let event =
        json!({"amount": 10.0, "approved": true, "tags": [" urgent "], "nested": {"code": "OK"}});
    let condition: Condition = serde_json::from_value(json!({
        "op": "all",
        "conditions": [
            {"op": "gte", "path": "amount", "value": 10},
            {"op": "eq", "path": "nested.code", "value": "OK"},
            {"op": "in", "path": "actor.subjects", "value": ["user:1"]}
        ]
    }))
    .unwrap();
    assert!(evaluate(&condition, &context(Some(&event), None)).unwrap());

    let any: Condition = serde_json::from_value(json!({"op": "any", "conditions": [
        {"op": "eq", "path": "approved", "value": false},
        {"op": "eq", "path": "nested.code", "value": "OK"}
    ]}))
    .unwrap();
    assert!(evaluate(&any, &context(Some(&event), None)).unwrap());
}

#[test]
fn missing_paths_false_for_comparison_but_empty_for_is_empty() {
    let event = json!({});
    let eq: Condition =
        serde_json::from_value(json!({"op": "eq", "path": "missing", "value": 1})).unwrap();
    assert!(!evaluate(&eq, &context(Some(&event), None)).unwrap());
    let empty: Condition =
        serde_json::from_value(json!({"op": "is_empty", "path": "missing"})).unwrap();
    assert!(evaluate(&empty, &context(Some(&event), None)).unwrap());
    let exists: Condition =
        serde_json::from_value(json!({"op": "exists", "path": "missing"})).unwrap();
    assert!(!evaluate(&exists, &context(Some(&event), None)).unwrap());
}

#[test]
fn string_collection_and_time_paths() {
    let event = json!({"code": "REQ-001", "items": [1, 2]});
    let starts: Condition =
        serde_json::from_value(json!({"op": "starts_with", "path": "code", "value": "REQ-"}))
            .unwrap();
    let contains: Condition =
        serde_json::from_value(json!({"op": "contains", "path": "items", "value": 2.0})).unwrap();
    let time: Condition = serde_json::from_value(
        json!({"op": "gte", "path": "time.now_ms", "value": 1700000000000_i64}),
    )
    .unwrap();
    let ctx = context(Some(&event), None);
    assert!(evaluate(&starts, &ctx).unwrap());
    assert!(evaluate(&contains, &ctx).unwrap());
    assert!(evaluate(&time, &ctx).unwrap());
}

#[test]
fn type_errors_and_invalid_paths_are_not_silent_false() {
    let event = json!({"amount": "many"});
    let gt: Condition =
        serde_json::from_value(json!({"op": "gt", "path": "amount", "value": 1})).unwrap();
    assert!(evaluate(&gt, &context(Some(&event), None)).is_err());
    let invalid: Condition =
        serde_json::from_value(json!({"op": "eq", "path": "items[?(@.x)]", "value": 1})).unwrap();
    assert!(evaluate(&invalid, &context(Some(&event), None)).is_err());
}

#[test]
fn variables_scope_is_explicit() {
    let variables = json!({"order": {"status": "paid"}});
    let event = json!({"status": "draft"});
    let condition: Condition = serde_json::from_value(
        json!({"op": "eq", "path": "variables.order.status", "value": "paid"}),
    )
    .unwrap();
    assert!(evaluate(&condition, &context(Some(&event), Some(&variables))).unwrap());
}
