use axum::Json;
use axum::http::HeaderMap;
use robotech::api::Ro;
use robotech::web::CtrlError;
use sea_orm::sea_query::Expr;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder,
    TransactionTrait,
};
use serde_json::{Value, json};
use smw_api::dto::{DraftDefinitionDto, PublishDefinitionDto};
use smw_api::mo::{smw_audit_log, smw_definition, smw_definition_version};
use smw_core::model::ProcessDefinition;
use smw_runtime::clock::{Clock, IdGenerator, SystemClock};
use smw_runtime::error::WorkflowError;
use smw_runtime::store::{self, NewDefinitionVersion};

use crate::error::http_error;

#[derive(Debug, Clone)]
pub struct SavedDefinition {
    pub definition_id: i64,
    pub version: smw_definition_version::Model,
}

impl SavedDefinition {
    pub fn extra(&self) -> Value {
        json!({
            "definition_id": self.definition_id.to_string(),
            "version_id": self.version.id.to_string(),
            "version_no": self.version.version_no,
            "normalized_hash": self.version.normalized_hash,
        })
    }
}

#[utoipa::path(
    post,
    path = "/smw/definition/draft",
    request_body = DraftDefinitionDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn save_draft_definition(
    headers: HeaderMap,
    Json(dto): Json<DraftDefinitionDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let user_id = actor.user_id;
    let actor_subject = actor.subjects.iter().next().cloned();
    let definition = parse_definition(dto.definition)?;
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let now = SystemClock.now_ms();
    let tx = db
        .begin()
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let saved = save_draft_snapshot_as(
        &tx,
        &definition,
        dto.remark,
        user_id as i64,
        actor_subject.as_deref(),
        now,
        &smw_runtime::clock::IdWorkerGenerator,
    )
    .await?;
    tx.commit()
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    Ok(Json(
        Ro::success("草稿已保存".into()).extra(Some(saved.extra())),
    ))
}

#[utoipa::path(
    post,
    path = "/smw/definition/publish",
    request_body = PublishDefinitionDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn publish_definition(
    headers: HeaderMap,
    Json(dto): Json<PublishDefinitionDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let user_id = actor.user_id;
    let actor_subject = actor.subjects.iter().next().cloned();
    let definition = parse_definition(dto.definition)?;
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let now = SystemClock.now_ms();
    let tx = db
        .begin()
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let saved = publish_snapshot_as(
        &tx,
        &definition,
        dto.remark,
        user_id as i64,
        actor_subject.as_deref(),
        now,
        &smw_runtime::clock::IdWorkerGenerator,
    )
    .await?;
    tx.commit()
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    Ok(Json(
        Ro::success("发布成功".into()).extra(Some(saved.extra())),
    ))
}

pub fn parse_definition(value: Value) -> Result<ProcessDefinition, CtrlError> {
    serde_json::from_value(value).map_err(|error| {
        let mut validation = validator::ValidationError::new("invalid_definition_json");
        validation.message = Some(error.to_string().into());
        CtrlError::Validation(validation)
    })
}

