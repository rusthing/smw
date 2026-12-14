//! SeaORM entity generated from model/create-table-pgsql.sql. Do not edit field names by hand.
use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Serialize, Deserialize, Default)]
#[sea_orm(table_name = "smw_definition_version")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: i64,
    pub definition_id: i64,
    pub version_no: i32,
    pub version_status: i16,
    pub schema_version: i32,
    #[sea_orm(column_type = "JsonBinary")]
    pub definition_json: serde_json::Value,
    pub normalized_hash: String,
    #[sea_orm(column_type = "JsonBinary")]
    pub validation_json: Option<serde_json::Value>,
    pub validation_ms: Option<i64>,
    pub published_ms: Option<i64>,
    pub change_summary: Option<String>,
    pub creater_id: i64,
    pub create_ms: i64,
    pub updater_id: i64,
    pub update_ms: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
