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
use crate::delegation;
use crate::error::WorkflowError;
use crate::query::MAX_PAGE_SIZE;
use crate::task_ops::subject_kind_name;
use crate::task_runtime::{TASK_CLAIMED, TASK_COMPLETED, TASK_PENDING, TASK_REJECTED};

/// `smw_task_subject.subject_kind` 的用户类取值，与 `subject_kind_name` 对应。
const SUBJECT_KIND_USER: i16 = 1;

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

/// 单个应用域的待办分页；等价于 `inbox_page` 传入确定的 `app_code`。
pub async fn todo_page<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    actor: &ActorContext,
    filter: TodoFilter,
    process_key: Option<&str>,
    business_key: Option<&str>,
    limit: u64,
    offset: u64,
    now_ms: i64,
) -> Result<Value, WorkflowError> {
    inbox_page(
        db,
        Some(app_code),
        actor,
        filter,
        process_key,
        business_key,
        limit,
        offset,
        now_ms,
    )
    .await
}

/// 跨应用域的待办分页。`app_code` 为空表示不限应用，用于桌面端统一收件箱。
///
/// 额外交付 `counts`：按应用域分组的待处理/已签收数量，供角标直接使用；
/// 调用方需要分页时只取 `items`，不需要再按应用循环请求。
pub async fn inbox_page<C: ConnectionTrait>(
    db: &C,
    app_code: Option<&str>,
    actor: &ActorContext,
    filter: TodoFilter,
    process_key: Option<&str>,
    business_key: Option<&str>,
    limit: u64,
    offset: u64,
    now_ms: i64,
) -> Result<Value, WorkflowError> {
    inbox_page_filtered(
        db,
        app_code,
        actor,
        filter,
        process_key,
        business_key,
        None,
        limit,
        offset,
        now_ms,
    )
    .await
}

/// 表头列筛选版收件箱：`extra` 是列筛选翻译出来的任务条件，两路候选索引都带上它，
/// 否则合并去重时会漏掉只在这一路命中的任务。
#[allow(clippy::too_many_arguments)]
pub async fn inbox_page_filtered<C: ConnectionTrait>(
    db: &C,
    app_code: Option<&str>,
    actor: &ActorContext,
    filter: TodoFilter,
    process_key: Option<&str>,
    business_key: Option<&str>,
    extra: Option<&sea_orm::Condition>,
    limit: u64,
    offset: u64,
    now_ms: i64,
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
            apply_extra(
                todo_candidate_query(app_code, actor, process_key, business_key, now_ms),
                extra,
            )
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
        apply_extra(
            todo_assigned_query(app_code, actor, &statuses, process_key, business_key),
            extra,
        )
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
        let tasks = apply_app_filter(smw_task::Entity::find(), app_code)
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
                "app_code": task.app_code,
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
    let counts = inbox_counts(db, app_code, actor, filter, now_ms).await?;
    Ok(json!({
        "items": items,
        "counts": counts,
        "limit": limit,
        "offset": offset
    }))
}

const MAX_TODO_OFFSET: u64 = 100_000;

/// 把列筛选条件并进候选查询；没有列筛选时原样返回。
fn apply_extra(
    query: sea_orm::Select<smw_task::Entity>,
    extra: Option<&sea_orm::Condition>,
) -> sea_orm::Select<smw_task::Entity> {
    match extra {
        Some(condition) => query.filter(condition.clone()),
        None => query,
    }
}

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
    fn counts_are_grouped_by_app_and_ignore_other_statuses() {
        let rows = vec![
            ("dtw".to_owned(), TASK_PENDING, 3),
            ("dtw".to_owned(), TASK_CLAIMED, 1),
            ("oa".to_owned(), TASK_PENDING, 2),
            ("oa".to_owned(), 8, 9),
        ];
        let value = merge_counts(&rows);
        assert_eq!(value["total"]["pending"], 5);
        assert_eq!(value["total"]["claimed"], 1);
        let apps = value["apps"].as_array().expect("apps 是数组");
        assert_eq!(apps.len(), 2);
        // 按应用编码升序，保证角标顺序稳定
        assert_eq!(apps[0]["app_code"], "dtw");
        assert_eq!(apps[1]["app_code"], "oa");
    }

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

