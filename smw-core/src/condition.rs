//! 可静态校验的声明式守卫。
//!
//! 不使用脚本引擎，也不把任意 JSON 当成可执行表达式。路径只允许确定性的
//! 点号/下标取值；求值轨迹不记录事件原文，避免敏感数据进入审计。

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::collections::BTreeMap;

use crate::model::Extensions;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Condition {
    All {
        #[serde(default)]
        conditions: Vec<Condition>,
        #[serde(flatten, default)]
        extensions: Extensions,
    },
    Any {
        #[serde(default)]
        conditions: Vec<Condition>,
        #[serde(flatten, default)]
        extensions: Extensions,
    },
    Not {
        condition: Box<Condition>,
        #[serde(flatten, default)]
        extensions: Extensions,
    },
    Eq {
        #[serde(alias = "field", alias = "field_path")]
        path: String,
        value: Value,
        #[serde(flatten, default)]
        extensions: Extensions,
    },
    Ne {
        #[serde(alias = "field", alias = "field_path")]
        path: String,
        value: Value,
        #[serde(flatten, default)]
        extensions: Extensions,
    },
    Gt {
        #[serde(alias = "field", alias = "field_path")]
        path: String,
        value: Value,
        #[serde(flatten, default)]
        extensions: Extensions,
    },
    Gte {
        #[serde(alias = "field", alias = "field_path")]
        path: String,
        value: Value,
        #[serde(flatten, default)]
        extensions: Extensions,
    },
    Lt {
        #[serde(alias = "field", alias = "field_path")]
        path: String,
        value: Value,
        #[serde(flatten, default)]
        extensions: Extensions,
    },
    Lte {
        #[serde(alias = "field", alias = "field_path")]
        path: String,
        value: Value,
        #[serde(flatten, default)]
        extensions: Extensions,
    },
    In {
        #[serde(alias = "field", alias = "field_path")]
        path: String,
        value: Value,
        #[serde(flatten, default)]
        extensions: Extensions,
    },
    NotIn {
        #[serde(alias = "field", alias = "field_path")]
        path: String,
        value: Value,
        #[serde(flatten, default)]
        extensions: Extensions,
    },
    Contains {
        #[serde(alias = "field", alias = "field_path")]
        path: String,
        value: Value,
        #[serde(flatten, default)]
        extensions: Extensions,
    },
    StartsWith {
        #[serde(alias = "field", alias = "field_path")]
        path: String,
        value: Value,
        #[serde(flatten, default)]
        extensions: Extensions,
    },
    EndsWith {
        #[serde(alias = "field", alias = "field_path")]
        path: String,
        value: Value,
        #[serde(flatten, default)]
        extensions: Extensions,
    },
    Exists {
        #[serde(alias = "field", alias = "field_path")]
        path: String,
        #[serde(flatten, default)]
        extensions: Extensions,
    },
    IsEmpty {
        #[serde(alias = "field", alias = "field_path")]
        path: String,
        #[serde(flatten, default)]
        extensions: Extensions,
    },
}

impl Condition {
    pub fn path(&self) -> Option<&str> {
        match self {
            Self::Eq { path, .. }
            | Self::Ne { path, .. }
            | Self::Gt { path, .. }
            | Self::Gte { path, .. }
            | Self::Lt { path, .. }
            | Self::Lte { path, .. }
            | Self::In { path, .. }
            | Self::NotIn { path, .. }
            | Self::Contains { path, .. }
            | Self::StartsWith { path, .. }
            | Self::EndsWith { path, .. }
            | Self::Exists { path, .. }
            | Self::IsEmpty { path, .. } => Some(path),
            Self::All { .. } | Self::Any { .. } | Self::Not { .. } => None,
        }
    }

    pub fn children(&self) -> Vec<&Condition> {
        match self {
            Self::All { conditions, .. } | Self::Any { conditions, .. } => {
                conditions.iter().collect()
            }
            Self::Not { condition, .. } => vec![condition.as_ref()],
            _ => vec![],
        }
    }

