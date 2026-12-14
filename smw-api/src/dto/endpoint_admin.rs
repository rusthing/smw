//! HTTP action endpoint 管理契约。密钥只允许保存引用，不接收明文 secret。

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::{IntoParams, ToSchema};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct EndpointPageQuery {
    pub app_code: String,
    #[serde(default = "default_limit")]
    pub limit: u64,
    #[serde(default)]
    pub offset: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SaveEndpointDto {
    pub app_code: String,
    pub endpoint_code: String,
    pub name: String,
    pub base_url: String,
    /// 0=无认证，1=密钥引用；只保存 secret_ref，不接收明文密钥。
    #[serde(default)]
    pub auth_type: i16,
    #[serde(default)]
    pub secret_ref: Option<String>,
    #[serde(default)]
    pub header_allowlist: Vec<String>,
    #[serde(default)]
    pub network_policy: Value,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: i32,
    #[serde(default = "default_max_bytes")]
    pub max_response_bytes: i32,
    #[serde(default)]
    pub remark: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct EndpointEnabledDto {
    pub app_code: String,
    pub enabled: bool,
    pub reason: String,
}

fn default_limit() -> u64 {
    50
}
fn default_timeout_ms() -> i32 {
    10_000
}
fn default_max_bytes() -> i32 {
    1_048_576
}

impl SaveEndpointDto {
    pub fn network_policy_json(&self) -> Value {
        if self.network_policy.is_null() {
            json!({})
        } else {
            self.network_policy.clone()
        }
    }
}
