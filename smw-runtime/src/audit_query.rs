//! 只追加审计日志查询。没有更新或删除接口；保留期清理由独立批处理任务执行。

use sea_orm::{ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, QuerySelect};
use serde_json::{Value, json};
use smw_api::mo::smw_audit_log;

use crate::error::WorkflowError;
use crate::query::MAX_PAGE_SIZE;

#[derive(Debug, Default)]
pub struct AuditFilter<'a> {
    pub instance_id: Option<i64>,
    pub task_id: Option<i64>,
    pub job_id: Option<i64>,
    pub category: Option<i16>,
    pub action: Option<&'a str>,
    /// 与 `before_ms` 联合使用，避免同一毫秒超过一页时漏记录。
    pub before_id: Option<i64>,
}

pub async fn audit_page<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    filter: AuditFilter<'_>,
    before_ms: Option<i64>,
    limit: u64,
) -> Result<Value, WorkflowError> {
    audit_page_filtered(db, app_code, filter, None, before_ms, limit).await
}

/// 表头列筛选版审计分页。
///
/// 审计表只追加、量大，翻页仍走 `before_ms + before_id` 游标（不做 offset），
/// `extra` 只是把列筛选并进同一个游标查询。
pub async fn audit_page_filtered<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    filter: AuditFilter<'_>,
    extra: Option<&sea_orm::Condition>,
    before_ms: Option<i64>,
    limit: u64,
) -> Result<Value, WorkflowError> {
    let limit = limit.clamp(1, MAX_PAGE_SIZE);
    let mut query =
        smw_audit_log::Entity::find().filter(smw_audit_log::Column::AppCode.eq(app_code));
    if let Some(extra) = extra {
        query = query.filter(extra.clone());
    }
    if let Some(instance_id) = filter.instance_id {
        query = query.filter(smw_audit_log::Column::InstanceId.eq(instance_id));
    }
    if let Some(task_id) = filter.task_id {
        query = query.filter(smw_audit_log::Column::TaskId.eq(task_id));
    }
    if let Some(job_id) = filter.job_id {
        query = query.filter(smw_audit_log::Column::JobId.eq(job_id));
    }
    if let Some(category) = filter.category {
        query = query.filter(smw_audit_log::Column::AuditCategory.eq(category));
    }
    if let Some(action) = filter.action.filter(|value| !value.is_empty()) {
        query = query.filter(smw_audit_log::Column::AuditAction.eq(action));
    }
    if let Some(before_ms) = before_ms {
        if let Some(before_id) = filter.before_id {
            query = query.filter(
                sea_orm::Condition::any()
                    .add(smw_audit_log::Column::OccurredMs.lt(before_ms))
                    .add(
                        sea_orm::Condition::all()
                            .add(smw_audit_log::Column::OccurredMs.eq(before_ms))
                            .add(smw_audit_log::Column::Id.lt(before_id)),
                    ),
            );
        } else {
            query = query.filter(smw_audit_log::Column::OccurredMs.lt(before_ms));
        }
    }
    let rows = query
        .order_by_desc(smw_audit_log::Column::OccurredMs)
        .order_by_desc(smw_audit_log::Column::Id)
        .limit(limit + 1)
        .all(db)
        .await?;
    let has_more = rows.len() as u64 > limit;
    let rows = rows.into_iter().take(limit as usize);
    let mut policies: std::collections::BTreeMap<i64, Vec<String>> =
        std::collections::BTreeMap::new();
    for version_id in rows.clone().filter_map(|row| row.definition_version_id) {
        if policies.contains_key(&version_id) {
            continue;
        }
        if let Ok((_model, definition)) = crate::store::load_version_by_id(db, version_id).await {
            policies.insert(version_id, definition.variables.sensitive_paths);
        }
    }
    let items = rows
        .map(|row| {
            let empty = Vec::new();
            let paths = row
                .definition_version_id
                .and_then(|id| policies.get(&id))
                .unwrap_or(&empty);
            let redact = |mut value: Value| {
                crate::redaction::redact_json(&mut value, paths);
                value
            };
            json!({
            "id": row.id.to_string(),
            "instance_id": row.instance_id.map(|id| id.to_string()),
            "task_id": row.task_id.map(|id| id.to_string()),
            "job_id": row.job_id.map(|id| id.to_string()),
            "command_record_id": row.command_record_id.map(|id| id.to_string()),
            "category": row.audit_category,
            "action": row.audit_action,
            "actor_id": row.actor_id.to_string(),
            "actor_subject": row.actor_subject,
            "source": row.source,
            "reason": row.reason.as_deref().map(crate::redaction::redact_text),
            "before": row.before_json.map(&redact),
            "after": row.after_json.map(&redact),
            "detail": row.detail_json.map(&redact),
            "trace_id": row.trace_id,
            "occurred_ms": row.occurred_ms,
            })
        })
        .collect::<Vec<_>>();
    let next_before_ms = items
        .last()
        .and_then(|row| row.get("occurred_ms"))
        .and_then(Value::as_i64);
    let next_before_id = items
        .last()
        .and_then(|row| row.get("id"))
        .and_then(Value::as_str);
    Ok(json!({
        "items": items, "has_more": has_more,
        "next_before_ms": next_before_ms, "next_before_id": next_before_id,
    }))
}