    /// 按敏感路径遮蔽条件右值；路径本身保留，便于定位配置。
    pub fn mask_sensitive(&mut self, sensitive_paths: &[String]) {
        match self {
            Self::All { conditions, .. } | Self::Any { conditions, .. } => {
                for child in conditions {
                    child.mask_sensitive(sensitive_paths);
                }
            }
            Self::Not { condition, .. } => condition.mask_sensitive(sensitive_paths),
            Self::Eq { path, value, .. }
            | Self::Ne { path, value, .. }
            | Self::Gt { path, value, .. }
            | Self::Gte { path, value, .. }
            | Self::Lt { path, value, .. }
            | Self::Lte { path, value, .. }
            | Self::In { path, value, .. }
            | Self::NotIn { path, value, .. }
            | Self::Contains { path, value, .. }
            | Self::StartsWith { path, value, .. }
            | Self::EndsWith { path, value, .. } => {
                if path_is_sensitive(path, sensitive_paths) {
                    *value = Value::String("***".to_string());
                }
            }
            Self::Exists { .. } | Self::IsEmpty { .. } => {}
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct EvalContext<'a> {
    pub event: Option<&'a Value>,
    pub command: Option<&'a Value>,
    pub variables: Option<&'a Value>,
    pub task: Option<&'a Value>,
    /// 已办环节的表单快照：`{"<task_definition_id>": {...}}`，取每环节最近一轮。
    ///
    /// 守卫原先只能看当前命令的 `event`——办理环节的表单里没有上一环节填的值，
    /// 于是"超 3 天要不要再报总经理"这种跨环节判断只能靠复制状态硬编码。
    /// 这份快照由运行时按实例已落库的办理结果组装，只读、确定性。
    pub forms: Option<&'a Value>,
    /// 已办环节的全轮次表单快照：`{"<task_definition_id>": {count, rejected, rounds, last}}`。
    ///
    /// `forms` 每环节只留最近一轮，回答「现在的值是多少」；历史轮次回答的是
    /// 「这单被驳回过没有」「上一版报了多少」「这个环节办过几轮」。两者同源，
    /// 需要全量的时候才用这份，不改变既有 `forms` 的语义。
    pub forms_history: Option<&'a Value>,
    pub actor_subjects: &'a [String],
    pub active_states: &'a [String],
    pub now_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GuardTrace {
    pub path: String,
    pub op: String,
    pub matched: bool,
    pub detail: Option<String>,
}

#[derive(Debug, Clone)]
pub struct GuardResult {
    pub matched: bool,
    pub traces: Vec<GuardTrace>,
}

#[derive(Debug, thiserror::Error, Clone, PartialEq)]
pub enum EvalError {
    #[error("路径无效: {0}")]
    InvalidPath(String),
    #[error("操作符 {op} 的左侧 {path} 类型不匹配: {expected}")]
    TypeMismatch {
        op: String,
        path: String,
        expected: String,
    },
    #[error("条件嵌套超过上限 {0}")]
    DepthExceeded(usize),
}

pub fn evaluate(condition: &Condition, ctx: &EvalContext<'_>) -> Result<bool, EvalError> {
    Ok(evaluate_with_trace(condition, ctx, &mut Vec::new(), 0)?.matched)
}

pub fn evaluate_with_trace(
    condition: &Condition,
    ctx: &EvalContext<'_>,
    traces: &mut Vec<GuardTrace>,
    depth: usize,
) -> Result<GuardResult, EvalError> {
    if depth > 64 {
        return Err(EvalError::DepthExceeded(64));
    }
    match condition {
        Condition::All { conditions, .. } => {
            let mut matched = true;
            for child in conditions {
                let result = evaluate_with_trace(child, ctx, traces, depth + 1)?;
                if !result.matched {
                    matched = false;
                    break;
                }
            }
            Ok(GuardResult {
                matched,
                traces: vec![],
            })
        }
        Condition::Any { conditions, .. } => {
            let mut matched = false;
            for child in conditions {
                let result = evaluate_with_trace(child, ctx, traces, depth + 1)?;
                if result.matched {
                    matched = true;
                    break;
                }
            }
            Ok(GuardResult {
                matched,
                traces: vec![],
            })
        }
        Condition::Not { condition, .. } => {
            let result = evaluate_with_trace(condition, ctx, traces, depth + 1)?;
            Ok(GuardResult {
                matched: !result.matched,
                traces: vec![],
            })
        }
        simple => evaluate_simple(simple, ctx, traces),
    }
}

fn evaluate_simple(
    condition: &Condition,
    ctx: &EvalContext<'_>,
    traces: &mut Vec<GuardTrace>,
) -> Result<GuardResult, EvalError> {
    let (op, path, expected) = match condition {
        Condition::Eq { path, value, .. } => ("eq", path, value),
        Condition::Ne { path, value, .. } => ("ne", path, value),
        Condition::Gt { path, value, .. } => ("gt", path, value),
        Condition::Gte { path, value, .. } => ("gte", path, value),
        Condition::Lt { path, value, .. } => ("lt", path, value),
        Condition::Lte { path, value, .. } => ("lte", path, value),
        Condition::In { path, value, .. } => ("in", path, value),
        Condition::NotIn { path, value, .. } => ("not_in", path, value),
        Condition::Contains { path, value, .. } => ("contains", path, value),
        Condition::StartsWith { path, value, .. } => ("starts_with", path, value),
        Condition::EndsWith { path, value, .. } => ("ends_with", path, value),
        Condition::Exists { path, .. } => {
            let found = resolve_path(path, ctx)?;
            let matched = found.is_some();
            traces.push(trace(path, "exists", matched, None));
            return Ok(GuardResult {
                matched,
                traces: vec![],
            });
        }
        Condition::IsEmpty { path, .. } => {
            let value = resolve_path(path, ctx)?;
            let matched = value.as_deref().is_none_or(is_empty);
            if value.as_deref().is_some_and(|value| {
                !matches!(
                    value,
                    Value::Null | Value::String(_) | Value::Array(_) | Value::Object(_)
                )
            }) {
                return Err(EvalError::TypeMismatch {
                    op: "is_empty".into(),
                    path: path.clone(),
                    expected: "string/array/object/null".into(),
                });
            }
            traces.push(trace(path, "is_empty", matched, None));
            return Ok(GuardResult {
                matched,
                traces: vec![],
            });
        }
        _ => unreachable!("复合条件已在上级处理"),
    };

    let found = resolve_path(path, ctx)?;
    let matched = match op {
        "eq" => found.as_deref().is_some_and(|left| json_eq(left, expected)),
        "ne" => !found.as_deref().is_some_and(|left| json_eq(left, expected)),
        "in" | "not_in" => {
            let list = expected.as_array().ok_or_else(|| EvalError::TypeMismatch {
                op: op.into(),
                path: path.clone(),
                expected: "右侧必须是数组".into(),
            })?;
            let included = found.as_deref().is_some_and(|left| {
                if let Some(left_items) = left.as_array() {
                    left_items
                        .iter()
                        .any(|left| list.iter().any(|right| json_eq(left, right)))
                } else {
                    list.iter().any(|right| json_eq(left, right))
                }
            });
            if op == "in" { included } else { !included }
        }
        "gt" | "gte" | "lt" | "lte" => {
            let Some(left) = found.as_deref() else {
                traces.push(trace(path, op, false, Some("路径不存在".into())));
                return Ok(GuardResult {
                    matched: false,
                    traces: vec![],
                });
            };
            let ordering =
                compare_numbers(left, expected).ok_or_else(|| EvalError::TypeMismatch {
                    op: op.into(),
                    path: path.clone(),
                    expected: "左右两侧必须是可比较数字".into(),
                })?;
            match op {
                "gt" => ordering > 0,
                "gte" => ordering >= 0,
                "lt" => ordering < 0,
                _ => ordering <= 0,
            }
        }
        "contains" => match found.as_deref() {
            None => false,
            Some(left) if left.is_string() => {
                let text = left.as_str().expect("已确认字符串");
                let needle = expected
                    .as_str()
                    .ok_or_else(|| type_error(op, path, "字符串"))?;
                text.contains(needle)
            }
            Some(left) if left.is_array() => left
                .as_array()
                .expect("已确认数组")
                .iter()
                .any(|item| json_eq(item, expected)),
            Some(left) if left.is_object() => {
                let key = expected
                    .as_str()
                    .ok_or_else(|| type_error(op, path, "字符串键"))?;
                left.as_object().expect("已确认对象").contains_key(key)
            }
            Some(_) => return Err(type_error(op, path, "string/array/object")),
        },
        "starts_with" | "ends_with" => match found.as_deref() {
            None => false,
            Some(left) => {
                let text = left
                    .as_str()
                    .ok_or_else(|| type_error(op, path, "字符串"))?;
                let needle = expected
                    .as_str()
                    .ok_or_else(|| type_error(op, path, "字符串"))?;
                if op == "starts_with" {
                    text.starts_with(needle)
                } else {
                    text.ends_with(needle)
                }
            }
        },
        _ => unreachable!(),
    };
    traces.push(trace(path, op, matched, None));
    Ok(GuardResult {
        matched,
        traces: vec![],
    })
}

fn type_error(op: &str, path: &str, expected: &str) -> EvalError {
    EvalError::TypeMismatch {
        op: op.into(),
        path: path.into(),
        expected: expected.into(),
    }
}

fn trace(path: &str, op: &str, matched: bool, detail: Option<String>) -> GuardTrace {
    GuardTrace {
        path: path.into(),
        op: op.into(),
        matched,
        detail,
    }
}

fn is_empty(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::String(text) => text.is_empty(),
        Value::Array(items) => items.is_empty(),
        Value::Object(map) => map.is_empty(),
        _ => false,
    }
}

/// JSON 数字按数值比较，避免 `1` 与 `1.0` 被当成不同值。
pub fn json_eq(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(_), Value::Number(_)) => compare_numbers(left, right) == Some(0),
        _ => left == right,
    }
}

