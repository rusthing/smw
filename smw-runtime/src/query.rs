//! 实例只读查询。列表与历史均限制单页大小，避免一次加载全部活动/历史数据。

use sea_orm::{
    ColumnTrait, Condition, ConnectionTrait, EntityTrait, PaginatorTrait, QueryFilter, QueryOrder,
    QuerySelect, Select,
};
use serde_json::{Value, json};
use smw_api::mo::{
    smw_command, smw_instance, smw_instance_link, smw_job, smw_task, smw_timer, smw_transition,
};
use smw_core::engine::MachineSnapshot;

use crate::error::WorkflowError;
use crate::store;
use crate::task_runtime::{TASK_CLAIMED, TASK_PENDING};
use crate::timers::{TIMER_CLAIMED, TIMER_PENDING, TIMER_RETRY};

pub const MAX_PAGE_SIZE: u64 = 200;

pub async fn instance_detail<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    instance_id: i64,
) -> Result<Value, WorkflowError> {
    let instance = smw_instance::Entity::find_by_id(instance_id)
        .one(db)
        .await?
        .ok_or_else(|| WorkflowError::InstanceNotFound(instance_id.to_string()))?;
    if instance.app_code != app_code {
        return Err(WorkflowError::AppDomainForbidden(app_code.into()));
    }
    let snapshot: MachineSnapshot = serde_json::from_value(instance.current_state_json.clone())?;
    let (_version, definition) =
        store::load_version_by_id(db, instance.definition_version_id).await?;
    let sensitive_paths = &definition.variables.sensitive_paths;
    let accepted = store::accepted_event_names(&definition, &snapshot);
    let mut variables = instance.variables_json.clone();
    crate::redaction::redact_json(&mut variables, sensitive_paths);
    // 等待中的计时器与任务只做只读展示：包含已取得租约和等待重试的记录，
    // 已触发、取消或死信记录不属于“当前等待”。
    let timers = smw_timer::Entity::find()
        .filter(smw_timer::Column::InstanceId.eq(instance.id))
        .filter(smw_timer::Column::TimerStatus.is_in([TIMER_PENDING, TIMER_CLAIMED, TIMER_RETRY]))
        .order_by_asc(smw_timer::Column::DueMs)
        .order_by_asc(smw_timer::Column::Id)
        .limit(100)
        .all(db)
        .await?;
    let waiting_tasks = smw_task::Entity::find()
        .filter(smw_task::Column::InstanceId.eq(instance.id))
        .filter(smw_task::Column::TaskStatus.is_in([TASK_PENDING, TASK_CLAIMED]))
        .order_by_asc(smw_task::Column::Id)
        .limit(100)
        .all(db)
        .await?;
    let recent_jobs = smw_job::Entity::find()
        .filter(smw_job::Column::AppCode.eq(app_code))
        .filter(smw_job::Column::InstanceId.eq(instance.id))
        .order_by_desc(smw_job::Column::Id)
        .limit(10)
        .all(db)
        .await?;
    Ok(json!({
        "id": instance.id.to_string(),
        "app_code": instance.app_code,
        "process_key": instance.process_key,
        "definition_id": instance.definition_id.to_string(),
        "definition_version_id": instance.definition_version_id.to_string(),
        "definition_version": instance.version_no,
        "business_key": instance.business_key,
        "status": instance.instance_status,
        "revision": instance.revision,
        "variables": variables,
        "active_states": snapshot.active,
        "history_states": snapshot.history,
        "completed_regions": snapshot.completed_regions,
        "accepted_events": accepted,
        "started_ms": instance.started_ms,
        "ended_ms": instance.ended_ms,
        "last_transition_ms": instance.last_transition_ms,
        "depth": instance.depth,
        "timers": timers.into_iter().map(|timer| json!({
            "id": timer.id.to_string(),
            "timer_definition_id": timer.timer_definition_id,
            "state_id": timer.state_id,
            "task_record_id": timer.task_record_id.map(|id| id.to_string()),
            "status": timer.timer_status,
            "due_ms": timer.due_ms,
            "attempt_count": timer.attempt_count,
            "generation_no": timer.generation_no,
            "last_error": timer.last_error,
        })).collect::<Vec<_>>(),
        "waiting_tasks": waiting_tasks.into_iter().map(|task| json!({
            "id": task.id.to_string(),
            "task_definition_id": task.task_definition_id,
            "state_id": task.state_id,
            "name": task.task_name,
            "status": task.task_status,
            "round_no": task.round_no,
            "assignee_id": task.assignee_id.map(|id| id.to_string()),
            "due_ms": task.due_ms,
        })).collect::<Vec<_>>(),
        "recent_jobs": recent_jobs.into_iter().map(|job| json!({
            "id": job.id.to_string(),
            "action_id": job.action_id,
            "handler_code": job.handler_code,
            "kind": job.job_kind,
            "status": job.job_status,
            "attempt_count": job.attempt_count,
            "error_class": job.error_class,
            "error_detail": job.error_detail.as_deref().map(crate::redaction::redact_text),
            "started_ms": job.started_ms,
            "finished_ms": job.finished_ms,
        })).collect::<Vec<_>>(),
    }))
}

