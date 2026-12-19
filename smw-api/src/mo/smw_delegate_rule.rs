//! SeaORM entity for smw_delegate_rule.
//!
//! 长期委托规则：被代理人在生效区间内把候选任务授权给代理人查看与办理。
//! 规则不改写任务主体，按请求时刻实时判定，到期无需回滚。
use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Serialize, Deserialize, Default)]
#[sea_orm(table_name = "smw_delegate_rule")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: i64,
    pub delegator_id: i64,
    pub delegatee_id: i64,
    pub app_code: Option<String>,
    pub process_key: Option<String>,
    pub start_ms: i64,
    pub end_ms: i64,
    pub enabled: bool,
    pub reason: String,
    pub creater_id: i64,
    pub create_ms: i64,
    pub updater_id: i64,
    pub update_ms: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
