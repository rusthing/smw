//! SeaORM entity generated from model/create-table-pgsql.sql. Do not edit field names by hand.
use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Serialize, Deserialize, Default)]
#[sea_orm(table_name = "smw_endpoint")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: i64,
    pub app_code: String,
    pub endpoint_code: String,
    pub name: String,
    pub base_url: String,
    pub auth_type: i16,
    pub secret_ref: Option<String>,
    #[sea_orm(column_type = "JsonBinary")]
    pub header_allowlist_json: serde_json::Value,
    #[sea_orm(column_type = "JsonBinary")]
    pub network_policy_json: serde_json::Value,
    pub timeout_ms: i32,
    pub max_response_bytes: i32,
    pub enabled: bool,
    pub remark: Option<String>,
    pub creater_id: i64,
    pub create_ms: i64,
    pub updater_id: i64,
    pub update_ms: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