pub async fn transition_page<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    instance_id: i64,
    before_ms: Option<i64>,
    limit: u64,
) -> Result<Value, WorkflowError> {
    transition_page_before_id(db, app_code, instance_id, before_ms, None, limit).await
}

/// 历史游标同时使用发生时间与记录 ID，避免同一毫秒内的多条转移在翻页时遗漏。
pub async fn transition_page_before_id<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    instance_id: i64,
    before_ms: Option<i64>,
    before_id: Option<i64>,
    limit: u64,
) -> Result<Value, WorkflowError> {
    let limit = limit.clamp(1, MAX_PAGE_SIZE);
    let mut query = smw_transition::Entity::find()
        .filter(smw_transition::Column::AppCode.eq(app_code))
        .filter(smw_transition::Column::InstanceId.eq(instance_id));
    match (before_ms, before_id) {
        (Some(before_ms), Some(before_id)) => {
            query = query.filter(
                Condition::any()
                    .add(smw_transition::Column::OccurredMs.lt(before_ms))
                    .add(
                        Condition::all()
                            .add(smw_transition::Column::OccurredMs.eq(before_ms))
                            .add(smw_transition::Column::Id.lt(before_id)),
                    ),
            );
        }
        (Some(before_ms), None) => {
            query = query.filter(smw_transition::Column::OccurredMs.lt(before_ms));
        }
        (None, Some(before_id)) => {
            query = query.filter(smw_transition::Column::Id.lt(before_id));
        }
        (None, None) => {}
    }
    let rows = query
        .order_by_desc(smw_transition::Column::OccurredMs)
        .order_by_desc(smw_transition::Column::Id)
        .limit(limit + 1)
        .all(db)
        .await?;
    let has_more = rows.len() as u64 > limit;
    let rows = rows.into_iter().take(limit as usize);
    let mut policies: std::collections::BTreeMap<i64, Vec<String>> =
        std::collections::BTreeMap::new();
    for version_id in rows.clone().map(|row| row.definition_version_id) {
        if policies.contains_key(&version_id) {
            continue;
        }
        let (_model, definition) = store::load_version_by_id(db, version_id).await?;
        policies.insert(version_id, definition.variables.sensitive_paths);
    }
    let rows = rows
        .map(|row| {
            let paths = policies.get(&row.definition_version_id);
            let redact = |mut value: Value| {
                if let Some(paths) = paths {
                    crate::redaction::redact_json(&mut value, paths);
                } else {
                    crate::redaction::redact_json(&mut value, &[]);
                }
                value
            };
            json!({
                "id": row.id.to_string(),
                "transition_id": row.transition_id,
                "event_name": row.event_name,
                "command_id": row.command_id,
                "before_state": redact(row.before_state_json),
                "after_state": redact(row.after_state_json),
                "guard_results": row.guard_results_json.map(redact),
                "event_payload": row.event_payload_json.map(&redact),
                "variable_diff": row.variable_diff_json.map(|mut value| {
                    crate::redaction::redact_variable_diff(
                        &mut value,
                        paths.map(Vec::as_slice).unwrap_or(&[]),
                    );
                    value
                }),
                "effects": row.effects_json.map(&redact),
                "revision_before": row.revision_before,
                "revision_after": row.revision_after,
                "operator_id": row.operator_id.to_string(),
                "source": row.source,
                "occurred_ms": row.occurred_ms,
                "status": row.transition_status,
                "error_code": row.error_code,
            })
        })
        .collect::<Vec<_>>();
    let next_before_ms = rows
        .last()
        .and_then(|row| row.get("occurred_ms"))
        .and_then(Value::as_i64);
    let next_before_id = rows
        .last()
        .and_then(|row| row.get("id"))
        .and_then(Value::as_str);
    Ok(json!({
        "items": rows,
        "has_more": has_more,
        "next_before_ms": next_before_ms,
        "next_before_id": next_before_id,
    }))
}

