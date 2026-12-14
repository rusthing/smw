//! SeaORM entity for smw_subprocess_grant.
use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Serialize, Deserialize, Default)]
#[sea_orm(table_name = "smw_subprocess_grant")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: i64,
    pub caller_subject: String,
    pub source_app_code: String,
    pub source_process_key: String,
    pub target_app_code: String,
    pub target_process_key: String,
    pub enabled: bool,
    pub expires_ms: Option<i64>,
    pub granted_by: i64,
    pub reason: String,
    pub creater_id: i64,
    pub create_ms: i64,
    pub updater_id: i64,
    pub update_ms: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
