//! SeaORM entity generated from model/create-table-pgsql.sql. Do not edit field names by hand.
use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Serialize, Deserialize, Default)]
#[sea_orm(table_name = "smw_instance_link")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: i64,
    pub app_code: String,
    pub parent_instance_id: i64,
    pub child_instance_id: i64,
    pub parent_version_id: i64,
    pub child_version_id: i64,
    pub call_state_id: String,
    pub call_node_id: String,
    pub link_round: i32,
    pub link_status: i16,
    pub failure_policy: i16,
    pub cancel_policy: i16,
    pub depth: i32,
    pub correlation_id: Option<String>,
    pub result_command_id: Option<String>,
    #[sea_orm(column_type = "JsonBinary")]
    pub result_json: Option<serde_json::Value>,
    pub result_ms: Option<i64>,
    pub creater_id: i64,
    pub create_ms: i64,
    pub updater_id: i64,
    pub update_ms: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
