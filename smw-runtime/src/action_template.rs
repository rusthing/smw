//! 动作请求模板与业务成功条件。
//!
//! 模板只做 JSON 路径替换，不执行表达式或脚本。路径语法复用核心条件模块；
//! 整串 `${scope.path}` 保留值类型，嵌在文本中时替换为紧凑 JSON/字符串。

use serde_json::{Map, Value, json};
use smw_core::condition::{EvalContext, evaluate};

use crate::error::WorkflowError;

const MAX_TEMPLATE_DEPTH: usize = 32;
const MAX_PLACEHOLDER_BYTES: usize = 512;

/// 入队时固化事件、命令与变量快照，避免异步执行时读到已变化的实例变量。
pub fn request_context(
    instance: &smw_api::mo::smw_instance::Model,
    event_payload: Option<&Value>,
    command_payload: Option<&Value>,
) -> Value {
    let input = instance
        .context_json
        .get("input")
        .cloned()
        .unwrap_or(Value::Null);
    json!({
        "event": event_payload.cloned().unwrap_or(Value::Null),
        "command": command_payload.cloned().unwrap_or(Value::Null),
        "variables": instance.variables_json,
        "instance": {
            "id": instance.id.to_string(),
            "app_code": instance.app_code,
            "process_key": instance.process_key,
            "business_key": instance.business_key,
        },
        "business_key": instance.business_key,
        "input": input,
    })
}

pub fn render_payload(template: Option<&Value>, context: &Value) -> Result<Value, WorkflowError> {
    match template {
        None => Ok(json!({})),
        Some(value) => render_value(value, context, 0),
    }
}

fn render_value(value: &Value, context: &Value, depth: usize) -> Result<Value, WorkflowError> {
    if depth > MAX_TEMPLATE_DEPTH {
        return Err(template_error("模板嵌套超过 32 层"));
    }
    match value {
        Value::String(text) => render_string(text, context),
        Value::Array(items) => items
            .iter()
            .map(|item| render_value(item, context, depth + 1))
            .collect(),
        Value::Object(map) => {
            let mut rendered = Map::with_capacity(map.len());
            for (key, item) in map {
                rendered.insert(key.clone(), render_value(item, context, depth + 1)?);
            }
            Ok(Value::Object(rendered))
        }
        scalar => Ok(scalar.clone()),
    }
}

fn render_string(text: &str, context: &Value) -> Result<Value, WorkflowError> {
    let trimmed = text.trim();
    if trimmed.starts_with("${")
        && trimmed.ends_with('}')
        && trimmed[2..trimmed.len() - 1].find("${").is_none()
    {
        let path = &trimmed[2..trimmed.len() - 1];
        return resolve_placeholder(path, context)?
            .cloned()
            .ok_or_else(|| template_error(format!("模板路径不存在：{path}")));
    }

    let mut output = String::with_capacity(text.len());
    let mut cursor = 0;
    while let Some(relative_start) = text[cursor..].find("${") {
        let start = cursor + relative_start;
        output.push_str(&text[cursor..start]);
        let Some(relative_end) = text[start + 2..].find('}') else {
            return Err(template_error("模板存在未闭合的 ${"));
        };
        let end = start + 2 + relative_end;
        let path = &text[start + 2..end];
        if path.is_empty() || path.len() > MAX_PLACEHOLDER_BYTES {
            return Err(template_error("模板路径为空或超长"));
        }
        let value = resolve_placeholder(path, context)?
            .ok_or_else(|| template_error(format!("模板路径不存在：{path}")))?;
        match value {
            Value::String(text) => output.push_str(text),
            Value::Null => output.push_str("null"),
            scalar => output.push_str(&scalar.to_string()),
        }
        cursor = end + 1;
    }
    output.push_str(&text[cursor..]);
    Ok(Value::String(output))
}

