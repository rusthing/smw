//! SeaORM entity generated from model/create-table-pgsql.sql. Do not edit field names by hand.
use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Serialize, Deserialize, Default)]
#[sea_orm(table_name = "smw_state_token")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: i64,
    pub instance_id: i64,
    pub parent_token_id: Option<i64>,
    pub state_id: String,
    pub region_id: Option<String>,
    pub token_kind: i16,
    pub history_kind: Option<i16>,
    #[sea_orm(column_type = "JsonBinary")]
    pub history_json: Option<serde_json::Value>,
    pub entered_command_id: Option<String>,
    pub entered_ms: i64,
    pub sort_order: i32,
    pub creater_id: i64,
    pub create_ms: i64,
    pub updater_id: i64,
    pub update_ms: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