#[derive(Debug, Default, Clone)]
pub struct InstanceFilter {
    pub instance_ids: Vec<i64>,
    pub definition_version_id: Option<i64>,
    pub version_no: Option<i32>,
    pub operator_id: Option<i64>,
    pub create_ms_from: Option<i64>,
    pub create_ms_to: Option<i64>,
    pub started_ms_from: Option<i64>,
    pub started_ms_to: Option<i64>,
    pub parent_instance_id: Option<i64>,
    pub root_instance_id: Option<i64>,
    pub root_only: Option<bool>,
}

async fn descendant_ids<C: ConnectionTrait>(
    db: &C,
    app_code: Option<&str>,
    root_id: i64,
) -> Result<Vec<i64>, WorkflowError> {
    // 当前数据模型只有直接父子边。逐层展开且带 visited，可处理坏数据中的环；
    // 深度上限沿用运行时 32，避免异常关系导致无限查询。
    let mut result = vec![root_id];
    let mut frontier = vec![root_id];
    for _ in 0..32 {
        if frontier.is_empty() {
            break;
        }
        let mut links = smw_instance_link::Entity::find();
        // 父子边写在同一个应用域里；跨应用查询时不知道该收窄到哪个域，
        // 就按边本身展开——子实例的 app_code 由实例表那侧再过滤。
        if let Some(app_code) = app_code.filter(|value| !value.trim().is_empty()) {
            links = links.filter(smw_instance_link::Column::AppCode.eq(app_code.trim()));
        }
        let children = links
            .filter(smw_instance_link::Column::ParentInstanceId.is_in(frontier))
            .all(db)
            .await?;
        frontier = Vec::new();
        for link in children {
            if !result.contains(&link.child_instance_id) {
                result.push(link.child_instance_id);
                frontier.push(link.child_instance_id);
            }
        }
    }
    Ok(result)
}

/// 我发起的：按发起人过滤的实例分页，附带当前在办任务，供桌面一眼看清卡在哪。
///
/// 与 `instance_page_filtered` 的区别只有两点：`app_code` 可省略（跨应用），
/// 以及发起人由调用方从登录身份取，不接受外部传参——否则就成了「查任意人的单子」。
/// 返回体的 `current_tasks` 只含待签收/已签收的任务，办结实例自然为空。
pub async fn my_instance_page<C: ConnectionTrait>(
    db: &C,
    app_code: Option<&str>,
    creater_id: i64,
    process_key: Option<&str>,
    status: Option<i16>,
    limit: u64,
    offset: u64,
) -> Result<Value, WorkflowError> {
    let limit = limit.clamp(1, MAX_PAGE_SIZE);
    let filter = InstanceFilter {
        operator_id: Some(creater_id),
        ..InstanceFilter::default()
    };
    let page = instance_page_filtered(
        db,
        app_code,
        process_key,
        None,
        status,
        filter,
        limit,
        offset,
    )
    .await?;
    attach_current_tasks(db, page).await
}