/// 在调用方事务中追加不可变草稿快照并推进当前草稿指针。
pub async fn save_draft_snapshot<C: ConnectionTrait, G: IdGenerator + ?Sized>(
    db: &C,
    definition: &ProcessDefinition,
    remark: Option<String>,
    operator_id: i64,
    now_ms: i64,
    ids: &G,
) -> Result<SavedDefinition, CtrlError> {
    save_snapshot(
        db,
        definition,
        remark,
        operator_id,
        None,
        now_ms,
        ids,
        false,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn save_draft_snapshot_as<C: ConnectionTrait, G: IdGenerator + ?Sized>(
    db: &C,
    definition: &ProcessDefinition,
    remark: Option<String>,
    operator_id: i64,
    actor_subject: Option<&str>,
    now_ms: i64,
    ids: &G,
) -> Result<SavedDefinition, CtrlError> {
    save_snapshot(
        db,
        definition,
        remark,
        operator_id,
        actor_subject,
        now_ms,
        ids,
        false,
    )
    .await
}

/// 在调用方事务中追加已发布快照；只有完整通过业务校验的定义才能发布。
pub async fn publish_snapshot<C: ConnectionTrait, G: IdGenerator + ?Sized>(
    db: &C,
    definition: &ProcessDefinition,
    remark: Option<String>,
    operator_id: i64,
    now_ms: i64,
    ids: &G,
) -> Result<SavedDefinition, CtrlError> {
    save_snapshot(db, definition, remark, operator_id, None, now_ms, ids, true).await
}

#[allow(clippy::too_many_arguments)]
pub async fn publish_snapshot_as<C: ConnectionTrait, G: IdGenerator + ?Sized>(
    db: &C,
    definition: &ProcessDefinition,
    remark: Option<String>,
    operator_id: i64,
    actor_subject: Option<&str>,
    now_ms: i64,
    ids: &G,
) -> Result<SavedDefinition, CtrlError> {
    save_snapshot(
        db,
        definition,
        remark,
        operator_id,
        actor_subject,
        now_ms,
        ids,
        true,
    )
    .await
}

async fn save_snapshot<C: ConnectionTrait, G: IdGenerator + ?Sized>(
    db: &C,
    definition: &ProcessDefinition,
    remark: Option<String>,
    operator_id: i64,
    actor_subject: Option<&str>,
    now_ms: i64,
    ids: &G,
    published: bool,
) -> Result<SavedDefinition, CtrlError> {
    let report = smw_core::validate(definition);
    if published && !report.valid {
        return Err(http_error(WorkflowError::InvalidDefinition(
            report
                .errors
                .iter()
                .map(|issue| format!("{}: {}", issue.path, issue.message))
                .collect::<Vec<_>>()
                .join("; "),
        )));
    }

    let observed_targets = find_observed_subprocess_targets(db, definition).await?;
    // 与删除共享目录锁，确保引用扫描覆盖本次当前发布/草稿指针变更。
    store::lock_definition_catalog(db)
        .await
        .map_err(http_error)?;
    ensure_observed_targets_exist(db, &observed_targets).await?;

    let existing = smw_definition::Entity::find()
        .filter(smw_definition::Column::AppCode.eq(&definition.app_code))
        .filter(smw_definition::Column::ProcessKey.eq(&definition.process_key))
        .one(db)
        .await
        .map_err(http_db)?;

    let has_existing = existing.is_some();
    let (definition_id, version_no, previous_published_version_id) =
        if let Some(existing) = existing {
            // 锁定义聚合根，使同一流程的草稿/发布版本号和当前指针串行推进。
            let locked = store::lock_definition(db, existing.id)
                .await
                .map_err(http_error)?;
            let latest = smw_definition_version::Entity::find()
                .filter(smw_definition_version::Column::DefinitionId.eq(locked.id))
                .order_by_desc(smw_definition_version::Column::VersionNo)
                .one(db)
                .await
                .map_err(http_db)?;
            (
                locked.id,
                latest.map_or(1, |version| version.version_no + 1),
                locked.current_published_version_id,
            )
        } else {
            (ids.next_id().map_err(http_error)? as i64, 1, None)
        };
    let version_id = ids.next_id().map_err(http_error)? as i64;
    let version_input = NewDefinitionVersion {
        app_code: &definition.app_code,
        process_key: &definition.process_key,
        name: &definition.name,
        definition,
        version_no,
        published,
        operator_id,
        now_ms,
        id: version_id,
        definition_id,
    };
    let version = if has_existing {
        store::insert_version_only(db, version_input)
            .await
            .map_err(http_error)?
    } else {
        store::insert_definition_with_version(db, version_input)
            .await
            .map_err(http_error)?
            .1
    };

    let report_json = serde_json::to_value(&report)
        .map_err(|error| http_error(WorkflowError::Serialization(error.to_string())))?;
    smw_definition_version::Entity::update_many()
        .col_expr(
            smw_definition_version::Column::ValidationJson,
            Expr::value(Some(report_json)),
        )
        .col_expr(
            smw_definition_version::Column::ChangeSummary,
            Expr::value(remark.clone()),
        )
        .filter(smw_definition_version::Column::Id.eq(version.id))
        .exec(db)
        .await
        .map_err(http_db)?;

    if published {
        // 发布成功后清空草稿指针；历史草稿和已发布快照均保留且不可原地修改。
        smw_definition::Entity::update_many()
            .col_expr(
                smw_definition::Column::CurrentDraftVersionId,
                Expr::value(None::<i64>),
            )
            .filter(smw_definition::Column::Id.eq(definition_id))
            .exec(db)
            .await
            .map_err(http_db)?;
    }

    let audit_id = ids.next_id().map_err(http_error)? as i64;
    smw_audit_log::ActiveModel {
        id: sea_orm::ActiveValue::Set(audit_id),
        app_code: sea_orm::ActiveValue::Set(definition.app_code.clone()),
        definition_id: sea_orm::ActiveValue::Set(Some(definition_id)),
        definition_version_id: sea_orm::ActiveValue::Set(Some(version.id)),
        actor_id: sea_orm::ActiveValue::Set(operator_id),
        actor_subject: sea_orm::ActiveValue::Set(actor_subject.map(str::to_owned)),
        audit_category: sea_orm::ActiveValue::Set(1),
        audit_action: sea_orm::ActiveValue::Set(
            if published {
                "PUBLISH_DEFINITION"
            } else {
                "DRAFT_DEFINITION"
            }
            .into(),
        ),
        source: sea_orm::ActiveValue::Set("definition_admin".into()),
        reason: sea_orm::ActiveValue::Set(remark),
        detail_json: sea_orm::ActiveValue::Set(Some(json!({
            "version_no": version.version_no,
            "version_status": version.version_status,
            "normalized_hash": version.normalized_hash,
            "validation_valid": report.valid,
            "previous_published_version_id": previous_published_version_id.map(|id| id.to_string()),
        }))),
        occurred_ms: sea_orm::ActiveValue::Set(now_ms),
        creater_id: sea_orm::ActiveValue::Set(operator_id),
        create_ms: sea_orm::ActiveValue::Set(now_ms),
        updater_id: sea_orm::ActiveValue::Set(operator_id),
        update_ms: sea_orm::ActiveValue::Set(now_ms),
        ..Default::default()
    }
    .insert(db)
    .await
    .map_err(http_db)?;

    Ok(SavedDefinition {
        definition_id,
        version,
    })
}

/// 记录等锁前已经存在的子流程目标。只复查这些目标，避免把“允许先编排、
/// 后部署外部依赖”的既有行为变成发布时的全量依赖存在性校验。
async fn find_observed_subprocess_targets<C: ConnectionTrait>(
    db: &C,
    definition: &ProcessDefinition,
) -> Result<std::collections::BTreeSet<(String, String)>, CtrlError> {
    let candidates = definition
        .subprocesses
        .iter()
        .map(|subprocess| (subprocess.app_code.clone(), subprocess.process_key.clone()))
        .collect();
    find_existing_targets(db, &candidates).await
}

async fn ensure_observed_targets_exist<C: ConnectionTrait>(
    db: &C,
    targets: &std::collections::BTreeSet<(String, String)>,
) -> Result<(), CtrlError> {
    let existing = find_existing_targets(db, targets).await?;
    if let Some((app_code, process_key)) = targets.iter().find(|target| !existing.contains(*target))
    {
        return Err(http_error(WorkflowError::DefinitionNotFound(format!(
            "子流程定义 {app_code}/{process_key} 在等待定义锁期间已被删除，请重新保存或发布"
        ))));
    }
    Ok(())
}

async fn find_existing_targets<C: ConnectionTrait>(
    db: &C,
    targets: &std::collections::BTreeSet<(String, String)>,
) -> Result<std::collections::BTreeSet<(String, String)>, CtrlError> {
    use sea_orm::{Condition, QueryFilter};

    if targets.is_empty() {
        return Ok(std::collections::BTreeSet::new());
    }
    let mut condition = Condition::any();
    for (app_code, process_key) in targets {
        condition = condition.add(
            Condition::all()
                .add(smw_definition::Column::AppCode.eq(app_code.clone()))
                .add(smw_definition::Column::ProcessKey.eq(process_key.clone())),
        );
    }
    let definitions = smw_definition::Entity::find()
        .filter(condition)
        .all(db)
        .await
        .map_err(http_db)?;
    Ok(definitions
        .into_iter()
        .map(|row| (row.app_code, row.process_key))
        .collect())
}

fn http_db(error: sea_orm::DbErr) -> CtrlError {
    http_error(WorkflowError::Database(error.to_string()))
}
