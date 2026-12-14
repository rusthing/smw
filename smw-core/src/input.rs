//! 输入 JSON 的受限 Schema 校验。
//!
//! 为避免引入重型 JSON Schema 实现，首期只接受显式支持的结构约束。
//! 遇到 `$ref`、`oneOf` 等未实现关键字时在发布期报错，而不是忽略后放行。

use serde_json::Value;
use std::collections::HashSet;

use crate::validate::ValidationIssue;

const SUPPORTED_KEYWORDS: &[&str] = &[
    "type",
    "required",
    "properties",
    "additional_properties",
    "additionalProperties",
    "items",
    "enum",
    "const",
    "min_length",
    "max_length",
    "minLength",
    "maxLength",
    "minimum",
    "maximum",
    "exclusive_minimum",
    "exclusiveMaximum",
    "exclusiveMinimum",
    "exclusive_maximum",
    "min_items",
    "max_items",
    "minItems",
    "maxItems",
    "title",
    "description",
    "default",
];

pub fn validate_schema_definition(schema: &Value, path: &str, errors: &mut Vec<ValidationIssue>) {
    match schema {
        Value::Object(map) => {
            let allowed: HashSet<&str> = SUPPORTED_KEYWORDS.iter().copied().collect();
            for key in map.keys() {
                if !allowed.contains(key.as_str()) {
                    errors.push(ValidationIssue::error(
                        "UNSUPPORTED_INPUT_SCHEMA_KEYWORD",
                        format!("{path}.{key}"),
                        format!("输入 schema 关键字 {key} 尚未支持；请使用已支持的字段约束，避免校验被静默跳过"),
                    ));
                }
            }
            if let Some(properties) = map.get("properties") {
                if let Some(properties) = properties.as_object() {
                    for (name, child) in properties {
                        validate_schema_definition(
                            child,
                            &format!("{path}.properties.{name}"),
                            errors,
                        );
                    }
                } else {
                    errors.push(ValidationIssue::error(
                        "INVALID_INPUT_SCHEMA",
                        format!("{path}.properties"),
                        "properties 必须是对象",
                    ));
                }
            }
            if let Some(items) = map.get("items") {
                validate_schema_definition(items, &format!("{path}.items"), errors);
            }
            if let Some(required) = map.get("required")
                && !required
                    .as_array()
                    .is_some_and(|items| items.iter().all(Value::is_string))
            {
                errors.push(ValidationIssue::error(
                    "INVALID_INPUT_SCHEMA",
                    format!("{path}.required"),
                    "required 必须是字符串数组",
                ));
            }
        }
        Value::Bool(_) => {}
        _ => errors.push(ValidationIssue::error(
            "INVALID_INPUT_SCHEMA",
            path,
            "schema 必须是对象或布尔值",
        )),
    }
}