/// 表头列筛选版的「我发起的」：发起人依旧是登录身份，别的条件全走列筛选。
pub async fn my_instance_search_page<C: ConnectionTrait>(
    db: &C,
    app_code: Option<&str>,
    creater_id: i64,
    search: ListSearch,
) -> Result<Value, WorkflowError> {
    let filter = InstanceFilter {
        operator_id: Some(creater_id),
        ..InstanceFilter::default()
    };
    let page = instance_search_page(db, app_code, filter, search).await?;
    attach_current_tasks(db, page).await
}

/// 给一页实例补上「当前待办」：一次批量查询，避免每条实例各打一发（N+1）。
async fn attach_current_tasks<C: ConnectionTrait>(
    db: &C,
    page: Value,
) -> Result<Value, WorkflowError> {
    let mut items = match page.get("items").and_then(Value::as_array) {
        Some(items) => items.clone(),
        None => return Ok(page),
    };
    let mut ids = Vec::with_capacity(items.len());
    for item in items.iter() {
        if let Some(id) = item
            .get("id")
            .and_then(Value::as_str)
            .and_then(|text| text.parse::<i64>().ok())
        {
            ids.push(id);
        }
    }
    if ids.is_empty() {
        return Ok(page);
    }
    let tasks = smw_task::Entity::find()
        .filter(smw_task::Column::InstanceId.is_in(ids))
        .filter(smw_task::Column::TaskStatus.is_in([TASK_PENDING, TASK_CLAIMED]))
        .order_by_asc(smw_task::Column::Id)
        .all(db)
        .await?;
    let mut by_instance: std::collections::HashMap<i64, Vec<Value>> =
        std::collections::HashMap::new();
    for task in tasks {
        by_instance
            .entry(task.instance_id)
            .or_default()
            .push(json!({
                "id": task.id.to_string(),
                "name": task.task_name,
                "state_id": task.state_id,
                "status": task.task_status,
                "round_no": task.round_no,
                "assignee_id": task.assignee_id.map(|value| value.to_string()),
                "due_ms": task.due_ms,
            }));
    }
    for item in items.iter_mut() {
        let id = item
            .get("id")
            .and_then(Value::as_str)
            .and_then(|text| text.parse::<i64>().ok());
        let tasks = id
            .and_then(|id| by_instance.remove(&id))
            .unwrap_or_default();
        if let Some(object) = item.as_object_mut() {
            object.insert("current_tasks".into(), Value::Array(tasks));
        }
    }
    let mut result = page;
    if let Some(object) = result.as_object_mut() {
        object.insert("items".into(), Value::Array(items));
    }
    Ok(result)
}

pub async fn instance_page<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    process_key: Option<&str>,
    business_key: Option<&str>,
    status: Option<i16>,
    limit: u64,
    offset: u64,
) -> Result<Value, WorkflowError> {
    instance_page_filtered(
        db,
        Some(app_code),
        process_key,
        business_key,
        status,
        InstanceFilter::default(),
        limit,
        offset,
    )
    .await
}

