//! 长期委托规则的个人自助契约。
//!
//! 委托由被代理人发起、代理人办理，托管的是“待办可见与可办”，不是把任务
//! 改派走；因此这里只维护规则，不产生任何任务或实例数据。

use robotech::api::U64;
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct DelegateRulePageQuery {
    /// 只查我作为被代理人的规则；与 `as_delegatee` 都为空时返回与我相关的全部规则。
    #[serde(default)]
    pub as_delegator: bool,
    /// 只查我作为代理人的规则。
    #[serde(default)]
    pub as_delegatee: bool,
    /// 只看启用中的规则；默认连停用记录一起返回，便于审计。
    #[serde(default)]
    pub enabled_only: bool,
    pub app_code: Option<String>,
    #[serde(default = "default_limit")]
    pub limit: u64,
    #[serde(default)]
    pub offset: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SaveDelegateRuleDto {
    /// 被代理人用户 ID；自助场景必须等于调用者本人。
    pub delegator_id: U64,
    /// 代理人用户 ID。
    pub delegatee_id: U64,
    /// 限定业务应用域；为空表示不限应用。
    #[serde(default)]
    pub app_code: Option<String>,
    /// 限定流程标识；为空表示不限流程。
    #[serde(default)]
    pub process_key: Option<String>,
    /// 生效开始时间戳（毫秒），包含该时刻。
    pub start_ms: i64,
    /// 生效结束时间戳（毫秒），不包含该时刻。
    pub end_ms: i64,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct RevokeDelegateRuleDto {
    pub reason: String,
}

fn default_limit() -> u64 {
    50
}
