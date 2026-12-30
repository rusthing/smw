//! 流程定义查询、启停与受限删除。

use axum::Json;
use axum::extract::{Path, Query};
use axum::http::HeaderMap;
use robotech::api::{Ro, U64};
use robotech::dao::{ColumnValues, SearchParams, build_search_condition, query_column_values};
use robotech::web::CtrlError;
use sea_orm::sea_query::Expr;
use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, PaginatorTrait, QueryFilter, QueryOrder,
    QuerySelect, TransactionTrait,
};
use serde_json::{Value, json};
use std::collections::HashMap;
use smw_api::dto::{DefinitionEnabledDto, DefinitionPageQuery, DefinitionVersionDetailQuery, DefinitionVersionQuery, DeleteDefinitionDto, ListSearchParams};
use smw_api::mo::{smw_definition, smw_definition_version, smw_instance, smw_instance_link};
use smw_core::model::ProcessDefinition;
use smw_runtime::clock::{Clock, IdGenerator, SystemClock};
use smw_runtime::error::WorkflowError;

use crate::error::http_error;

#[utoipa::path(get, path = "/smw/definition/page", params(DefinitionPageQuery), responses((status = OK, body = Ro<Value>)))]
pub async fn definition_page(
    Query(query): Query<DefinitionPageQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db = db()?;
    let extra = definition_page_data(db.as_ref(), &query).await?;
    Ok(Json(Ro::success("流程定义列表".into()).extra(Some(extra))))
}

pub async fn definition_page_data<C: ConnectionTrait>(
    db: &C,
    query: &DefinitionPageQuery,
) -> Result<Value, CtrlError> {
    let limit = query.limit.clamp(1, 200);
    let offset = query.offset;
    let mut select =
        smw_definition::Entity::find().filter(smw_definition::Column::AppCode.eq(&query.app_code));
    if let Some(value) = query
        .process_key
        .as_deref()
        .filter(|v| !v.trim().is_empty())
    {
        select = select.filter(smw_definition::Column::ProcessKey.contains(value));
    }
    if let Some(value) = query.category.as_deref().filter(|v| !v.trim().is_empty()) {
        select = select.filter(smw_definition::Column::Category.eq(value));
    }
    if let Some(enabled) = query.enabled {
        select = select.filter(smw_definition::Column::Enabled.eq(enabled));
    }
    let total = select.clone().count(db).await.map_err(http_db)?;
    let rows = select
        .order_by_desc(smw_definition::Column::UpdateMs)
        .limit(limit)
        .offset(offset)
        .all(db)
        .await
        .map_err(http_db)?;
    let items = rows.into_iter().map(|row| json!({
        "id": row.id.to_string(), "app_code": row.app_code, "process_key": row.process_key,
        "name": row.name, "category": row.category, "description": row.description,
        "enabled": row.enabled, "business_key_required": row.business_key_required,
        "allow_multiple_active": row.allow_multiple_active,
        "current_published_version_id": row.current_published_version_id.map(|id| id.to_string()),
        "current_draft_version_id": row.current_draft_version_id.map(|id| id.to_string()),
        "update_ms": row.update_ms,
    })).collect::<Vec<_>>();
    Ok(json!({
        "items": items, "total": total, "limit": limit, "offset": offset,
    }))
}

