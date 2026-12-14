//! 流程定义、实例和命令的数据库仓储。
//!
//! 所有函数都接受 `ConnectionTrait`：传入事务时不会自行提交，嵌入方可把
//! 业务表写入与流程命令放进同一个事务。PostgreSQL 行锁用于串行化同一实例。

use sea_orm::sea_query::{Expr, OnConflict};
use sea_orm::{
    ActiveModelTrait, ActiveValue::Set, ColumnTrait, ConnectionTrait, DatabaseBackend, EntityTrait,
    QueryFilter, Statement,
};
use serde_json::{Value, json};
use smw_api::mo::{
    smw_command, smw_definition, smw_definition_version, smw_instance, smw_job, smw_state_token,
    smw_transition,
};
use smw_core::definition_digest;
use smw_core::engine::{EngineEffect, Execution, MachineSnapshot};
use smw_core::model::ProcessDefinition;
use std::collections::HashMap;

use crate::error::WorkflowError;

#[derive(Debug, Clone)]
pub struct NewDefinitionVersion<'a> {
    pub app_code: &'a str,
    pub process_key: &'a str,
    pub name: &'a str,
    pub definition: &'a ProcessDefinition,
    pub version_no: i32,
    pub published: bool,
    pub operator_id: i64,
    pub now_ms: i64,
    pub id: i64,
    pub definition_id: i64,
}

pub async fn insert_definition_with_version<C: ConnectionTrait>(
    db: &C,
    input: NewDefinitionVersion<'_>,
) -> Result<(smw_definition::Model, smw_definition_version::Model), WorkflowError> {
    let definition_json = serde_json::to_value(input.definition)?;
    let hash = definition_digest(input.definition)?;
    let definition = smw_definition::ActiveModel {
        id: Set(input.definition_id),
        app_code: Set(input.app_code.into()),
        process_key: Set(input.process_key.into()),
        name: Set(input.name.into()),
        category: Set(input.definition.category.clone()),
        description: Set(input.definition.description.clone()),
        // definition 与 version 互相引用：先以空指针插入，版本落库后再回填。
        current_draft_version_id: Set(None),
        current_published_version_id: Set(None),
        enabled: Set(true),
        business_key_required: Set(input.definition.business_key.required),
        allow_multiple_active: Set(input.definition.business_key.allow_multiple_active),
        remark: Set(None),
        creater_id: Set(input.operator_id),
        create_ms: Set(input.now_ms),
        updater_id: Set(input.operator_id),
        update_ms: Set(input.now_ms),
    }
    .insert(db)
    .await?;

    let published = input.published;
    let version = insert_version(db, input, &definition_json, &hash).await?;
    smw_definition::Entity::update_many()
        .col_expr(
            if published {
                smw_definition::Column::CurrentPublishedVersionId
            } else {
                smw_definition::Column::CurrentDraftVersionId
            },
            Expr::value(version.id),
        )
        .filter(smw_definition::Column::Id.eq(definition.id))
        .exec(db)
        .await?;
    Ok((definition, version))
}

pub async fn insert_version_only<C: ConnectionTrait>(
    db: &C,
    input: NewDefinitionVersion<'_>,
) -> Result<smw_definition_version::Model, WorkflowError> {
    let definition_json = serde_json::to_value(input.definition)?;
    let hash = definition_digest(input.definition)?;
    let published = input.published;
    let definition_id = input.definition_id;
    let version = insert_version(db, input, &definition_json, &hash).await?;
    smw_definition::Entity::update_many()
        .col_expr(
            if published {
                smw_definition::Column::CurrentPublishedVersionId
            } else {
                smw_definition::Column::CurrentDraftVersionId
            },
            Expr::value(version.id),
        )
        .filter(smw_definition::Column::Id.eq(definition_id))
        .exec(db)
        .await?;
    Ok(version)
}

async fn insert_version<C: ConnectionTrait>(
    db: &C,
    input: NewDefinitionVersion<'_>,
    definition_json: &Value,
    hash: &str,
) -> Result<smw_definition_version::Model, WorkflowError> {
    smw_definition_version::ActiveModel {
        id: Set(input.id),
        definition_id: Set(input.definition_id),
        version_no: Set(input.version_no),
        version_status: Set(if input.published { 1 } else { 0 }),
        schema_version: Set(input.definition.schema_version as i32),
        definition_json: Set(definition_json.clone()),
        normalized_hash: Set(hash.into()),
        validation_json: Set(None),
        validation_ms: Set(Some(input.now_ms)),
        published_ms: Set(input.published.then_some(input.now_ms)),
        change_summary: Set(None),
        creater_id: Set(input.operator_id),
        create_ms: Set(input.now_ms),
        updater_id: Set(input.operator_id),
        update_ms: Set(input.now_ms),
    }
    .insert(db)
    .await
    .map_err(WorkflowError::from)
}

