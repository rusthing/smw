use robotech::api::U64;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CommandResultVo {
    pub command_id: String,
    pub replayed: bool,
    pub instance_id: U64,
    pub revision: u64,
    pub status: String,
    pub active_states: Vec<String>,
    pub variables: Value,
    pub accepted_events: Vec<String>,
    pub finished: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ValidationIssueVo {
    pub code: String,
    pub path: String,
    pub message: String,
    pub node_id: Option<String>,
    pub severity: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct DefinitionValidationVo {
    pub valid: bool,
    pub errors: Vec<ValidationIssueVo>,
    pub warnings: Vec<ValidationIssueVo>,
    pub digest: Option<String>,
}
