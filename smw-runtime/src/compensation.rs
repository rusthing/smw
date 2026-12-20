//! 补偿作业生成与查询。
//!
//! 补偿计划使用 `smw_core::compensation::build_plan` 的 LIFO 顺序，每个成功
//! 正向作业最多生成一个补偿作业；固定幂等键利用现有唯一约束防止重复补偿。
//! 无映射的动作写审计跳过，不伪装成已执行补偿。

use sea_orm::sea_query::{Expr, OnConflict};
use std::collections::HashSet;

use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DatabaseTransaction, EntityTrait, QueryFilter,
    QueryOrder,
};
use serde_json::{Value, json};
use smw_api::mo::{smw_audit_log, smw_job};
use smw_core::compensation::{CompletedAction, build_plan};

use crate::error::WorkflowError;
use crate::store;

/// 手工生成补偿原因的最大 Unicode 字符数（按 trim 后的 Rust char 计数）。
pub const COMPENSATION_CREATE_REASON_MAX: usize = 500;

/// Unicode White_Space 属性集。显式列出以保证与前端完全一致；
/// 特别注意 U+0085 属于该集合，而 U+FEFF 不属于（尽管 JS 原生 trim 会移除后者）。
pub fn is_compensation_reason_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{0085}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
    )
}

/// 只移除显式 Unicode White_Space 首尾字符，不使用 Rust/JS 原生 trim。
pub fn normalize_compensation_reason(reason: &str) -> &str {
    reason.trim_matches(is_compensation_reason_whitespace)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CompensationCreation {
    /// 本次实际插入的补偿作业。
    pub job_ids: Vec<i64>,
    /// 创建请求开始前已经存在的补偿作业，包含无 source 的历史作业。
    pub existing_job_ids: Vec<i64>,
}

/// HTTP 手工创建补偿的审计上下文；自动失败/子流程规划不得使用该结构。
#[derive(Debug, Clone, Copy)]
pub struct CompensationCreateAudit<'a> {
    pub audit_id: i64,
    pub actor_id: i64,
    pub actor_subject: &'a str,
    pub reason: &'a str,
}

pub async fn create_for_instance<C: ConnectionTrait>(
    db: &C,
    instance_id: i64,
    next_id: impl FnMut() -> Result<i64, WorkflowError>,
    now_ms: i64,
) -> Result<Vec<i64>, WorkflowError> {
    create_for_instance_inner(db, instance_id, None, next_id, now_ms)
        .await
        .map(|created| created.job_ids)
}

/// 手工生成补偿计划，并在调用方事务内写入请求审计。
pub async fn create_for_instance_manual(
    db: &DatabaseTransaction,
    app_code: &str,
    instance_id: i64,
    audit: CompensationCreateAudit<'_>,
    next_id: impl FnMut() -> Result<i64, WorkflowError>,
    now_ms: i64,
) -> Result<CompensationCreation, WorkflowError> {
    let reason = normalize_compensation_reason(audit.reason);
    if reason.is_empty() {
        return Err(WorkflowError::TaskOperationInvalid(
            "生成补偿必须填写原因".into(),
        ));
    }
    if reason.chars().count() > COMPENSATION_CREATE_REASON_MAX {
        return Err(WorkflowError::TaskOperationInvalid(format!(
            "生成补偿原因不能超过 {COMPENSATION_CREATE_REASON_MAX} 字"
        )));
    }
    create_for_instance_inner(db, instance_id, Some((app_code, audit)), next_id, now_ms).await
}