pub async fn load_published_definition<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    process_key: &str,
    version_no: Option<i32>,
) -> Result<
    (
        smw_definition::Model,
        smw_definition_version::Model,
        ProcessDefinition,
    ),
    WorkflowError,
> {
    let definition = smw_definition::Entity::find()
        .filter(smw_definition::Column::AppCode.eq(app_code))
        .filter(smw_definition::Column::ProcessKey.eq(process_key))
        .one(db)
        .await?
        .ok_or_else(|| WorkflowError::DefinitionNotFound(format!("{app_code}/{process_key}")))?;

    if !definition.enabled {
        return Err(WorkflowError::InvalidInstanceState(format!(
            "流程定义 {app_code}/{process_key} 已停用，不能启动新实例"
        )));
    }

    let version = match version_no {
        Some(no) => {
            smw_definition_version::Entity::find()
                .filter(smw_definition_version::Column::DefinitionId.eq(definition.id))
                .filter(smw_definition_version::Column::VersionNo.eq(no))
                .filter(smw_definition_version::Column::VersionStatus.eq(1))
                .one(db)
                .await?
        }
        None => {
            let version_id = definition.current_published_version_id.ok_or_else(|| {
                WorkflowError::DefinitionNotFound(format!("{app_code}/{process_key} 尚未发布"))
            })?;
            smw_definition_version::Entity::find_by_id(version_id)
                .one(db)
                .await?
        }
    }
    .ok_or_else(|| {
        WorkflowError::DefinitionNotFound(format!(
            "{app_code}/{process_key} version={version_no:?}"
        ))
    })?;

    let parsed: ProcessDefinition = serde_json::from_value(version.definition_json.clone())?;
    Ok((definition, version, parsed))
}

pub async fn load_version_by_id<C: ConnectionTrait>(
    db: &C,
    version_id: i64,
) -> Result<(smw_definition_version::Model, ProcessDefinition), WorkflowError> {
    let version = smw_definition_version::Entity::find_by_id(version_id)
        .one(db)
        .await?
        .ok_or_else(|| WorkflowError::DefinitionNotFound(format!("version_id={version_id}")))?;
    let parsed = serde_json::from_value(version.definition_json.clone())?;
    Ok((version, parsed))
}

/// PostgreSQL 行锁。必须在事务中调用；调用方负责提交/回滚。
pub async fn lock_instance<C: ConnectionTrait>(
    db: &C,
    instance_id: i64,
) -> Result<smw_instance::Model, WorkflowError> {
    let sql = "SELECT * FROM smw_instance WHERE id = $1 FOR UPDATE";
    let statement =
        Statement::from_sql_and_values(DatabaseBackend::Postgres, sql, [instance_id.into()]);
    smw_instance::Entity::find()
        .from_raw_sql(statement)
        .one(db)
        .await?
        .ok_or_else(|| WorkflowError::InstanceNotFound(instance_id.to_string()))
}

pub async fn lock_definition<C: ConnectionTrait>(
    db: &C,
    definition_id: i64,
) -> Result<smw_definition::Model, WorkflowError> {
    let statement = Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        "SELECT * FROM smw_definition WHERE id = $1 FOR UPDATE",
        [definition_id.into()],
    );
    smw_definition::Entity::find()
        .from_raw_sql(statement)
        .one(db)
        .await?
        .ok_or_else(|| WorkflowError::DefinitionNotFound(format!("definition_id={definition_id}")))
}

// `smwdef01` 的 ASCII 大整数；发布/草稿/删除与首次实例创建共用同一把锁。
const DEFINITION_CATALOG_LOCK_KEY: i64 = i64::from_be_bytes(*b"smwdef01");

/// 定义管理写事务的目录级排他锁。必须与发布、草稿、删除事务一起使用，
/// 使“扫描其他定义当前版本中的子流程引用”和当前指针更新不会交叉。
pub async fn lock_definition_catalog<C: ConnectionTrait>(db: &C) -> Result<(), WorkflowError> {
    db.execute_raw(Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        "SELECT pg_advisory_xact_lock($1)",
        [DEFINITION_CATALOG_LOCK_KEY.into()],
    ))
    .await?;
    Ok(())
}

