use axum::Json;
use axum::extract::{Path, Query};
use axum::http::HeaderMap;
use robotech::api::{Ro, U64};
use robotech::web::CtrlError;
use sea_orm::{EntityTrait, TransactionTrait};
use serde_json::{Value, json};
use std::collections::HashMap;
use smw_api::dto::{AppQuery, InboxCountsQuery, InboxQuery, ListSearchParams, TaskCompleteDto, TaskOperationDto, TaskReturnDto, TaskVoteDto, TodoQuery};
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{Clock, IdWorkerGenerator, SystemClock};
use smw_runtime::task_ops::{TaskCommand, TaskOperation};
use smw_runtime::task_query::{self, TodoFilter};

use crate::error::http_error;
use crate::web::ctrl::list_search::list_search;

#[utoipa::path(
    get,
    path = "/smw/task/page",
    params(TodoQuery),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn todo_page(
    headers: HeaderMap,
    Query(query): Query<TodoQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let filter = todo_filter(query.status.as_deref())?;
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let result = task_query::todo_page(
        db.as_ref(),
        &query.app_code,
        &actor,
        filter,
        query.process_key.as_deref(),
        query.business_key.as_deref(),
        query.limit,
        query.offset,
        SystemClock.now_ms(),
    )
    .await
    .map_err(http_error)?;
    Ok(Json(Ro::success("待办查询成功".into()).extra(Some(result))))
}

/// 表头列筛选版待办：`status` 仍是候选/已签收的业务过滤，其余列走通用列筛选。
#[utoipa::path(
    get,
    path = "/smw/task/search/page",
    params(ListSearchParams),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn search_tasks(
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    search_inbox_like(headers, query, true).await
}

/// 表头列筛选版收件箱：`app_code` 可省略，省略即跨应用。
#[utoipa::path(
    get,
    path = "/smw/inbox/search/page",
    params(ListSearchParams),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn search_inbox(
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    search_inbox_like(headers, query, false).await
}

/// 两个 search 端点只差「应用域是否必填」，其余完全同一条路径。
async fn search_inbox_like(
    headers: HeaderMap,
    query: HashMap<String, String>,
    require_app: bool,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let filter = todo_filter(query.get("status").map(String::as_str))?;
    let app_code = query
        .get("app_code")
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    if require_app && app_code.is_none() {
        return Err(validation("app_code_required", "缺少应用域 app_code".into()));
    }
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let search = list_search(
        &query,
        &[
            smw_api::mo::smw_task::Column::TaskName,
            smw_api::mo::smw_task::Column::ProcessKey,
            smw_api::mo::smw_task::Column::BusinessKey,
        ],
    );
    let (page, size) = search.page_size();
    let result = task_query::inbox_page_filtered(
        db.as_ref(),
        app_code.as_deref(),
        &actor,
        filter,
        None,
        None,
        Some(&search.condition),
        size,
        (page - 1) * size,
        SystemClock.now_ms(),
    )
    .await
    .map_err(http_error)?;
    Ok(Json(
        Ro::success("待办查询成功".into()).extra(Some(result)),
    ))
}

/// 跨应用收件箱：桌面端一次拿到“全部待办 + 按应用分组角标”。
///
/// 与 `/smw/task/page` 的区别只有 `app_code` 可省略；返回体额外带 `counts`。
#[utoipa::path(
    get,
    path = "/smw/inbox/page",
    params(
        ("app_code" = Option<String>, Query, description = "应用域；省略表示全部应用"),
        ("status" = Option<String>, Query, description = "candidate=待签收，claimed=我已签收，all=全部"),
        ("process_key" = Option<String>, Query, description = "流程标识"),
        ("business_key" = Option<String>, Query, description = "业务键"),
        ("limit" = Option<u64>, Query, description = "每页条数"),
        ("offset" = Option<u64>, Query, description = "偏移量")
    ),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn inbox_page(
    headers: HeaderMap,
    Query(query): Query<InboxQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let filter = todo_filter(query.status.as_deref())?;
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let result = task_query::inbox_page(
        db.as_ref(),
        query.app_code.as_deref(),
        &actor,
        filter,
        query.process_key.as_deref(),
        query.business_key.as_deref(),
        query.limit,
        query.offset,
        SystemClock.now_ms(),
    )
    .await
    .map_err(http_error)?;
    Ok(Json(
        Ro::success("收件箱查询成功".into()).extra(Some(result)),
    ))
}

