//! 对外读取与审计日志的统一脱敏边界。
//!
//! 流程引擎仍使用内存中的原始变量完成条件求值和变量更新；数据库中的执行
//! 载荷在当前版本没有独立密钥引用机制，因此不能直接遮蔽后用于重试。查询返回、
//! 命令结果和 attempt 审计副本必须经过本模块，历史数据也在读取时兜底。

use serde_json::Value;

pub const REDACTED: &str = "***";

/// 先按常见敏感键递归处理，再应用定义中的精确路径/通配路径。
pub fn redact_json(value: &mut Value, sensitive_paths: &[String]) {
    mask_sensitive_keys(value);
    smw_core::variables::mask_json(value, sensitive_paths);
}

pub fn redacted(value: &Value, sensitive_paths: &[String]) -> Value {
    let mut value = value.clone();
    redact_json(&mut value, sensitive_paths);
    value
}

/// 变量差异的外层 key 是变量路径，而不是载荷字段名。逐路径应用定义规则，
/// 同时继续递归遮蔽默认敏感键。
pub fn redact_variable_diff(value: &mut Value, sensitive_paths: &[String]) {
    let mut replacement = Value::Object(serde_json::Map::new());
    if let Some(object) = value.as_object() {
        for (path, change) in object {
            let mut change = change.clone();
            if let Some(pair) = change.as_object_mut() {
                for key in ["before", "after"] {
                    if let Some(child) = pair.get_mut(key) {
                        mask_sensitive_keys(child);
                        smw_core::variables::mask_json_at(child, path, sensitive_paths);
                    }
                }
            } else {
                mask_sensitive_keys(&mut change);
                smw_core::variables::mask_json_at(&mut change, path, sensitive_paths);
            }
            replacement[path] = change;
        }
    } else {
        replacement = value.clone();
        redact_json(&mut replacement, sensitive_paths);
    }
    *value = replacement;
}

/// 命令台账的外层字段与业务载荷根不同；对每个载荷字段分别应用定义路径。
pub fn redact_command_json(value: &mut Value, sensitive_paths: &[String]) {
    redact_json(value, sensitive_paths);
    for field in [
        "input",
        "variables",
        "event_payload",
        "command_payload",
        "form_data",
    ] {
        if let Some(payload) = value.get_mut(field) {
            redact_json(payload, sensitive_paths);
        }
    }
}

fn mask_sensitive_keys(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (key, child) in map.iter_mut() {
                if is_sensitive_key(key) {
                    *child = Value::String(REDACTED.into());
                } else {
                    mask_sensitive_keys(child);
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(mask_sensitive_keys),
        _ => {}
    }
}

fn is_sensitive_key(key: &str) -> bool {
    let normalized: String = key
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if normalized.is_empty() {
        return false;
    }
    const EXACT: &[&str] = &[
        "password",
        "passwd",
        "pwd",
        "secret",
        "clientsecret",
        "privatekey",
        "token",
        "accesstoken",
        "refreshtoken",
        "idtoken",
        "authorization",
        "cookie",
        "setcookie",
        "apikey",
        "credential",
        "credentials",
        "sessionid",
        "sessiontoken",
        "signature",
    ];
    EXACT.contains(&normalized.as_str())
        || normalized.ends_with("password")
        || normalized.ends_with("passwd")
        || normalized.ends_with("secret")
        || normalized.ends_with("accesstoken")
        || normalized.ends_with("refreshtoken")
        || normalized.ends_with("apikey")
        || normalized.ends_with("credential")
}

/// 清理异常/错误文本中可能携带的 URL userinfo 与常见键值。无法解析的文本
/// 保持原长度截断由调用方负责，这里只做确定性的局部替换。
pub fn redact_text(text: &str) -> String {
    let mut output = text.to_string();
    output = redact_urls(&output);
    for marker in ["authorization:", "cookie:", "set-cookie:"] {
        output = scrub_line_after_marker(&output, marker);
    }
    for marker in [
        "password=",
        "passwd=",
        "secret=",
        "token=",
        "access_token=",
        "refresh_token=",
        "api_key=",
        "apikey=",
        "credential=",
        "signature=",
    ] {
        output = scrub_value_after_marker(&output, marker);
    }
    output
}

fn redact_urls(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    let mut rest = text;
    loop {
        let lower = rest.to_ascii_lowercase();
        let http = lower.find("http://");
        let https = lower.find("https://");
        let start = match (http, https) {
            (Some(a), Some(b)) => a.min(b),
            (Some(a), None) => a,
            (None, Some(b)) => b,
            (None, None) => {
                result.push_str(rest);
                break;
            }
        };
        result.push_str(&rest[..start]);
        let after_scheme = &rest[start..];
        let end = after_scheme
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ')' | ']' | '}'))
            .unwrap_or(after_scheme.len());
        let token = &after_scheme[..end];
        result.push_str(&redact_url(token));
        rest = &rest[start + end..];
    }
    result
}