/// 首次创建实例时持有共享锁直到事务结束，阻止删除在实例/link 落库检查期间
/// 提交。普通启动之间仍可并发；同一事务内递归启动可重入获取该共享锁。
pub async fn lock_definition_catalog_shared<C: ConnectionTrait>(
    db: &C,
) -> Result<(), WorkflowError> {
    db.execute_raw(Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        "SELECT pg_advisory_xact_lock_shared($1)",
        [DEFINITION_CATALOG_LOCK_KEY.into()],
    ))
    .await?;
    Ok(())
}

/// 结果事件在 StepLimit 后需要新的命令代数：旧失败命令按幂等契约必须继续
/// 返回首次错误，不能在 Unstick/人工重试后复用同一 command_id。仅当当前
/// 候选已持久化为 StepLimit 时追加 recovery 后缀；成功、处理中或其他错误
/// 仍返回原 ID，以维持首次结果重放语义。
pub async fn step_limit_recovery_command_id<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    base_command_id: &str,
) -> Result<String, WorkflowError> {
    let mut candidate = base_command_id.to_string();
    for generation in 0..100_u32 {
        let Some(command) = find_command(db, app_code, &candidate).await? else {
            return Ok(candidate);
        };
        let step_limit = command.command_status == 2
            && command.error_code.as_deref() == Some("SMW_STEP_LIMIT_EXCEEDED");
        if !step_limit {
            return Ok(candidate);
        }
        candidate = format!("{base_command_id}:recovery:{}", generation + 1);
    }
    Err(WorkflowError::InvalidInstanceState(format!(
        "结果命令 {base_command_id} 的 StepLimit 恢复代数超过 100 次，需人工检查"
    )))
}

pub async fn find_command<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    command_id: &str,
) -> Result<Option<smw_command::Model>, WorkflowError> {
    smw_command::Entity::find()
        .filter(smw_command::Column::AppCode.eq(app_code))
        .filter(smw_command::Column::CommandId.eq(command_id))
        .one(db)
        .await
        .map_err(WorkflowError::from)
}

pub struct NewCommand<'a> {
    pub id: i64,
    pub app_code: &'a str,
    pub command_id: &'a str,
    pub command_type: i16,
    pub expected_revision: Option<i64>,
    pub payload_hash: &'a str,
    pub request_json: Value,
    pub operator_id: i64,
    /// 已认证的完整可信主体集合；服务身份必须包含唯一的 `service:<code>`。
    pub actor_subjects: &'a [String],
    pub source: &'a str,
    pub now_ms: i64,
}

pub async fn insert_command<C: ConnectionTrait>(
    db: &C,
    input: NewCommand<'_>,
) -> Result<Option<smw_command::Model>, WorkflowError> {
    let mut request_json = input.request_json;
    crate::redaction::redact_command_json(&mut request_json, &[]);
    let model = smw_command::ActiveModel {
        id: Set(input.id),
        app_code: Set(input.app_code.into()),
        command_id: Set(input.command_id.into()),
        instance_id: Set(None),
        command_type: Set(input.command_type),
        expected_revision: Set(input.expected_revision),
        payload_hash: Set(input.payload_hash.into()),
        request_json: Set(request_json),
        actor_json: Set(json!({
            "operator_id": input.operator_id,
            "subjects": input.actor_subjects,
        })),
        command_status: Set(0),
        result_json: Set(None),
        error_code: Set(None),
        error_message: Set(None),
        source: Set(input.source.into()),
        operator_id: Set(input.operator_id),
        attempt_count: Set(0),
        lease_owner: Set(None),
        lease_until_ms: Set(None),
        started_ms: Set(Some(input.now_ms)),
        heartbeat_ms: Set(Some(input.now_ms)),
        finished_ms: Set(None),
        creater_id: Set(input.operator_id),
        create_ms: Set(input.now_ms),
        updater_id: Set(input.operator_id),
        update_ms: Set(input.now_ms),
    };
    let inserted = smw_command::Entity::insert(model)
        .on_conflict(
            OnConflict::columns([smw_command::Column::AppCode, smw_command::Column::CommandId])
                .do_nothing()
                .to_owned(),
        )
        .exec_without_returning(db)
        .await?;
    if inserted == 0 {
        return Ok(None);
    }
    find_command(db, input.app_code, input.command_id).await
}

