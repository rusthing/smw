//! SeaORM entity generated from model/create-table-pgsql.sql. Do not edit field names by hand.
use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Serialize, Deserialize, Default)]
#[sea_orm(table_name = "smw_timer")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: i64,
    pub instance_id: i64,
    pub definition_version_id: i64,
    pub task_record_id: Option<i64>,
    pub timer_definition_id: String,
    pub timer_kind: i16,
    pub state_id: Option<String>,
    pub timer_status: i16,
    pub due_ms: i64,
    pub generation_no: i64,
    pub attempt_count: i32,
    pub max_attempts: i32,
    pub lease_owner: Option<String>,
    pub lease_until_ms: Option<i64>,
    pub last_error: Option<String>,
    #[sea_orm(column_type = "JsonBinary")]
    pub payload_json: Option<serde_json::Value>,
    pub fired_command_id: Option<String>,
    pub fired_ms: Option<i64>,
    pub creater_id: i64,
    pub create_ms: i64,
    pub updater_id: i64,
    pub update_ms: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