/// `app_code` 为空表示跨应用；空串按未指定处理，避免前端清空输入框时查空。
fn apply_app_filter(
    query: sea_orm::Select<smw_task::Entity>,
    app_code: Option<&str>,
) -> sea_orm::Select<smw_task::Entity> {
    match app_code.map(str::trim).filter(|value| !value.is_empty()) {
        Some(app_code) => query.filter(smw_task::Column::AppCode.eq(app_code)),
        None => query,
    }
}

/// 待办可见性：未签收且本人是当前候选，或已指派给本人。
fn todo_visible_condition(actor: &ActorContext, now_ms: i64) -> sea_orm::Condition {
    sea_orm::Condition::any()
        .add(
            sea_orm::Condition::all()
                .add(smw_task::Column::TaskStatus.eq(TASK_PENDING))
                .add(Expr::exists(current_subject_exists(actor, now_ms))),
        )
        .add(
            sea_orm::Condition::all()
                .add(smw_task::Column::AssigneeId.eq(actor.user_id as i64))
                .add(smw_task::Column::TaskStatus.is_in([TASK_PENDING, TASK_CLAIMED])),
        )
}

/// 按应用域统计待处理/已签收数量，供桌面角标与分组展示。
///
/// 同一条待办既可能是“本人候选”又“已指派给本人”，所以按任务 ID 去重计数，
/// 与分页结果保持同一口径。
pub async fn inbox_counts<C: ConnectionTrait>(
    db: &C,
    app_code: Option<&str>,
    actor: &ActorContext,
    filter: TodoFilter,
    now_ms: i64,
) -> Result<Value, WorkflowError> {
    let statuses = todo_statuses(filter);
    let rows = apply_app_filter(smw_task::Entity::find(), app_code)
        .filter(smw_task::Column::TaskStatus.is_in(statuses))
        .filter(todo_visible_condition(actor, now_ms))
        .select_only()
        .column(smw_task::Column::AppCode)
        .column(smw_task::Column::TaskStatus)
        .column_as(
            Expr::col((smw_task::Entity, smw_task::Column::Id)).count_distinct(),
            "task_count",
        )
        .group_by(smw_task::Column::AppCode)
        .group_by(smw_task::Column::TaskStatus)
        .into_tuple::<(String, i16, i64)>()
        .all(db)
        .await?;
    Ok(merge_counts(&rows))
}

/// 把 `(应用域, 任务状态, 数量)` 聚合成角标结构。
fn merge_counts(rows: &[(String, i16, i64)]) -> Value {
    let mut apps: BTreeMap<&str, (i64, i64)> = BTreeMap::new();
    for (app_code, status, count) in rows {
        let entry = apps.entry(app_code.as_str()).or_insert((0, 0));
        match *status {
            TASK_PENDING => entry.0 += count,
            TASK_CLAIMED => entry.1 += count,
            _ => {}
        }
    }
    let mut pending_total = 0;
    let mut claimed_total = 0;
    let items: Vec<Value> = apps
        .iter()
        .map(|(app_code, (pending, claimed))| {
            pending_total += pending;
            claimed_total += claimed;
            json!({
                "app_code": app_code,
                "pending": pending,
                "claimed": claimed,
            })
        })
        .collect();
    json!({
        "apps": items,
        "total": { "pending": pending_total, "claimed": claimed_total },
    })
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
    app_code: Option<&str>,
    actor: &ActorContext,
    process_key: Option<&str>,
    business_key: Option<&str>,
    now_ms: i64,
) -> sea_orm::Select<smw_task::Entity> {
    let query = apply_app_filter(smw_task::Entity::find(), app_code)
        .filter(smw_task::Column::TaskStatus.eq(TASK_PENDING))
        // 先用可信主体命中的少量 task_id 收敛驱动集，避免从全部待办反向做
        // Bitmap 扫描后逐行执行 EXISTS。下面的相关条件继续校验当前轮次。
        .filter(smw_task::Column::Id.in_subquery(candidate_task_ids(actor, now_ms)))
        .filter(sea_orm::sea_query::Expr::exists(current_subject_exists(
            actor, now_ms,
        )));
    apply_todo_optional_filters(query, process_key, business_key)
}

fn candidate_task_ids(actor: &ActorContext, now_ms: i64) -> sea_orm::sea_query::SelectStatement {
    let mut query = Query::select();
    query
        .column(smw_task_subject::Column::TaskId)
        .from(smw_task_subject::Entity);
    query.and_where(smw_task_subject::Column::IsCurrent.eq(true));
    query.and_where(smw_task_subject::Column::SubjectStatus.is_in([1i16, 2i16]));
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
    if let Some(delegated) = delegation_condition(actor.user_id, now_ms) {
        any = any.add(delegated);
    }
    if any.is_empty() {
        any = any.add(Expr::val(false));
    }
    query.cond_where(any);
    query
}

