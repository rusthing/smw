//! 受控变量修改、尺寸限制和敏感字段脱敏。

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::condition::{PathSegment, path_is_sensitive, path_segments};
use crate::model::VariablePolicy;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum VariableChange {
    /// 覆盖路径值；`path` 为空或 `$` 时替换整个变量对象。
    Set { path: String, value: Value },
    /// 深度合并对象；数组合并采用覆盖而不是追加，避免变量无限增长。
    Merge { path: String, value: Value },
    /// 删除路径；路径不存在视为幂等成功。
    Remove { path: String },
}

#[derive(Debug, thiserror::Error, Clone, PartialEq)]
pub enum VariableError {
    #[error("变量根必须是 JSON 对象")]
    RootNotObject,
    #[error("变量路径无效: {0}")]
    InvalidPath(String),
    #[error("不允许写入顶层变量: {0}")]
    TopLevelNotWritable(String),
    #[error("变量超过大小上限 {0} 字节")]
    TooLarge(usize),
    #[error("变量数组长度超过上限 {0}")]
    ArrayTooLong(usize),
    #[error("变量嵌套深度超过上限 {0}")]
    DepthExceeded(usize),
    #[error("merge 的目标和值都必须是对象: {0}")]
    MergeNotObject(String),
}

pub fn apply_changes(
    current: &Value,
    changes: &[VariableChange],
    policy: &VariablePolicy,
) -> Result<Value, VariableError> {
    let mut result = if current.is_null() {
        Value::Object(Map::new())
    } else {
        current.clone()
    };
    if !result.is_object() {
        return Err(VariableError::RootNotObject);
    }
    for change in changes {
        match change {
            VariableChange::Set { path, value } => {
                check_top_level(path, policy)?;
                set_path(&mut result, path, value.clone())?;
            }
            VariableChange::Merge { path, value } => {
                if !value.is_object() {
                    return Err(VariableError::MergeNotObject(path.clone()));
                }
                check_top_level(path, policy)?;
                if path.trim().is_empty() || path.trim() == "$" {
                    deep_merge(&mut result, value);
                } else {
                    let existing = get_path(&result, path).cloned().unwrap_or(Value::Null);
                    let mut target = if existing.is_null() {
                        Value::Object(Map::new())
                    } else {
                        existing
                    };
                    if !target.is_object() {
                        return Err(VariableError::MergeNotObject(path.clone()));
                    }
                    deep_merge(&mut target, value);
                    set_path(&mut result, path, target)?;
                }
            }
            VariableChange::Remove { path } => {
                check_top_level(path, policy)?;
                remove_path(&mut result, path)?;
            }
        }
        validate_value(&result, policy)?;
    }
    validate_value(&result, policy)?;
    Ok(result)
}

fn check_top_level(path: &str, policy: &VariablePolicy) -> Result<(), VariableError> {
    if policy.writable_top_level.is_empty() {
        return Ok(());
    }
    let normalized = path.trim().trim_start_matches("$.").trim_start_matches('$');
    let top = normalized
        .split('.')
        .next()
        .unwrap_or("")
        .split('[')
        .next()
        .unwrap_or("");
    if top.is_empty()
        || !policy
            .writable_top_level
            .iter()
            .any(|allowed| allowed == top)
    {
        return Err(VariableError::TopLevelNotWritable(top.to_string()));
    }
    Ok(())
}

pub fn validate_value(value: &Value, policy: &VariablePolicy) -> Result<(), VariableError> {
    let bytes = serde_json::to_vec(value)
        .map_err(|_| VariableError::RootNotObject)?
        .len();
    if bytes > policy.max_bytes {
        return Err(VariableError::TooLarge(policy.max_bytes));
    }
    validate_node(value, 0, policy)
}