/// 待办角标：桌面端每秒都在看，不该为了一个数字拉一整页任务。
#[utoipa::path(
    get,
    path = "/smw/inbox/counts",
    params(
        ("app_code" = Option<String>, Query, description = "应用域；省略表示全部应用"),
        ("status" = Option<String>, Query, description = "candidate=待签收，claimed=我已签收，all=全部")
    ),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn inbox_counts(
    headers: HeaderMap,
    Query(query): Query<InboxCountsQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let filter = todo_filter(query.status.as_deref())?;
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let result = task_query::inbox_counts(
        db.as_ref(),
        query.app_code.as_deref(),
        &actor,
        filter,
        SystemClock.now_ms(),
    )
    .await
    .map_err(http_error)?;
    Ok(Json(
        Ro::success("待办计数查询成功".into()).extra(Some(result)),
    ))
}

#[utoipa::path(
    get,
    path = "/smw/task/{id}",
    params(
        AppQuery,
        ("id" = String, Path, description = "任务 ID")
    ),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn task_detail(
    headers: HeaderMap,
    Path(task_id): Path<U64>,
    Query(query): Query<AppQuery>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    // 有任务查询 URN 不等于能看全部任务：详情仍按候选人、签收人或办理人校验。
    let result = task_query::task_detail(
        db.as_ref(),
        &query.app_code,
        task_id.value() as i64,
        &actor,
        false,
        SystemClock.now_ms(),
    )
    .await
    .map_err(http_error)?;
    Ok(Json(Ro::success("任务详情".into()).extra(Some(result))))
}

#[utoipa::path(
    post,
    path = "/smw/instance/{instance_id}/task/{task_id}/claim",
    params(
        ("instance_id" = String, Path, description = "实例 ID"),
        ("task_id" = String, Path, description = "任务 ID")
    ),
    request_body = TaskOperationDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn claim_task(
    headers: HeaderMap,
    Path((instance_id, task_id)): Path<(U64, U64)>,
    Json(dto): Json<TaskOperationDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    execute(
        headers,
        instance_id,
        task_id,
        dto,
        TaskOperation::Claim,
        false,
    )
    .await
}

#[utoipa::path(
    post,
    path = "/smw/instance/{instance_id}/task/{task_id}/unclaim",
    params(
        ("instance_id" = String, Path, description = "实例 ID"),
        ("task_id" = String, Path, description = "任务 ID")
    ),
    request_body = TaskOperationDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn unclaim_task(
    headers: HeaderMap,
    Path((instance_id, task_id)): Path<(U64, U64)>,
    Json(dto): Json<TaskOperationDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    execute(
        headers,
        instance_id,
        task_id,
        dto,
        TaskOperation::Unclaim,
        false,
    )
    .await
}

#[utoipa::path(
    post,
    path = "/smw/instance/{instance_id}/task/{task_id}/complete",
    params(
        ("instance_id" = String, Path, description = "实例 ID"),
        ("task_id" = String, Path, description = "任务 ID")
    ),
    request_body = TaskCompleteDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn complete_task(
    headers: HeaderMap,
    Path((instance_id, task_id)): Path<(U64, U64)>,
    Json(dto): Json<TaskCompleteDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let operation = TaskOperation::Complete;
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let command = TaskCommand {
        command_id: dto.command_id,
        operation,
        targets: vec![],
        reason: None,
        vote: Some(match dto.vote {
            TaskVoteDto::Approve => smw_core::tasks::Vote::Approve,
            TaskVoteDto::Reject => smw_core::tasks::Vote::Reject,
        }),
        comment: dto.comment,
        form_data: if dto.form_data.is_null() {
            json!({})
        } else {
            dto.form_data
        },
        expected_revision: dto.expected_revision,
        return_to: None,
    };
    run_command(instance_id, task_id, &dto.app_code, command, actor, false).await
}

