//! SeaORM entity generated from model/create-table-pgsql.sql. Do not edit field names by hand.
use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Serialize, Deserialize, Default)]
#[sea_orm(table_name = "smw_transition")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: i64,
    pub instance_id: i64,
    pub definition_version_id: i64,
    pub command_record_id: Option<i64>,
    pub command_id: String,
    pub app_code: String,
    pub process_key: String,
    pub business_key: Option<String>,
    pub transition_id: Option<String>,
    pub event_name: Option<String>,
    #[sea_orm(column_type = "JsonBinary")]
    pub event_payload_json: Option<serde_json::Value>,
    #[sea_orm(column_type = "JsonBinary")]
    pub guard_results_json: Option<serde_json::Value>,
    #[sea_orm(column_type = "JsonBinary")]
    pub before_state_json: serde_json::Value,
    #[sea_orm(column_type = "JsonBinary")]
    pub after_state_json: serde_json::Value,
    #[sea_orm(column_type = "JsonBinary")]
    pub variable_diff_json: Option<serde_json::Value>,
    #[sea_orm(column_type = "JsonBinary")]
    pub effects_json: Option<serde_json::Value>,
    pub revision_before: i64,
    pub revision_after: i64,
    pub transition_status: i16,
    pub error_code: Option<String>,
    pub operator_id: i64,
    pub source: String,
    pub occurred_ms: i64,
    pub creater_id: i64,
    pub create_ms: i64,
    pub updater_id: i64,
    pub update_ms: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