fn validate_node(
    value: &Value,
    depth: usize,
    policy: &VariablePolicy,
) -> Result<(), VariableError> {
    if depth > policy.max_depth {
        return Err(VariableError::DepthExceeded(policy.max_depth));
    }
    match value {
        Value::Array(items) => {
            if items.len() > policy.max_array_len {
                return Err(VariableError::ArrayTooLong(policy.max_array_len));
            }
            for item in items {
                validate_node(item, depth + 1, policy)?;
            }
        }
        Value::Object(map) => {
            for child in map.values() {
                validate_node(child, depth + 1, policy)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn clean_path(path: &str) -> Result<String, VariableError> {
    let path = path.trim();
    if path.contains("..") || path.contains("[?") {
        return Err(VariableError::InvalidPath(path.to_string()));
    }
    Ok(path.strip_prefix("$.").unwrap_or(path).to_string())
}

fn set_path(root: &mut Value, path: &str, value: Value) -> Result<(), VariableError> {
    let path = clean_path(path)?;
    if path.is_empty() || path == "$" {
        if !value.is_object() {
            return Err(VariableError::RootNotObject);
        }
        *root = value;
        return Ok(());
    }
    let segments: Vec<_> = path_segments(&path);
    if segments.is_empty() {
        return Err(VariableError::InvalidPath(path));
    }
    let mut current = root;
    for (index, segment) in segments.iter().enumerate() {
        let last = index + 1 == segments.len();
        match segment {
            PathSegment::Key(key) => {
                if !current.is_object() {
                    return Err(VariableError::InvalidPath(path));
                }
                let map = current.as_object_mut().expect("已确认对象");
                if last {
                    map.insert((*key).to_string(), value);
                    return Ok(());
                }
                if !map.contains_key(*key) {
                    map.insert((*key).to_string(), Value::Object(Map::new()));
                }
                current = map.get_mut(*key).expect("刚插入");
                if current.is_null() {
                    *current = Value::Object(Map::new());
                }
            }
            PathSegment::Index(item_index) => {
                if !current.is_array() {
                    return Err(VariableError::InvalidPath(path));
                }
                let array = current.as_array_mut().expect("已确认数组");
                if *item_index >= array.len() {
                    return Err(VariableError::InvalidPath(path));
                }
                if last {
                    array[*item_index] = value;
                    return Ok(());
                }
                current = &mut array[*item_index];
            }
        }
    }
    Ok(())
}

fn get_path<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    let path = clean_path(path).ok()?;
    let mut current = root;
    for segment in path_segments(&path) {
        current = match segment {
            PathSegment::Key(key) => current.as_object()?.get(key)?,
            PathSegment::Index(index) => current.as_array()?.get(index)?,
        };
    }
    Some(current)
}

fn remove_path(root: &mut Value, path: &str) -> Result<(), VariableError> {
    let path = clean_path(path)?;
    let segments: Vec<_> = path_segments(&path);
    let Some((last, parents)) = segments.split_last() else {
        return Err(VariableError::InvalidPath(path));
    };
    let mut current = root;
    for segment in parents {
        current = match segment {
            PathSegment::Key(key) => current.as_object_mut().and_then(|map| map.get_mut(*key)),
            PathSegment::Index(index) => current
                .as_array_mut()
                .and_then(|array| array.get_mut(*index)),
        }
        .ok_or_else(|| VariableError::InvalidPath(path.clone()))?;
    }
    match last {
        PathSegment::Key(key) => {
            if let Some(map) = current.as_object_mut() {
                map.remove(*key);
            }
        }
        PathSegment::Index(index) => {
            if let Some(array) = current.as_array_mut()
                && *index < array.len()
            {
                array.remove(*index);
            }
        }
    }
    Ok(())
}

/// 根据本步骤声明的变更生成紧凑差异。set/remove 使用声明路径；merge 递归到
/// 实际变化的叶子路径。值为 `{before, after}`，删除时 after 为 null。
/// 未声明变化的变量不会进入结果，避免把整份变量快照复制到历史表。
pub fn changed_paths(before: &Value, after: &Value, changes: &[VariableChange]) -> Value {
    fn path_with(parent: &str, child: &str) -> String {
        if parent.is_empty() {
            child.to_string()
        } else {
            format!("{parent}.{child}")
        }
    }

    fn collect_merge(
        before: &Value,
        after: &Value,
        prefix: &str,
        source: &Value,
        output: &mut Map<String, Value>,
    ) {
        let Some(source_object) = source.as_object() else {
            if before != after {
                output.insert(prefix.to_string(), json_pair(before, after));
            }
            return;
        };
        for (key, source_value) in source_object {
            let path = path_with(prefix, key);
            let old = get_path(before, &path).unwrap_or(&Value::Null);
            let new = get_path(after, &path).unwrap_or(&Value::Null);
            if let (Some(old_object), Some(new_object), Some(source_children)) =
                (old.as_object(), new.as_object(), source_value.as_object())
            {
                if old_object != new_object {
                    collect_merge(before, after, &path, source_value, output);
                }
                // 即使源对象为空，也不会产生叶子；无需记录未变化的容器。
                let _ = source_children;
            } else if old != new {
                output.insert(path, json_pair(old, new));
            }
        }
    }

    let mut output = Map::new();
    for change in changes {
        match change {
            VariableChange::Set { path, .. } => {
                let path = path.trim().trim_start_matches("$.").trim_start_matches('$');
                let old = if path.is_empty() {
                    before
                } else {
                    get_path(before, path).unwrap_or(&Value::Null)
                };
                let new = if path.is_empty() {
                    after
                } else {
                    get_path(after, path).unwrap_or(&Value::Null)
                };
                if old != new {
                    output.insert(
                        if path.is_empty() {
                            "$".into()
                        } else {
                            path.into()
                        },
                        json_pair(old, new),
                    );
                }
            }
            VariableChange::Remove { path } => {
                let path = path.trim().trim_start_matches("$.").trim_start_matches('$');
                let old = get_path(before, path).unwrap_or(&Value::Null);
                let new = get_path(after, path).unwrap_or(&Value::Null);
                if old != new {
                    output.insert(path.into(), json_pair(old, new));
                }
            }
            VariableChange::Merge { path, value } => {
                let path = path.trim().trim_start_matches("$.").trim_start_matches('$');
                let old = if path.is_empty() {
                    before
                } else {
                    get_path(before, path).unwrap_or(&Value::Null)
                };
                let new = if path.is_empty() {
                    after
                } else {
                    get_path(after, path).unwrap_or(&Value::Null)
                };
                collect_merge(before, after, path, value, &mut output);
                // 类型变化或整体替换时 source 的逐 key 遍历可能无法定位。
                if old != new && value.as_object().is_none() && !path.is_empty() {
                    output.insert(path.into(), json_pair(old, new));
                }
            }
        }
    }
    Value::Object(output)
}

fn json_pair(before: &Value, after: &Value) -> Value {
    serde_json::json!({"before": before, "after": after})
}

pub fn deep_merge(target: &mut Value, source: &Value) {
    let (Some(target), Some(source)) = (target.as_object_mut(), source.as_object()) else {
        return;
    };
    for (key, value) in source {
        match (target.get_mut(key), value) {
            (Some(target_child @ Value::Object(_)), Value::Object(_)) => {
                deep_merge(target_child, value);
            }
            _ => {
                target.insert(key.clone(), value.clone());
            }
        }
    }
}

/// 对载荷做原地脱敏；命中敏感路径后整值替换为 `***`。
pub fn mask_json(value: &mut Value, sensitive_paths: &[String]) {
    mask_json_at(value, "", sensitive_paths);
}

/// 从已知绝对路径开始脱敏，用于 `{path: {before, after}}` 形式的紧凑差异。
pub fn mask_json_at(value: &mut Value, base_path: &str, sensitive_paths: &[String]) {
    if sensitive_paths.is_empty() {
        return;
    }
    mask_node(value, base_path, sensitive_paths);
}

fn mask_node(value: &mut Value, path: &str, sensitive_paths: &[String]) {
    if !path.is_empty() && path_is_sensitive(path, sensitive_paths) {
        *value = Value::String("***".to_string());
        return;
    }
    match value {
        Value::Object(map) => {
            for (key, child) in map.iter_mut() {
                let child_path = if path.is_empty() {
                    key.clone()
                } else {
                    format!("{path}.{key}")
                };
                mask_node(child, &child_path, sensitive_paths);
            }
        }
        Value::Array(items) => {
            for (index, child) in items.iter_mut().enumerate() {
                let child_path = format!("{path}.{index}");
                mask_node(child, &child_path, sensitive_paths);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn set_merge_remove_and_top_level_acl() {
        let policy = VariablePolicy {
            writable_top_level: vec!["order".into()],
            ..Default::default()
        };
        let current = json!({"order": {"id": 1, "meta": {"a": 1}}, "locked": true});
        let changed = apply_changes(
            &current,
            &[
                VariableChange::Merge {
                    path: "order.meta".into(),
                    value: json!({"b": 2}),
                },
                VariableChange::Set {
                    path: "order.status".into(),
                    value: json!("paid"),
                },
            ],
            &policy,
        )
        .unwrap();
        assert_eq!(changed["order"]["meta"], json!({"a": 1, "b": 2}));
        assert_eq!(changed["order"]["status"], "paid");
        assert!(
            apply_changes(
                &current,
                &[VariableChange::Set {
                    path: "locked".into(),
                    value: json!(false)
                }],
                &policy
            )
            .is_err()
        );
        let removed = apply_changes(
            &changed,
            &[VariableChange::Remove {
                path: "order.meta.a".into(),
            }],
            &policy,
        )
        .unwrap();
        assert!(removed["order"]["meta"].get("a").is_none());
    }

    #[test]
    fn limits_are_enforced() {
        let policy = VariablePolicy {
            max_array_len: 2,
            ..Default::default()
        };
        let error = apply_changes(
            &json!({}),
            &[VariableChange::Set {
                path: "items".into(),
                value: json!([1, 2, 3]),
            }],
            &policy,
        )
        .unwrap_err();
        assert!(matches!(error, VariableError::ArrayTooLong(2)));
    }

    #[test]
    fn byte_and_depth_limits_are_enforced_after_each_change() {
        let policy = VariablePolicy {
            max_bytes: 32,
            ..Default::default()
        };
        let error = validate_value(
            &json!({"text":"abcdefghijklmnopqrstuvwxyz0123456789"}),
            &policy,
        )
        .unwrap_err();
        assert!(matches!(error, VariableError::TooLarge(32)));

        let policy = VariablePolicy {
            max_depth: 2,
            ..Default::default()
        };
        let error = validate_value(&json!({"a":{"b":{"c":1}}}), &policy).unwrap_err();
        assert!(matches!(error, VariableError::DepthExceeded(2)));
        validate_value(&json!({"a":1}), &policy).unwrap();

        let current = json!({});
        let changes = [VariableChange::Set {
            path: "deep".into(),
            value: json!({"a":{"b":1}}),
        }];
        assert!(matches!(
            apply_changes(&current, &changes, &policy),
            Err(VariableError::DepthExceeded(2))
        ));
    }

    #[test]
    fn masks_nested_and_array_values() {
        let mut payload = json!({"password": "p", "nested": {"token": "t"}, "items": [{"secret": "s"}, {"public": 1}]});
        mask_json(
            &mut payload,
            &[
                "password".into(),
                "nested.token".into(),
                "items.*.secret".into(),
            ],
        );
        assert_eq!(payload["password"], "***");
        assert_eq!(payload["nested"]["token"], "***");
        assert_eq!(payload["items"][0]["secret"], "***");
        assert_eq!(payload["items"][1]["public"], 1);
    }
}