#[utoipa::path(
    post,
    path = "/smw/instance/{instance_id}/task/{task_id}/transfer",
    params(
        ("instance_id" = String, Path, description = "实例 ID"),
        ("task_id" = String, Path, description = "任务 ID")
    ),
    request_body = TaskOperationDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn transfer_task(
    headers: HeaderMap,
    path: Path<(U64, U64)>,
    Json(dto): Json<TaskOperationDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    execute(
        headers,
        path.0.0,
        path.0.1,
        dto,
        TaskOperation::Transfer,
        false,
    )
    .await
}

#[utoipa::path(
    post,
    path = "/smw/instance/{instance_id}/task/{task_id}/delegate",
    params(
        ("instance_id" = String, Path, description = "实例 ID"),
        ("task_id" = String, Path, description = "任务 ID")
    ),
    request_body = TaskOperationDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn delegate_task(
    headers: HeaderMap,
    path: Path<(U64, U64)>,
    Json(dto): Json<TaskOperationDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    execute(
        headers,
        path.0.0,
        path.0.1,
        dto,
        TaskOperation::Delegate,
        false,
    )
    .await
}

#[utoipa::path(
    post,
    path = "/smw/instance/{instance_id}/task/{task_id}/add-sign",
    params(
        ("instance_id" = String, Path, description = "实例 ID"),
        ("task_id" = String, Path, description = "任务 ID")
    ),
    request_body = TaskOperationDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn add_sign(
    headers: HeaderMap,
    path: Path<(U64, U64)>,
    Json(dto): Json<TaskOperationDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    execute(
        headers,
        path.0.0,
        path.0.1,
        dto,
        TaskOperation::AddSign,
        false,
    )
    .await
}

#[utoipa::path(
    post,
    path = "/smw/instance/{instance_id}/task/{task_id}/remove-sign",
    params(
        ("instance_id" = String, Path, description = "实例 ID"),
        ("task_id" = String, Path, description = "任务 ID")
    ),
    request_body = TaskOperationDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn remove_sign(
    headers: HeaderMap,
    path: Path<(U64, U64)>,
    Json(dto): Json<TaskOperationDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    execute(
        headers,
        path.0.0,
        path.0.1,
        dto,
        TaskOperation::RemoveSign,
        false,
    )
    .await
}

#[utoipa::path(
    get,
    path = "/smw/instance/{instance_id}/task/{task_id}/return-targets",
    params(
        ("instance_id" = String, Path, description = "实例 ID"),
        ("task_id" = String, Path, description = "任务 ID")
    ),
    responses((status = OK, body = Ro<Value>))
)]
pub async fn return_targets(
    headers: HeaderMap,
    path: Path<(U64, U64)>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let (instance_id, task_id) = (path.0.0.value() as i64, path.0.1.value() as i64);
    let instance = smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
        .one(db.as_ref())
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?
        .ok_or_else(|| {
            http_error(smw_runtime::WorkflowError::InstanceNotFound(
                instance_id.to_string(),
            ))
        })?;
    // 能看这个任务的人才能拿到退回清单：候选人、被委托人、管理员都走同一判定。
    // 只读查询不加行锁，避免普通 GET 抢办理流程的锁。
    let task = smw_api::mo::smw_task::Entity::find_by_id(task_id)
        .one(db.as_ref())
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?
        .ok_or_else(|| {
            http_error(smw_runtime::WorkflowError::TaskNotFound(
                task_id.to_string(),
            ))
        })?;
    if task.instance_id != instance_id {
        return Err(http_error(smw_runtime::WorkflowError::TaskNotFound(
            task_id.to_string(),
        )));
    }
    smw_runtime::task_ops::assert_can_operate(
        db.as_ref(),
        &task,
        &actor,
        false,
        SystemClock.now_ms(),
    )
    .await
    .map_err(http_error)?;
    let definition =
        smw_runtime::store::load_version_by_id(db.as_ref(), instance.definition_version_id)
            .await
            .map_err(http_error)?
            .1;
    let targets = smw_runtime::return_flow::targets(db.as_ref(), instance_id, &definition, &task)
        .await
        .map_err(http_error)?;
    Ok(Json(Ro::success("退回环节查询成功".into()).extra(Some(
        json!({
            "current_state": task.state_id,
            "targets": targets,
        }),
    ))))
}

