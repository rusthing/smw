//! SeaORM entity generated from model/create-table-pgsql.sql. Do not edit field names by hand.
use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Serialize, Deserialize, Default)]
#[sea_orm(table_name = "smw_command")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: i64,
    pub app_code: String,
    pub command_id: String,
    pub instance_id: Option<i64>,
    pub command_type: i16,
    pub expected_revision: Option<i64>,
    pub payload_hash: String,
    #[sea_orm(column_type = "JsonBinary")]
    pub request_json: serde_json::Value,
    #[sea_orm(column_type = "JsonBinary")]
    pub actor_json: serde_json::Value,
    pub command_status: i16,
    #[sea_orm(column_type = "JsonBinary")]
    pub result_json: Option<serde_json::Value>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub source: String,
    pub operator_id: i64,
    pub attempt_count: i32,
    pub lease_owner: Option<String>,
    pub lease_until_ms: Option<i64>,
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
