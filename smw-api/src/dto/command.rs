//! 实例命令契约。`command_id` 由调用方生成并在重试期间保持不变。

use robotech::api::U64;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct StartInstanceDto {
    pub app_code: String,
    pub process_key: String,
    /// 不传时使用当前已发布版本；指定版本用于灰度/补单。
    #[serde(default)]
    pub definition_version: Option<u32>,
    pub command_id: String,
    #[serde(default)]
    pub business_key: Option<String>,
    #[serde(default)]
    pub input: Value,
    #[serde(default)]
    pub variables: Value,
    #[serde(default)]
    pub expected_depth: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SendEventDto {
    /// 应用域；必须与实例归属一致，防止跨域猜测实例 ID。
    pub app_code: String,
    pub command_id: String,
    pub event: String,
    #[serde(default)]
    pub event_payload: Value,
    #[serde(default)]
    pub expected_revision: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TaskCompleteDto {
    pub app_code: String,
    pub command_id: String,
    pub vote: TaskVoteDto,
    #[serde(default)]
    pub comment: Option<String>,
    #[serde(default)]
    pub form_data: Value,
    #[serde(default)]
    pub expected_revision: Option<u64>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskVoteDto {
    Approve,
    Reject,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TaskOperationDto {
    pub app_code: String,
    pub command_id: String,
    #[serde(default)]
    pub target_subjects: Vec<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub expected_revision: Option<u64>,
    /// 退回操作的目标环节（状态 ID）；其他操作不需要。
    #[serde(default)]
    pub return_to: Option<String>,
}

/// 办理人把单据退回此前某个环节。
///
/// 与 [`TaskOperationDto`] 分开，是因为退回必须说清「退到哪」和「为什么退」：
/// 原因会写进流转历史与审计，方便被退回的环节知道要改什么。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TaskReturnDto {
    pub app_code: String,
    pub command_id: String,
    /// 目标环节状态 ID，取自 `/return-targets`。
    pub return_to: String,
    pub reason: String,
    #[serde(default)]
    pub expected_revision: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct RetrySubprocessResultDto {
    /// 请求方声明的应用域；必须与 link、父实例一致。
    pub app_code: String,
    /// 本次人工运维命令的幂等 ID，不等于内部结果事件命令 ID。
    pub command_id: String,
    pub reason: String,
    #[serde(default)]
    pub expected_revision: Option<u64>,
}

/// 发起人撤回：只带幂等 ID 与可选原因。
///
/// 不给 `expected_revision`：撤回是本人的自助动作，不该被前端缓存里的旧版本号挡住；
/// 并发安全由实例行锁保证（同一实例的撤回/办理串行）。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WithdrawCommandDto {
    /// 请求方声明的应用域；必须与实例所属应用一致。
    pub app_code: String,
    /// 幂等 ID：同一次撤回重试必须复用，否则会被当成第二次撤回。
    pub command_id: String,
    /// 撤回原因：可空，空时审计记「发起人撤回」。
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AdminCommandDto {
    pub command_id: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub expected_revision: Option<u64>,
}

/// 路径中的实例 ID 在 JSON 响应里仍以字符串表示；路径参数由 axum 解析。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct InstancePathDto {
    pub id: U64,
}