/// 实例列表的共同过滤链：应用域 + 业务过滤，返回已应用全部条件的查询。
///
/// 返回 `None` 表示条件必然命中空集（按父实例找子实例但一条链接都没有），
/// 调用方不必再跑一次 count。
#[allow(clippy::too_many_arguments)]
async fn instance_query<C: ConnectionTrait>(
    db: &C,
    app_code: Option<&str>,
    process_key: Option<&str>,
    business_key: Option<&str>,
    status: Option<i16>,
    filter: &InstanceFilter,
) -> Result<Option<Select<smw_instance::Entity>>, WorkflowError> {
    // `app_code` 省略表示跨应用：桌面上的「我发起的」不属于某一个应用域，
    // 与收件箱同一个口径（见 `task_query::inbox_page`）。
    let mut query = smw_instance::Entity::find();
    if let Some(app_code) = app_code.filter(|value| !value.trim().is_empty()) {
        query = query.filter(smw_instance::Column::AppCode.eq(app_code.trim()));
    }
    if let Some(process_key) = process_key.filter(|value| !value.trim().is_empty()) {
        query = query.filter(smw_instance::Column::ProcessKey.eq(process_key.trim()));
    }
    if let Some(business_key) = business_key.filter(|value| !value.trim().is_empty()) {
        query = query.filter(smw_instance::Column::BusinessKey.eq(business_key.trim()));
    }
    if let Some(status) = status {
        query = query.filter(smw_instance::Column::InstanceStatus.eq(status));
    }
    if !filter.instance_ids.is_empty() {
        query = query.filter(smw_instance::Column::Id.is_in(filter.instance_ids.clone()));
    }
    if let Some(version_id) = filter.definition_version_id {
        query = query.filter(smw_instance::Column::DefinitionVersionId.eq(version_id));
    }
    if let Some(version_no) = filter.version_no {
        query = query.filter(smw_instance::Column::VersionNo.eq(version_no));
    }
    if let Some(operator_id) = filter.operator_id {
        query = query.filter(smw_instance::Column::CreaterId.eq(operator_id));
    }
    if let Some(from) = filter.create_ms_from {
        query = query.filter(smw_instance::Column::CreateMs.gte(from));
    }
    if let Some(to) = filter.create_ms_to {
        query = query.filter(smw_instance::Column::CreateMs.lte(to));
    }
    if let Some(from) = filter.started_ms_from {
        query = query.filter(smw_instance::Column::StartedMs.gte(from));
    }
    if let Some(to) = filter.started_ms_to {
        query = query.filter(smw_instance::Column::StartedMs.lte(to));
    }
    if let Some(parent_id) = filter.parent_instance_id {
        let child_ids = smw_instance_link::Entity::find()
            .filter(smw_instance_link::Column::AppCode.eq(app_code))
            .filter(smw_instance_link::Column::ParentInstanceId.eq(parent_id))
            .all(db)
            .await?
            .into_iter()
            .map(|link| link.child_instance_id)
            .collect::<Vec<_>>();
        if child_ids.is_empty() {
            return Ok(None);
        }
        query = query.filter(smw_instance::Column::Id.is_in(child_ids));
    }
    if let Some(root_id) = filter.root_instance_id {
        let ids = descendant_ids(db, app_code, root_id).await?;
        query = query.filter(smw_instance::Column::Id.is_in(ids));
    }
    if let Some(root_only) = filter.root_only {
        let linked = smw_instance_link::Entity::find()
            .filter(smw_instance_link::Column::AppCode.eq(app_code))
            .all(db)
            .await?
            .into_iter()
            .map(|link| link.child_instance_id)
            .collect::<Vec<_>>();
        query = if root_only {
            query.filter(smw_instance::Column::Id.is_not_in(linked))
        } else {
            query.filter(smw_instance::Column::Id.is_in(linked))
        };
    }
    Ok(Some(query))
}

#[allow(clippy::too_many_arguments)]
pub async fn instance_page_filtered<C: ConnectionTrait>(
    db: &C,
    app_code: Option<&str>,
    process_key: Option<&str>,
    business_key: Option<&str>,
    status: Option<i16>,
    filter: InstanceFilter,
    limit: u64,
    offset: u64,
) -> Result<Value, WorkflowError> {
    let limit = limit.clamp(1, MAX_PAGE_SIZE);
    let Some(query) =
        instance_query(db, app_code, process_key, business_key, status, &filter).await?
    else {
        return Ok(empty_page(limit, offset));
    };
    let total = query.clone().count(db).await?;
    let rows = query
        .order_by_desc(smw_instance::Column::UpdateMs)
        .order_by_desc(smw_instance::Column::Id)
        .limit(limit)
        .offset(offset)
        .all(db)
        .await?;
    let items = instance_items(rows);
    Ok(json!({ "items": items, "total": total, "limit": limit, "offset": offset }))
}