fn redact_url(raw: &str) -> String {
    let Ok(mut url) = reqwest::Url::parse(raw) else {
        return raw.to_string();
    };
    if !url.username().is_empty() || url.password().is_some() {
        let _ = url.set_username("");
        let _ = url.set_password(None);
    }
    let pairs: Vec<(String, String)> = url
        .query_pairs()
        .map(|(key, value)| {
            let sensitive = is_sensitive_key(&key)
                || matches!(key.to_ascii_lowercase().as_str(), "sig" | "signature");
            (
                key.into_owned(),
                if sensitive {
                    REDACTED.into()
                } else {
                    value.into_owned()
                },
            )
        })
        .collect();
    if !pairs.is_empty() {
        url.query_pairs_mut().clear().extend_pairs(pairs);
    }
    url.to_string()
}

fn scrub_line_after_marker(text: &str, marker: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let mut result = String::with_capacity(text.len());
    let mut cursor = 0;
    while let Some(relative) = lower[cursor..].find(marker) {
        let start = cursor + relative;
        let value_start = start + marker.len();
        let line_end = text[value_start..]
            .find('\n')
            .map(|offset| value_start + offset)
            .unwrap_or(text.len());
        result.push_str(&text[cursor..value_start]);
        result.push_str(REDACTED);
        cursor = line_end;
    }
    result.push_str(&text[cursor..]);
    result
}

fn scrub_value_after_marker(text: &str, marker: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let mut result = String::with_capacity(text.len());
    let mut cursor = 0;
    while let Some(relative) = lower[cursor..].find(marker) {
        let start = cursor + relative;
        let value_start = start + marker.len();
        result.push_str(&text[cursor..value_start]);
        result.push_str(REDACTED);
        let value_end = text[value_start..]
            .find(|c: char| c.is_whitespace() || matches!(c, '&' | ';' | ',' | '"' | '\''))
            .map(|offset| value_start + offset)
            .unwrap_or(text.len());
        cursor = value_end;
    }
    result.push_str(&text[cursor..]);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn default_and_custom_paths_cover_nested_arrays() {
        let mut value = json!({
            "password": "p",
            "nested": {"access_token": "t", "public": 1},
            "items": [{"secret": "s"}, {"card_number": "6222"}],
            "authorization": "Bearer abc",
            "cookie": "sid=abc"
        });
        redact_json(&mut value, &["items.*.card_number".into()]);
        assert_eq!(value["password"], REDACTED);
        assert_eq!(value["nested"]["access_token"], REDACTED);
        assert_eq!(value["nested"]["public"], 1);
        assert_eq!(value["items"][0]["secret"], REDACTED);
        assert_eq!(value["items"][1]["card_number"], REDACTED);
        assert_eq!(value["authorization"], REDACTED);
        assert_eq!(value["cookie"], REDACTED);
    }

    #[test]
    fn errors_and_urls_do_not_retain_credentials() {
        let text = redact_text(
            "GET https://user:pass@example.com/hook?token=abc&x=1 failed: password=hunter2",
        );
        assert!(!text.contains("user:pass"));
        assert!(!text.contains("abc"));
        assert!(!text.contains("hunter2"));
        assert!(text.contains("x=1"), "{text}");
        assert!(text.contains(REDACTED), "{text}");
        let header = redact_text("Authorization: Bearer secret-token\nCookie: sid=secret");
        assert!(!header.contains("secret-token"));
        assert!(!header.contains("sid=secret"));
    }
}