/// 表头列筛选版流程定义列表：分页、排序、列筛选都由 `SearchParams` 驱动。
///
/// `app_code` 是应用域边界，单独取并强制等值；`process_key` 走 `_keyword` 的模糊列。
#[utoipa::path(
    get,
    path = "/smw/definition/search/page",
    params(ListSearchParams),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn search_definitions(
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db = db()?;
    let app_code = query
        .get("app_code")
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let params = SearchParams::from_query(&query);
    let cond = build_search_condition(
        &params,
        &[
            smw_definition::Column::ProcessKey,
            smw_definition::Column::Name,
            smw_definition::Column::Description,
        ],
    );
    let page = params.page().value().max(1);
    let size = params.size().value().clamp(1, 200);
    let mut select = smw_definition::Entity::find().filter(cond);
    if let Some(app_code) = app_code {
        select = select.filter(smw_definition::Column::AppCode.eq(app_code));
    }
    let total = select.clone().count(db.as_ref()).await.map_err(http_db)?;
    let rows = params
        .apply_order_by::<smw_definition::Column, _>(select)
        .order_by_desc(smw_definition::Column::UpdateMs)
        .limit(size)
        .offset((page - 1) * size)
        .all(db.as_ref())
        .await
        .map_err(http_db)?;
    let items = rows.into_iter().map(|row| json!({
        "id": row.id.to_string(), "app_code": row.app_code, "process_key": row.process_key,
        "name": row.name, "category": row.category, "description": row.description,
        "enabled": row.enabled, "business_key_required": row.business_key_required,
        "allow_multiple_active": row.allow_multiple_active,
        "current_published_version_id": row.current_published_version_id.map(|id| id.to_string()),
        "current_draft_version_id": row.current_draft_version_id.map(|id| id.to_string()),
        "update_ms": row.update_ms,
    })).collect::<Vec<_>>();
    Ok(Json(
        Ro::success("流程定义列表".into()).extra(Some(json!({
            "items": items, "total": total, "page": page, "size": size,
        }))),
    ))
}

#[utoipa::path(get, path = "/smw/definition/{id}/versions", params(("id" = String, Path), DefinitionVersionQuery), responses((status = OK, body = Ro<Value>)))]
pub async fn definition_versions(
    Path(id): Path<U64>,
    Query(query): Query<DefinitionVersionQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db = db()?;
    let extra = definition_versions_data(db.as_ref(), id.value() as i64, &query).await?;
    Ok(Json(Ro::success("定义版本".into()).extra(Some(extra))))
}

pub async fn definition_versions_data<C: ConnectionTrait>(
    db: &C,
    definition_id: i64,
    query: &DefinitionVersionQuery,
) -> Result<Value, CtrlError> {
    let definition = require_definition(db, &query.app_code, definition_id).await?;
    let limit = query.limit.clamp(1, 200);
    let offset = query.offset;
    let select = smw_definition_version::Entity::find()
        .filter(smw_definition_version::Column::DefinitionId.eq(definition.id));
    let total = select.clone().count(db).await.map_err(http_db)?;
    let rows = select
        .order_by_desc(smw_definition_version::Column::VersionNo)
        .limit(limit)
        .offset(offset)
        .all(db)
        .await
        .map_err(http_db)?;
    let items = rows
        .into_iter()
        .map(|row| {
            json!({
                "id": row.id.to_string(), "version_no": row.version_no,
                "version_status": row.version_status, "schema_version": row.schema_version,
                "normalized_hash": row.normalized_hash, "published_ms": row.published_ms,
                "change_summary": row.change_summary, "create_ms": row.create_ms,
            })
        })
        .collect::<Vec<_>>();
    Ok(json!({
        "items": items, "total": total, "limit": limit, "offset": offset,
    }))
}

#[utoipa::path(get, path = "/smw/definition/version/{version_id}", params(("version_id" = String, Path), DefinitionVersionDetailQuery), responses((status = OK, body = Ro<Value>)))]
pub async fn definition_version_detail(
    Path(version_id): Path<U64>,
    Query(query): Query<DefinitionVersionDetailQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db = db()?;
    let extra =
        definition_version_detail_data(db.as_ref(), version_id.value() as i64, &query.app_code)
            .await?;
    Ok(Json(Ro::success("版本定义".into()).extra(Some(extra))))
}