/// 表头列筛选版实例列表：条件与排序都来自 `SearchParams` 的翻译结果。
pub async fn instance_search_page<C: ConnectionTrait>(
    db: &C,
    app_code: Option<&str>,
    filter: InstanceFilter,
    search: ListSearch,
) -> Result<Value, WorkflowError> {
    let (page, size) = search.page_size();
    let Some(mut query) = instance_query(db, app_code, None, None, None, &filter).await? else {
        return Ok(empty_search_page(page, size));
    };
    query = query.filter(search.condition);
    let total = query.clone().count(db).await?;
    let rows = apply_sorts::<smw_instance::Column, _>(query, &search.sorts)
        .order_by_desc(smw_instance::Column::UpdateMs)
        .order_by_desc(smw_instance::Column::Id)
        .limit(size)
        .offset((page - 1) * size)
        .all(db)
        .await?;
    Ok(json!({
        "items": instance_items(rows),
        "total": total,
        "page": page,
        "size": size,
    }))
}

fn instance_items(rows: Vec<smw_instance::Model>) -> Vec<Value> {
    rows.into_iter()
        .map(|row| {
            json!({
                "id": row.id.to_string(),
                "app_code": row.app_code,
                "process_key": row.process_key,
                "definition_version_id": row.definition_version_id.to_string(),
                "version_no": row.version_no,
                "business_key": row.business_key,
                "status": row.instance_status,
                "revision": row.revision,
                "operator_id": row.creater_id.to_string(),
                "started_ms": row.started_ms,
                "create_ms": row.create_ms,
                "ended_ms": row.ended_ms,
                "update_ms": row.update_ms,
                "depth": row.depth,
            })
        })
        .collect()
}

/// 表头列筛选的查询参数：由 svr 层把 `SearchParams` 翻译成运行时可用的纯数据。
///
/// 运行时是引擎层，不依赖 Web 框架，所以这里只收「已构建好的 sea-orm 条件」
/// 与「列名 + 升降序」，自己不做参数解析。
#[derive(Debug, Clone)]
pub struct ListSearch {
    /// 列筛选条件（`字段-op` / `字段-ic` / `_keyword` 都已在 svr 层并进来）
    pub condition: Condition,
    /// 排序：列名（snake_case）+ 是否升序
    pub sorts: Vec<(String, bool)>,
    /// 页码，从 1 开始
    pub page: u64,
    /// 页大小
    pub size: u64,
}

impl Default for ListSearch {
    fn default() -> Self {
        Self {
            condition: Condition::all(),
            sorts: Vec::new(),
            page: 1,
            size: 20,
        }
    }
}

impl ListSearch {
    /// 规整后的 (页码, 页大小)：页码最小 1，页大小夹到 `MAX_PAGE_SIZE`。
    pub fn page_size(&self) -> (u64, u64) {
        (self.page.max(1), self.size.clamp(1, MAX_PAGE_SIZE))
    }
}

/// 按列名应用排序；列名解析不出来就跳过（与框架 `apply_order_by` 同口径）。
fn apply_sorts<C, Q>(mut query: Q, sorts: &[(String, bool)]) -> Q
where
    C: ColumnTrait + std::str::FromStr,
    Q: QueryOrder,
{
    for (field, asc) in sorts {
        let Ok(column) = field.parse::<C>() else {
            continue;
        };
        query = if *asc {
            query.order_by_asc(column)
        } else {
            query.order_by_desc(column)
        };
    }
    query
}

fn empty_search_page(page: u64, size: u64) -> Value {
    json!({ "items": [], "total": 0, "page": page, "size": size })
}

fn empty_page(limit: u64, offset: u64) -> Value {
    json!({ "items": [], "total": 0, "limit": limit, "offset": offset })
}

