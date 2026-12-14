//! SeaORM entity generated from model/create-table-pgsql.sql. Do not edit field names by hand.
use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Serialize, Deserialize, Default)]
#[sea_orm(table_name = "smw_job")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: i64,
    pub app_code: String,
    pub instance_id: i64,
    pub definition_version_id: i64,
    pub command_record_id: Option<i64>,
    pub transition_record_id: Option<i64>,
    pub endpoint_record_id: Option<i64>,
    pub compensation_for_job_id: Option<i64>,
    pub job_kind: i16,
    pub job_status: i16,
    pub action_id: Option<String>,
    pub action_epoch: i64,
    pub idempotency_key: String,
    pub handler_code: Option<String>,
    pub handler_version: Option<String>,
    pub method: Option<String>,
    pub request_url: Option<String>,
    #[sea_orm(column_type = "JsonBinary")]
    pub request_headers_json: Option<serde_json::Value>,
    #[sea_orm(column_type = "JsonBinary")]
    pub request_json: Option<serde_json::Value>,
    #[sea_orm(column_type = "JsonBinary")]
    pub response_json: Option<serde_json::Value>,
    pub response_status: Option<i32>,
    pub error_class: Option<String>,
    pub error_detail: Option<String>,
    pub attempt_count: i32,
    pub max_attempts: i32,
    pub backoff_ms: i64,
    pub next_attempt_ms: Option<i64>,
    pub lease_owner: Option<String>,
    pub lease_until_ms: Option<i64>,
    pub timeout_ms: i32,
    pub wait_for_result: bool,
    pub failure_policy: i16,
    pub result_event: Option<String>,
    pub trace_id: Option<String>,
    pub started_ms: Option<i64>,
    pub heartbeat_ms: Option<i64>,
    pub finished_ms: Option<i64>,
    pub creater_id: i64,
    pub create_ms: i64,
    pub updater_id: i64,
    pub update_ms: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
