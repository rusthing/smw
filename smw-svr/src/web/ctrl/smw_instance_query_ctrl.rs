use axum::Json;
use axum::extract::{Path, Query};
use axum::http::HeaderMap;
use robotech::api::{Ro, U64};
use robotech::web::CtrlError;
use serde_json::Value;
use smw_api::dto::{
    CommandDetailQuery, CommandPageQuery, HistoryQuery, InstanceQuery, MyInstanceQuery,
};
use smw_runtime::approval_chain::approval_chain as load_approval_chain;
use smw_runtime::command_query::{CommandFilter, command_detail, command_page};
use smw_runtime::query::{
    InstanceFilter, instance_detail, instance_page_filtered, my_instance_page,
    transition_page_before_id,
};

use crate::error::http_error;

#[utoipa::path(
    get,
    path = "/smw/instance/page",
    params(InstanceQuery),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn page_instances(
    Query(query): Query<InstanceQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let filter = InstanceFilter {
        instance_ids: query
            .instance_id
            .unwrap_or_default()
            .into_iter()
            .map(|id| id.value() as i64)
            .collect(),
        definition_version_id: query.definition_version_id.map(|id| id.value() as i64),
        version_no: query.version_no,
        operator_id: query.operator_id.map(|id| id.value() as i64),
        create_ms_from: query.create_ms_from,
        create_ms_to: query.create_ms_to,
        started_ms_from: query.started_ms_from,
        started_ms_to: query.started_ms_to,
        parent_instance_id: query.parent_instance_id.map(|id| id.value() as i64),
        root_instance_id: query.root_instance_id.map(|id| id.value() as i64),
        root_only: query.root_only,
    };
    let value = instance_page_filtered(
        db.as_ref(),
        Some(query.app_code.as_str()),
        query.process_key.as_deref(),
        query.business_key.as_deref(),
        query.status,
        filter,
        query.limit,
        query.offset,
    )
    .await
    .map_err(http_error)?;
    Ok(Json(Ro::success("查询成功".into()).extra(Some(value))))
}

/// 我发起的：桌面上的「我的申请」，跨应用一次拿全。
///
/// 发起人固定取登录身份，query 里没有也不该有 `creater_id`——「查任意人的单子」
/// 是运维视图（`/smw/instance/page` + `operator_id`），不该借道这个自助接口。
#[utoipa::path(
    get,
    path = "/smw/instance/mine/page",
    params(MyInstanceQuery),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn page_my_instances(
    headers: HeaderMap,
    Query(query): Query<MyInstanceQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let value = my_instance_page(
        db.as_ref(),
        query.app_code.as_deref(),
        actor.user_id as i64,
        query.process_key.as_deref(),
        query.status,
        query.limit,
        query.offset,
    )
    .await
    .map_err(http_error)?;
    Ok(Json(Ro::success("查询成功".into()).extra(Some(value))))
}

#[utoipa::path(
    get,
    path = "/smw/command/page",
    params(CommandPageQuery),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn page_commands(
    Query(query): Query<CommandPageQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let status = query.command_status.or(query.status);
    let filter = CommandFilter {
        instance_id: query.instance_id.map(|id| id.value() as i64),
        command_id: query.command_id.as_deref(),
        record_id: query.record_id.map(|id| id.value() as i64),
        operator_id: query.operator_id.map(|id| id.value() as i64),
        command_status: status,
        command_type: query.command_type,
        source: query.source.as_deref(),
        create_ms_from: query.create_ms_from,
        create_ms_to: query.create_ms_to,
        started_ms_from: query.started_ms_from,
        started_ms_to: query.started_ms_to,
    };
    let value = command_page(
        db.as_ref(),
        &query.app_code,
        filter,
        query.limit,
        query.offset,
    )
    .await
    .map_err(http_error)?;
    Ok(Json(Ro::success("查询成功".into()).extra(Some(value))))
}

#[utoipa::path(
    get,
    path = "/smw/command/{id}",
    params(
        CommandDetailQuery,
        ("id" = String, Path, description = "命令记录数据库 ID；非调用方 command_id")
    ),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn get_command(
    Path(id): Path<U64>,
    Query(query): Query<CommandDetailQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let value = command_detail(db.as_ref(), &query.app_code, id.value() as i64)
        .await
        .map_err(http_error)?;
    Ok(Json(Ro::success("查询成功".into()).extra(Some(value))))
}

#[utoipa::path(
    get,
    path = "/smw/instance/{id}",
    params(
        HistoryQuery,
        ("id" = String, Path, description = "实例 ID")
    ),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn get_instance(
    Path(id): Path<U64>,
    Query(query): Query<HistoryQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let value = instance_detail(db.as_ref(), &query.app_code, id.value() as i64)
        .await
        .map_err(http_error)?;
    Ok(Json(Ro::success("查询成功".into()).extra(Some(value))))
}

#[utoipa::path(
    get,
    path = "/smw/instance/{id}/history",
    params(
        HistoryQuery,
        ("id" = String, Path, description = "实例 ID")
    ),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn history(
    Path(id): Path<U64>,
    Query(query): Query<HistoryQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let value = transition_page_before_id(
        db.as_ref(),
        &query.app_code,
        id.value() as i64,
        query.before_ms,
        query.before_id.map(|id| id.value() as i64),
        query.limit,
    )
    .await
    .map_err(http_error)?;
    Ok(Json(Ro::success("查询成功".into()).extra(Some(value))))
}

/// 整单审批链：办理界面上「这单前面谁批了、意见是什么、填了什么」。
///
/// 与 `/history` 分工明确：那条给运维回放每一步引擎转移（守卫轨迹、变量差异），
/// 挂流程实例管理权限；这条是业务视图，只讲环节、办理人、结论、意见、表单，
/// 挂人工任务权限，可见性与任务详情同一把尺子。
#[utoipa::path(
    get,
    path = "/smw/instance/{id}/approval-chain",
    params(
        HistoryQuery,
        ("id" = String, Path, description = "实例 ID")
    ),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn approval_chain(
    headers: HeaderMap,
    Path(id): Path<U64>,
    Query(query): Query<HistoryQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let value = load_approval_chain(db.as_ref(), &query.app_code, id.value() as i64, &actor)
        .await
        .map_err(http_error)?;
    Ok(Json(Ro::success("审批链查询成功".into()).extra(Some(value))))
}
