//! 人工任务待办与审批记录查询。
//!
//! 候选主体只接受调用方已经从可信 `ActorSubjectProvider` 获得的集合。查询使用
//! `smw_task_subject` 的当前主体部分索引，再按任务主键取任务，不扫描定义 JSON。

use std::collections::BTreeMap;

use sea_orm::ExprTrait;
use sea_orm::sea_query::{Expr, Query};
use sea_orm::{ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, QuerySelect};
use serde_json::{Value, json};
use smw_api::mo::{smw_audit_log, smw_instance, smw_task, smw_task_subject};

use crate::actor::ActorContext;
use crate::error::WorkflowError;
use crate::query::MAX_PAGE_SIZE;
use crate::task_ops::subject_kind_name;
use crate::task_runtime::{TASK_CLAIMED, TASK_PENDING};

#[derive(Debug, Clone, sea_orm::FromQueryResult)]
struct TodoKey {
    id: i64,
    due_ms: Option<i64>,
    create_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TodoFilter {
    /// 未签收且我是候选，或已直接指派给我。
    Candidate,
    /// 已签收且 assignee_id 是当前用户。
    Claimed,
    /// 候选和已签收合并。
    All,
}

pub async fn todo_page<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    actor: &ActorContext,
    filter: TodoFilter,
    process_key: Option<&str>,
    business_key: Option<&str>,
    limit: u64,
    offset: u64,
) -> Result<Value, WorkflowError> {
    validate_todo_offset(offset)?;
    let limit = limit.clamp(1, MAX_PAGE_SIZE);
    let fetch_limit = limit
        .checked_add(offset)
        .ok_or_else(|| crate::error::WorkflowError::InvalidRequest("分页窗口过大".into()))?;
    let statuses = todo_statuses(filter);
    let mut keys = Vec::new();

    // 候选与指派是两种不同的索引访问路径。各分支只取前 offset+limit 个窄键，
    // 合并去重并分页后才回查当前页任务，避免 OR+EXISTS 大范围扫描和宽行排序。
    if !matches!(filter, TodoFilter::Claimed) && has_trusted_subject(actor) {
        keys.extend(
            todo_candidate_query(app_code, actor, process_key, business_key)
                .order_by_asc(smw_task::Column::DueMs)
                .order_by_desc(smw_task::Column::CreateMs)
                .order_by_asc(smw_task::Column::Id)
                .limit(fetch_limit)
                .select_only()
                .column(smw_task::Column::Id)
                .column(smw_task::Column::DueMs)
                .column(smw_task::Column::CreateMs)
                .into_model::<TodoKey>()
                .all(db)
                .await?,
        );
    }
    keys.extend(
        todo_assigned_query(app_code, actor, &statuses, process_key, business_key)
            .order_by_asc(smw_task::Column::DueMs)
            .order_by_desc(smw_task::Column::CreateMs)
            .order_by_asc(smw_task::Column::Id)
            .limit(fetch_limit)
            .select_only()
            .column(smw_task::Column::Id)
            .column(smw_task::Column::DueMs)
            .column(smw_task::Column::CreateMs)
            .into_model::<TodoKey>()
            .all(db)
            .await?,
    );

    keys.sort_by(|left, right| {
        // PostgreSQL ASC 默认 NULLS LAST；合并顺序必须与原 SQL 一致。
        let due = match (left.due_ms, right.due_ms) {
            (Some(a), Some(b)) => a.cmp(&b),
            (None, None) => std::cmp::Ordering::Equal,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (Some(_), None) => std::cmp::Ordering::Less,
        };
        due.then_with(|| right.create_ms.cmp(&left.create_ms))
            .then_with(|| left.id.cmp(&right.id))
    });
    let mut seen = std::collections::BTreeSet::new();
    keys.retain(|key| seen.insert(key.id));
    let page_ids: Vec<i64> = keys
        .into_iter()
        .skip(usize::try_from(offset).unwrap_or(usize::MAX))
        .take(limit as usize)
        .map(|key| key.id)
        .collect();
    let mut tasks_by_id = BTreeMap::new();
    if !page_ids.is_empty() {
        let tasks = smw_task::Entity::find()
            .filter(smw_task::Column::AppCode.eq(app_code))
            .filter(smw_task::Column::Id.is_in(page_ids.clone()))
            .all(db)
            .await?;
        tasks_by_id.extend(tasks.into_iter().map(|task| (task.id, task)));
    }
    let rows: Vec<_> = page_ids
        .iter()
        .filter_map(|id| tasks_by_id.remove(id))
        .collect();
    let instance_ids: Vec<i64> = rows.iter().map(|task| task.instance_id).collect();
    let instances = if instance_ids.is_empty() {
        BTreeMap::new()
    } else {
        smw_instance::Entity::find()
            .filter(smw_instance::Column::Id.is_in(instance_ids))
            .all(db)
            .await?
            .into_iter()
            .map(|instance| (instance.id, instance))
            .collect::<BTreeMap<_, _>>()
    };
    let items = rows
        .into_iter()
        .map(|task| {
            let instance = instances.get(&task.instance_id);
            json!({
                "id": task.id.to_string(),
                "instance_id": task.instance_id.to_string(),
                "process_key": task.process_key,
                "business_key": task.business_key,
                "task_definition_id": task.task_definition_id,
                "state_id": task.state_id,
                "task_name": task.task_name,
                "task_mode": task.task_mode,
                "status": task.task_status,
                "round_no": task.round_no,
                "assignee_id": task.assignee_id.map(|id| id.to_string()),
                "claimed_ms": task.claimed_ms,
                "due_ms": task.due_ms,
                "reminder_ms": task.reminder_ms,
                "revision": task.revision,
                "instance_status": instance.map(|item| item.instance_status),
                "instance_revision": instance.map(|item| item.revision),
            })
        })
        .collect::<Vec<_>>();
    Ok(json!({ "items": items, "limit": limit, "offset": offset }))
}

