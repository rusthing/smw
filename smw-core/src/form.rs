//! 人工任务表单：定义期 schema 校验与办理期数据校验。
//!
//! 复用 [`crate::input`] 的受限 Schema 引擎，不引入第二套规则；与输入 schema
//! 的差异只有三点，都是单据语义带来的：
//!
//! 1. 表单顶层必须是 object 且有字段，避免“空表单”退化成任意 JSON 垃圾桶；
//! 2. 未显式声明 `additionalProperties` 的对象默认拒绝额外字段——单据字段是
//!    审计事实，不能让未声明的键混进来；
//! 3. 必填项的空字符串、空数组、空对象和 null 一律视为未填，而不是“已提供”。

use serde_json::{Map, Value};

use crate::input::{InputViolation, validate_input, validate_schema_definition};
use crate::model::{ProcessDefinition, TaskDefinition};
use crate::validate::ValidationIssue;

/// 定义期校验：表单 schema 必须能同时驱动校验和前端渲染。
pub fn validate_form_definition(schema: &Value, path: &str, errors: &mut Vec<ValidationIssue>) {
    if !schema.is_object() {
        errors.push(ValidationIssue::error(
            "INVALID_FORM_SCHEMA",
            path,
            "表单 schema 必须是对象；不支持 true/false 简写",
        ));
        return;
    }
    validate_schema_definition(schema, path, errors);

    let map = schema.as_object().expect("已确认是对象");
    if map.get("type").and_then(Value::as_str) != Some("object") {
        errors.push(ValidationIssue::error(
            "INVALID_FORM_SCHEMA",
            format!("{path}.type"),
            "表单 schema 顶层 type 必须是 object",
        ));
    }
    let properties = match map.get("properties").and_then(Value::as_object) {
        Some(properties) if !properties.is_empty() => properties,
        _ => {
            errors.push(ValidationIssue::error(
                "EMPTY_FORM_SCHEMA",
                format!("{path}.properties"),
                "表单至少需要一个字段；没有字段的任务不需要声明 form_schema",
            ));
            return;
        }
    };

    for (name, field) in properties {
        let field_path = format!("{path}.properties.{name}");
        if name.trim().is_empty() || name.contains('.') {
            errors.push(ValidationIssue::error(
                "INVALID_FORM_FIELD_NAME",
                field_path.clone(),
                "字段名不能为空，也不能包含点号（点号是校验错误的路径分隔符）",
            ));
        }
        if field.as_object().and_then(|map| map.get("type")).is_none() {
            errors.push(ValidationIssue::error(
                "FORM_FIELD_WITHOUT_TYPE",
                format!("{field_path}.type"),
                "每个字段都必须声明 type，否则办理时无法校验",
            ));
        }
    }

    if let Some(required) = map.get("required").and_then(Value::as_array) {
        for name in required.iter().filter_map(Value::as_str) {
            if !properties.contains_key(name) {
                errors.push(ValidationIssue::error(
                    "REQUIRED_FIELD_NOT_DECLARED",
                    format!("{path}.required"),
                    format!("必填字段 {name} 未在 properties 中声明，永远无法被填上"),
                ));
            }
        }
    }
}

/// 办理期校验：按任务定义的表单 schema 校验提交数据。
///
/// 未声明 `form_schema` 的任务不做任何校验，保持既有流程不受影响。
pub fn validate_submission(
    schema: Option<&Value>,
    form: &Value,
) -> Result<(), Vec<InputViolation>> {
    let Some(schema) = schema else {
        return Ok(());
    };
    if !form.is_object() {
        return Err(vec![InputViolation {
            path: "$".into(),
            message: "表单数据必须是对象".into(),
        }]);
    }
    let strict = strict_objects(schema);
    let pruned = prune(&strict, form);
    validate_input(Some(&strict), &pruned)
}

/// 从已发布版本里取某个任务定义的表单 schema。
pub fn task_form_schema<'a>(
    definition: &'a ProcessDefinition,
    task_definition_id: &str,
) -> Option<&'a Value> {
    definition
        .tasks
        .iter()
        .find(|task| task.id == task_definition_id)
        .and_then(task_schema)
}