async fn create_for_instance_inner<C: ConnectionTrait>(
    db: &C,
    instance_id: i64,
    manual: Option<(&str, CompensationCreateAudit<'_>)>,
    mut next_id: impl FnMut() -> Result<i64, WorkflowError>,
    now_ms: i64,
) -> Result<CompensationCreation, WorkflowError> {
    let instance = store::lock_instance(db, instance_id).await?;
    if let Some((app_code, _)) = manual
        && instance.app_code != app_code
    {
        return Err(WorkflowError::AppDomainForbidden(app_code.into()));
    }
    let (_version, definition) =
        store::load_version_by_id(db, instance.definition_version_id).await?;

    let existing_job_ids = if manual.is_some() {
        smw_job::Entity::find()
            .filter(smw_job::Column::InstanceId.eq(instance_id))
            .filter(smw_job::Column::JobKind.eq(4i16))
            .order_by_asc(smw_job::Column::Id)
            .all(db)
            .await?
            .into_iter()
            .map(|job| job.id)
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };

    // 每次都扫描全部真实成功的正向动作。已有计划/skip 只用于来源级去重，
    // 不能让此前的一条补偿或审计永久阻塞之后才可见的成功动作。
    let completed_jobs = smw_job::Entity::find()
        .filter(smw_job::Column::InstanceId.eq(instance_id))
        .filter(smw_job::Column::CompensationForJobId.is_null())
        .filter(
            sea_orm::Condition::any()
                .add(smw_job::Column::JobStatus.is_in([3i16, 8i16]))
                // 动作本身已成功，仅成功结果事件触发 StepLimit；这类死信
                // 仍属于必须补偿的真实已完成正向动作。
                .add(
                    sea_orm::Condition::all()
                        .add(smw_job::Column::JobStatus.eq(5i16))
                        .add(smw_job::Column::ErrorClass.eq("RESULT_EVENT_STEP_LIMIT")),
                ),
        )
        // 与 action_worker::compensation_lifo_claim_guard 使用完全相同的
        // rank：历史 finished_ms=NULL 时回退 create_ms，不能依赖 PG 默认
        // NULLS LAST，否则计划 LIFO 与领取门控会得出相反顺序。
        .order_by_asc(Expr::cust("COALESCE(finished_ms, create_ms)"))
        .order_by_asc(smw_job::Column::Id)
        .all(db)
        .await?;
    if completed_jobs.is_empty() {
        if let Some((_, audit)) = manual {
            write_created_audit(
                db,
                &instance.app_code,
                instance.definition_version_id,
                instance_id,
                &existing_job_ids,
                &[],
                &completed_jobs,
                audit,
                now_ms,
            )
            .await?;
        }
        return Ok(CompensationCreation {
            job_ids: Vec::new(),
            existing_job_ids,
        });
    }

    // sequence 对应未过滤的 completed_jobs 下标。plan 可能因已计划/已审计
    // 来源而跳过若干项，但绝不能用过滤后的下标反查原完成顺序。
    let completed = completed_jobs
        .iter()
        .enumerate()
        .map(|(index, job)| CompletedAction {
            action_id: job
                .action_id
                .clone()
                .unwrap_or_else(|| format!("job_{}", job.id)),
            sequence: index as u64 + 1,
        })
        .collect::<Vec<_>>();
    let source_by_sequence = completed_jobs
        .iter()
        .enumerate()
        .map(|(index, job)| (index as u64 + 1, job))
        .collect::<std::collections::HashMap<_, _>>();

    let planned_sources = smw_job::Entity::find()
        .filter(smw_job::Column::InstanceId.eq(instance_id))
        .filter(smw_job::Column::JobKind.eq(4i16))
        .filter(smw_job::Column::CompensationForJobId.is_not_null())
        .all(db)
        .await?;
    let planned_source_ids = planned_sources
        .into_iter()
        .filter_map(|job| job.compensation_for_job_id)
        .collect::<HashSet<_>>();
    let skipped_sources = smw_audit_log::Entity::find()
        .filter(smw_audit_log::Column::InstanceId.eq(instance_id))
        .filter(smw_audit_log::Column::AuditAction.eq("COMPENSATION_SKIPPED"))
        .filter(smw_audit_log::Column::JobId.is_not_null())
        .all(db)
        .await?;
    let mut skipped_source_ids = skipped_sources
        .into_iter()
        .filter_map(|audit| audit.job_id)
        .collect::<HashSet<_>>();

    let plan = build_plan(&definition, completed);
    let mut job_ids = Vec::new();
    for (plan_index, step) in plan.into_iter().enumerate() {
        let Some(source_job) = source_by_sequence.get(&step.sequence) else {
            continue;
        };
        let source_job_id = source_job.id;
        if planned_source_ids.contains(&source_job_id) {
            continue;
        }
        if step.skipped {
            if skipped_source_ids.insert(source_job_id) {
                write_skip_audit(
                    db,
                    next_id()?,
                    &instance.app_code,
                    instance_id,
                    source_job_id,
                    now_ms,
                )
                .await?;
            }
            continue;
        }
        let action_id = step.compensation_action_id.as_deref().unwrap_or_default();
        let action = definition
            .actions
            .iter()
            .find(|item| item.id == action_id)
            .ok_or_else(|| {
                WorkflowError::InvalidDefinition(format!("补偿动作 {action_id} 不存在"))
            })?;
        let idempotency_key = format!("compensate:{source_job_id}");
        let job_id = next_id()?;
        let model = smw_job::ActiveModel {
            id: sea_orm::ActiveValue::Set(job_id),
            app_code: sea_orm::ActiveValue::Set(instance.app_code.clone()),
            instance_id: sea_orm::ActiveValue::Set(instance_id),
            definition_version_id: sea_orm::ActiveValue::Set(instance.definition_version_id),
            command_record_id: sea_orm::ActiveValue::Set(source_job.command_record_id),
            transition_record_id: sea_orm::ActiveValue::Set(source_job.transition_record_id),
            endpoint_record_id: sea_orm::ActiveValue::Set(source_job.endpoint_record_id),
            compensation_for_job_id: sea_orm::ActiveValue::Set(Some(source_job_id)),
            job_kind: sea_orm::ActiveValue::Set(4i16),
            job_status: sea_orm::ActiveValue::Set(1i16),
            action_id: sea_orm::ActiveValue::Set(Some(action.id.clone())),
            action_epoch: sea_orm::ActiveValue::Set(source_job.action_epoch),
            idempotency_key: sea_orm::ActiveValue::Set(idempotency_key),
            handler_code: sea_orm::ActiveValue::Set(match action.kind {
                smw_core::model::ActionKind::Rust => action.handler_code.clone(),
                smw_core::model::ActionKind::Http => Some("__compensation_http".into()),
                smw_core::model::ActionKind::Event => Some("__compensation_event".into()),
            }),
            handler_version: sea_orm::ActiveValue::Set(action.handler_version.clone()),
            method: sea_orm::ActiveValue::Set(action.method.clone()),
            request_url: sea_orm::ActiveValue::Set(match action.kind {
                smw_core::model::ActionKind::Http => action.path.clone(),
                smw_core::model::ActionKind::Event => action.event_subject.clone(),
                smw_core::model::ActionKind::Rust => None,
            }),
            request_headers_json: sea_orm::ActiveValue::Set(Some(json!({}))),
            request_json: sea_orm::ActiveValue::Set(source_job.request_json.clone()),
            response_json: sea_orm::ActiveValue::Set(None),
            response_status: sea_orm::ActiveValue::Set(None),
            error_class: sea_orm::ActiveValue::Set(None),
            error_detail: sea_orm::ActiveValue::Set(None),
            attempt_count: sea_orm::ActiveValue::Set(0),
            max_attempts: sea_orm::ActiveValue::Set(action.retry.max_attempts as i32),
            backoff_ms: sea_orm::ActiveValue::Set(action.retry.initial_backoff_ms as i64),
            next_attempt_ms: sea_orm::ActiveValue::Set(Some(now_ms + plan_index as i64 * 100)),
            lease_owner: sea_orm::ActiveValue::Set(None),
            lease_until_ms: sea_orm::ActiveValue::Set(None),
            timeout_ms: sea_orm::ActiveValue::Set(action.timeout_ms as i32),
            wait_for_result: sea_orm::ActiveValue::Set(false),
            failure_policy: sea_orm::ActiveValue::Set(1i16),
            result_event: sea_orm::ActiveValue::Set(None),
            trace_id: sea_orm::ActiveValue::Set(source_job.trace_id.clone()),
            started_ms: sea_orm::ActiveValue::Set(None),
            heartbeat_ms: sea_orm::ActiveValue::Set(None),
            finished_ms: sea_orm::ActiveValue::Set(None),
            creater_id: sea_orm::ActiveValue::Set(0),
            create_ms: sea_orm::ActiveValue::Set(now_ms),
            updater_id: sea_orm::ActiveValue::Set(0),
            update_ms: sea_orm::ActiveValue::Set(now_ms),
        };
        let inserted = smw_job::Entity::insert(model)
            .on_conflict(
                OnConflict::columns([smw_job::Column::AppCode, smw_job::Column::IdempotencyKey])
                    .do_nothing()
                    .to_owned(),
            )
            .exec_without_returning(db)
            .await?;
        if inserted == 1 {
            job_ids.push(job_id);
        }
    }
    if let Some((_, audit)) = manual {
        write_created_audit(
            db,
            &instance.app_code,
            instance.definition_version_id,
            instance_id,
            &existing_job_ids,
            &job_ids,
            &completed_jobs,
            audit,
            now_ms,
        )
        .await?;
    }
    Ok(CompensationCreation {
        job_ids,
        existing_job_ids,
    })
}

#[allow(clippy::too_many_arguments)]
async fn write_created_audit<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    definition_version_id: i64,
    instance_id: i64,
    existing_job_ids: &[i64],
    created_job_ids: &[i64],
    completed_jobs: &[smw_job::Model],
    audit: CompensationCreateAudit<'_>,
    now_ms: i64,
) -> Result<(), WorkflowError> {
    let string_ids = |ids: &[i64]| ids.iter().map(|id| id.to_string()).collect::<Vec<_>>();
    let mut after_job_ids = existing_job_ids.to_vec();
    after_job_ids.extend_from_slice(created_job_ids);
    let mut command_record_ids = completed_jobs
        .iter()
        .filter_map(|job| job.command_record_id)
        .collect::<Vec<_>>();
    command_record_ids.sort_unstable();
    command_record_ids.dedup();
    let primary_command_record_id = if command_record_ids.len() == 1 {
        Some(command_record_ids[0])
    } else {
        None
    };
    let detail_json = json!({
        "source_job_ids": completed_jobs.iter().map(|job| job.id.to_string()).collect::<Vec<_>>(),
        "command_record_ids": string_ids(&command_record_ids),
    });
    smw_audit_log::ActiveModel {
        id: sea_orm::ActiveValue::Set(audit.audit_id),
        app_code: sea_orm::ActiveValue::Set(app_code.into()),
        instance_id: sea_orm::ActiveValue::Set(Some(instance_id)),
        definition_id: sea_orm::ActiveValue::Set(None),
        definition_version_id: sea_orm::ActiveValue::Set(Some(definition_version_id)),
        task_id: sea_orm::ActiveValue::Set(None),
        job_id: sea_orm::ActiveValue::Set(None),
        command_record_id: sea_orm::ActiveValue::Set(primary_command_record_id),
        audit_category: sea_orm::ActiveValue::Set(7i16),
        audit_action: sea_orm::ActiveValue::Set("COMPENSATION_CREATED".into()),
        actor_id: sea_orm::ActiveValue::Set(audit.actor_id),
        actor_subject: sea_orm::ActiveValue::Set(Some(audit.actor_subject.into())),
        source: sea_orm::ActiveValue::Set("compensation_admin".into()),
        reason: sea_orm::ActiveValue::Set(Some(
            normalize_compensation_reason(audit.reason).to_string(),
        )),
        before_json: sea_orm::ActiveValue::Set(Some(json!({
            "job_ids": string_ids(existing_job_ids),
            "count": existing_job_ids.len(),
        }))),
        after_json: sea_orm::ActiveValue::Set(Some(json!({
            "job_ids": string_ids(&after_job_ids),
            "created_job_ids": string_ids(created_job_ids),
            "existing_job_ids": string_ids(existing_job_ids),
            "created_count": created_job_ids.len(),
            "count": after_job_ids.len(),
        }))),
        detail_json: sea_orm::ActiveValue::Set(Some(detail_json)),
        trace_id: sea_orm::ActiveValue::Set(None),
        occurred_ms: sea_orm::ActiveValue::Set(now_ms),
        creater_id: sea_orm::ActiveValue::Set(audit.actor_id),
        create_ms: sea_orm::ActiveValue::Set(now_ms),
        updater_id: sea_orm::ActiveValue::Set(audit.actor_id),
        update_ms: sea_orm::ActiveValue::Set(now_ms),
    }
    .insert(db)
    .await?;
    Ok(())
}

