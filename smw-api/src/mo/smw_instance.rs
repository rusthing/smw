//! SeaORM entity generated from model/create-table-pgsql.sql. Do not edit field names by hand.
use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Serialize, Deserialize, Default)]
#[sea_orm(table_name = "smw_instance")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: i64,
    pub app_code: String,
    pub process_key: String,
    pub definition_id: i64,
    pub definition_version_id: i64,
    pub version_no: i32,
    pub business_key: Option<String>,
    pub active_business_key: Option<String>,
    pub instance_status: i16,
    #[sea_orm(column_type = "JsonBinary")]
    pub variables_json: serde_json::Value,
    #[sea_orm(column_type = "JsonBinary")]
    pub context_json: serde_json::Value,
    #[sea_orm(column_type = "JsonBinary")]
    pub current_state_json: serde_json::Value,
    #[sea_orm(column_type = "JsonBinary")]
    pub result_json: Option<serde_json::Value>,
    pub revision: i64,
    pub depth: i32,
    pub started_ms: i64,
    pub ended_ms: Option<i64>,
    pub last_transition_ms: Option<i64>,
    pub stuck_since_ms: Option<i64>,
    pub suspend_reason: Option<String>,
    pub end_reason: Option<String>,
    pub creater_id: i64,
    pub create_ms: i64,
    pub updater_id: i64,
    pub update_ms: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
