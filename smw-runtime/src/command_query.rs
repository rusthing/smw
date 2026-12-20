//! 命令台账只读查询：分页、详情及实例/转移/作业关联 ID。

use std::collections::{BTreeMap, BTreeSet};

use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, PaginatorTrait, QueryFilter, QueryOrder, QuerySelect,
};
use serde_json::{Value, json};
use smw_api::mo::{smw_command, smw_instance, smw_job, smw_transition};

use crate::error::WorkflowError;
use crate::query::MAX_PAGE_SIZE;
use crate::store;

#[derive(Debug, Default, Clone)]
pub struct CommandFilter<'a> {
    pub instance_id: Option<i64>,
    pub command_id: Option<&'a str>,
    pub record_id: Option<i64>,
    pub operator_id: Option<i64>,
    pub command_status: Option<i16>,
    pub command_type: Option<i16>,
    pub source: Option<&'a str>,
    pub create_ms_from: Option<i64>,
    pub create_ms_to: Option<i64>,
    pub started_ms_from: Option<i64>,
    pub started_ms_to: Option<i64>,
}

pub async fn command_page<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    filter: CommandFilter<'_>,
    limit: u64,
    offset: u64,
) -> Result<Value, WorkflowError> {
    command_page_filtered(db, app_code, filter, None, limit, offset).await
}

/// 表头列筛选版命令分页。
pub async fn command_page_filtered<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    filter: CommandFilter<'_>,
    extra: Option<&sea_orm::Condition>,
    limit: u64,
    offset: u64,
) -> Result<Value, WorkflowError> {
    let limit = limit.clamp(1, MAX_PAGE_SIZE);
    let mut query = smw_command::Entity::find().filter(smw_command::Column::AppCode.eq(app_code));
    if let Some(extra) = extra {
        query = query.filter(extra.clone());
    }
    if let Some(instance_id) = filter.instance_id {
        query = query.filter(smw_command::Column::InstanceId.eq(instance_id));
    }
    if let Some(command_id) = filter.command_id.filter(|value| !value.trim().is_empty()) {
        query = query.filter(smw_command::Column::CommandId.eq(command_id.trim()));
    }
    if let Some(record_id) = filter.record_id {
        query = query.filter(smw_command::Column::Id.eq(record_id));
    }
    if let Some(operator_id) = filter.operator_id {
        query = query.filter(smw_command::Column::OperatorId.eq(operator_id));
    }
    if let Some(status) = filter.command_status {
        query = query.filter(smw_command::Column::CommandStatus.eq(status));
    }
    if let Some(command_type) = filter.command_type {
        query = query.filter(smw_command::Column::CommandType.eq(command_type));
    }
    if let Some(source) = filter.source.filter(|value| !value.trim().is_empty()) {
        query = query.filter(smw_command::Column::Source.eq(source.trim()));
    }
    if let Some(from) = filter.create_ms_from {
        query = query.filter(smw_command::Column::CreateMs.gte(from));
    }
    if let Some(to) = filter.create_ms_to {
        query = query.filter(smw_command::Column::CreateMs.lte(to));
    }
    if let Some(from) = filter.started_ms_from {
        query = query.filter(smw_command::Column::StartedMs.gte(from));
    }
    if let Some(to) = filter.started_ms_to {
        query = query.filter(smw_command::Column::StartedMs.lte(to));
    }
    let total = query.clone().count(db).await?;
    let rows = query
        .order_by_desc(smw_command::Column::CreateMs)
        .order_by_desc(smw_command::Column::Id)
        .limit(limit)
        .offset(offset)
        .all(db)
        .await?;
    let items = serialize_commands(db, app_code, rows).await?;
    Ok(json!({ "items": items, "total": total, "limit": limit, "offset": offset }))
}

pub async fn command_detail<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    record_id: i64,
) -> Result<Value, WorkflowError> {
    let command = smw_command::Entity::find_by_id(record_id)
        .one(db)
        .await?
        .ok_or_else(|| WorkflowError::Other(anyhow::anyhow!("命令记录不存在: {record_id}")))?;
    if command.app_code != app_code {
        return Err(WorkflowError::AppDomainForbidden(app_code.into()));
    }
    let mut items = serialize_commands(db, app_code, vec![command]).await?;
    Ok(items.pop().unwrap_or(Value::Null))
}

