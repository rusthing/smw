//! 应用域与跨应用子流程授权管理契约。

use robotech::api::U64;
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct AppGrantPageQuery {
    pub app_code: Option<String>,
    pub subject: Option<String>,
    #[serde(default = "default_limit")]
    pub limit: u64,
    #[serde(default)]
    pub offset: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SaveAppGrantDto {
    pub app_code: String,
    /// 可信主体：user:<id>、role:<code>、org:<id>、delegation:<id> 或 service:<code>。
    pub subject: String,
    /// 1=业务主体，2=服务主体；默认 1。
    #[serde(default = "default_grant_kind")]
    pub grant_kind: i16,
    pub reason: String,
    #[serde(default)]
    pub expires_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SaveSubprocessGrantDto {
    pub caller_subject: String,
    pub source_app_code: String,
    pub source_process_key: String,
    pub target_app_code: String,
    pub target_process_key: String,
    pub reason: String,
    #[serde(default)]
    pub expires_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct RevokeGrantDto {
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct SubprocessGrantPageQuery {
    pub source_app_code: Option<String>,
    pub target_app_code: Option<String>,
    pub caller_subject: Option<String>,
    #[serde(default = "default_limit")]
    pub limit: u64,
    #[serde(default)]
    pub offset: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct GrantIdVo {
    pub id: U64,
    pub enabled: bool,
}

fn default_limit() -> u64 {
    50
}
fn default_grant_kind() -> i16 {
    1
}
