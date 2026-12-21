//! 运行管控接口的查询参数与操作请求契约。
//!
//! serde 默认值与各控制器原有行为保持一致；ID 字段继续使用 [`U64`]，
//! 以兼容前端字符串 ID 和 JSON 数字。

use robotech::api::U64;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::{IntoParams, ToSchema};

fn default_page_limit() -> u64 {
    50
}

fn default_inspection_limit() -> u64 {
    100
}

fn deserialize_id_list<'de, D>(deserializer: D) -> Result<Option<Vec<U64>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::de::Error;
    let value = Option::<Value>::deserialize(deserializer)?;
    let Some(value) = value else { return Ok(None) };
    let values = match value {
        Value::Null => return Ok(None),
        Value::String(text) => text
            .split(',')
            .map(str::trim)
            .filter(|part| !part.is_empty())
            .map(|part| Value::String(part.to_string()))
            .collect(),
        Value::Array(items) => items,
        scalar => vec![scalar],
    };
    values
        .into_iter()
        .map(|item| {
            serde_json::from_value::<U64>(item.clone())
                .map_err(|error| D::Error::custom(format!("无效的大整数 ID {item}: {error}")))
        })
        .collect::<Result<Vec<_>, _>>()
        .map(Some)
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct TodoQuery {
    pub app_code: String,
    #[serde(default = "default_page_limit")]
    pub limit: u64,
    #[serde(default)]
    pub offset: u64,
    pub process_key: Option<String>,
    pub business_key: Option<String>,
    /// candidate=待签收，claimed=我已签收，all=全部可见待办。
    pub status: Option<String>,
}

/// 跨应用收件箱查询：`app_code` 省略表示不限应用域，用于桌面统一待办。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct InboxQuery {
    pub app_code: Option<String>,
    #[serde(default = "default_page_limit")]
    pub limit: u64,
    #[serde(default)]
    pub offset: u64,
    pub process_key: Option<String>,
    pub business_key: Option<String>,
    /// candidate=待签收，claimed=我已签收，all=全部可见待办。
    pub status: Option<String>,
}

/// 我发起的：实例分页的本人视角。`app_code` 省略表示跨应用（桌面聚合），
/// 发起人由服务端从登录身份取，不接受外部传参。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct MyInstanceQuery {
    pub app_code: Option<String>,
    #[serde(default = "default_page_limit")]
    pub limit: u64,
    #[serde(default)]
    pub offset: u64,
    pub process_key: Option<String>,
    /// 实例状态；省略表示全部（含已完成）。
    pub status: Option<i16>,
}