pub async fn definition_version_detail_data<C: ConnectionTrait>(
    db: &C,
    version_id: i64,
    app_code: &str,
) -> Result<Value, CtrlError> {
    let version = smw_definition_version::Entity::find_by_id(version_id)
        .one(db)
        .await
        .map_err(http_db)?
        .ok_or_else(|| http_error(WorkflowError::DefinitionNotFound(version_id.to_string())))?;
    let definition = require_definition(db, app_code, version.definition_id).await?;
    Ok(json!({
        "app_code": definition.app_code,
        "definition_id": definition.id.to_string(), "version_id": version.id.to_string(),
        "version_no": version.version_no, "version_status": version.version_status,
        "definition": version.definition_json, "normalized_hash": version.normalized_hash,
        "published_ms": version.published_ms, "change_summary": version.change_summary,
    }))
}

#[utoipa::path(post, path = "/smw/definition/{id}/enabled", params(("id" = String, Path)), request_body = DefinitionEnabledDto, responses((status = OK, body = Ro<Value>)))]
pub async fn set_definition_enabled(
    headers: HeaderMap,
    Path(id): Path<U64>,
    Json(dto): Json<DefinitionEnabledDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    if dto.reason.trim().is_empty() {
        return Err(validation("启停流程定义必须填写原因"));
    }
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let user_id = actor.user_id;
    let db = db()?;
    let definition = require_definition(db.as_ref(), &dto.app_code, id.value() as i64).await?;
    let now = SystemClock.now_ms();
    let tx = db.begin().await.map_err(http_db)?;
    smw_definition::Entity::update_many()
        .col_expr(smw_definition::Column::Enabled, Expr::value(dto.enabled))
        .col_expr(
            smw_definition::Column::UpdaterId,
            Expr::value(user_id as i64),
        )
        .col_expr(smw_definition::Column::UpdateMs, Expr::value(now))
        .filter(smw_definition::Column::Id.eq(definition.id))
        .exec(&tx)
        .await
        .map_err(http_db)?;
    smw_api::mo::smw_audit_log::ActiveModel {
        id: sea_orm::ActiveValue::Set(
            smw_runtime::clock::IdWorkerGenerator
                .next_id()
                .map_err(http_error)? as i64,
        ),
        app_code: sea_orm::ActiveValue::Set(dto.app_code),
        definition_id: sea_orm::ActiveValue::Set(Some(definition.id)),
        actor_id: sea_orm::ActiveValue::Set(user_id as i64),
        audit_category: sea_orm::ActiveValue::Set(1i16),
        audit_action: sea_orm::ActiveValue::Set(if dto.enabled {
            "ENABLE_DEFINITION".into()
        } else {
            "DISABLE_DEFINITION".into()
        }),
        source: sea_orm::ActiveValue::Set("definition_admin".into()),
        reason: sea_orm::ActiveValue::Set(Some(dto.reason)),
        before_json: sea_orm::ActiveValue::Set(Some(json!({"enabled": definition.enabled}))),
        after_json: sea_orm::ActiveValue::Set(Some(json!({"enabled": dto.enabled}))),
        occurred_ms: sea_orm::ActiveValue::Set(now),
        creater_id: sea_orm::ActiveValue::Set(user_id as i64),
        create_ms: sea_orm::ActiveValue::Set(now),
        updater_id: sea_orm::ActiveValue::Set(user_id as i64),
        update_ms: sea_orm::ActiveValue::Set(now),
        ..Default::default()
    }
    .insert(&tx)
    .await
    .map_err(http_db)?;
    tx.commit().await.map_err(http_db)?;
    Ok(Json(
        Ro::success(
            if dto.enabled {
                "定义已启用"
            } else {
                "定义已停用；存量实例继续运行"
            }
            .into(),
        )
        .extra(Some(json!({"id": id.to_string(), "enabled": dto.enabled}))),
    ))
}

