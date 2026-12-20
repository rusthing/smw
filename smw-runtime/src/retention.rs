//! 已结束实例的历史保留清理。
//!
//! 只选择终态实例（完成/失败/取消/终止），运行中、挂起和卡住实例的历史不动。
//! 实例、任务、计时器与定义不在本模块删除范围内。每批先查 ID，再在同一短事务
//! 中删除；仍被其他记录通过 Restrict 外键引用的历史会跳过，等待下一轮。

use sea_orm::sea_query::Expr;
use sea_orm::{
    ActiveModelTrait, ActiveValue::Set, ColumnTrait, DatabaseConnection, EntityTrait, QueryFilter,
    QuerySelect, TransactionTrait,
};
use serde::Serialize;
use serde_json::{Value, json};
use smw_api::dto::{RetentionReportItem, RetentionReportPage};
use smw_api::mo::{
    smw_audit_log, smw_command, smw_instance, smw_job, smw_job_attempt, smw_transition,
};

use crate::audit_query::{self, AuditFilter};
use crate::clock::{IdGenerator, IdWorkerGenerator};
use crate::error::WorkflowError;

pub const RETENTION_AUDIT_CATEGORY: i16 = 9;
pub const RETENTION_AUDIT_ACTION: &str = "RETENTION_CLEANUP";
pub const RETENTION_AUDIT_SOURCE: &str = "retention_worker";
/// 未限定应用域的后台清理使用显式通配域；查询接口不允许用它跨域汇总。
pub const RETENTION_GLOBAL_APP_CODE: &str = "*";

const TERMINAL_INSTANCE_STATUSES: [i16; 4] = [3, 4, 5, 6];
const TERMINAL_JOB_STATUSES: [i16; 4] = [3, 5, 6, 7];

#[derive(Debug, Clone)]
pub struct RetentionPolicy {
    /// None 表示全部应用；嵌入方或单应用服务可限定应用域。
    pub app_code: Option<String>,
    pub batch_size: u64,
    /// 每类数据每轮最多处理多少批，剩余留到下一扫描周期。
    pub max_batches_per_run: usize,
    pub history_retention_ms: i64,
    pub audit_retention_ms: i64,
    pub job_retention_ms: i64,
    pub command_retention_ms: i64,
}