fn todo_assigned_query(
    app_code: Option<&str>,
    actor: &ActorContext,
    statuses: &[i16],
    process_key: Option<&str>,
    business_key: Option<&str>,
) -> sea_orm::Select<smw_task::Entity> {
    let query = apply_app_filter(smw_task::Entity::find(), app_code)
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
    now_ms: i64,
) -> sea_orm::Select<smw_task::Entity> {
    let statuses: Vec<i16> = match filter {
        TodoFilter::Candidate => vec![TASK_PENDING],
        TodoFilter::Claimed => vec![TASK_CLAIMED],
        TodoFilter::All => vec![TASK_PENDING, TASK_CLAIMED],
    };
    let visible = todo_visible_condition(actor, now_ms);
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
    now_ms: i64,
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
    let mut visible = admin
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
    // 收件箱里能看到的委托任务，详情也必须能打开；规则作用域与生效区间在
    // 同一时刻判定，避免列表能看、点进去 403。
    if !visible {
        let delegated = delegation::can_act_for_task(
            db,
            actor.user_id as i64,
            &task.app_code,
            &task.process_key,
            &subjects,
            now_ms,
        )
        .await?;
        visible = delegated.is_some();
    }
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
        .filter(smw_audit_log::Column::AuditCategory.eq(3i16))
        .order_by_asc(smw_audit_log::Column::OccurredMs)
        .order_by_asc(smw_audit_log::Column::Id)
        .all(db)
        .await?;
    let version = crate::store::load_version_by_id(db, task.definition_version_id)
        .await
        .ok();
    let sensitive_paths = version
        .as_ref()
        .map(|(_model, definition)| definition.variables.sensitive_paths.clone())
        .unwrap_or_default();
    // 前端要按 schema 渲染办理表单，schema 必须随详情下发，不能让前端另跑一次定义查询。
    let form_schema = version
        .as_ref()
        .and_then(|(_model, definition)| {
            smw_core::form::task_form_schema(definition, &task.task_definition_id)
        })
        .cloned();
    let redact = |mut value: Value| {
        crate::redaction::redact_json(&mut value, &sensitive_paths);
        value
    };
    // 重填预填：只有「申请人环节」的待办需要把上一版整表带回来。
    //
    // 退回发起人后引擎会新开一轮 initiator 任务，这一轮的表单是空的；发起人重填
    // 时若只能看到空表，等于把整张单子重敲一遍。审批环节不预填——签批意见必须
    // 是本次写的，带上一轮的值反而会误导。
    //
    // 只发给实例发起人本人，且**不脱敏**：`sensitive_paths` 是「给第三方看」的口径
    // （列表、审批链、审计），把打码值当回填值铺进表单等于让用户提交一串 `***`。
    // 本人填过的单子本来就该看到原值；超出本人则整个不给，而不是给半张打码表。
    let prefill = if version.as_ref().is_some_and(|(_model, definition)| {
        definition.initiator_task.as_deref() == Some(task.task_definition_id.as_str())
    }) && is_empty_form(task.form_data_json.as_ref())
    {
        let creator_id = smw_instance::Entity::find_by_id(task.instance_id)
            .one(db)
            .await?
            .map(|instance| instance.creater_id);
        if creator_id == Some(actor.user_id as i64) {
            previous_form(db, &task).await?
        } else {
            None
        }
    } else {
        None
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
            // 单据本体原样下发：能看到这个任务的人就是来审/来填它的人，打码会让
            // 审批与重填都失去依据。审计、命令存档、审批链仍是脱敏口径。
            "form_data": task.form_data_json,
            // 申请人环节重填时的初值：上一版已提交的整表（敏感字段同口径脱敏）。
            "prefill": prefill,
            "form_schema": form_schema,
            "due_ms": task.due_ms,
            "revision": task.revision,
        },
        "subjects": records,
        "audits": audits,
    }))
}

fn current_subject_exists(
    actor: &ActorContext,
    now_ms: i64,
) -> sea_orm::sea_query::SelectStatement {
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
    query.and_where(smw_task_subject::Column::SubjectStatus.is_in([1i16, 2i16]));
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
    if let Some(delegated) = delegation_condition(actor.user_id, now_ms) {
        any = any.add(delegated);
    }
    if any.is_empty() {
        any = any.add(Expr::val(false));
    }
    query.cond_where(any);
    query
}