fn compare_numbers(left: &Value, right: &Value) -> Option<i32> {
    let a = left.as_f64()?;
    let b = right.as_f64()?;
    if !a.is_finite() || !b.is_finite() {
        return None;
    }
    Some(if a < b {
        -1
    } else if a > b {
        1
    } else {
        0
    })
}

fn resolve_path<'a>(
    path: &str,
    ctx: &EvalContext<'a>,
) -> Result<Option<Cow<'a, Value>>, EvalError> {
    if path.trim().is_empty() || path.contains("..") || path.contains("[?") {
        return Err(EvalError::InvalidPath(path.into()));
    }
    let normalized = path.trim();
    let (scope, rest) = match normalized.split_once('.') {
        Some((scope, rest))
            if matches!(
                scope,
                "event"
                    | "command"
                    | "variables"
                    | "task"
                    | "forms"
                    | "forms_history"
                    | "actor"
                    | "state"
                    | "time"
            ) =>
        {
            (scope, rest)
        }
        _ => ("event", normalized),
    };

    // 外部上下文直接借用；主体、活动状态和时间是临时值，只复制实际命中的叶子。
    match scope {
        "event" => Ok(walk(ctx.event, rest).map(Cow::Borrowed)),
        "command" => Ok(walk(ctx.command, rest).map(Cow::Borrowed)),
        "variables" => Ok(walk(ctx.variables, rest).map(Cow::Borrowed)),
        "task" => Ok(walk(ctx.task, rest).map(Cow::Borrowed)),
        "forms" => Ok(walk(ctx.forms, rest).map(Cow::Borrowed)),
        "forms_history" => Ok(walk(ctx.forms_history, rest).map(Cow::Borrowed)),
        "actor" => {
            let actor = Value::Object(Map::from_iter([(
                "subjects".to_string(),
                Value::Array(
                    ctx.actor_subjects
                        .iter()
                        .map(|s| Value::String(s.clone()))
                        .collect(),
                ),
            )]));
            // 路径分段已消费 scope，`subjects` 不能再重复传给 walk。
            let rest = rest.strip_prefix("subjects").unwrap_or(rest);
            Ok(walk(Some(&actor["subjects"]), rest)
                .cloned()
                .map(Cow::Owned))
        }
        "state" => {
            let state = Value::Object(Map::from_iter([(
                "active".to_string(),
                Value::Array(
                    ctx.active_states
                        .iter()
                        .map(|s| Value::String(s.clone()))
                        .collect(),
                ),
            )]));
            let rest = rest.strip_prefix("active").unwrap_or(rest);
            Ok(walk(Some(&state["active"]), rest).cloned().map(Cow::Owned))
        }
        "time" => {
            let time = Value::Object(Map::from_iter([(
                "now_ms".to_string(),
                Value::Number(ctx.now_ms.into()),
            )]));
            Ok(walk(Some(&time), rest).cloned().map(Cow::Owned))
        }
        _ => unreachable!(),
    }
}