impl Default for RetentionPolicy {
    fn default() -> Self {
        let day = 24 * 60 * 60 * 1000_i64;
        Self {
            app_code: None,
            batch_size: 200,
            max_batches_per_run: 10,
            history_retention_ms: 30 * day,
            audit_retention_ms: 90 * day,
            job_retention_ms: 30 * day,
            command_retention_ms: 30 * day,
        }
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct CleanupReport {
    pub transitions: u64,
    pub audits: u64,
    pub jobs: u64,
    pub attempts: u64,
    pub commands: u64,
    pub skipped_references: u64,
}

pub async fn cleanup_once(
    db: &DatabaseConnection,
    now_ms: i64,
    policy: &RetentionPolicy,
) -> Result<CleanupReport, WorkflowError> {
    if policy.batch_size == 0 || policy.max_batches_per_run == 0 {
        return Err(WorkflowError::InvalidDefinition(
            "保留清理批次必须大于 0".into(),
        ));
    }
    let mut report = CleanupReport::default();
    cleanup_jobs(db, now_ms, policy, &mut report).await?;
    cleanup_transitions(db, now_ms, policy, &mut report).await?;
    cleanup_commands(db, now_ms, policy, &mut report).await?;
    cleanup_audits(db, now_ms, policy, &mut report).await?;
    Ok(report)
}

impl CleanupReport {
    /// 是否真的删除了业务数据；仅遇到外键引用跳过不应产生“已清理”汇总。
    pub fn has_deletions(&self) -> bool {
        self.transitions > 0
            || self.audits > 0
            || self.jobs > 0
            || self.attempts > 0
            || self.commands > 0
    }
}

/// 在独立事务中追加一条清理结果审计。
///
/// `app_code=None` 表示本轮是全应用清理，以 `*` 写入；HTTP 汇总查询拒绝该
/// 通配域，避免把全局结果误当成某个应用域的数据。detail 只包含计数、保留
/// 时长和 cutoff，不包含实例内容、变量或请求/响应数据。
pub async fn record_cleanup_audit(
    db: &DatabaseConnection,
    now_ms: i64,
    app_code: Option<&str>,
    report: CleanupReport,
    policy: &RetentionPolicy,
) -> Result<i64, WorkflowError> {
    let id = IdWorkerGenerator.next_id()? as i64;
    let app_code = app_code
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(RETENTION_GLOBAL_APP_CODE);
    let detail = cleanup_detail(now_ms, app_code, report, policy);
    let tx = db.begin().await?;
    smw_audit_log::ActiveModel {
        id: Set(id),
        app_code: Set(app_code.to_string()),
        instance_id: Set(None),
        definition_id: Set(None),
        definition_version_id: Set(None),
        task_id: Set(None),
        job_id: Set(None),
        command_record_id: Set(None),
        audit_category: Set(RETENTION_AUDIT_CATEGORY),
        audit_action: Set(RETENTION_AUDIT_ACTION.into()),
        actor_id: Set(0),
        actor_subject: Set(None),
        source: Set(RETENTION_AUDIT_SOURCE.into()),
        reason: Set(None),
        before_json: Set(None),
        after_json: Set(None),
        detail_json: Set(Some(detail)),
        trace_id: Set(None),
        occurred_ms: Set(now_ms),
        creater_id: Set(0),
        create_ms: Set(now_ms),
        updater_id: Set(0),
        update_ms: Set(now_ms),
    }
    .insert(&tx)
    .await?;
    tx.commit().await?;
    Ok(id)
}

fn cleanup_detail(
    now_ms: i64,
    app_code: &str,
    report: CleanupReport,
    policy: &RetentionPolicy,
) -> Value {
    json!({
        "report": report,
        "policy": {
            "app_code": app_code,
            "batch_size": policy.batch_size,
            "max_batches_per_run": policy.max_batches_per_run,
            "history_retention_ms": policy.history_retention_ms,
            "audit_retention_ms": policy.audit_retention_ms,
            "job_retention_ms": policy.job_retention_ms,
            "command_retention_ms": policy.command_retention_ms,
            "cutoff_ms": {
                "history": now_ms.saturating_sub(policy.history_retention_ms),
                "audits": now_ms.saturating_sub(policy.audit_retention_ms),
                "jobs": now_ms.saturating_sub(policy.job_retention_ms),
                "commands": now_ms.saturating_sub(policy.command_retention_ms)
            }
        }
    })
}

/// 查询当前应用域的保留清理结果。强制 category/action 双重条件，且不允许
/// 空应用域或全局 `*`，防止跨应用读取清理汇总。
pub async fn retention_report<C: sea_orm::ConnectionTrait>(
    db: &C,
    app_code: &str,
    before_ms: Option<i64>,
    before_id: Option<i64>,
    limit: u64,
) -> Result<RetentionReportPage, WorkflowError> {
    let app_code = app_code.trim();
    if app_code.is_empty() || app_code == RETENTION_GLOBAL_APP_CODE {
        return Err(WorkflowError::InvalidDefinition(
            "app_code 不能为空或全局通配符 *".into(),
        ));
    }
    let limit = limit.clamp(1, crate::query::MAX_PAGE_SIZE);
    let page = audit_query::audit_page(
        db,
        app_code,
        AuditFilter {
            category: Some(RETENTION_AUDIT_CATEGORY),
            action: Some(RETENTION_AUDIT_ACTION),
            before_id,
            ..AuditFilter::default()
        },
        before_ms,
        limit,
    )
    .await?;
    let mut items = Vec::new();
    if let Some(rows) = page.get("items").and_then(Value::as_array) {
        for row in rows {
            items.push(RetentionReportItem {
                id: row["id"].as_str().unwrap_or_default().to_string(),
                occurred_ms: row["occurred_ms"].as_i64().unwrap_or_default(),
                actor_id: row["actor_id"].as_str().unwrap_or("0").to_string(),
                app_code: app_code.to_string(),
                detail_json: row.get("detail").cloned().filter(|value| !value.is_null()),
            });
        }
    }
    Ok(RetentionReportPage {
        items,
        limit,
        has_more: page["has_more"].as_bool().unwrap_or(false),
        next_before_ms: page["next_before_ms"].as_i64(),
        next_before_id: page["next_before_id"].as_str().map(str::to_string),
    })
}

fn terminal_instance_subquery(
    cutoff_ms: i64,
    app_code: Option<&str>,
) -> sea_orm::sea_query::SelectStatement {
    let mut query = sea_orm::sea_query::Query::select();
    query
        .column(smw_instance::Column::Id)
        .from(smw_instance::Entity)
        .and_where(smw_instance::Column::InstanceStatus.is_in(TERMINAL_INSTANCE_STATUSES))
        .and_where(smw_instance::Column::EndedMs.is_not_null())
        .and_where(smw_instance::Column::EndedMs.lte(cutoff_ms));
    if let Some(app_code) = app_code {
        query.and_where(smw_instance::Column::AppCode.eq(app_code));
    }
    query.to_owned()
}

async fn cleanup_jobs(
    db: &DatabaseConnection,
    now: i64,
    policy: &RetentionPolicy,
    report: &mut CleanupReport,
) -> Result<(), WorkflowError> {
    let cutoff = now.saturating_sub(policy.job_retention_ms);
    for _ in 0..policy.max_batches_per_run {
        let tx = db.begin().await?;
        let instances = terminal_instance_subquery(cutoff, policy.app_code.as_deref());
        let jobs = smw_job::Entity::find()
            .filter(smw_job::Column::InstanceId.in_subquery(instances))
            .filter(smw_job::Column::JobStatus.is_in(TERMINAL_JOB_STATUSES))
            .filter(smw_job::Column::FinishedMs.is_not_null())
            .filter(smw_job::Column::FinishedMs.lte(cutoff))
            .limit(policy.batch_size)
            .all(&tx)
            .await?;
        if jobs.is_empty() {
            tx.commit().await?;
            break;
        }
        let selected: std::collections::BTreeSet<i64> = jobs.iter().map(|job| job.id).collect();
        let references = smw_job::Entity::find()
            .filter(smw_job::Column::CompensationForJobId.is_in(selected.iter().copied()))
            .all(&tx)
            .await?;
        let mut deletable = selected.clone();
        for job in references {
            if !selected.contains(&job.id) {
                if let Some(parent) = job.compensation_for_job_id {
                    deletable.remove(&parent);
                    report.skipped_references += 1;
                }
            }
        }
        if deletable.is_empty() {
            tx.rollback().await?;
            break;
        }
        let ids: Vec<i64> = deletable.iter().copied().collect();
        // 同批正向作业与补偿作业可能互相引用；先清空可空的补偿来源引用，
        // 避免 RESTRICT 对多行 DELETE 的执行顺序敏感。范围仅限本批待删作业。
        smw_job::Entity::update_many()
            .col_expr(
                smw_job::Column::CompensationForJobId,
                Expr::value(Option::<i64>::None),
            )
            .filter(smw_job::Column::Id.is_in(ids.clone()))
            .filter(smw_job::Column::CompensationForJobId.is_not_null())
            .exec(&tx)
            .await?;
        let attempts = smw_job_attempt::Entity::delete_many()
            .filter(smw_job_attempt::Column::JobId.is_in(ids.clone()))
            .exec(&tx)
            .await?
            .rows_affected;
        let deleted = smw_job::Entity::delete_many()
            .filter(smw_job::Column::Id.is_in(ids))
            .exec(&tx)
            .await?
            .rows_affected;
        tx.commit().await?;
        report.attempts += attempts;
        report.jobs += deleted;
        if (deleted as u64) < policy.batch_size {
            break;
        }
    }
    Ok(())
}

async fn cleanup_transitions(
    db: &DatabaseConnection,
    now: i64,
    policy: &RetentionPolicy,
    report: &mut CleanupReport,
) -> Result<(), WorkflowError> {
    let cutoff = now.saturating_sub(policy.history_retention_ms);
    for _ in 0..policy.max_batches_per_run {
        let tx = db.begin().await?;
        let instances = terminal_instance_subquery(cutoff, policy.app_code.as_deref());
        let transitions = smw_transition::Entity::find()
            .filter(smw_transition::Column::InstanceId.in_subquery(instances))
            .filter(smw_transition::Column::OccurredMs.lte(cutoff))
            .limit(policy.batch_size)
            .all(&tx)
            .await?;
        if transitions.is_empty() {
            tx.commit().await?;
            break;
        }
        let selected: std::collections::BTreeSet<i64> =
            transitions.iter().map(|row| row.id).collect();
        let referenced = smw_job::Entity::find()
            .filter(smw_job::Column::TransitionRecordId.is_in(selected.iter().copied()))
            .all(&tx)
            .await?;
        let blocked: std::collections::BTreeSet<i64> = referenced
            .into_iter()
            .filter_map(|job| job.transition_record_id)
            .collect();
        let ids: Vec<i64> = selected.difference(&blocked).copied().collect();
        if ids.is_empty() {
            tx.rollback().await?;
            break;
        }
        let deleted = smw_transition::Entity::delete_many()
            .filter(smw_transition::Column::Id.is_in(ids))
            .exec(&tx)
            .await?
            .rows_affected;
        tx.commit().await?;
        report.transitions += deleted;
        report.skipped_references += blocked.len() as u64;
        if (deleted as u64) < policy.batch_size {
            break;
        }
    }
    Ok(())
}

async fn cleanup_commands(
    db: &DatabaseConnection,
    now: i64,
    policy: &RetentionPolicy,
    report: &mut CleanupReport,
) -> Result<(), WorkflowError> {
    let cutoff = now.saturating_sub(policy.command_retention_ms);
    for _ in 0..policy.max_batches_per_run {
        let tx = db.begin().await?;
        let instances = terminal_instance_subquery(cutoff, policy.app_code.as_deref());
        let commands = smw_command::Entity::find()
            .filter(smw_command::Column::InstanceId.in_subquery(instances))
            .filter(smw_command::Column::CommandStatus.is_in([1i16, 2i16, 3i16]))
            .filter(smw_command::Column::FinishedMs.is_not_null())
            .filter(smw_command::Column::FinishedMs.lte(cutoff))
            .limit(policy.batch_size)
            .all(&tx)
            .await?;
        if commands.is_empty() {
            tx.commit().await?;
            break;
        }
        let selected: std::collections::BTreeSet<i64> = commands.iter().map(|row| row.id).collect();
        let mut blocked = std::collections::BTreeSet::new();
        let jobs = smw_job::Entity::find()
            .filter(smw_job::Column::CommandRecordId.is_in(selected.iter().copied()))
            .all(&tx)
            .await?;
        blocked.extend(jobs.into_iter().filter_map(|job| job.command_record_id));
        let transitions = smw_transition::Entity::find()
            .filter(smw_transition::Column::CommandRecordId.is_in(selected.iter().copied()))
            .all(&tx)
            .await?;
        blocked.extend(
            transitions
                .into_iter()
                .filter_map(|row| row.command_record_id),
        );
        let ids: Vec<i64> = selected.difference(&blocked).copied().collect();
        if ids.is_empty() {
            tx.rollback().await?;
            break;
        }
        let deleted = smw_command::Entity::delete_many()
            .filter(smw_command::Column::Id.is_in(ids))
            .exec(&tx)
            .await?
            .rows_affected;
        tx.commit().await?;
        report.commands += deleted;
        report.skipped_references += blocked.len() as u64;
        if (deleted as u64) < policy.batch_size {
            break;
        }
    }
    Ok(())
}

async fn cleanup_audits(
    db: &DatabaseConnection,
    now: i64,
    policy: &RetentionPolicy,
    report: &mut CleanupReport,
) -> Result<(), WorkflowError> {
    let cutoff = now.saturating_sub(policy.audit_retention_ms);
    for _ in 0..policy.max_batches_per_run {
        let tx = db.begin().await?;
        let instances = terminal_instance_subquery(cutoff, policy.app_code.as_deref());
        let audit_ids = smw_audit_log::Entity::find()
            .filter(smw_audit_log::Column::InstanceId.in_subquery(instances))
            .filter(smw_audit_log::Column::OccurredMs.lte(cutoff))
            .limit(policy.batch_size)
            .all(&tx)
            .await?
            .into_iter()
            .map(|row| row.id)
            .collect::<Vec<_>>();
        if audit_ids.is_empty() {
            tx.commit().await?;
            break;
        }
        let deleted = smw_audit_log::Entity::delete_many()
            .filter(smw_audit_log::Column::Id.is_in(audit_ids))
            .exec(&tx)
            .await?
            .rows_affected;
        tx.commit().await?;
        report.audits += deleted;
        if (deleted as u64) < policy.batch_size {
            break;
        }
    }
    Ok(())
}
