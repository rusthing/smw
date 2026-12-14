//! 命令指纹与重放判定。数据库唯一约束是最终防线，本模块只定义稳定口径。

use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum CommandError {
    #[error("command_id 长度必须在 1..=128 之间")]
    InvalidCommandId,
    #[error("同一 command_id 的请求内容不一致")]
    PayloadMismatch,
}

pub fn validate_command_id(command_id: &str) -> Result<(), CommandError> {
    if command_id.is_empty() || command_id.len() > 128 {
        return Err(CommandError::InvalidCommandId);
    }
    Ok(())
}

pub fn request_fingerprint<T: Serialize>(request: &T) -> Result<String, serde_json::Error> {
    let value = serde_json::to_value(request)?;
    let canonical = canonicalize(value);
    let bytes = serde_json::to_vec(&canonical)?;
    Ok(hex_digest(&bytes))
}

pub fn ensure_same_request(stored_hash: &str, request_hash: &str) -> Result<(), CommandError> {
    if stored_hash == request_hash {
        Ok(())
    } else {
        Err(CommandError::PayloadMismatch)
    }
}

fn canonicalize(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut entries: Vec<_> = map.into_iter().collect();
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            Value::Object(
                entries
                    .into_iter()
                    .map(|(key, value)| (key, canonicalize(value)))
                    .collect(),
            )
        }
        Value::Array(items) => Value::Array(items.into_iter().map(canonicalize).collect()),
        scalar => scalar,
    }
}

fn hex_digest(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn object_key_order_does_not_change_fingerprint_but_payload_does() {
        let a = json!({"command_id":"c1","event":"approve","payload":{"x":1,"y":2}});
        let b = json!({"payload":{"y":2,"x":1},"event":"approve","command_id":"c1"});
        assert_eq!(
            request_fingerprint(&a).unwrap(),
            request_fingerprint(&b).unwrap()
        );
        let c = json!({"command_id":"c1","event":"reject","payload":{"x":1,"y":2}});
        assert_ne!(
            request_fingerprint(&a).unwrap(),
            request_fingerprint(&c).unwrap()
        );
        assert_eq!(ensure_same_request("a", "a"), Ok(()));
        assert_eq!(
            ensure_same_request("a", "b"),
            Err(CommandError::PayloadMismatch)
        );
    }
}