#[utoipa::path(
    post,
    path = "/smw/instance/{instance_id}/task/{task_id}/return",
    params(
        ("instance_id" = String, Path, description = "实例 ID"),
        ("task_id" = String, Path, description = "任务 ID")
    ),
    request_body = TaskReturnDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn return_task(
    headers: HeaderMap,
    path: Path<(U64, U64)>,
    Json(dto): Json<TaskReturnDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    if dto.reason.trim().is_empty() {
        return Err(http_error(
            smw_runtime::WorkflowError::TaskOperationInvalid("退回必须填写原因".into()),
        ));
    }
    if dto.return_to.trim().is_empty() {
        return Err(http_error(
            smw_runtime::WorkflowError::TaskOperationInvalid("退回必须指定目标环节".into()),
        ));
    }
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let command = TaskCommand {
        command_id: dto.command_id,
        operation: TaskOperation::Return,
        targets: vec![],
        reason: Some(dto.reason),
        vote: None,
        comment: None,
        form_data: json!({}),
        expected_revision: dto.expected_revision,
        return_to: Some(dto.return_to),
    };
    run_command(path.0.0, path.0.1, &dto.app_code, command, actor, false).await
}

#[utoipa::path(
    post,
    path = "/smw/instance/{instance_id}/task/{task_id}/admin-return",
    params(
        ("instance_id" = String, Path, description = "实例 ID"),
        ("task_id" = String, Path, description = "任务 ID")
    ),
    request_body = TaskReturnDto,
    responses((status = OK, body = Ro<Value>))
)]
/// 管理员强制退回：把卡住的单子打回指定人工环节，不必等办理人配合。
///
/// 与普通 `return` 的区别只在授权：这里以 `admin=true` 执行，跳过「谁在办」
/// 的校验，历史记录的 source 落成 `task_admin`，审计里能一眼分清是本人退回
/// 还是管理员纠正。退回目标、状态校验、轮次推进全部复用同一条路径。
pub async fn admin_return_task(
    headers: HeaderMap,
    path: Path<(U64, U64)>,
    Json(dto): Json<TaskReturnDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    if dto.reason.trim().is_empty() {
        return Err(http_error(
            smw_runtime::WorkflowError::TaskOperationInvalid("强制退回必须填写原因".into()),
        ));
    }
    if dto.return_to.trim().is_empty() {
        return Err(http_error(
            smw_runtime::WorkflowError::TaskOperationInvalid("退回必须指定目标环节".into()),
        ));
    }
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let command = TaskCommand {
        command_id: dto.command_id,
        operation: TaskOperation::Return,
        targets: vec![],
        reason: Some(dto.reason),
        vote: None,
        comment: None,
        form_data: json!({}),
        expected_revision: dto.expected_revision,
        return_to: Some(dto.return_to),
    };
    run_command(path.0.0, path.0.1, &dto.app_code, command, actor, true).await
}

#[utoipa::path(
    post,
    path = "/smw/instance/{instance_id}/task/{task_id}/remind",
    params(
        ("instance_id" = String, Path, description = "实例 ID"),
        ("task_id" = String, Path, description = "任务 ID")
    ),
    request_body = TaskOperationDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn remind_task(
    headers: HeaderMap,
    path: Path<(U64, U64)>,
    Json(dto): Json<TaskOperationDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    execute(
        headers,
        path.0.0,
        path.0.1,
        dto,
        TaskOperation::Remind,
        false,
    )
    .await
}

