//! SeaORM entity generated from model/create-table-pgsql.sql. Do not edit field names by hand.
use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Serialize, Deserialize, Default)]
#[sea_orm(table_name = "smw_task")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: i64,
    pub instance_id: i64,
    pub definition_version_id: i64,
    pub parent_task_id: Option<i64>,
    pub app_code: String,
    pub process_key: String,
    pub business_key: Option<String>,
    pub task_definition_id: String,
    pub state_id: String,
    pub task_name: String,
    pub task_mode: i16,
    pub task_status: i16,
    pub round_no: i32,
    pub task_seq: i32,
    #[sea_orm(column_type = "JsonBinary")]
    pub completion_rule_json: Option<serde_json::Value>,
    pub assignee_id: Option<i64>,
    pub claimed_ms: Option<i64>,
    pub handled_by: Option<i64>,
    pub handled_ms: Option<i64>,
    pub handle_result: Option<i16>,
    pub handle_comment: Option<String>,
    #[sea_orm(column_type = "JsonBinary")]
    pub form_data_json: Option<serde_json::Value>,
    pub due_ms: Option<i64>,
    pub reminder_ms: Option<i64>,
    pub reminded_ms: Option<i64>,
    #[sea_orm(column_type = "JsonBinary")]
    pub expire_policy_json: Option<serde_json::Value>,
    pub revision: i64,
    pub creater_id: i64,
    pub create_ms: i64,
    pub updater_id: i64,
    pub update_ms: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