fn task_schema(task: &TaskDefinition) -> Option<&Value> {
    task.form_schema.as_ref()
}

/// 对象节点默认禁止额外字段；显式声明的 `additionalProperties` 优先。
fn strict_objects(schema: &Value) -> Value {
    match schema {
        Value::Object(map) => {
            let mut map = map.clone();
            let is_object_node = map.get("type").and_then(Value::as_str) == Some("object")
                || map.contains_key("properties");
            if is_object_node
                && !map.contains_key("additionalProperties")
                && !map.contains_key("additional_properties")
            {
                map.insert("additionalProperties".into(), Value::Bool(false));
            }
            if let Some(properties) = map.get("properties").and_then(Value::as_object) {
                let properties: Map<String, Value> = properties
                    .iter()
                    .map(|(name, child)| (name.clone(), strict_objects(child)))
                    .collect();
                map.insert("properties".into(), Value::Object(properties));
            }
            if let Some(items) = map.get("items") {
                let items = strict_objects(items);
                map.insert("items".into(), items);
            }
            Value::Object(map)
        }
        other => other.clone(),
    }
}

/// 剔除未填值：null，以及必填字段里的空串、空数组、空对象。
///
/// 不做这一步的话，`""` 会通过 `type: string` 校验，让“必填但没填”的单据
/// 一路办到终态。非必填字段的空值保留原样，由字段自身约束决定是否合法。
fn prune(schema: &Value, form: &Value) -> Value {
    let Some(map) = form.as_object() else {
        return form.clone();
    };
    let schema_map = schema.as_object();
    let required: Vec<&str> = schema_map
        .and_then(|map| map.get("required"))
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let properties = schema_map.and_then(|map| map.get("properties"));

    let mut out = Map::new();
    for (name, value) in map {
        if value.is_null() {
            continue;
        }
        if required.contains(&name.as_str()) && is_blank(value) {
            continue;
        }
        let child = properties
            .and_then(|properties| properties.get(name))
            .map(|child| prune(child, value))
            .unwrap_or_else(|| value.clone());
        out.insert(name.clone(), child);
    }
    Value::Object(out)
}

fn is_blank(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::String(text) => text.trim().is_empty(),
        Value::Array(items) => items.is_empty(),
        Value::Object(map) => map.is_empty(),
        _ => false,
    }
}