async fn write_skip_audit<C: ConnectionTrait>(
    db: &C,
    id: i64,
    app_code: &str,
    instance_id: i64,
    source_job_id: i64,
    now_ms: i64,
) -> Result<(), WorkflowError> {
    smw_audit_log::ActiveModel {
        id: sea_orm::ActiveValue::Set(id),
        app_code: sea_orm::ActiveValue::Set(app_code.into()),
        instance_id: sea_orm::ActiveValue::Set(Some(instance_id)),
        definition_id: sea_orm::ActiveValue::Set(None),
        definition_version_id: sea_orm::ActiveValue::Set(None),
        task_id: sea_orm::ActiveValue::Set(None),
        job_id: sea_orm::ActiveValue::Set(Some(source_job_id)),
        command_record_id: sea_orm::ActiveValue::Set(None),
        audit_category: sea_orm::ActiveValue::Set(7i16),
        audit_action: sea_orm::ActiveValue::Set("COMPENSATION_SKIPPED".into()),
        actor_id: sea_orm::ActiveValue::Set(0),
        actor_subject: sea_orm::ActiveValue::Set(Some("system:compensation".into())),
        source: sea_orm::ActiveValue::Set("compensation".into()),
        reason: sea_orm::ActiveValue::Set(Some("正向动作未声明补偿映射".into())),
        before_json: sea_orm::ActiveValue::Set(None),
        after_json: sea_orm::ActiveValue::Set(Some(json!({"skipped": true}))),
        detail_json: sea_orm::ActiveValue::Set(None),
        trace_id: sea_orm::ActiveValue::Set(None),
        occurred_ms: sea_orm::ActiveValue::Set(now_ms),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(now_ms),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(now_ms),
    }
    .insert(db)
    .await?;
    Ok(())
}