fn walk<'a>(root: Option<&'a Value>, path: &str) -> Option<&'a Value> {
    let mut current = root?;
    for segment in path_segments(path) {
        current = match segment {
            PathSegment::Key(key) => current.as_object()?.get(key)?,
            PathSegment::Index(index) => current.as_array()?.get(index)?,
        };
    }
    Some(current)
}

#[derive(Debug, PartialEq)]
pub(crate) enum PathSegment<'a> {
    Key(&'a str),
    Index(usize),
}

pub(crate) fn path_segments(path: &str) -> Vec<PathSegment<'_>> {
    let path = path.strip_prefix("$.").unwrap_or(path);
    let mut result = Vec::new();
    for part in path.split('.').filter(|part| !part.is_empty()) {
        if let Some((key, indexes)) = part.split_once('[') {
            if !key.is_empty() {
                result.push(PathSegment::Key(key));
            }
            for index in indexes.split('[').filter_map(|s| s.strip_suffix(']')) {
                if let Ok(index) = index.trim_matches(['\'', '"']).parse::<usize>() {
                    result.push(PathSegment::Index(index));
                }
            }
        } else if let Ok(index) = part.parse::<usize>() {
            result.push(PathSegment::Index(index));
        } else {
            result.push(PathSegment::Key(part));
        }
    }
    result
}

