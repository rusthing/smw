use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ValidateDefinitionDto {
    /// 完整 ProcessDefinition JSON；服务端会转换为强类型模型并返回定位信息。
    pub definition: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PublishDefinitionDto {
    pub command_id: String,
    pub definition: Value,
    #[serde(default)]
    pub remark: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct DraftDefinitionDto {
    pub definition: Value,
    #[serde(default)]
    pub remark: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TrialDefinitionDto {
    /// 完整 ProcessDefinition；只做解析、校验与内核求值，不要求已发布。
    pub definition: Value,
    /// 可选 MachineSnapshot（active/history/completed_regions）。
    #[serde(default)]
    pub snapshot: Option<Value>,
    #[serde(default)]
    pub active_states: Option<Vec<String>>,
    #[serde(default = "default_json_object")]
    pub variables: Value,
    #[serde(default)]
    pub event: String,
    #[serde(default = "default_json_object")]
    pub event_payload: Value,
    #[serde(default = "default_json_object")]
    pub command_payload: Value,
}

fn default_json_object() -> Value {
    Value::Object(serde_json::Map::new())
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct DefinitionDiffDto {
    /// 旧版完整 ProcessDefinition JSON。
    pub old: Value,
    /// 新版完整 ProcessDefinition JSON。
    pub new: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct DefinitionDiffQuery {
    pub old_version: u32,
    pub new_version: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MigrateInstanceDto {
    pub command_id: String,
    pub target_version: u32,
    #[serde(default)]
    pub reason: Option<String>,
    /// true 时只返回不兼容项，不修改实例。
    #[serde(default)]
    pub dry_run: bool,
}