#[utoipa::path(
    post,
    path = "/smw/instance/{instance_id}/task/{task_id}/reassign",
    params(
        ("instance_id" = String, Path, description = "实例 ID"),
        ("task_id" = String, Path, description = "任务 ID")
    ),
    request_body = TaskOperationDto,
    responses((status = OK, body = Ro<Value>))
)]
pub async fn admin_reassign(
    headers: HeaderMap,
    path: Path<(U64, U64)>,
    Json(dto): Json<TaskOperationDto>,
) -> Result<Json<Ro<Value>>, CtrlError> {
    // 网关将该独立 URN 映射到「任务改派」权限点；普通任务办理权限不包含此入口。
    execute(
        headers,
        path.0.0,
        path.0.1,
        dto,
        TaskOperation::Reassign,
        true,
    )
    .await
}

async fn execute(
    headers: HeaderMap,
    instance_id: U64,
    task_id: U64,
    dto: TaskOperationDto,
    operation: TaskOperation,
    admin: bool,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(http_error)?;
    let app_code = dto.app_code.clone();
    let command = TaskCommand {
        command_id: dto.command_id,
        operation,
        targets: dto.target_subjects,
        reason: dto.reason,
        vote: None,
        comment: None,
        form_data: json!({}),
        expected_revision: dto.expected_revision,
        return_to: dto.return_to,
    };
    run_command(instance_id, task_id, &app_code, command, actor, admin).await
}

async fn run_command(
    instance_id: U64,
    task_id: U64,
    app_code: &str,
    command: TaskCommand,
    actor: ActorContext,
    admin: bool,
) -> Result<Json<Ro<Value>>, CtrlError> {
    let db =
        robotech::db::get_db_conn().map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let runtime = smw_runtime::runtime::WorkflowRuntime::new(SystemClock, IdWorkerGenerator);
    let tx = db
        .begin()
        .await
        .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    let is_remind = command.operation == smw_runtime::task_ops::TaskOperation::Remind;
    let result = runtime
        .execute_task(
            &tx,
            app_code,
            instance_id.value() as i64,
            task_id.value() as i64,
            command,
            &actor,
            admin,
        )
        .await;
    let outcome = match result {
        Ok(outcome) => {
            tx.commit()
                .await
                .map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
            outcome
        }
        Err(error) => {
            if error.is_step_limit() {
                tx.commit()
                    .await
                    .map_err(|commit_error| CtrlError::Runtime(anyhow::anyhow!(commit_error)))?;
            } else {
                let _ = tx.rollback().await;
            }
            return Err(http_error(error));
        }
    };
    let mut result = outcome.result;
    // 催办的通知在事务提交之后才发：投递失败不能回滚已经落库的催办记录，
    // 也不该在事务里等一次 NATS 往返。投递结果原样写回同一字段，前端/调用方
    // 能从「记录成功但没送达」里看到真实状态，而不是一律显示「已催办」。
    if is_remind
        && let Some(notice) = result
            .pointer("/detail/reminder/notification/notice")
            .cloned()
    {
        let dispatched = crate::notify::remind::dispatch(&notice).await;
        if let Some(notification) = result
            .pointer_mut("/detail/reminder/notification")
            .and_then(|value| value.as_object_mut())
        {
            notification.insert("dispatched".into(), json!(dispatched.dispatched));
            notification.insert("subject".into(), json!(dispatched.subject));
            match dispatched.reason {
                Some(reason) => {
                    notification.insert("reason".into(), json!(reason));
                }
                None => {
                    notification.remove("reason");
                }
            }
            notification.remove("notice");
        }
    }
    Ok(Json(
        Ro::success("任务命令处理完成".into()).extra(Some(result)),
    ))
}

/// 待办状态参数解析：缺省为全部可见待办。
fn todo_filter(status: Option<&str>) -> Result<TodoFilter, CtrlError> {
    match status.unwrap_or("all") {
        "candidate" => Ok(TodoFilter::Candidate),
        "claimed" => Ok(TodoFilter::Claimed),
        "all" => Ok(TodoFilter::All),
        other => Err(validation(
            "invalid_task_status",
            format!("不支持的待办状态 {other}"),
        )),
    }
}

fn validation(code: &'static str, message: String) -> CtrlError {
    let mut error = validator::ValidationError::new(code);
    error.message = Some(message.into());
    CtrlError::Validation(error)
}