/// 长期委托命中的候选主体：只认 `user` 类候选，且被代理人必须在代理人的
/// 生效规则内；规则的作用域条件与任务行相关，由 `delegation` 模块构造。
fn delegation_condition(user_id: u64, now_ms: i64) -> Option<sea_orm::Condition> {
    if user_id == 0 {
        return None;
    }
    Some(
        sea_orm::Condition::all()
            .add(smw_task_subject::Column::SubjectKind.eq(SUBJECT_KIND_USER))
            .add(
                smw_task_subject::Column::SubjectId
                    .in_subquery(delegation::delegator_ids_subquery(user_id as i64, now_ms)),
            ),
    )
}

/// 组装实例已办环节的表单快照：`{"<task_definition_id>": {...}}`。
///
/// 取每个环节最近一轮已办理（完成或驳回）且表单非空的记录，按 `round_no` 递增
/// 覆盖写入，天然留下最近一轮。快照只读、确定性，供流程守卫按
/// `forms.<task_definition_id>.<字段>` 做跨环节判断；守卫轨迹不记录取值。
pub async fn handled_forms<DB: ConnectionTrait>(
    db: &DB,
    instance_id: i64,
) -> Result<Value, WorkflowError> {
    let rows = smw_task::Entity::find()
        .filter(smw_task::Column::InstanceId.eq(instance_id))
        .filter(smw_task::Column::TaskStatus.is_in([TASK_COMPLETED, TASK_REJECTED]))
        .order_by_asc(smw_task::Column::RoundNo)
        .order_by_asc(smw_task::Column::Id)
        .all(db)
        .await?;
    Ok(fold_forms(rows.into_iter().map(|task| {
        (task.task_definition_id, task.form_data_json)
    })))
}

/// 组装实例已办环节的**全轮次**表单快照：`{"<task_definition_id>": {...}}`。
///
/// `forms` 只留每环节最近一轮，够「当前生效值」类判断；但「这只单子历史上被驳回过
/// 没有」「上一版报的金额是多少」「这环节一共办过几轮」这类问题必须看到全部轮次。
/// 这里与 `handled_forms` 同源（同样的已办口径与排序），额外给出：
///
/// - `count`：该环节已办轮次（含驳回）；
/// - `rejected`：是否出现过驳回；
/// - `rounds`：按 `round_no` 递增的数组，每项 `{round_no, task_id, result, form}`；
/// - `last`：最后一轮，字段同上，省掉守卫自己按下标算长度。
///
/// 空表单不走 `forms` 的「不占位」规则——被驳回的那一轮本来就可能没填表单，
/// 而「被驳回过」正是要判断的事实。
pub async fn handled_form_history<DB: ConnectionTrait>(
    db: &DB,
    instance_id: i64,
) -> Result<Value, WorkflowError> {
    let rows = smw_task::Entity::find()
        .filter(smw_task::Column::InstanceId.eq(instance_id))
        .filter(smw_task::Column::TaskStatus.is_in([TASK_COMPLETED, TASK_REJECTED]))
        .order_by_asc(smw_task::Column::RoundNo)
        .order_by_asc(smw_task::Column::Id)
        .all(db)
        .await?;
    Ok(fold_form_history(rows.into_iter().map(|task| {
        (
            task.task_definition_id,
            task.id,
            task.round_no,
            task.task_status,
            task.form_data_json,
        )
    })))
}

/// 表单是否算「没填」：`None`、空对象都算空。与 `fold_forms` 的判定同口径。
fn is_empty_form(form: Option<&Value>) -> bool {
    form.is_none_or(|form| {
        form.as_object()
            .map(serde_json::Map::is_empty)
            .unwrap_or(true)
    })
}

/// 取同一环节更早一轮已办的非空表单，作为重填初值。
///
/// 只看同一实例、同一 `task_definition_id`、轮次更小的已完成/已驳回任务，
/// 取最近一份填过的：连续退两次也能拿回上次改过的版本，而不是退回最早那版。
async fn previous_form<C: ConnectionTrait>(
    db: &C,
    task: &smw_task::Model,
) -> Result<Option<Value>, WorkflowError> {
    let rows = smw_task::Entity::find()
        .filter(smw_task::Column::InstanceId.eq(task.instance_id))
        .filter(smw_task::Column::TaskDefinitionId.eq(task.task_definition_id.as_str()))
        .filter(smw_task::Column::RoundNo.lt(task.round_no))
        .filter(smw_task::Column::TaskStatus.is_in([TASK_COMPLETED, TASK_REJECTED]))
        .order_by_desc(smw_task::Column::RoundNo)
        .order_by_desc(smw_task::Column::Id)
        .all(db)
        .await?;
    Ok(rows
        .into_iter()
        .map(|row| row.form_data_json)
        .find(|form| !is_empty_form(form.as_ref()))
        .flatten())
}