/// 待办角标查询：只需要数量，不需要任务内容。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct InboxCountsQuery {
    pub app_code: Option<String>,
    /// candidate=待签收，claimed=我已签收，all=全部可见待办。
    pub status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct AppQuery {
    pub app_code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct InstanceQuery {
    pub app_code: String,
    pub process_key: Option<String>,
    pub business_key: Option<String>,
    pub status: Option<i16>,
    /// 精确实例 ID，可重复或使用逗号分隔；JSON 中也可传字符串数组。
    #[serde(
        default,
        alias = "instance_ids",
        deserialize_with = "deserialize_id_list"
    )]
    pub instance_id: Option<Vec<U64>>,
    pub definition_version_id: Option<U64>,
    /// 业务版本号（smw_instance.version_no），与 definition_version_id 可同时使用。
    pub version_no: Option<i32>,
    /// 操作人用户 ID，匹配实例创建人。
    pub operator_id: Option<U64>,
    /// 实例创建时间闭区间起点（毫秒）；兼容 started_from/started_to。
    #[serde(alias = "started_from")]
    pub create_ms_from: Option<i64>,
    #[serde(alias = "started_to")]
    pub create_ms_to: Option<i64>,
    pub started_ms_from: Option<i64>,
    pub started_ms_to: Option<i64>,
    pub parent_instance_id: Option<U64>,
    /// 根实例 ID。当前无冗余 root 列，按直接父链递归解析祖先。
    pub root_instance_id: Option<U64>,
    /// true=仅顶层实例；false=仅存在父链接的子实例。
    pub root_only: Option<bool>,
    #[serde(default = "default_page_limit")]
    pub limit: u64,
    #[serde(default)]
    pub offset: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct CommandPageQuery {
    pub app_code: String,
    pub instance_id: Option<U64>,
    /// 调用方幂等 command_id，精确匹配。
    pub command_id: Option<String>,
    /// 数字数据库主键；与 command_id 相互独立。
    pub record_id: Option<U64>,
    pub operator_id: Option<U64>,
    pub status: Option<i16>,
    pub command_status: Option<i16>,
    pub command_type: Option<i16>,
    pub source: Option<String>,
    pub create_ms_from: Option<i64>,
    pub create_ms_to: Option<i64>,
    pub started_ms_from: Option<i64>,
    pub started_ms_to: Option<i64>,
    #[serde(default = "default_page_limit")]
    pub limit: u64,
    #[serde(default)]
    pub offset: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct CommandDetailQuery {
    pub app_code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct HistoryQuery {
    pub app_code: String,
    pub before_ms: Option<i64>,
    /// 与 before_ms 一起使用的记录 ID 游标；旧调用可不传。
    pub before_id: Option<U64>,
    #[serde(default = "default_page_limit")]
    pub limit: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct JobPageQuery {
    pub app_code: String,
    pub instance_id: Option<U64>,
    pub status: Option<i16>,
    #[serde(default = "default_page_limit")]
    pub limit: u64,
    #[serde(default)]
    pub offset: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct JobDetailQuery {
    pub app_code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct JobOperationDto {
    pub app_code: String,
    #[serde(default)]
    pub reason: Option<String>,
}

/// 旧定义 ID -> 目标定义 ID。HTTP 查询参数使用字段名对应的 JSON 对象编码；
/// 确认迁移时也可直接在请求体中传同名对象。缺省表示仅允许同名同构节点。
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
pub struct MigrationMappings {
    #[serde(default)]
    pub active_states: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    pub tasks: std::collections::BTreeMap<String, String>,
    /// key 为计时器定义 ID；内置延时计时器使用 `__delayed_{transition_id}`。
    #[serde(default)]
    pub timers: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct MigrationQuery {
    pub app_code: String,
    pub target_version: i32,
    /// 可选映射 JSON：`{"active_states":{"old":"new"},"tasks":{},"timers":{}}`。
    #[serde(default)]
    pub mappings: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MigrateDto {
    pub app_code: String,
    pub target_version: i32,
    pub command_id: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub mappings: Option<MigrationMappings>,
}

/// 通用列表检索参数，各 `*/search/page` 端点共用。
///
/// 这些端点的筛选列由各业务自己在查询里声明（列名即参数名），所以要么把
/// 每一列都写进文档、要么统一声明这组公共参数；选后者：列筛选是动态的，
/// 文档只需要保证「分页 / 关键字 / 排序」三个口径可见。
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ListSearchParams {
    /// 关键字，命中该端点声明的模糊匹配列
    #[serde(rename = "_keyword", default)]
    pub keyword: Option<String>,
    /// 页码，从 1 开始
    #[serde(rename = "_page", default)]
    pub page: Option<u64>,
    /// 每页条数
    #[serde(rename = "_size", default)]
    pub size: Option<u64>,
    /// 排序表达式：`字段:asc,字段:desc`
    #[serde(rename = "_orderBy", default)]
    pub order_by: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct AuditPageQuery {
    pub app_code: String,
    pub instance_id: Option<U64>,
    pub task_id: Option<U64>,
    pub job_id: Option<U64>,
    pub category: Option<i16>,
    pub action: Option<String>,
    pub before_ms: Option<i64>,
    /// 上一页最后一条审计的字符串 ID；必须与 before_ms 一起使用。
    pub before_id: Option<U64>,
    #[serde(default = "default_page_limit")]
    pub limit: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct CompensationQuery {
    pub app_code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CompensationCreateDto {
    pub app_code: String,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CompensationOperationDto {
    pub app_code: String,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, IntoParams)]
pub struct InspectionQuery {
    pub app_code: String,
    #[serde(default = "default_inspection_limit")]
    pub limit: u64,
    /// 可选心跳超时；不传使用 5 分钟，且不得小于 1 秒。
    pub heartbeat_timeout_ms: Option<i64>,
}