fn resolve_placeholder<'a>(
    path: &str,
    context: &'a Value,
) -> Result<Option<&'a Value>, WorkflowError> {
    let path = path.trim();
    if path.is_empty()
        || path.len() > MAX_PLACEHOLDER_BYTES
        || path.contains("..")
        || path.contains("[?")
        || path.contains("${")
        || path.contains('}')
    {
        return Err(template_error(format!("非法模板路径：{path}")));
    }
    let (scope, rest) = match path.split_once('.') {
        Some(("business_key", _)) => {
            return Err(template_error("business_key 是标量，不能继续取子路径"));
        }
        Some((scope, rest))
            if matches!(
                scope,
                "event" | "command" | "variables" | "instance" | "input"
            ) =>
        {
            (scope, rest)
        }
        None if path == "business_key" => return Ok(context.get("business_key")),
        _ => {
            return Err(template_error(format!(
                "模板路径必须以 event/command/variables/instance/business_key/input 开头：{path}"
            )));
        }
    };
    let mut current = context.get(scope);
    for segment in rest.split('.').filter(|segment| !segment.is_empty()) {
        let (key, indexes) = match segment.split_once('[') {
            Some((key, indexes)) => (key, indexes),
            None => (segment, ""),
        };
        if !key.is_empty() {
            current = current.and_then(|value| value.get(key));
        }
        for index in indexes.split('[').filter_map(|item| item.strip_suffix(']')) {
            let index = index.trim_matches(['\'', '"']);
            let Ok(index) = index.parse::<usize>() else {
                return Err(template_error(format!("模板数组下标非法：{path}")));
            };
            current = current.and_then(|value| value.get(index));
        }
    }
    Ok(current)
}

fn template_error(detail: impl Into<String>) -> WorkflowError {
    WorkflowError::InvalidDefinition(format!("动作请求模板无效：{}", detail.into()))
}

/// 成功条件在响应上下文上求值。`response` 是响应体，`status` 是 HTTP 状态；
/// Rust 动作没有 HTTP 状态时为 null。条件错误属于配置/响应结构不匹配，按永久失败处理。
pub fn evaluate_success_condition(
    condition: &smw_core::condition::Condition,
    response: &Value,
    status: Option<i32>,
) -> Result<bool, smw_core::condition::EvalError> {
    let status = status.map(Value::from).unwrap_or(Value::Null);
    let event = json!({ "response": response, "status": status });
    let context = EvalContext {
        event: Some(&event),
        command: None,
        variables: None,
        task: None,
        forms: None,
        forms_history: None,
        actor_subjects: &[],
        active_states: &[],
        now_ms: 0,
    };
    evaluate(condition, &context)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn context() -> Value {
        json!({
            "event": {"order_id": "o-1", "items": [{"sku": "a"}], "approved": true},
            "variables": {"amount": 100},
            "instance": {"id": "9001"},
            "business_key": "biz-1",
            "input": {"source": "test"}
        })
    }

    #[test]
    fn whole_placeholder_keeps_json_type_and_text_placeholder_interpolates() {
        let rendered = render_payload(
            Some(&json!({
                "order": "${event.order_id}",
                "amount": "${variables.amount}",
                "approved": "${event.approved}",
                "item": "${event.items[0].sku}",
                "message": "order=${event.order_id}/biz=${business_key}",
                "source": "${input.source}"
            })),
            &context(),
        )
        .unwrap();
        assert_eq!(
            rendered,
            json!({
                "order": "o-1", "amount": 100, "approved": true, "item": "a",
                "message": "order=o-1/biz=biz-1", "source": "test"
            })
        );
    }

    #[test]
    fn missing_and_invalid_paths_fail_instead_of_sending_empty_values() {
        assert!(render_payload(Some(&json!("${event.missing}")), &context()).is_err());
        assert!(render_payload(Some(&json!("${unknown.value}")), &context()).is_err());
        assert!(render_payload(Some(&json!("${event..order_id}")), &context()).is_err());
    }

    #[test]
    fn success_condition_reads_response_and_status() {
        let condition: smw_core::condition::Condition = serde_json::from_value(json!({
            "op": "all", "conditions": [
                {"op": "eq", "path": "status", "value": 200},
                {"op": "eq", "path": "response.accepted", "value": true}
            ]
        }))
        .unwrap();
        assert!(
            evaluate_success_condition(&condition, &json!({"accepted": true}), Some(200)).unwrap()
        );
        assert!(
            !evaluate_success_condition(&condition, &json!({"accepted": false}), Some(200))
                .unwrap()
        );
    }
}
