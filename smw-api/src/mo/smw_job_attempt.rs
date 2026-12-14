//! SeaORM entity generated from model/create-table-pgsql.sql. Do not edit field names by hand.
use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Serialize, Deserialize, Default)]
#[sea_orm(table_name = "smw_job_attempt")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: i64,
    pub job_id: i64,
    pub attempt_no: i32,
    pub attempt_status: i16,
    pub worker_id: Option<String>,
    pub started_ms: i64,
    pub ended_ms: Option<i64>,
    pub duration_ms: Option<i32>,
    pub http_status: Option<i32>,
    pub error_class: Option<String>,
    pub error_detail: Option<String>,
    #[sea_orm(column_type = "JsonBinary")]
    pub request_headers_json: Option<serde_json::Value>,
    #[sea_orm(column_type = "JsonBinary")]
    pub request_json: Option<serde_json::Value>,
    #[sea_orm(column_type = "JsonBinary")]
    pub response_headers_json: Option<serde_json::Value>,
    #[sea_orm(column_type = "JsonBinary")]
    pub response_json: Option<serde_json::Value>,
    pub trace_id: Option<String>,
    pub creater_id: i64,
    pub create_ms: i64,
    pub updater_id: i64,
    pub update_ms: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