/// 供 API 层构造统一错误消息：`$.字段: 原因; ...`。
pub fn describe(violations: &[InputViolation]) -> String {
    violations
        .iter()
        .map(|violation| format!("{}: {}", violation.path, violation.message))
        .collect::<Vec<_>>()
        .join("; ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn schema() -> Value {
        json!({
            "type": "object",
            "required": ["days", "reason", "approve"],
            "properties": {
                "days": { "type": "number", "minimum": 0.5, "maximum": 365, "title": "请假天数" },
                "reason": { "type": "string", "minLength": 2, "maxLength": 500 },
                "start_date": { "type": "string", "format": "date" },
                "approve": { "type": "string", "enum": ["agree", "reject"], "x-labels": {"agree": "同意", "reject": "驳回"} },
                "lines": {
                    "type": "array",
                    "minItems": 1,
                    "items": {
                        "type": "object",
                        "required": ["amount"],
                        "properties": {
                            "amount": { "type": "number", "minimum": 0.01 },
                            "note": { "type": "string" }
                        }
                    }
                }
            }
        })
    }

    fn errors(schema: &Value) -> Vec<ValidationIssue> {
        let mut errors = Vec::new();
        validate_form_definition(schema, "$.tasks[0].form_schema", &mut errors);
        errors
    }

    #[test]
    fn well_formed_schema_passes() {
        assert!(errors(&schema()).is_empty());
    }

    #[test]
    fn schema_must_be_object_with_fields() {
        assert!(!errors(&json!({ "type": "object", "properties": {} })).is_empty());
        assert!(!errors(&json!(true)).is_empty());
        assert!(!errors(&json!({ "type": "array", "items": {"type": "string"} })).is_empty());
    }

    #[test]
    fn required_field_must_be_declared() {
        let broken = json!({
            "type": "object",
            "required": ["ghost"],
            "properties": { "days": { "type": "number" } }
        });
        assert!(
            errors(&broken)
                .iter()
                .any(|issue| issue.code == "REQUIRED_FIELD_NOT_DECLARED")
        );
    }

    #[test]
    fn field_without_type_is_rejected() {
        let broken = json!({
            "type": "object",
            "properties": { "days": { "title": "天数" } }
        });
        assert!(
            errors(&broken)
                .iter()
                .any(|issue| issue.code == "FORM_FIELD_WITHOUT_TYPE")
        );
    }

    #[test]
    fn render_extension_keywords_are_allowed() {
        let with_ui = json!({
            "type": "object",
            "x-ui": { "layout": "two-column" },
            "properties": {
                "days": { "type": "number", "x-widget": "number", "x-unit": "天" }
            }
        });
        assert!(errors(&with_ui).is_empty());
    }

    #[test]
    fn unknown_format_is_rejected_at_definition_time() {
        let broken = json!({
            "type": "object",
            "properties": { "days": { "type": "string", "format": "yyyy" } }
        });
        assert!(
            errors(&broken)
                .iter()
                .any(|issue| issue.code == "UNSUPPORTED_FORMAT")
        );
    }

    #[test]
    fn valid_submission_passes() {
        let form = json!({
            "days": 2,
            "reason": "家中有事",
            "approve": "agree",
            "start_date": "2026-12-21",
            "lines": [{ "amount": 120.5 }]
        });
        assert!(validate_submission(Some(&schema()), &form).is_ok());
    }

    #[test]
    fn blank_required_values_are_treated_as_missing() {
        for form in [
            json!({ "days": 2, "reason": "   ", "approve": "agree" }),
            json!({ "days": 2, "reason": null, "approve": "agree" }),
            json!({ "days": 2, "reason": {  }, "approve": "agree" }),
        ] {
            let violations = validate_submission(Some(&schema()), &form).unwrap_err();
            assert!(
                violations
                    .iter()
                    .any(|violation| violation.message.contains("缺少必填字段")),
                "空值必须按未填处理: {form} -> {violations:?}"
            );
        }
    }

    #[test]
    fn empty_required_array_counts_as_missing() {
        let mut required_lines = schema();
        required_lines["required"] = json!(["days", "reason", "approve", "lines"]);
        let form = json!({ "days": 2, "reason": "事由", "approve": "agree", "lines": [] });
        let violations = validate_submission(Some(&required_lines), &form).unwrap_err();
        assert!(
            violations
                .iter()
                .any(|violation| violation.message.contains("缺少必填字段")),
            "{violations:?}"
        );
    }

    #[test]
    fn undeclared_fields_are_rejected_by_default() {
        let form = json!({
            "days": 2,
            "reason": "家中有事",
            "approve": "agree",
            "smuggled": "字段未声明"
        });
        let violations = validate_submission(Some(&schema()), &form).unwrap_err();
        assert!(
            violations
                .iter()
                .any(|violation| violation.path == "$.smuggled"),
            "{violations:?}"
        );
    }

    #[test]
    fn nested_line_items_are_validated() {
        let form = json!({
            "days": 2,
            "reason": "家中有事",
            "approve": "agree",
            "lines": [{ "amount": 0 }]
        });
        let violations = validate_submission(Some(&schema()), &form).unwrap_err();
        assert!(
            violations
                .iter()
                .any(|violation| violation.path == "$.lines[0].amount"),
            "{violations:?}"
        );
    }

    #[test]
    fn enum_and_date_format_are_enforced() {
        let bad_enum = json!({ "days": 2, "reason": "家中有事", "approve": "maybe" });
        assert!(validate_submission(Some(&schema()), &bad_enum).is_err());

        let bad_date = json!({
            "days": 2, "reason": "家中有事", "approve": "agree", "start_date": "2026-02-30"
        });
        assert!(validate_submission(Some(&schema()), &bad_date).is_err());
    }

    #[test]
    fn task_without_schema_accepts_any_payload() {
        assert!(validate_submission(None, &json!({"anything": 1})).is_ok());
    }

    #[test]
    fn form_must_be_object() {
        assert!(validate_submission(Some(&schema()), &json!([1, 2])).is_err());
    }
}