async fn serialize_commands<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    rows: Vec<smw_command::Model>,
) -> Result<Vec<Value>, WorkflowError> {
    let instance_ids: Vec<i64> = rows
        .iter()
        .filter_map(|row| row.instance_id)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let instances = if instance_ids.is_empty() {
        Vec::new()
    } else {
        smw_instance::Entity::find()
            .filter(smw_instance::Column::AppCode.eq(app_code))
            .filter(smw_instance::Column::Id.is_in(instance_ids))
            .all(db)
            .await?
    };
    let instance_by_id: BTreeMap<i64, &smw_instance::Model> =
        instances.iter().map(|row| (row.id, row)).collect();
    let mut policies: BTreeMap<i64, Vec<String>> = BTreeMap::new();
    for version_id in instances
        .iter()
        .map(|row| row.definition_version_id)
        .collect::<BTreeSet<_>>()
    {
        if let Ok((_model, definition)) = store::load_version_by_id(db, version_id).await {
            policies.insert(version_id, definition.variables.sensitive_paths);
        }
    }

    let record_ids = rows.iter().map(|row| row.id).collect::<Vec<_>>();
    let transitions = if record_ids.is_empty() {
        Vec::new()
    } else {
        smw_transition::Entity::find()
            .filter(smw_transition::Column::AppCode.eq(app_code))
            .filter(smw_transition::Column::CommandRecordId.is_in(record_ids.clone()))
            .order_by_asc(smw_transition::Column::Id)
            .all(db)
            .await?
    };
    let jobs = if record_ids.is_empty() {
        Vec::new()
    } else {
        smw_job::Entity::find()
            .filter(smw_job::Column::AppCode.eq(app_code))
            .filter(smw_job::Column::CommandRecordId.is_in(record_ids))
            .order_by_asc(smw_job::Column::Id)
            .all(db)
            .await?
    };
    let mut transition_ids: BTreeMap<i64, Vec<String>> = BTreeMap::new();
    for row in transitions {
        if let Some(command_record_id) = row.command_record_id {
            transition_ids
                .entry(command_record_id)
                .or_default()
                .push(row.id.to_string());
        }
    }
    let mut job_ids: BTreeMap<i64, Vec<String>> = BTreeMap::new();
    for row in jobs {
        if let Some(command_record_id) = row.command_record_id {
            job_ids
                .entry(command_record_id)
                .or_default()
                .push(row.id.to_string());
        }
    }

    Ok(rows
        .into_iter()
        .map(|row| {
            let instance = row
                .instance_id
                .and_then(|id| instance_by_id.get(&id).copied());
            let paths = instance
                .and_then(|instance| policies.get(&instance.definition_version_id))
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let mut request = row.request_json.clone();
            crate::redaction::redact_command_json(&mut request, paths);
            let mut result = row.result_json.clone().unwrap_or(Value::Null);
            crate::redaction::redact_json(&mut result, paths);
            let error_message = row
                .error_message
                .as_deref()
                .map(crate::redaction::redact_text);
            let instance_id = row.instance_id.map(|id| id.to_string());
            let transitions = transition_ids.get(&row.id).cloned().unwrap_or_default();
            let jobs = job_ids.get(&row.id).cloned().unwrap_or_default();
            json!({
                "id": row.id.to_string(),
                "record_id": row.id.to_string(),
                "app_code": row.app_code,
                "command_id": row.command_id,
                "instance_id": instance_id,
                "command_type": row.command_type,
                "expected_revision": row.expected_revision,
                "request": request,
                "request_json": request,
                "actor": row.actor_json,
                "actor_json": row.actor_json,
                "operator_id": row.operator_id.to_string(),
                "status": row.command_status,
                "command_status": row.command_status,
                "result": result.clone(),
                "result_json": result,
                "error_code": row.error_code,
                "error_message": error_message.clone(),
                "error": if row.error_code.is_some() || error_message.is_some() {
                    json!({"code": row.error_code, "message": error_message})
                } else { Value::Null },
                "source": row.source,
                "attempt_count": row.attempt_count,
                "lease_owner": row.lease_owner,
                "started_ms": row.started_ms,
                "heartbeat_ms": row.heartbeat_ms,
                "finished_ms": row.finished_ms,
                "create_ms": row.create_ms,
                "update_ms": row.update_ms,
                "instance": instance.map(|instance| json!({
                    "id": instance.id.to_string(),
                    "status": instance.instance_status,
                    "definition_version_id": instance.definition_version_id.to_string(),
                    "version_no": instance.version_no,
                    "process_key": instance.process_key,
                    "business_key": instance.business_key,
                })),
                "transition_ids": transitions,
                "job_ids": jobs,
            })
        })
        .collect())
}
