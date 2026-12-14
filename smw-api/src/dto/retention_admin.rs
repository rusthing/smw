//! 保留清理结果审计查询契约。

use robotech::api::U64;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::{IntoParams, ToSchema};

fn default_retention_report_limit() -> u64 {
    20
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct RetentionReportQuery {
    /// 必填业务应用域；空字符串与 `*` 均被拒绝，不能跨域查询。
    pub app_code: String,
    pub before_ms: Option<i64>,
    /// 与 before_ms 联合使用，避免同一毫秒超过一页时漏记录。
    pub before_id: Option<U64>,
    #[serde(default = "default_retention_report_limit")]
    pub limit: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct RetentionReportItem {
    pub id: String,
    pub occurred_ms: i64,
    pub actor_id: String,
    pub app_code: String,
    pub detail_json: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct RetentionReportPage {
    pub items: Vec<RetentionReportItem>,
    pub limit: u64,
    pub has_more: bool,
    pub next_before_ms: Option<i64>,
    pub next_before_id: Option<String>,
}