fn task_result_name(status: i16) -> &'static str {
    if status == TASK_REJECTED {
        "rejected"
    } else {
        "completed"
    }
}

fn fold_form_history<I>(rows: I) -> Value
where
    I: IntoIterator<Item = (String, i64, i32, i16, Option<Value>)>,
{
    let mut result: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for (task_definition_id, task_id, round_no, status, form) in rows {
        result.entry(task_definition_id).or_default().push(json!({
            "round_no": round_no,
            "task_id": task_id.to_string(),
            "result": task_result_name(status),
            "form": form.unwrap_or(Value::Null),
        }));
    }
    let mut history = serde_json::Map::new();
    for (task_definition_id, rounds) in result {
        let rejected = rounds
            .iter()
            .any(|round| round.get("result").and_then(Value::as_str) == Some("rejected"));
        let last = rounds.last().cloned().unwrap_or(Value::Null);
        history.insert(
            task_definition_id,
            json!({
                "count": rounds.len(),
                "rejected": rejected,
                "rounds": rounds,
                "last": last,
            }),
        );
    }
    Value::Object(history)
}

/// 把按 `round_no` 递增排好序的 `(task_definition_id, form_data)` 折叠成快照：
/// 后写覆盖前写，等于每个环节保留最近一轮；空表单不占位，避免把上一轮的值
/// 盖成空对象后守卫误判。
fn fold_forms<I>(rows: I) -> Value
where
    I: IntoIterator<Item = (String, Option<Value>)>,
{
    let mut forms = serde_json::Map::new();
    for (task_definition_id, form) in rows {
        let Some(form) = form else {
            continue;
        };
        if form
            .as_object()
            .map(|fields| fields.is_empty())
            .unwrap_or(true)
        {
            continue;
        }
        forms.insert(task_definition_id, form);
    }
    Value::Object(forms)
}

#[cfg(test)]
mod forms_tests {
    use super::fold_forms;
    use serde_json::json;

    #[test]
    fn latest_round_wins_and_empty_forms_do_not_erase() {
        let forms = fold_forms(vec![
            (
                "review_task".to_string(),
                Some(json!({"days": 2, "opinion": "同意"})),
            ),
            (
                "review_task".to_string(),
                Some(json!({"days": 5, "opinion": "补正后同意"})),
            ),
            ("gm_task".to_string(), Some(json!({}))),
            ("gm_task".to_string(), None),
        ]);
        assert_eq!(forms["review_task"]["days"], 5);
        assert_eq!(forms["review_task"]["opinion"], "补正后同意");
        assert!(forms.get("gm_task").is_none(), "空表单不应占位");
    }

    /// 多轮历史：驳回那一轮的表单为空也要留痕，`rejected` 才算得出来；
    /// `last` 与 `rounds` 末项同一份数据，守卫不必自己按下标算长度。
    #[test]
    fn form_history_keeps_every_round_including_rejections() {
        use super::{TASK_COMPLETED, TASK_REJECTED, fold_form_history};

        let history = fold_form_history(vec![
            ("review_task".to_string(), 11, 1, TASK_REJECTED, None),
            (
                "review_task".to_string(),
                12,
                2,
                TASK_COMPLETED,
                Some(json!({"days": 5})),
            ),
            ("gm_task".to_string(), 13, 2, TASK_COMPLETED, None),
        ]);
        assert_eq!(history["review_task"]["count"], 2);
        assert_eq!(history["review_task"]["rejected"], true);
        assert_eq!(history["review_task"]["rounds"][0]["result"], "rejected");
        assert!(history["review_task"]["rounds"][0]["form"].is_null());
        assert_eq!(history["review_task"]["last"]["round_no"], 2);
        assert_eq!(history["review_task"]["last"]["form"]["days"], 5);
        assert_eq!(history["gm_task"]["count"], 1);
        assert_eq!(history["gm_task"]["rejected"], false);
        assert_eq!(history["gm_task"]["last"]["task_id"], "13");
    }
}