/// 定义加载后补充自定义敏感路径；默认敏感键已在 insert_command 处理。
pub async fn redact_command_request<C: ConnectionTrait>(
    db: &C,
    command_id: i64,
    request_json: Value,
    sensitive_paths: &[String],
) -> Result<(), WorkflowError> {
    if sensitive_paths.is_empty() {
        return Ok(());
    }
    let mut request_json = request_json;
    crate::redaction::redact_command_json(&mut request_json, sensitive_paths);
    smw_command::Entity::update_many()
        .col_expr(smw_command::Column::RequestJson, Expr::value(request_json))
        .filter(smw_command::Column::Id.eq(command_id))
        .exec(db)
        .await?;
    Ok(())
}

pub async fn finish_command<C: ConnectionTrait>(
    db: &C,
    command: &smw_command::Model,
    instance_id: i64,
    mut result: Value,
    now_ms: i64,
) -> Result<(), WorkflowError> {
    crate::redaction::redact_json(&mut result, &[]);
    smw_command::Entity::update_many()
        .col_expr(smw_command::Column::InstanceId, Expr::value(instance_id))
        .col_expr(smw_command::Column::CommandStatus, Expr::value(1))
        .col_expr(smw_command::Column::ResultJson, Expr::value(result))
        .col_expr(
            smw_command::Column::LeaseOwner,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            smw_command::Column::LeaseUntilMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            smw_command::Column::HeartbeatMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(smw_command::Column::FinishedMs, Expr::value(now_ms))
        .col_expr(smw_command::Column::UpdateMs, Expr::value(now_ms))
        .filter(smw_command::Column::Id.eq(command.id))
        .exec(db)
        .await?;
    Ok(())
}

pub async fn fail_command<C: ConnectionTrait>(
    db: &C,
    command_id: i64,
    instance_id: Option<i64>,
    error: &WorkflowError,
    now_ms: i64,
) -> Result<(), WorkflowError> {
    smw_command::Entity::update_many()
        .col_expr(
            smw_command::Column::InstanceId,
            if let Some(instance_id) = instance_id {
                Expr::value(instance_id)
            } else {
                Expr::col(smw_command::Column::InstanceId).into()
            },
        )
        .col_expr(smw_command::Column::CommandStatus, Expr::value(2))
        .col_expr(smw_command::Column::ErrorCode, Expr::value(error.code()))
        .col_expr(
            smw_command::Column::ErrorMessage,
            Expr::value(crate::redaction::redact_text(&error.to_string())),
        )
        .col_expr(
            smw_command::Column::LeaseOwner,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            smw_command::Column::LeaseUntilMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            smw_command::Column::HeartbeatMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(smw_command::Column::FinishedMs, Expr::value(now_ms))
        .col_expr(smw_command::Column::UpdateMs, Expr::value(now_ms))
        .filter(smw_command::Column::Id.eq(command_id))
        .exec(db)
        .await?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn insert_instance<C: ConnectionTrait>(
    db: &C,
    id: i64,
    definition: &smw_definition::Model,
    version: &smw_definition_version::Model,
    parsed: &ProcessDefinition,
    business_key: Option<&str>,
    variables: Value,
    snapshot: &MachineSnapshot,
    context: Value,
    initial_revision: i64,
    depth: i32,
    operator_id: i64,
    now_ms: i64,
) -> Result<smw_instance::Model, WorkflowError> {
    // 所有启动入口（含子流程递归）都在此首次落库前取得共享目录锁。删除
    // 事务持有排他目录锁并重新统计实例，二者不能交叉提交；共享锁与普通
    // 启动兼容，因此这里只需复读根是否仍存在，不再串行化同一流程的启动。
    lock_definition_catalog_shared(db).await?;
    smw_definition::Entity::find_by_id(definition.id)
        .one(db)
        .await?
        .ok_or_else(|| {
            WorkflowError::DefinitionNotFound(format!(
                "{}/{}",
                definition.app_code, definition.process_key
            ))
        })?;
    let active_business_key = if !parsed.business_key.allow_multiple_active {
        business_key.map(str::to_string)
    } else {
        None
    };
    smw_instance::ActiveModel {
        id: Set(id),
        app_code: Set(definition.app_code.clone()),
        process_key: Set(definition.process_key.clone()),
        definition_id: Set(definition.id),
        definition_version_id: Set(version.id),
        version_no: Set(version.version_no),
        business_key: Set(business_key.map(str::to_string)),
        active_business_key: Set(active_business_key),
        instance_status: Set(1),
        variables_json: Set(variables),
        context_json: Set(context),
        current_state_json: Set(serde_json::to_value(snapshot)?),
        result_json: Set(None),
        revision: Set(initial_revision),
        depth: Set(depth),
        started_ms: Set(now_ms),
        ended_ms: Set(None),
        last_transition_ms: Set(Some(now_ms)),
        stuck_since_ms: Set(None),
        suspend_reason: Set(None),
        end_reason: Set(None),
        creater_id: Set(operator_id),
        create_ms: Set(now_ms),
        updater_id: Set(operator_id),
        update_ms: Set(now_ms),
    }
    .insert(db)
    .await
    .map_err(WorkflowError::from)
}

/// 自动转移超过单命令步数上限时保留当前已提交快照，并转入可诊断的卡住状态。
pub async fn mark_instance_stuck<C: ConnectionTrait>(
    db: &C,
    instance_id: i64,
    now_ms: i64,
) -> Result<smw_instance::Model, WorkflowError> {
    smw_instance::Entity::update_many()
        .col_expr(smw_instance::Column::InstanceStatus, Expr::value(7))
        .col_expr(
            smw_instance::Column::StuckSinceMs,
            Expr::value(Some(now_ms)),
        )
        .col_expr(smw_instance::Column::LastTransitionMs, Expr::value(now_ms))
        .col_expr(smw_instance::Column::Revision, Expr::cust("revision + 1"))
        .col_expr(smw_instance::Column::UpdateMs, Expr::value(now_ms))
        .filter(smw_instance::Column::Id.eq(instance_id))
        .exec(db)
        .await?;
    smw_instance::Entity::find_by_id(instance_id)
        .one(db)
        .await?
        .ok_or_else(|| WorkflowError::InstanceNotFound(instance_id.to_string()))
}

pub async fn update_instance_execution<C: ConnectionTrait>(
    db: &C,
    next_id: &mut impl FnMut() -> Result<i64, WorkflowError>,
    definition: &ProcessDefinition,
    instance: &smw_instance::Model,
    execution: &Execution,
    operator_id: i64,
    now_ms: i64,
) -> Result<i64, WorkflowError> {
    let steps = execution.steps.len() as i64;
    let next_revision = instance.revision.saturating_add(steps.max(1));
    let status = if execution.finished {
        3
    } else {
        instance.instance_status
    };
    let result_json = execution.finished.then(|| json!({"finished": true}));
    let result = smw_instance::Entity::update_many()
        .col_expr(
            smw_instance::Column::VariablesJson,
            Expr::value(execution.variables.clone()),
        )
        .col_expr(
            smw_instance::Column::CurrentStateJson,
            Expr::value(serde_json::to_value(&execution.snapshot)?),
        )
        .col_expr(smw_instance::Column::Revision, Expr::value(next_revision))
        .col_expr(smw_instance::Column::LastTransitionMs, Expr::value(now_ms))
        .col_expr(
            smw_instance::Column::StuckSinceMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(smw_instance::Column::InstanceStatus, Expr::value(status))
        .col_expr(
            smw_instance::Column::ActiveBusinessKey,
            if execution.finished {
                Expr::value(Option::<String>::None)
            } else {
                Expr::col(smw_instance::Column::ActiveBusinessKey).into()
            },
        )
        .col_expr(smw_instance::Column::ResultJson, Expr::value(result_json))
        .col_expr(
            smw_instance::Column::EndedMs,
            if execution.finished {
                Expr::value(now_ms)
            } else {
                Expr::value(Option::<i64>::None)
            },
        )
        .col_expr(smw_instance::Column::UpdateMs, Expr::value(now_ms))
        .col_expr(smw_instance::Column::UpdaterId, Expr::value(operator_id))
        .filter(smw_instance::Column::Id.eq(instance.id))
        .filter(smw_instance::Column::Revision.eq(instance.revision))
        .exec(db)
        .await?;
    if result.rows_affected != 1 {
        return Err(WorkflowError::RevisionConflict);
    }
    replace_state_tokens(
        db,
        next_id,
        instance.id,
        definition,
        &execution.snapshot,
        operator_id,
        now_ms,
    )
    .await?;
    Ok(next_revision)
}

/// 以内核快照为准重建当前令牌与历史快照。调用发生在实例行锁和同一事务内，
/// 因此“全删再插”不会暴露中间状态，也能清理跨层退出后的孤儿令牌。
pub async fn replace_state_tokens<C: ConnectionTrait>(
    db: &C,
    next_id: &mut impl FnMut() -> Result<i64, WorkflowError>,
    instance_id: i64,
    definition: &ProcessDefinition,
    snapshot: &MachineSnapshot,
    operator_id: i64,
    now_ms: i64,
) -> Result<(), WorkflowError> {
    smw_state_token::Entity::delete_many()
        .filter(smw_state_token::Column::InstanceId.eq(instance_id))
        .exec(db)
        .await?;

    let mut token_ids: HashMap<String, i64> = HashMap::new();
    let mut remaining: Vec<String> = snapshot.active.iter().cloned().collect();
    remaining.sort_by_key(|id| {
        definition
            .state(id)
            .map(|state| state.parent_id.is_some())
            .unwrap_or(false)
    });
    let mut sort_order = 0;
    while !remaining.is_empty() {
        let mut progressed = false;
        let mut next_round = Vec::new();
        for state_id in remaining {
            let state = definition.state(&state_id);
            let parent_token = state
                .and_then(|state| state.parent_id.as_ref())
                .and_then(|parent| token_ids.get(parent))
                .copied();
            let parent_ready = state
                .and_then(|state| state.parent_id.as_ref())
                .is_none_or(|_parent| parent_token.is_some());
            if !parent_ready {
                next_round.push(state_id);
                continue;
            }
            let id = next_id()?;
            token_ids.insert(state_id.clone(), id);
            smw_state_token::ActiveModel {
                id: Set(id),
                instance_id: Set(instance_id),
                parent_token_id: Set(parent_token),
                state_id: Set(state_id),
                region_id: Set(None),
                token_kind: Set(1),
                history_kind: Set(None),
                history_json: Set(None),
                entered_command_id: Set(None),
                entered_ms: Set(now_ms),
                sort_order: Set(sort_order),
                creater_id: Set(operator_id),
                create_ms: Set(now_ms),
                updater_id: Set(operator_id),
                update_ms: Set(now_ms),
            }
            .insert(db)
            .await?;
            sort_order += 1;
            progressed = true;
        }
        if !progressed && !next_round.is_empty() {
            // 已通过校验的定义不会出现父环；这里拒绝写入未知父引用。
            return Err(WorkflowError::InvalidDefinition(
                "活动状态树存在未知或循环父节点".into(),
            ));
        }
        remaining = next_round;
    }

    for (history_id, states) in &snapshot.history {
        let Some(history) = definition.state(history_id) else {
            continue;
        };
        let id = next_id()?;
        smw_state_token::ActiveModel {
            id: Set(id),
            instance_id: Set(instance_id),
            parent_token_id: Set(history
                .parent_id
                .as_ref()
                .and_then(|parent| token_ids.get(parent))
                .copied()),
            state_id: Set(history_id.clone()),
            region_id: Set(None),
            token_kind: Set(2),
            history_kind: Set(Some(
                if matches!(
                    history.history_kind,
                    Some(smw_core::model::HistoryKind::Deep)
                ) {
                    2
                } else {
                    1
                },
            )),
            history_json: Set(Some(serde_json::to_value(states)?)),
            entered_command_id: Set(None),
            entered_ms: Set(now_ms),
            sort_order: Set(0),
            creater_id: Set(operator_id),
            create_ms: Set(now_ms),
            updater_id: Set(operator_id),
            update_ms: Set(now_ms),
        }
        .insert(db)
        .await?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn insert_transition_history<C: ConnectionTrait>(
    db: &C,
    next_id: &mut impl FnMut() -> Result<i64, WorkflowError>,
    instance: &smw_instance::Model,
    command_record_id: i64,
    command_id: &str,
    before: &MachineSnapshot,
    execution: &Execution,
    operator_id: i64,
    source: &str,
    now_ms: i64,
    // 启动命令的数据库行已保存最终 revision，但历史必须从 0 逐连接到
    // execution.steps.len()；普通事件传 `instance.revision`。
    history_revision_base: i64,
    event_payload: Option<&Value>,
) -> Result<Vec<i64>, WorkflowError> {
    let mut history_ids = Vec::new();
    let mut previous = before.clone();
    let effects = serde_json::to_value(&execution.effects)?;
    let event_payload = event_payload.cloned();
    for (step_index, step) in execution.steps.iter().enumerate() {
        let mut after = previous.clone();
        for exited in &step.exited {
            after.active.remove(exited);
        }
        for entered in &step.entered {
            after.active.insert(entered.clone());
        }
        let id = next_id()?;
        history_ids.push(id);
        smw_transition::ActiveModel {
            id: Set(id),
            instance_id: Set(instance.id),
            definition_version_id: Set(instance.definition_version_id),
            command_record_id: Set(Some(command_record_id)),
            command_id: Set(command_id.into()),
            app_code: Set(instance.app_code.clone()),
            process_key: Set(instance.process_key.clone()),
            business_key: Set(instance.business_key.clone()),
            transition_id: Set(Some(step.record.transition_id.clone())),
            event_name: Set(step.record.event.clone()),
            // 同一命令的自动步骤共享触发载荷；启动步骤记录 input，其他内部
            // 自动步骤也保留同一来源，便于按时间解释完整命令。
            event_payload_json: Set(event_payload.clone()),
            guard_results_json: Set(Some(serde_json::to_value(&step.record.guard_traces)?)),
            before_state_json: Set(serde_json::to_value(&previous)?),
            after_state_json: Set(serde_json::to_value(&after)?),
            variable_diff_json: Set(Some(step.variable_diff.clone())),
            effects_json: Set(Some(effects.clone())),
            revision_before: Set(history_revision_base.saturating_add(step_index as i64)),
            revision_after: Set(history_revision_base.saturating_add(step_index as i64 + 1)),
            transition_status: Set(1),
            error_code: Set(None),
            operator_id: Set(operator_id),
            source: Set(source.into()),
            occurred_ms: Set(now_ms),
            creater_id: Set(operator_id),
            create_ms: Set(now_ms),
            updater_id: Set(0),
            update_ms: Set(now_ms),
        }
        .insert(db)
        .await?;
        previous = after;
    }
    Ok(history_ids)
}

pub async fn enqueue_action_jobs<C: ConnectionTrait>(
    db: &C,
    next_id: &mut impl FnMut() -> Result<i64, WorkflowError>,
    definition: &ProcessDefinition,
    instance: &smw_instance::Model,
    command_record_id: i64,
    command_id: &str,
    history_ids: &[i64],
    execution: &Execution,
    now_ms: i64,
    event_payload: Option<&Value>,
    command_payload: Option<&Value>,
) -> Result<(), WorkflowError> {
    let history_id = history_ids.last().copied();
    let mut occurrence_by_effect: HashMap<(String, String), u32> = HashMap::new();
    for effect in &execution.effects {
        let EngineEffect::Action { action_id, phase } = effect else {
            continue;
        };
        let Some(action) = definition
            .actions
            .iter()
            .find(|action| &action.id == action_id)
        else {
            return Err(WorkflowError::InvalidDefinition(format!(
                "动作 {action_id} 不存在"
            )));
        };
        // 同一命令里同一动作可能因多个自动步骤出现；稳定键包含 phase 和序号，
        // 但同一效果重复扫描时由调用方保证只入队一次。
        let phase_code = match phase {
            smw_core::engine::ActionPhase::Entry => "entry",
            smw_core::engine::ActionPhase::Exit => "exit",
            smw_core::engine::ActionPhase::Transition => "transition",
        };
        let occurrence_key = (action.id.clone(), phase_code.to_string());
        let occurrence = {
            let next = occurrence_by_effect.entry(occurrence_key).or_insert(0);
            let current = *next;
            *next += 1;
            current
        };
        let idempotency_key = format!(
            "{}:{}:{}:{phase_code}:{occurrence}:0",
            instance.id, command_id, action.id
        );
        let mut endpoint_record_id = None;
        let mut request_url = action.path.clone();
        let mut timeout_ms = action.timeout_ms as i32;
        if action.kind == smw_core::model::ActionKind::Http
            && let Some(endpoint_code) = action.endpoint_id.as_deref()
        {
            let endpoint = smw_api::mo::smw_endpoint::Entity::find()
                .filter(smw_api::mo::smw_endpoint::Column::AppCode.eq(&instance.app_code))
                .filter(smw_api::mo::smw_endpoint::Column::EndpointCode.eq(endpoint_code))
                .filter(smw_api::mo::smw_endpoint::Column::Enabled.eq(true))
                .one(db)
                .await?
                .ok_or_else(|| WorkflowError::InvalidDefinition(format!(
                    "HTTP 动作 {} 引用的 endpoint {endpoint_code} 不存在、已停用或不属于当前应用",
                    action.id
                )))?;
            request_url = Some(join_endpoint_url(
                &endpoint.base_url,
                action.path.as_deref(),
            )?);
            timeout_ms = endpoint.timeout_ms.min(action.timeout_ms as i32).max(1);
            endpoint_record_id = Some(endpoint.id);
        }
        let (job_kind, method, url, handler_code, handler_version) = match action.kind {
            smw_core::model::ActionKind::Http => {
                (1, action.method.clone(), request_url, None, None)
            }
            smw_core::model::ActionKind::Event => {
                (2, None, action.event_subject.clone(), None, None)
            }
            smw_core::model::ActionKind::Rust => (
                3,
                None,
                None,
                action.handler_code.clone(),
                action.handler_version.clone(),
            ),
        };
        let mut template_context =
            crate::action_template::request_context(instance, event_payload, command_payload);
        // 事件路径下 instance 仍是更新前快照；模板必须读取本次命令提交后的变量。
        template_context["variables"] = execution.variables.clone();
        let rendered_payload = crate::action_template::render_payload(
            action.payload_template.as_ref(),
            &template_context,
        )?;
        smw_job::ActiveModel {
            id: Set(next_id()?),
            app_code: Set(instance.app_code.clone()),
            instance_id: Set(instance.id),
            definition_version_id: Set(instance.definition_version_id),
            command_record_id: Set(Some(command_record_id)),
            transition_record_id: Set(history_id),
            endpoint_record_id: Set(endpoint_record_id),
            compensation_for_job_id: Set(None),
            job_kind: Set(job_kind),
            job_status: Set(1),
            action_id: Set(Some(action.id.clone())),
            action_epoch: Set(0),
            idempotency_key: Set(idempotency_key),
            handler_code: Set(handler_code),
            handler_version: Set(handler_version),
            method: Set(method),
            request_url: Set(url),
            request_headers_json: Set(Some(json!({}))),
            request_json: Set(Some(rendered_payload)),
            response_json: Set(None),
            response_status: Set(None),
            error_class: Set(None),
            error_detail: Set(None),
            attempt_count: Set(0),
            max_attempts: Set(action.retry.max_attempts as i32),
            backoff_ms: Set(action.retry.initial_backoff_ms as i64),
            next_attempt_ms: Set(Some(now_ms)),
            lease_owner: Set(None),
            lease_until_ms: Set(None),
            timeout_ms: Set(timeout_ms),
            wait_for_result: Set(action.wait_for_result),
            failure_policy: Set(match action.failure_policy {
                smw_core::model::FailurePolicy::Retry => 1,
                smw_core::model::FailurePolicy::Ignore => 5,
                smw_core::model::FailurePolicy::FailState => 2,
                smw_core::model::FailurePolicy::Suspend => 3,
                smw_core::model::FailurePolicy::Compensate => 4,
            }),
            result_event: Set(action.result_event.clone()),
            trace_id: Set(None),
            started_ms: Set(None),
            heartbeat_ms: Set(None),
            finished_ms: Set(None),
            creater_id: Set(0),
            create_ms: Set(now_ms),
            updater_id: Set(0),
            update_ms: Set(now_ms),
        }
        .insert(db)
        .await?;
    }
    Ok(())
}

fn join_endpoint_url(base: &str, path: Option<&str>) -> Result<String, WorkflowError> {
    let base = base.trim_end_matches('/');
    let Some(path) = path.filter(|path| !path.is_empty()) else {
        return Ok(base.to_string());
    };
    if path.starts_with("http://") || path.starts_with("https://") {
        return Err(WorkflowError::InvalidDefinition(
            "引用 endpoint 时 path 必须是相对路径，不能覆盖受控 base URL".into(),
        ));
    }
    Ok(format!("{base}/{}", path.trim_start_matches('/')))
}

pub fn accepted_event_names(
    definition: &ProcessDefinition,
    snapshot: &MachineSnapshot,
) -> Vec<String> {
    let mut events = Vec::new();
    for transition in &definition.transitions {
        if snapshot.active.contains(&transition.source)
            && let Some(event) = transition.trigger.event_name()
            && !events.contains(&event.to_string())
        {
            events.push(event.to_string());
        }
    }
    events.sort();
    events
}

pub async fn ping<C: ConnectionTrait>(db: &C) -> Result<u64, WorkflowError> {
    let statement = Statement::from_string(DatabaseBackend::Postgres, "SELECT 1".to_string());
    let rows = db.query_all_raw(statement).await?;
    Ok(rows.len() as u64)
}