pub fn validate_input(schema: Option<&Value>, input: &Value) -> Result<(), Vec<InputViolation>> {
    let Some(schema) = schema else { return Ok(()) };
    let mut violations = Vec::new();
    validate_node(schema, input, "$", &mut violations);
    if violations.is_empty() {
        Ok(())
    } else {
        Err(violations)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InputViolation {
    pub path: String,
    pub message: String,
}

impl InputViolation {
    fn push(violations: &mut Vec<Self>, path: impl Into<String>, message: impl Into<String>) {
        violations.push(Self {
            path: path.into(),
            message: message.into(),
        });
    }
}

fn validate_node(schema: &Value, value: &Value, path: &str, violations: &mut Vec<InputViolation>) {
    let Some(map) = schema.as_object() else {
        return;
    };
    if let Some(expected_type) = map.get("type").and_then(Value::as_str)
        && !matches_type(value, expected_type)
    {
        InputViolation::push(violations, path, format!("期望类型 {expected_type}"));
        return;
    }
    if let Some(expected) = map.get("const")
        && !crate::condition::json_eq(value, expected)
    {
        InputViolation::push(violations, path, "值与 const 不一致");
    }
    if let Some(values) = map.get("enum").and_then(Value::as_array)
        && !values
            .iter()
            .any(|expected| crate::condition::json_eq(value, expected))
    {
        InputViolation::push(violations, path, "值不在 enum 允许范围内");
    }
    match value {
        Value::String(text) => {
            let len = text.chars().count();
            let min = number_usize(map, &["minLength", "min_length"]);
            let max = number_usize(map, &["maxLength", "max_length"]);
            if min.is_some_and(|min| len < min) {
                InputViolation::push(violations, path, format!("字符串长度不能小于 {min:?}"));
            }
            if max.is_some_and(|max| len > max) {
                InputViolation::push(violations, path, format!("字符串长度不能大于 {max:?}"));
            }
        }
        Value::Number(number) => {
            let Some(number) = number.as_f64() else {
                return;
            };
            if let Some(minimum) = map.get("minimum").and_then(Value::as_f64)
                && number < minimum
            {
                InputViolation::push(violations, path, format!("数值不能小于 {minimum}"));
            }
            if let Some(maximum) = map.get("maximum").and_then(Value::as_f64)
                && number > maximum
            {
                InputViolation::push(violations, path, format!("数值不能大于 {maximum}"));
            }
        }
        Value::Array(items) => {
            let min = number_usize(map, &["minItems", "min_items"]);
            let max = number_usize(map, &["maxItems", "max_items"]);
            if min.is_some_and(|min| items.len() < min) {
                InputViolation::push(violations, path, format!("数组至少需要 {min:?} 项"));
            }
            if max.is_some_and(|max| items.len() > max) {
                InputViolation::push(violations, path, format!("数组最多允许 {max:?} 项"));
            }
            if let Some(item_schema) = map.get("items") {
                for (index, item) in items.iter().enumerate() {
                    validate_node(item_schema, item, &format!("{path}[{index}]"), violations);
                }
            }
        }
        Value::Object(object) => {
            if let Some(required) = map.get("required").and_then(Value::as_array) {
                for name in required.iter().filter_map(Value::as_str) {
                    if !object.contains_key(name) {
                        InputViolation::push(violations, format!("{path}.{name}"), "缺少必填字段");
                    }
                }
            }
            if map
                .get("additionalProperties")
                .or_else(|| map.get("additional_properties"))
                .and_then(Value::as_bool)
                == Some(false)
                && let Some(properties) = map.get("properties").and_then(Value::as_object)
            {
                for key in object.keys().filter(|key| !properties.contains_key(*key)) {
                    InputViolation::push(violations, format!("{path}.{key}"), "不允许额外字段");
                }
            }
            if let Some(properties) = map.get("properties").and_then(Value::as_object) {
                for (name, child_schema) in properties {
                    if let Some(child_value) = object.get(name) {
                        validate_node(
                            child_schema,
                            child_value,
                            &format!("{path}.{name}"),
                            violations,
                        );
                    }
                }
            }
        }
        _ => {}
    }
}

fn matches_type(value: &Value, expected: &str) -> bool {
    match expected {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "number" => value.is_number(),
        "integer" => {
            value.as_i64().is_some_and(|n| n >= i64::MIN)
                && value.as_f64().is_some_and(|n| n.fract() == 0.0)
        }
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        _ => false,
    }
}

fn number_usize(map: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<usize> {
    keys.iter()
        .find_map(|key| map.get(*key)?.as_u64().map(|n| n as usize))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validates_required_nested_and_extra_fields() {
        let schema = json!({
            "type": "object", "required": ["order"], "additionalProperties": false,
            "properties": {
                "order": {"type": "object", "required": ["id"], "properties": {"id": {"type": "string", "minLength": 1}}},
                "items": {"type": "array", "minItems": 1, "items": {"type": "number"}}
            }
        });
        assert!(
            validate_input(Some(&schema), &json!({"order": {"id": "1"}, "items": [2]})).is_ok()
        );
        let errors = validate_input(
            Some(&schema),
            &json!({"order": {}, "extra": true, "items": []}),
        )
        .unwrap_err();
        assert!(errors.iter().any(|e| e.path == "$.order.id"));
        assert!(errors.iter().any(|e| e.path == "$.extra"));
        assert!(errors.iter().any(|e| e.path == "$.items"));
    }

    #[test]
    fn unsupported_schema_keyword_is_not_silently_ignored() {
        let schema = json!({"$ref": "#/$defs/Order"});
        let mut errors = Vec::new();
        validate_schema_definition(&schema, "$.input_schema", &mut errors);
        assert_eq!(errors[0].code, "UNSUPPORTED_INPUT_SCHEMA_KEYWORD");
    }
}