pub const COMPENSATION_PAUSED: i16 = 9;
pub const COMPENSATION_NEEDS_CONFIRMATION: i16 = 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompensationAdminAction {
    Pause,
    Confirm,
    Skip,
}

impl CompensationAdminAction {
    pub fn audit_action(self) -> &'static str {
        match self {
            Self::Pause => "PAUSE_COMPENSATION",
            Self::Confirm => "CONFIRM_COMPENSATION",
            Self::Skip => "SKIP_COMPENSATION",
        }
    }
}

/// 补偿人工介入。调用方控制事务提交；原因、操作人和前后状态写入类别 7 审计。
pub async fn admin_compensation<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    job_id: i64,
    action: CompensationAdminAction,
    reason: &str,
    actor_id: i64,
    audit_id: i64,
    now_ms: i64,
) -> Result<Value, WorkflowError> {
    if reason.trim().is_empty() {
        return Err(WorkflowError::TaskOperationInvalid(
            "补偿人工操作必须填写原因".into(),
        ));
    }
    let job = smw_job::Entity::find_by_id(job_id)
        .one(db)
        .await?
        .ok_or_else(|| WorkflowError::Other(anyhow::anyhow!("补偿作业不存在: {job_id}")))?;
    if job.app_code != app_code {
        return Err(WorkflowError::AppDomainForbidden(app_code.into()));
    }
    if job.job_kind != 4 {
        return Err(WorkflowError::TaskOperationInvalid(
            "该接口只允许操作补偿作业".into(),
        ));
    }
    let target_status = match action {
        CompensationAdminAction::Pause if matches!(job.job_status, 1 | 4 | 5 | 10) => {
            COMPENSATION_PAUSED
        }
        CompensationAdminAction::Confirm if matches!(job.job_status, 9 | 10) => 1,
        CompensationAdminAction::Skip if matches!(job.job_status, 1 | 4 | 5 | 9 | 10) => 6,
        _ => {
            return Err(WorkflowError::InvalidInstanceState(format!(
                "补偿作业状态 {} 不允许 {:?}",
                job.job_status, action
            )));
        }
    };
    let previous_status = job.job_status;
    let result = smw_job::Entity::update_many()
        .col_expr(
            smw_job::Column::JobStatus,
            sea_orm::sea_query::Expr::value(target_status),
        )
        .col_expr(
            smw_job::Column::LeaseOwner,
            sea_orm::sea_query::Expr::value(Option::<String>::None),
        )
        .col_expr(
            smw_job::Column::LeaseUntilMs,
            sea_orm::sea_query::Expr::value(Option::<i64>::None),
        )
        .col_expr(
            smw_job::Column::NextAttemptMs,
            sea_orm::sea_query::Expr::value(if target_status == 1 {
                Some(now_ms)
            } else {
                None
            }),
        )
        .col_expr(
            smw_job::Column::FinishedMs,
            sea_orm::sea_query::Expr::value(if target_status == 6 {
                Some(now_ms)
            } else {
                job.finished_ms
            }),
        )
        .col_expr(
            smw_job::Column::UpdateMs,
            sea_orm::sea_query::Expr::value(now_ms),
        )
        .filter(smw_job::Column::Id.eq(job_id))
        .filter(smw_job::Column::AppCode.eq(app_code))
        .filter(smw_job::Column::JobKind.eq(4i16))
        .filter(smw_job::Column::JobStatus.eq(previous_status))
        .exec(db)
        .await?;
    if result.rows_affected != 1 {
        return Err(WorkflowError::RevisionConflict);
    }
    smw_audit_log::ActiveModel {
        id: sea_orm::ActiveValue::Set(audit_id),
        app_code: sea_orm::ActiveValue::Set(app_code.into()),
        instance_id: sea_orm::ActiveValue::Set(Some(job.instance_id)),
        definition_id: sea_orm::ActiveValue::Set(None),
        definition_version_id: sea_orm::ActiveValue::Set(Some(job.definition_version_id)),
        task_id: sea_orm::ActiveValue::Set(None),
        job_id: sea_orm::ActiveValue::Set(Some(job.id)),
        command_record_id: sea_orm::ActiveValue::Set(job.command_record_id),
        audit_category: sea_orm::ActiveValue::Set(7i16),
        audit_action: sea_orm::ActiveValue::Set(action.audit_action().into()),
        actor_id: sea_orm::ActiveValue::Set(actor_id),
        actor_subject: sea_orm::ActiveValue::Set(None),
        source: sea_orm::ActiveValue::Set("compensation_admin".into()),
        reason: sea_orm::ActiveValue::Set(Some(reason.trim().to_string())),
        before_json: sea_orm::ActiveValue::Set(Some(json!({"status": previous_status}))),
        after_json: sea_orm::ActiveValue::Set(Some(json!({"status": target_status}))),
        detail_json: sea_orm::ActiveValue::Set(None),
        trace_id: sea_orm::ActiveValue::Set(job.trace_id),
        occurred_ms: sea_orm::ActiveValue::Set(now_ms),
        creater_id: sea_orm::ActiveValue::Set(actor_id),
        create_ms: sea_orm::ActiveValue::Set(now_ms),
        updater_id: sea_orm::ActiveValue::Set(actor_id),
        update_ms: sea_orm::ActiveValue::Set(now_ms),
    }
    .insert(db)
    .await?;
    Ok(json!({
        "job_id": job_id.to_string(),
        "previous_status": previous_status,
        "status": target_status,
        "operation": action.audit_action(),
    }))
}

pub async fn compensation_page<C: ConnectionTrait>(
    db: &C,
    instance_id: i64,
) -> Result<Value, WorkflowError> {
    let jobs = smw_job::Entity::find()
        .filter(smw_job::Column::InstanceId.eq(instance_id))
        .filter(smw_job::Column::JobKind.eq(4i16))
        .order_by_asc(smw_job::Column::CreateMs)
        .all(db)
        .await?;
    Ok(json!({ "items": jobs.into_iter().map(|job| json!({
        "id": job.id.to_string(),
        "source_job_id": job.compensation_for_job_id.map(|id| id.to_string()),
        "action_id": job.action_id,
        "status": job.job_status,
        "attempt_count": job.attempt_count,
        "error_class": job.error_class,
        "error_detail": job.error_detail,
        "finished_ms": job.finished_ms,
    })).collect::<Vec<_>>() }))
}