pub fn validate_condition_paths(condition: &Condition, issues: &mut Vec<String>) {
    if let Some(path) = condition.path()
        && (path.trim().is_empty() || path.contains("..") || path.contains("[?"))
    {
        issues.push(format!("条件路径无效: {path}"));
    }
    for child in condition.children() {
        validate_condition_paths(child, issues);
    }
}

pub fn path_is_sensitive(path: &str, sensitive_paths: &[String]) -> bool {
    let normalized = normalize_sensitive_path(path);
    sensitive_paths.iter().any(|pattern| {
        let pattern = normalize_sensitive_path(pattern);
        if let Some(prefix) = pattern.strip_suffix(".*") {
            normalized == prefix || normalized.starts_with(&format!("{prefix}."))
        } else if pattern.ends_with(".*") {
            unreachable!("上方已处理")
        } else if pattern.contains(".*.") {
            let mut parts = pattern.split(".*.");
            let prefix = parts.next().unwrap_or("");
            let suffix = parts.next().unwrap_or("");
            normalized.starts_with(&format!("{prefix}."))
                && normalized.ends_with(&format!(".{suffix}"))
                && normalized.len() > prefix.len() + suffix.len() + 2
        } else {
            normalized == pattern
        }
    })
}

fn normalize_sensitive_path(path: &str) -> String {
    let path = path
        .trim_start_matches("$.")
        .trim_start_matches("event.")
        .trim_start_matches("variables.")
        .trim_start_matches("command.");
    path.replace("[*]", ".*").replace("[]", ".*")
}

/// 供序列化测试与未知字段保留使用。
pub type ConditionExtensions = BTreeMap<String, Value>;