#[utoipa::path(post, path = "/smw/definition/{id}/delete", params(("id" = String, Path)), request_body = DeleteDefinitionDto, responses((status = OK, body = Ro<Value>)))]
pub async fn delete_definition(
    headers: HeaderMap,
    Path(id): Path<U64>,
    Json(dto): Json<DeleteDefinitionDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    if dto.reason.trim().is_empty() {
        return Err(validation("删除流程定义必须填写原因"));
    }
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let user_id = actor.user_id;
    let db = db()?;
    let tx = db.begin().await.map_err(http_db)?;
    delete_definition_in_tx(
        &tx,
        &dto.app_code,
        id.value() as i64,
        dto.reason,
        user_id as i64,
        &smw_runtime::clock::IdWorkerGenerator,
    )
    .await?;
    tx.commit().await.map_err(http_db)?;
    Ok(Json(
        Ro::success("流程定义已删除".into()).extra(Some(json!({"id": id.to_string()}))),
    ))
}

/// 在调用方事务内串行化定义发布/草稿，锁定并重新检查目标根后删除。
/// 审计仍使用弱引用，在定义根和版本删除后写入。
pub async fn delete_definition_in_tx<C, G>(
    db: &C,
    app_code: &str,
    definition_id: i64,
    reason: String,
    operator_id: i64,
    ids: &G,
) -> Result<smw_definition::Model, CtrlError>
where
    C: sea_orm::ConnectionTrait,
    G: smw_runtime::clock::IdGenerator + ?Sized,
{
    smw_runtime::store::lock_definition_catalog(db)
        .await
        .map_err(http_error)?;
    require_definition(db, app_code, definition_id).await?;
    let definition = smw_runtime::store::lock_definition(db, definition_id)
        .await
        .map_err(http_error)?;
    ensure_definition_deletable(db, &definition).await?;
    // 定义根的两个版本指针使用 Restrict 外键；删除版本前先解除引用。
    smw_definition::Entity::update_many()
        .col_expr(
            smw_definition::Column::CurrentDraftVersionId,
            Expr::value(None::<i64>),
        )
        .col_expr(
            smw_definition::Column::CurrentPublishedVersionId,
            Expr::value(None::<i64>),
        )
        .filter(smw_definition::Column::Id.eq(definition.id))
        .exec(db)
        .await
        .map_err(http_db)?;
    smw_definition_version::Entity::delete_many()
        .filter(smw_definition_version::Column::DefinitionId.eq(definition.id))
        .exec(db)
        .await
        .map_err(http_db)?;
    smw_definition::Entity::delete_by_id(definition.id)
        .exec(db)
        .await
        .map_err(http_db)?;
    // 审计不使用 definition_id 外键；删除后仍保留操作者、原因和定义编码快照。
    let now = SystemClock.now_ms();
    smw_api::mo::smw_audit_log::ActiveModel {
        id: sea_orm::ActiveValue::Set(ids.next_id().map_err(http_error)? as i64),
        app_code: sea_orm::ActiveValue::Set(app_code.to_owned()),
        actor_id: sea_orm::ActiveValue::Set(operator_id),
        audit_category: sea_orm::ActiveValue::Set(1i16),
        audit_action: sea_orm::ActiveValue::Set("DELETE_DEFINITION".into()),
        source: sea_orm::ActiveValue::Set("definition_admin".into()),
        reason: sea_orm::ActiveValue::Set(Some(reason)),
        detail_json: sea_orm::ActiveValue::Set(Some(json!({
            "definition_id": definition.id.to_string(), "process_key": definition.process_key,
        }))),
        occurred_ms: sea_orm::ActiveValue::Set(now),
        creater_id: sea_orm::ActiveValue::Set(operator_id),
        create_ms: sea_orm::ActiveValue::Set(now),
        updater_id: sea_orm::ActiveValue::Set(operator_id),
        update_ms: sea_orm::ActiveValue::Set(now),
        ..Default::default()
    }
    .insert(db)
    .await
    .map_err(http_db)?;
    Ok(definition)
}

