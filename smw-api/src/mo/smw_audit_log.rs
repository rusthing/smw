//! SeaORM entity generated from model/create-table-pgsql.sql. Do not edit field names by hand.
use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Serialize, Deserialize, Default)]
#[sea_orm(table_name = "smw_audit_log")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: i64,
    pub app_code: String,
    pub instance_id: Option<i64>,
    pub definition_id: Option<i64>,
    pub definition_version_id: Option<i64>,
    pub task_id: Option<i64>,
    pub job_id: Option<i64>,
    pub command_record_id: Option<i64>,
    pub audit_category: i16,
    pub audit_action: String,
    pub actor_id: i64,
    pub actor_subject: Option<String>,
    pub source: String,
    pub reason: Option<String>,
    #[sea_orm(column_type = "JsonBinary")]
    pub before_json: Option<serde_json::Value>,
    #[sea_orm(column_type = "JsonBinary")]
    pub after_json: Option<serde_json::Value>,
    #[sea_orm(column_type = "JsonBinary")]
    pub detail_json: Option<serde_json::Value>,
    pub trace_id: Option<String>,
    pub occurred_ms: i64,
    pub creater_id: i64,
    pub create_ms: i64,
    pub updater_id: i64,
    pub update_ms: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