const MAX_TODO_OFFSET: u64 = 100_000;

fn validate_todo_offset(offset: u64) -> Result<(), WorkflowError> {
    if offset > MAX_TODO_OFFSET {
        return Err(WorkflowError::InvalidRequest(format!(
            "待办 offset 不能超过 {MAX_TODO_OFFSET}，请缩小筛选范围或使用条件查询"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn todo_offset_is_bounded_before_database_access() {
        assert!(validate_todo_offset(100_000).is_ok());
        let error = validate_todo_offset(u64::MAX).unwrap_err();
        assert_eq!(error.code(), "SMW_INVALID_REQUEST");
    }
}

fn todo_statuses(filter: TodoFilter) -> Vec<i16> {
    match filter {
        TodoFilter::Candidate => vec![TASK_PENDING],
        TodoFilter::Claimed => vec![TASK_CLAIMED],
        TodoFilter::All => vec![TASK_PENDING, TASK_CLAIMED],
    }
}

fn apply_todo_optional_filters(
    mut query: sea_orm::Select<smw_task::Entity>,
    process_key: Option<&str>,
    business_key: Option<&str>,
) -> sea_orm::Select<smw_task::Entity> {
    if let Some(process_key) = process_key.filter(|value| !value.is_empty()) {
        query = query.filter(smw_task::Column::ProcessKey.eq(process_key));
    }
    if let Some(business_key) = business_key.filter(|value| !value.is_empty()) {
        query = query.filter(smw_task::Column::BusinessKey.eq(business_key));
    }
    query
}

fn has_trusted_subject(actor: &ActorContext) -> bool {
    actor.subjects.iter().any(|subject| {
        matches!(
            subject.split_once(':').map(|(kind, _)| kind),
            Some("user" | "role" | "org" | "delegation" | "provider")
        )
    })
}

fn todo_candidate_query(
    app_code: &str,
    actor: &ActorContext,
    process_key: Option<&str>,
    business_key: Option<&str>,
) -> sea_orm::Select<smw_task::Entity> {
    let query = smw_task::Entity::find()
        .filter(smw_task::Column::AppCode.eq(app_code))
        .filter(smw_task::Column::TaskStatus.eq(TASK_PENDING))
        // 先用可信主体命中的少量 task_id 收敛驱动集，避免从全部待办反向做
        // Bitmap 扫描后逐行执行 EXISTS。下面的相关条件继续校验当前轮次。
        .filter(smw_task::Column::Id.in_subquery(candidate_task_ids(actor)))
        .filter(sea_orm::sea_query::Expr::exists(current_subject_exists(
            actor,
        )));
    apply_todo_optional_filters(query, process_key, business_key)
}

fn candidate_task_ids(actor: &ActorContext) -> sea_orm::sea_query::SelectStatement {
    let mut query = Query::select();
    query
        .column(smw_task_subject::Column::TaskId)
        .from(smw_task_subject::Entity);
    query.and_where(smw_task_subject::Column::IsCurrent.eq(true));
    query.and_where(smw_task_subject::Column::SubjectStatus.is_in([1, 2]));
    let mut any = sea_orm::Condition::any();
    for subject in &actor.subjects {
        if let Some((kind, id)) = subject.split_once(':') {
            let kind = match kind {
                "user" => 1,
                "role" => 2,
                "org" => 3,
                "delegation" => 4,
                "provider" => 5,
                _ => continue,
            };
            any = any.add(
                sea_orm::Condition::all()
                    .add(smw_task_subject::Column::SubjectKind.eq(kind))
                    .add(smw_task_subject::Column::SubjectId.eq(id.to_string())),
            );
        }
    }
    if any.is_empty() {
        any = any.add(Expr::val(false));
    }
    query.cond_where(any);
    query
}

fn todo_assigned_query(
    app_code: &str,
    actor: &ActorContext,
    statuses: &[i16],
    process_key: Option<&str>,
    business_key: Option<&str>,
) -> sea_orm::Select<smw_task::Entity> {
    let query = smw_task::Entity::find()
        .filter(smw_task::Column::AppCode.eq(app_code))
        .filter(smw_task::Column::AssigneeId.eq(actor.user_id as i64))
        .filter(smw_task::Column::TaskStatus.is_in(statuses.iter().copied()));
    apply_todo_optional_filters(query, process_key, business_key)
}

/// 构造兼容的单条待办查询。公开此函数便于嵌入方执行 EXPLAIN 或追加自身的
/// 数据权限条件；分页实现使用两个索引友好分支后在内存合并。
pub fn todo_select(
    app_code: &str,
    actor: &ActorContext,
    filter: TodoFilter,
    process_key: Option<&str>,
    business_key: Option<&str>,
) -> sea_orm::Select<smw_task::Entity> {
    let subject_exists = current_subject_exists(actor);
    let statuses: Vec<i16> = match filter {
        TodoFilter::Candidate => vec![TASK_PENDING],
        TodoFilter::Claimed => vec![TASK_CLAIMED],
        TodoFilter::All => vec![TASK_PENDING, TASK_CLAIMED],
    };
    let visible = sea_orm::Condition::any()
        .add(
            sea_orm::Condition::all()
                .add(smw_task::Column::TaskStatus.eq(TASK_PENDING))
                .add(sea_orm::sea_query::Expr::exists(subject_exists)),
        )
        .add(
            sea_orm::Condition::all()
                .add(smw_task::Column::AssigneeId.eq(actor.user_id as i64))
                .add(smw_task::Column::TaskStatus.is_in([TASK_PENDING, TASK_CLAIMED])),
        );
    let mut query = smw_task::Entity::find()
        .filter(smw_task::Column::AppCode.eq(app_code))
        .filter(smw_task::Column::TaskStatus.is_in(statuses))
        .filter(visible);
    if let Some(process_key) = process_key.filter(|value| !value.is_empty()) {
        query = query.filter(smw_task::Column::ProcessKey.eq(process_key));
    }
    if let Some(business_key) = business_key.filter(|value| !value.is_empty()) {
        query = query.filter(smw_task::Column::BusinessKey.eq(business_key));
    }
    query
}

pub async fn task_detail<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    task_id: i64,
    actor: &ActorContext,
    admin: bool,
) -> Result<Value, WorkflowError> {
    let task = smw_task::Entity::find_by_id(task_id)
        .one(db)
        .await?
        .ok_or_else(|| WorkflowError::TaskNotFound(task_id.to_string()))?;
    if task.app_code != app_code {
        return Err(WorkflowError::AppDomainForbidden(app_code.into()));
    }
    let subjects = smw_task_subject::Entity::find()
        .filter(smw_task_subject::Column::TaskId.eq(task_id))
        .order_by_asc(smw_task_subject::Column::RoundNo)
        .order_by_asc(smw_task_subject::Column::Id)
        .all(db)
        .await?;
    let visible = admin
        || task.assignee_id == Some(actor.user_id as i64)
        || task.handled_by == Some(actor.user_id as i64)
        || subjects.iter().any(|subject| {
            subject.responded_by == Some(actor.user_id as i64)
                || actor.subjects.contains(&format!(
                    "{}:{}",
                    subject_kind_name(subject.subject_kind),
                    subject.subject_id
                ))
        });
    if !visible {
        return Err(WorkflowError::Forbidden);
    }
    let records = subjects.into_iter().map(|subject| json!({
        "id": subject.id.to_string(),
        "subject": format!("{}:{}", subject_kind_name(subject.subject_kind), subject.subject_id),
        "subject_name": subject.subject_name,
        "round_no": subject.round_no,
        "status": subject.subject_status,
        "is_current": subject.is_current,
        "responded_by": subject.responded_by.map(|id| id.to_string()),
        "responded_ms": subject.responded_ms,
        "response_result": subject.response_result,
        "remark": subject.remark,
    })).collect::<Vec<_>>();
    let audits = smw_audit_log::Entity::find()
        .filter(smw_audit_log::Column::TaskId.eq(task_id))
        .filter(smw_audit_log::Column::AuditCategory.eq(3))
        .order_by_asc(smw_audit_log::Column::OccurredMs)
        .order_by_asc(smw_audit_log::Column::Id)
        .all(db)
        .await?;
    let sensitive_paths = crate::store::load_version_by_id(db, task.definition_version_id)
        .await
        .map(|(_model, definition)| definition.variables.sensitive_paths)
        .unwrap_or_default();
    let redact = |mut value: Value| {
        crate::redaction::redact_json(&mut value, &sensitive_paths);
        value
    };
    let audits = audits
        .into_iter()
        .map(|audit| {
            json!({
                "id": audit.id.to_string(),
                "action": audit.audit_action,
                "actor_id": audit.actor_id.to_string(),
                "reason": audit.reason.as_deref().map(crate::redaction::redact_text),
                "before": audit.before_json.map(&redact),
                "after": audit.after_json.map(&redact),
                "detail": audit.detail_json.map(&redact),
                "occurred_ms": audit.occurred_ms,
            })
        })
        .collect::<Vec<_>>();
    Ok(json!({
        "task": {
            "id": task.id.to_string(),
            "instance_id": task.instance_id.to_string(),
            "process_key": task.process_key,
            "business_key": task.business_key,
            "task_definition_id": task.task_definition_id,
            "state_id": task.state_id,
            "name": task.task_name,
            "mode": task.task_mode,
            "status": task.task_status,
            "round_no": task.round_no,
            "assignee_id": task.assignee_id.map(|id| id.to_string()),
            "claimed_ms": task.claimed_ms,
            "handled_by": task.handled_by.map(|id| id.to_string()),
            "handled_ms": task.handled_ms,
            "handle_result": task.handle_result,
            "handle_comment": task.handle_comment.as_deref().map(crate::redaction::redact_text),
            "form_data": task.form_data_json.map(&redact),
            "due_ms": task.due_ms,
            "revision": task.revision,
        },
        "subjects": records,
        "audits": audits,
    }))
}

fn current_subject_exists(actor: &ActorContext) -> sea_orm::sea_query::SelectStatement {
    let mut query = Query::select();
    query.expr(Expr::val(1)).from(smw_task_subject::Entity);
    query.and_where(
        Expr::col((smw_task_subject::Entity, smw_task_subject::Column::TaskId))
            .equals((smw_task::Entity, smw_task::Column::Id)),
    );
    query.and_where(smw_task_subject::Column::IsCurrent.eq(true));
    query.and_where(
        Expr::col((smw_task_subject::Entity, smw_task_subject::Column::RoundNo))
            .equals((smw_task::Entity, smw_task::Column::RoundNo)),
    );
    query.and_where(smw_task_subject::Column::SubjectStatus.is_in([1, 2]));
    let mut any = sea_orm::Condition::any();
    for subject in &actor.subjects {
        if let Some((kind, id)) = subject.split_once(':') {
            let kind = match kind {
                "user" => 1,
                "role" => 2,
                "org" => 3,
                "delegation" => 4,
                "provider" => 5,
                _ => continue,
            };
            any = any.add(
                sea_orm::Condition::all()
                    .add(smw_task_subject::Column::SubjectKind.eq(kind))
                    .add(smw_task_subject::Column::SubjectId.eq(id.to_string())),
            );
        }
    }
    if any.is_empty() {
        any = any.add(Expr::val(false));
    }
    query.cond_where(any);
    query
}