/// 运维巡检：只报告超过阈值且没有近期心跳的执行记录。
///
/// `heartbeat_before_ms` 由调用方按当前时间减去心跳超时得到；`stuck_before_ms`
/// 由当前时间减去实例卡住阈值得到。正常长事务只要持续更新 heartbeat 就不会出现。
pub async fn inspection_page<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    now_ms: i64,
    heartbeat_before_ms: i64,
    stuck_before_ms: i64,
    limit: u64,
) -> Result<Value, WorkflowError> {
    let limit = limit.clamp(1, MAX_PAGE_SIZE);

    let stuck_instances = smw_instance::Entity::find()
        .filter(smw_instance::Column::AppCode.eq(app_code))
        .filter(smw_instance::Column::InstanceStatus.eq(1i16))
        .filter(smw_instance::Column::LastTransitionMs.lt(stuck_before_ms))
        .order_by_asc(smw_instance::Column::LastTransitionMs)
        .limit(limit)
        .all(db)
        .await?;
    let commands = smw_command::Entity::find()
        .filter(smw_command::Column::AppCode.eq(app_code))
        .filter(smw_command::Column::CommandStatus.eq(0i16))
        .filter(smw_command::Column::HeartbeatMs.lt(heartbeat_before_ms))
        .order_by_asc(smw_command::Column::HeartbeatMs)
        .limit(limit)
        .all(db)
        .await?;
    let jobs = smw_job::Entity::find()
        .filter(smw_job::Column::AppCode.eq(app_code))
        .filter(smw_job::Column::JobStatus.eq(2i16))
        .filter(smw_job::Column::LeaseUntilMs.lt(now_ms))
        .order_by_asc(smw_job::Column::LeaseUntilMs)
        .limit(limit)
        .all(db)
        .await?;
    let app_instances_subquery = sea_orm::sea_query::Query::select()
        .column(smw_instance::Column::Id)
        .from(smw_instance::Entity)
        .and_where(smw_instance::Column::AppCode.eq(app_code))
        .to_owned();
    let timers = smw_timer::Entity::find()
        .filter(smw_timer::Column::InstanceId.in_subquery(app_instances_subquery))
        .filter(smw_timer::Column::TimerStatus.eq(2i16))
        .filter(smw_timer::Column::LeaseUntilMs.lt(now_ms))
        .order_by_asc(smw_timer::Column::LeaseUntilMs)
        .limit(limit)
        .all(db)
        .await?;

    Ok(json!({
        "stuck_instances": stuck_instances.into_iter().map(|row| json!({
            "id": row.id.to_string(),
            "process_key": row.process_key,
            "business_key": row.business_key,
            "status": row.instance_status,
            "revision": row.revision,
            "last_transition_ms": row.last_transition_ms,
            "stuck_since_ms": row.stuck_since_ms,
        })).collect::<Vec<_>>(),
        "stale_commands": commands.into_iter().map(|row| json!({
            "id": row.id.to_string(),
            "command_id": row.command_id,
            "instance_id": row.instance_id.map(|id| id.to_string()),
            "command_type": row.command_type,
            "lease_owner": row.lease_owner,
            "lease_until_ms": row.lease_until_ms,
            "heartbeat_ms": row.heartbeat_ms,
            "attempt_count": row.attempt_count,
        })).collect::<Vec<_>>(),
        "expired_job_leases": jobs.into_iter().map(|row| json!({
            "id": row.id.to_string(),
            "instance_id": row.instance_id.to_string(),
            "job_kind": row.job_kind,
            "job_status": row.job_status,
            "lease_owner": row.lease_owner,
            "lease_until_ms": row.lease_until_ms,
            "heartbeat_ms": row.heartbeat_ms,
            "attempt_count": row.attempt_count,
        })).collect::<Vec<_>>(),
        "expired_timer_leases": timers.into_iter().map(|row| json!({
            "id": row.id.to_string(),
            "instance_id": row.instance_id.to_string(),
            "timer_definition_id": row.timer_definition_id,
            "generation_no": row.generation_no,
            "lease_owner": row.lease_owner,
            "lease_until_ms": row.lease_until_ms,
            "attempt_count": row.attempt_count,
        })).collect::<Vec<_>>(),
        "server_time_ms": now_ms,
        "limit": limit,
    }))
}