pub async fn ensure_definition_deletable<C: sea_orm::ConnectionTrait>(
    db: &C,
    definition: &smw_definition::Model,
) -> Result<(), CtrlError> {
    let instance_count = smw_instance::Entity::find()
        .filter(smw_instance::Column::DefinitionId.eq(definition.id))
        .count(db)
        .await
        .map_err(http_db)?;
    let version_ids = smw_definition_version::Entity::find()
        .filter(smw_definition_version::Column::DefinitionId.eq(definition.id))
        .all(db)
        .await
        .map_err(http_db)?
        .into_iter()
        .map(|version| version.id)
        .collect::<Vec<_>>();
    let child_refs = if version_ids.is_empty() {
        0
    } else {
        smw_instance_link::Entity::find()
            .filter(smw_instance_link::Column::ChildVersionId.is_in(version_ids))
            .count(db)
            .await
            .map_err(http_db)?
    };
    let subprocess_references = find_subprocess_references(
        db,
        &definition.app_code,
        &definition.process_key,
        Some(definition.id),
    )
    .await?;
    if instance_count == 0 && child_refs == 0 && subprocess_references.is_empty() {
        return Ok(());
    }
    let references = subprocess_references
        .iter()
        .map(|reference| {
            format!(
                "{}/{} v{} ({}) -> {}",
                reference.app_code,
                reference.process_key,
                reference.version_no,
                if reference.version_status == 1 {
                    "published"
                } else {
                    "draft"
                },
                reference.call_node_id
            )
        })
        .collect::<Vec<_>>()
        .join("; ");
    Err(http_error(WorkflowError::InvalidInstanceState(format!(
        "定义已被引用，不能物理删除：instances={instance_count}, child_links={child_refs}, subprocess_definitions={}; {references}；请先解除子流程引用并发布新版本，或停用定义",
        subprocess_references.len()
    ))))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubprocessReference {
    pub app_code: String,
    pub process_key: String,
    pub version_no: i32,
    pub version_status: i16,
    pub definition_version_id: i64,
    pub call_node_id: String,
}

/// 扫描其他定义的当前已发布版本和当前草稿。旧历史版本不再代表当前编排
/// 意图；若其仍被实例/link 使用，由 instance_count/child_refs 阻止删除。
/// `exclude_definition_id` 避免把定义自身的同 key 节点误判为外部引用。
pub async fn find_subprocess_references<C: sea_orm::ConnectionTrait>(
    db: &C,
    target_app_code: &str,
    target_process_key: &str,
    exclude_definition_id: Option<i64>,
) -> Result<Vec<SubprocessReference>, CtrlError> {
    let definitions = smw_definition::Entity::find()
        .all(db)
        .await
        .map_err(http_db)?;
    let mut current_version_ids = Vec::new();
    let mut definition_by_id = std::collections::HashMap::new();
    for definition in definitions {
        if Some(definition.id) != exclude_definition_id {
            current_version_ids.extend(definition.current_published_version_id);
            current_version_ids.extend(definition.current_draft_version_id);
        }
        definition_by_id.insert(definition.id, definition);
    }
    if current_version_ids.is_empty() {
        return Ok(Vec::new());
    }
    let versions = smw_definition_version::Entity::find()
        .filter(smw_definition_version::Column::Id.is_in(current_version_ids))
        .order_by_asc(smw_definition_version::Column::DefinitionId)
        .order_by_desc(smw_definition_version::Column::VersionNo)
        .all(db)
        .await
        .map_err(http_db)?;
    let mut references = Vec::new();
    for version in versions {
        let parent = definition_by_id
            .get(&version.definition_id)
            .ok_or_else(|| {
                http_error(WorkflowError::InvalidDefinition(format!(
                    "定义版本 {} 的定义根不存在，无法完成子流程引用检查",
                    version.id
                )))
            })?;
        let Ok(parsed) =
            serde_json::from_value::<ProcessDefinition>(version.definition_json.clone())
        else {
            // 损坏快照由发布校验和迁移检查报告；删除保护不能因无法解析而放行。
            return Err(http_error(WorkflowError::InvalidDefinition(format!(
                "定义版本 {}/{} v{} 无法解析，无法完成子流程引用检查",
                parent.app_code, parent.process_key, version.version_no
            ))));
        };
        for subprocess in parsed.subprocesses {
            if subprocess.app_code == target_app_code
                && subprocess.process_key == target_process_key
            {
                references.push(SubprocessReference {
                    app_code: parent.app_code.clone(),
                    process_key: parent.process_key.clone(),
                    version_no: version.version_no,
                    version_status: version.version_status,
                    definition_version_id: version.id,
                    call_node_id: subprocess.id,
                });
            }
        }
    }
    Ok(references)
}

async fn require_definition<C: sea_orm::ConnectionTrait>(
    db: &C,
    app_code: &str,
    id: i64,
) -> Result<smw_definition::Model, CtrlError> {
    smw_definition::Entity::find_by_id(id)
        .filter(smw_definition::Column::AppCode.eq(app_code))
        .one(db)
        .await
        .map_err(http_db)?
        .ok_or_else(|| http_error(WorkflowError::DefinitionNotFound(id.to_string())))
}

/// 列筛选「数据库值筛选」：只开放分类列 `category`。
///
/// 条件与 `search_definitions` 同源：应用域 `app_code` 强制等值，其余检索参数走
/// `SearchParams`；返回该分类列在当前范围内的去重值。
#[utoipa::path(
    get,
    path = "/smw/definition/search/values",
    params(
        ("_field" = String, Query, description = "要取值的字段，须为 DTO 标注 @values 的字段"),
        ("_value" = Option<String>, Query, description = "按值关键字搜索（包含匹配，忽略大小写）"),
        ("_limit" = Option<u32>, Query, description = "返回条数上限，默认 50，最大 200"),
        ("_withCount" = Option<String>, Query, description = "是否返回每个值的命中行数：1 / true 开启"),
    ),
    responses((status = OK, body = Ro<ColumnValues>))
)]
pub async fn search_definition_values(
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Ro<ColumnValues>>, CtrlError> {
    const VALUE_FIELDS: &[&str] = &["category"];
    let field = query.get("_field").map(|value| value.trim()).unwrap_or_default();
    if !VALUE_FIELDS.contains(&field) {
        return Err(validation("字段不允许数据库值筛选"));
    }
    let db = db()?;
    let app_code = query
        .get("app_code")
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let params = SearchParams::from_query(&query);
    let cond = build_search_condition(
        &params,
        &[
            smw_definition::Column::ProcessKey,
            smw_definition::Column::Name,
            smw_definition::Column::Description,
        ],
    );
    let cond = match app_code {
        Some(app_code) => sea_orm::Condition::all()
            .add(cond)
            .add(smw_definition::Column::AppCode.eq(app_code)),
        None => cond,
    };
    let value_keyword = query
        .get("_value")
        .map(|value| value.trim())
        .filter(|value| !value.is_empty());
    let limit = query
        .get("_limit")
        .and_then(|value| value.trim().parse::<u32>().ok())
        .unwrap_or(robotech::dao::COLUMN_VALUES_DEFAULT_LIMIT);
    let with_count = query.get("_withCount").is_some_and(|value| {
        matches!(value.trim().to_ascii_lowercase().as_str(), "1" | "true")
    });
    let values = query_column_values::<_, smw_definition::Entity>(
        db.as_ref(),
        cond,
        field,
        value_keyword,
        limit,
        with_count,
    )
    .await
    .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error.to_string())))?;
    Ok(Json(Ro::success("查询成功".into()).extra(Some(values))))
}

fn db() -> Result<std::sync::Arc<sea_orm::DatabaseConnection>, CtrlError> {
    robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))
}

fn http_db(error: sea_orm::DbErr) -> CtrlError {
    http_error(WorkflowError::Database(error.to_string()))
}

fn validation(message: &str) -> CtrlError {
    let mut error = validator::ValidationError::new("definition_admin");
    error.message = Some(message.to_owned().into());
    CtrlError::Validation(error)
}

use sea_orm::ActiveModelTrait;
