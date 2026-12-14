//! 动作作业领取、执行、attempt 审计与可靠重试。
//!
//! 作业由状态命令在同一事务内写入，worker 提交领取后才执行外部 I/O。
//! 成功/失败使用独立事务落库；进程崩溃留下的过期租约可被其他副本接管。
//! HTTP 请求携带稳定的 `Idempotency-Key`，Rust/事件处理器也会收到同一键。

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use sea_orm::sea_query::Expr;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DatabaseBackend, DatabaseConnection,
    EntityTrait, QueryFilter, QueryOrder, QuerySelect, Statement, TransactionTrait,
};
use serde_json::{Value, json};
use smw_api::mo::{smw_job, smw_job_attempt};

use crate::clock::{Clock, IdGenerator};
use crate::error::WorkflowError;
use crate::http_security::{HttpTargetPolicy, validate_url};
use crate::retry::{AttemptDisposition, http_disposition, retry_delay_ms};
use crate::store;
use smw_core::model::RetryPolicy;

pub const JOB_PENDING: i16 = 1;
pub const JOB_RUNNING: i16 = 2;
pub const JOB_SUCCEEDED: i16 = 3;
pub const JOB_RETRY: i16 = 4;
pub const JOB_DEAD_LETTER: i16 = 5;
pub const JOB_SKIPPED: i16 = 6;
pub const JOB_CANCELLED: i16 = 7;
pub const JOB_RESULT_EVENT_PENDING: i16 = 8;

#[derive(Debug, Clone)]
pub struct ActionWorkerConfig {
    pub worker_id: String,
    pub batch_size: u64,
    pub lease_duration: Duration,
    pub retry_initial_backoff: Duration,
    pub retry_max_backoff: Duration,
    pub http_policy: HttpTargetPolicy,
    /// None 表示扫描全部应用；嵌入方或单应用部署可限定应用域。
    pub app_code: Option<String>,
}

impl Default for ActionWorkerConfig {
    fn default() -> Self {
        Self {
            worker_id: format!("smw-action-{}", std::process::id()),
            batch_size: 20,
            lease_duration: Duration::from_secs(60),
            retry_initial_backoff: Duration::from_secs(1),
            retry_max_backoff: Duration::from_secs(300),
            http_policy: HttpTargetPolicy::default(),
            app_code: None,
        }
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ActionScanReport {
    pub claimed: usize,
    pub succeeded: usize,
    pub retry: usize,
    pub dead_letter: usize,
    /// 外部动作结束后丢失租约/被接管，结果事务已回滚的次数。
    pub lease_lost: usize,
    /// 已成功动作的结果回灌被人工状态变更或另一回灌者抢先提交的次数。
    pub result_fenced: usize,
}

#[derive(Debug, Clone)]
pub struct ActionRequest {
    pub job: smw_job::Model,
    pub payload: Value,
    pub idempotency_key: String,
}

#[derive(Debug, Clone)]
pub struct ActionExecution {
    pub response_json: Value,
    pub response_status: Option<i32>,
}

/// 业务事件发布器由 NATS/outbox 适配器实现。返回成功只代表事件已可靠写入
/// 发布通道；失败按可重试错误处理，不能丢弃作业。
#[async_trait]
pub trait EventPublisher: Send + Sync {
    async fn publish(
        &self,
        subject: &str,
        payload: &Value,
        idempotency_key: &str,
    ) -> anyhow::Result<()>;
}

/// Rust handler 注册表适配器。实现应按 code/version 精确路由；找不到时返回
/// 永久错误，不能静默成功。
#[async_trait]
pub trait RustActionHandler: Send + Sync {
    async fn execute(&self, request: &ActionRequest) -> Result<ActionExecution, ActionFailure>;
}

#[derive(Debug, Clone)]
pub struct ActionFailure {
    pub retryable: bool,
    pub class: String,
    pub detail: String,
    pub response_status: Option<i32>,
    pub response_json: Option<Value>,
}

impl ActionFailure {
    pub fn retryable(class: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            retryable: true,
            class: class.into(),
            detail: detail.into(),
            response_status: None,
            response_json: None,
        }
    }

    pub fn permanent(class: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            retryable: false,
            class: class.into(),
            detail: detail.into(),
            response_status: None,
            response_json: None,
        }
    }
}

pub struct ActionRegistry {
    pub event_publisher: Option<Arc<dyn EventPublisher>>,
    pub rust_handler: Option<Arc<dyn RustActionHandler>>,
    pub http_client: reqwest::Client,
    /// 仅用于故障注入：在外部动作已返回、结果事务开启前模拟进程崩溃。
    /// 生产装配保持 None； panic 前的未提交结果随连接 drop 回滚，租约随后回收。
    pub crash_after_external_action: Option<Arc<dyn Fn(&ActionRequest) -> bool + Send + Sync>>,
    /// 仅用于故障注入：动作结果事务已提交、结果事件尚未回灌时崩溃。
    pub crash_after_action_commit: Option<Arc<dyn Fn(&smw_job::Model) -> bool + Send + Sync>>,
}

impl Default for ActionRegistry {
    fn default() -> Self {
        Self {
            event_publisher: None,
            rust_handler: None,
            http_client: build_http_client(&HttpTargetPolicy::default())
                .expect("构建 SMW HTTP client 失败"),
            crash_after_external_action: None,
            crash_after_action_commit: None,
        }
    }
}

impl ActionRegistry {
    pub fn with_http_policy(policy: &HttpTargetPolicy) -> Self {
        Self {
            event_publisher: None,
            rust_handler: None,
            http_client: build_http_client(policy).expect("构建 SMW HTTP client 失败"),
            crash_after_external_action: None,
            crash_after_action_commit: None,
        }
    }
}

pub(crate) fn build_http_client(
    policy: &HttpTargetPolicy,
) -> Result<reqwest::Client, reqwest::Error> {
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(30));
    if !policy.allow_private_network {
        builder = builder.dns_resolver(Arc::new(PublicDnsResolver));
    }
    builder.build()
}

pub(crate) struct PublicDnsResolver;

impl reqwest::dns::Resolve for PublicDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let addresses = tokio::net::lookup_host(format!("{}:0", name.as_str()))
                .await
                .map_err(|error| Box::new(error) as Box<dyn std::error::Error + Send + Sync>)?
                .map(|address| address.ip())
                .collect::<Vec<_>>();
            if let Err(ip) = crate::http_security::all_addresses_public(addresses.iter().copied()) {
                return Err(format!("域名解析到内网/本机地址 {ip}，已被 SMW 网络策略拒绝").into());
            }
            if addresses.is_empty() {
                return Err("域名没有可用地址，已被 SMW 网络策略拒绝".into());
            }
            let addresses = addresses
                .into_iter()
                .map(|ip| std::net::SocketAddr::new(ip, 0))
                .collect::<Vec<_>>();
            Ok(Box::new(addresses.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// 补偿 LIFO 串行门控。只约束 job_kind=4 且能关联来源正向作业的记录：
/// 同一实例内，完成时间更晚（同时间按来源 ID）的补偿若仍未成功(3)或
/// 人工跳过(6)，当前补偿不能领取。普通动作和旧数据不受影响。
///
/// 该谓词同时用于候选查询和最终 UPDATE，避免只在应用层过滤造成并发绕过。
fn compensation_lifo_claim_guard() -> sea_orm::sea_query::SimpleExpr {
    Expr::cust(
        r#"(smw_job.job_kind <> 4
            OR (
                NOT EXISTS (
                    SELECT 1 FROM smw_job running
                    WHERE running.instance_id = smw_job.instance_id
                      AND running.job_kind = 4
                      AND running.job_status = 2
                )
                AND (
                    smw_job.compensation_for_job_id IS NULL
                    OR NOT EXISTS (
                        SELECT 1
                        FROM smw_job pred
                        JOIN smw_job pred_src ON pred_src.id = pred.compensation_for_job_id
                        JOIN smw_job cur_src ON cur_src.id = smw_job.compensation_for_job_id
                        WHERE pred.instance_id = smw_job.instance_id
                          AND pred.job_kind = 4
                          AND pred.compensation_for_job_id IS NOT NULL
                          AND pred.job_status NOT IN (3, 6)
                          AND (
                            (COALESCE(pred_src.finished_ms, pred_src.create_ms), pred_src.id)
                            >
                            (COALESCE(cur_src.finished_ms, cur_src.create_ms), cur_src.id)
                          )
                    )
                )
            ))"#,
    )
}

/// 补偿领取域锁。必须在任何候选/预查询之前获取，并与调用方事务一起
/// 提交或回滚。使用独立的双 int 命名空间，避免与定义目录锁碰撞。
async fn lock_compensation_claim_domain(
    tx: &sea_orm::DatabaseTransaction,
    _app_code: Option<&str>,
) -> Result<(), WorkflowError> {
    // 'SMW' 的 ASCII 作为高 32 位命名空间。global(None) 与 app 扫描可能
    // 同时处理同一实例，因此必须使用同一个低 32 位锁键；否则混跑会绕过
    // 检查+领取互斥。短领取事务串行，不影响外部动作并行执行。
    const NAMESPACE: i32 = 0x534D5700;
    const DOMAIN: i32 = 1;
    tx.execute_raw(sea_orm::Statement::from_sql_and_values(
        sea_orm::DatabaseBackend::Postgres,
        "SELECT pg_advisory_xact_lock($1, $2)",
        [NAMESPACE.into(), DOMAIN.into()],
    ))
    .await?;
    Ok(())
}

/// 调用方必须提供显式事务；函数不会提交，锁随外层事务结束释放。
pub async fn claim_due_jobs(
    db: &sea_orm::DatabaseTransaction,
    now_ms: i64,
    lease_until_ms: i64,
    owner: &str,
    limit: u64,
    app_code: Option<&str>,
) -> Result<Vec<smw_job::Model>, WorkflowError> {
    // 必须在任何候选查询之前锁定领取域，包括“当前为空”的查询；否则
    // 空预查询后另一事务新增/提交计划仍会形成未受保护的交错。
    lock_compensation_claim_domain(db, app_code).await?;
    let mut candidate_query = smw_job::Entity::find()
        .filter(smw_job::Column::JobStatus.is_in([JOB_PENDING, JOB_RETRY]))
        .filter(smw_job::Column::NextAttemptMs.lte(now_ms))
        .filter(compensation_lifo_claim_guard());
    if let Some(app_code) = app_code {
        candidate_query = candidate_query.filter(smw_job::Column::AppCode.eq(app_code));
    }
    let candidates = candidate_query
        .order_by_asc(smw_job::Column::NextAttemptMs)
        .order_by_asc(smw_job::Column::Id)
        .limit(limit)
        .all(db)
        .await?;
    let mut claimed = Vec::new();
    for job in candidates {
        let result = smw_job::Entity::update_many()
            .col_expr(smw_job::Column::JobStatus, Expr::value(JOB_RUNNING))
            .col_expr(smw_job::Column::LeaseOwner, Expr::value(owner))
            .col_expr(smw_job::Column::LeaseUntilMs, Expr::value(lease_until_ms))
            .col_expr(
                smw_job::Column::AttemptCount,
                Expr::value(job.attempt_count + 1),
            )
            .col_expr(
                smw_job::Column::StartedMs,
                Expr::value(job.started_ms.unwrap_or(now_ms)),
            )
            .col_expr(smw_job::Column::HeartbeatMs, Expr::value(now_ms))
            .col_expr(smw_job::Column::UpdateMs, Expr::value(now_ms))
            .filter(smw_job::Column::Id.eq(job.id))
            .filter(smw_job::Column::JobStatus.is_in([JOB_PENDING, JOB_RETRY]))
            .filter(smw_job::Column::NextAttemptMs.lte(now_ms))
            .filter(compensation_lifo_claim_guard())
            .exec(db)
            .await?;
        if result.rows_affected == 1
            && let Some(model) = smw_job::Entity::find_by_id(job.id).one(db).await?
        {
            claimed.push(model);
        }
    }
    Ok(claimed)
}

pub async fn reclaim_expired_jobs(
    db: &DatabaseConnection,
    now_ms: i64,
    limit: u64,
) -> Result<u64, WorkflowError> {
    let runtime = crate::runtime::WorkflowRuntime::new(
        crate::clock::SystemClock,
        crate::clock::IdWorkerGenerator,
    );
    reclaim_expired_jobs_with_runtime(db, &runtime, now_ms, limit).await
}

pub async fn reclaim_expired_jobs_with_runtime<C: Clock, I: IdGenerator>(
    db: &DatabaseConnection,
    runtime: &crate::runtime::WorkflowRuntime<C, I>,
    now_ms: i64,
    limit: u64,
) -> Result<u64, WorkflowError> {
    let jobs = smw_job::Entity::find()
        .filter(smw_job::Column::JobStatus.eq(JOB_RUNNING))
        .filter(smw_job::Column::LeaseUntilMs.lt(now_ms))
        .limit(limit)
        .all(db)
        .await?;
    let mut recovered = 0;
    for job in jobs {
        let dead = job.attempt_count >= job.max_attempts;
        let tx = db.begin().await?;
        let result = smw_job::Entity::update_many()
            .col_expr(
                smw_job::Column::JobStatus,
                Expr::value(if dead { JOB_DEAD_LETTER } else { JOB_RETRY }),
            )
            .col_expr(
                smw_job::Column::LeaseOwner,
                Expr::value(Option::<String>::None),
            )
            .col_expr(
                smw_job::Column::LeaseUntilMs,
                Expr::value(Option::<i64>::None),
            )
            .col_expr(
                smw_job::Column::ErrorClass,
                Expr::value(if dead {
                    Some("LEASE_EXPIRED".to_string())
                } else {
                    None::<String>
                }),
            )
            .col_expr(smw_job::Column::UpdateMs, Expr::value(now_ms))
            .filter(smw_job::Column::Id.eq(job.id))
            .filter(smw_job::Column::JobStatus.eq(JOB_RUNNING))
            .filter(smw_job::Column::LeaseUntilMs.lt(now_ms))
            .exec(&tx)
            .await?;
        if result.rows_affected == 1 && dead {
            let failure =
                ActionFailure::permanent("LEASE_EXPIRED", "动作租约过期且达到最大尝试次数");
            crate::failure::handle_action_failure(&tx, runtime, &job, &failure, now_ms).await?;
        }
        tx.commit().await?;
        recovered += result.rows_affected;
    }
    Ok(recovered)
}

/// 执行一批已到期作业。每个作业独立领取和提交结果，单个失败不阻塞同批其它作业。
pub async fn scan_once<C: Clock, I: IdGenerator>(
    db: &DatabaseConnection,
    clock: &C,
    ids: &I,
    registry: &ActionRegistry,
    config: &ActionWorkerConfig,
) -> Result<ActionScanReport, WorkflowError> {
    let now = clock.now_ms();
    let mut report = ActionScanReport::default();
    let mut pending_result_query = smw_job::Entity::find()
        .filter(smw_job::Column::JobStatus.eq(JOB_RESULT_EVENT_PENDING))
        .filter(smw_job::Column::NextAttemptMs.lte(now));
    if let Some(app_code) = config.app_code.as_deref() {
        pending_result_query = pending_result_query.filter(smw_job::Column::AppCode.eq(app_code));
    }
    let pending_results = pending_result_query
        .limit(config.batch_size)
        .all(db)
        .await?;
    for job in pending_results {
        match dispatch_result_event(db, clock, ids, &job).await {
            Ok(true) => report.succeeded += 1,
            Ok(false) => {
                report.dead_letter += 1;
                tracing::error!(
                    job_id = job.id,
                    "结果事件触发 StepLimit；作业已死信，等待人工 Unstick/重试"
                );
            }
            Err(error) if is_result_event_fenced(&error) => {
                report.result_fenced += 1;
                tracing::warn!(job_id = job.id, error = %error, "结果事件回灌的预期状态已变化；放弃本次回灌，不覆盖当前作业");
            }
            Err(error) => {
                if mark_result_event_retry(db, &job, clock.now_ms(), &sanitize(&error.to_string()))
                    .await?
                {
                    report.retry += 1;
                } else {
                    report.result_fenced += 1;
                    tracing::warn!(
                        job_id = job.id,
                        "结果事件失败后的退避更新被状态围栏拒绝；不覆盖当前作业"
                    );
                }
            }
        }
    }
    let claim_tx = db.begin().await?;
    let jobs = claim_due_jobs(
        &claim_tx,
        now,
        now + config.lease_duration.as_millis() as i64,
        &config.worker_id,
        config.batch_size,
        config.app_code.as_deref(),
    )
    .await?;
    claim_tx.commit().await?;
    report.claimed = jobs.len();
    for job in jobs {
        let started = clock.now_ms();
        let attempt_id = ids.next_id()? as i64;
        let attempt_no = job.attempt_count;
        let request = ActionRequest {
            payload: job.request_json.clone().unwrap_or_else(|| json!({})),
            idempotency_key: job.idempotency_key.clone(),
            job: job.clone(),
        };
        let result = execute_job(registry, config, &request).await;
        if registry
            .crash_after_external_action
            .as_ref()
            .is_some_and(|should_crash| should_crash(&request))
        {
            panic!("SMW_TEST_CRASH_AFTER_EXTERNAL_ACTION");
        }
        let result = apply_success_condition(db, &job, result).await;
        let finished = clock.now_ms();
        let mut result_event_job: Option<smw_job::Model> = None;
        let mut failure_step_limit = false;
        let runtime = crate::runtime::WorkflowRuntime::new(clock, ids);
        let tx = db.begin().await?;
        let outcome = async {
            insert_attempt(
                &tx,
                attempt_id,
                &job,
                attempt_no,
                &config.worker_id,
                started,
                finished,
                &result,
            )
            .await?;
            match result {
                Ok(execution) => {
                    let needs_result_event = job.result_event.is_some();
                    let response_json = execution.response_json.clone();
                    let response_status = execution.response_status;
                    mark_succeeded(&tx, &job, execution, finished, needs_result_event).await?;
                    report.succeeded += 1;
                    if needs_result_event {
                        let mut pending = job.clone();
                        pending.job_status = JOB_RESULT_EVENT_PENDING;
                        pending.response_json = Some(response_json);
                        pending.response_status = response_status;
                        pending.lease_owner = None;
                        pending.lease_until_ms = None;
                        pending.heartbeat_ms = None;
                        pending.next_attempt_ms = Some(finished);
                        pending.finished_ms = Some(finished);
                        pending.update_ms = finished;
                        result_event_job = Some(pending);
                    }
                }
                Err(failure) => {
                    let policy = retry_policy(&job, config);
                    let dead = !failure.retryable || job.attempt_count >= job.max_attempts;
                    if dead {
                        mark_dead_letter(&tx, &job, &failure, finished).await?;
                        report.dead_letter += 1;
                        match crate::failure::handle_action_failure(
                            &tx, &runtime, &job, &failure, finished,
                        )
                        .await
                        {
                            Ok(crate::failure::FailureDisposition::StepLimit) => {
                                failure_step_limit = true;
                            }
                            Ok(_) => {}
                            Err(error) => return Err(error),
                        }
                    } else {
                        let delay = retry_delay_ms(&policy, job.attempt_count as u32, 1.0) as i64;
                        mark_retry(&tx, &job, &failure, finished, delay).await?;
                        report.retry += 1;
                    }
                }
            }
            Ok::<(), WorkflowError>(())
        }
        .await;
        match outcome {
            Ok(()) => {
                tx.commit().await?;
                if failure_step_limit {
                    tracing::error!(
                        job_id = job.id,
                        instance_id = job.instance_id,
                        "失败事件触发自动转移上限；作业已死信，实例 stuck"
                    );
                }
                if registry
                    .crash_after_action_commit
                    .as_ref()
                    .is_some_and(|should_crash| should_crash(&job))
                {
                    panic!("SMW_TEST_CRASH_AFTER_ACTION_COMMIT");
                }
                if let Some(pending_job) = result_event_job.as_ref() {
                    match dispatch_result_event(db, clock, ids, pending_job).await {
                        Ok(true) => {}
                        Ok(false) => {
                            tracing::error!(
                                job_id = job.id,
                                "结果事件触发 StepLimit；作业已转死信，不再自动重投"
                            );
                        }
                        Err(error) if is_result_event_fenced(&error) => {
                            report.result_fenced += 1;
                            tracing::warn!(job_id = job.id, error = %error, "动作已提交，但结果事件回灌被状态围栏拒绝；不覆盖当前作业");
                        }
                        Err(error) => {
                            tracing::warn!(job_id = job.id, error = %error, "动作已成功，但结果事件尚未回灌；后台将重试回灌");
                            if !mark_result_event_retry(
                                db,
                                pending_job,
                                clock.now_ms(),
                                &sanitize(&error.to_string()),
                            )
                            .await?
                            {
                                report.result_fenced += 1;
                                tracing::warn!(
                                    job_id = job.id,
                                    "结果事件失败后的退避更新被状态围栏拒绝；不覆盖当前作业"
                                );
                            }
                        }
                    }
                }
            }
            Err(error) => {
                let _ = tx.rollback().await;
                if is_lease_lost(&error) {
                    report.lease_lost += 1;
                    tracing::warn!(
                        job_id = job.id,
                        instance_id = job.instance_id,
                        owner = %config.worker_id,
                        expected_attempt = job.attempt_count,
                        error = %error,
                        "旧执行者结果未通过租约/状态 fencing；attempt 与失败收敛已随结果事务回滚，不会重跑当前 handler"
                    );
                } else {
                    tracing::error!(job_id = job.id, error = %error, "动作结果事务失败；事务已回滚，租约到期后将恢复");
                }
            }
        }
    }
    Ok(report)
}

async fn dispatch_result_event<C: Clock, I: IdGenerator>(
    db: &DatabaseConnection,
    clock: &C,
    ids: &I,
    job: &smw_job::Model,
) -> Result<bool, WorkflowError> {
    let event = job
        .result_event
        .as_deref()
        .ok_or_else(|| WorkflowError::InvalidDefinition("结果事件回灌缺少 result_event".into()))?;
    let runtime = crate::runtime::WorkflowRuntime::new(clock, ids);
    let tx = db.begin().await?;

    // 锁定作业后重新校验回灌令牌。人工状态变更或另一回灌者已完成时，
    // 不得插入新的结果命令，更不能在事件处理后按 job ID 覆盖终态。
    let current = lock_result_event_job(&tx, job.id).await?;
    if !result_event_token_matches(&current, job) {
        let _ = tx.rollback().await;
        return Err(result_event_fenced_error(job, current.as_ref()));
    }

    let base_command_id = format!("job:{}:result", job.id);
    let command_id =
        store::step_limit_recovery_command_id(&tx, &job.app_code, &base_command_id).await?;
    let result = runtime
        .send_event_with_source(
            &tx,
            &job.app_code,
            job.instance_id,
            crate::runtime::SendEventCommand {
                command_id,
                event: event.to_string(),
                event_payload: job.response_json.clone().unwrap_or_else(|| json!({})),
                command_payload: json!({"source": "action_result", "job_id": job.id.to_string()}),
                expected_revision: None,
            },
            &crate::actor::ActorContext::user(0),
            "action_result",
        )
        .await;
    let step_limit = match result {
        Ok(_) => false,
        Err(error) if error.is_step_limit() => true,
        Err(error) => {
            let _ = tx.rollback().await;
            return Err(error);
        }
    };

    let now = clock.now_ms();
    let next_status = if step_limit {
        JOB_DEAD_LETTER
    } else {
        JOB_SUCCEEDED
    };
    // finished_ms 记录首次外部动作成功时间，也是补偿 LIFO 的稳定依据；
    // 结果事件无论成功还是再次 StepLimit 都不能用回灌时间覆盖它。
    let finished_ms = job.finished_ms.or(Some(now));
    let changed = smw_job::Entity::update_many()
        .col_expr(smw_job::Column::JobStatus, Expr::value(next_status))
        .col_expr(
            smw_job::Column::NextAttemptMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(smw_job::Column::FinishedMs, Expr::value(finished_ms))
        .col_expr(
            smw_job::Column::ErrorClass,
            if step_limit {
                Expr::value(Some("RESULT_EVENT_STEP_LIMIT".to_string()))
            } else {
                Expr::value(Option::<String>::None)
            },
        )
        .col_expr(
            smw_job::Column::ErrorDetail,
            if step_limit {
                Expr::value(Some("结果事件触发自动转移上限".to_string()))
            } else {
                Expr::value(Option::<String>::None)
            },
        )
        .col_expr(smw_job::Column::UpdateMs, Expr::value(now))
        .filter(smw_job::Column::Id.eq(job.id))
        .filter(smw_job::Column::JobStatus.eq(JOB_RESULT_EVENT_PENDING))
        .filter(smw_job::Column::AttemptCount.eq(job.attempt_count))
        .filter(smw_job::Column::UpdateMs.eq(job.update_ms))
        .filter(smw_job::Column::FinishedMs.eq(job.finished_ms))
        .exec(&tx)
        .await?;
    if changed.rows_affected != 1 {
        let _ = tx.rollback().await;
        return Err(result_event_fenced_error(job, None));
    }

    // 成功/StepLimit 命令、实例诊断与作业终态一起提交，避免崩溃后出现
    // “stuck/失败命令已提交但作业仍为 status=8”或反向的不一致。
    tx.commit().await?;
    Ok(!step_limit)
}

/// 集成测试用于注入“读取 status=8 后、回灌前状态被改变”的陈旧快照。
#[doc(hidden)]
pub async fn dispatch_result_event_for_test<C: Clock, I: IdGenerator>(
    db: &DatabaseConnection,
    clock: &C,
    ids: &I,
    job: &smw_job::Model,
) -> Result<bool, WorkflowError> {
    dispatch_result_event(db, clock, ids, job).await
}

async fn lock_result_event_job<C: ConnectionTrait>(
    db: &C,
    job_id: i64,
) -> Result<Option<smw_job::Model>, WorkflowError> {
    let statement = Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        "SELECT * FROM smw_job WHERE id = $1 FOR UPDATE",
        [job_id.into()],
    );
    smw_job::Entity::find()
        .from_raw_sql(statement)
        .one(db)
        .await
        .map_err(WorkflowError::from)
}

fn result_event_token_matches(current: &Option<smw_job::Model>, expected: &smw_job::Model) -> bool {
    current.as_ref().is_some_and(|current| {
        current.id == expected.id
            && current.job_status == JOB_RESULT_EVENT_PENDING
            && current.attempt_count == expected.attempt_count
            && current.update_ms == expected.update_ms
            && current.finished_ms == expected.finished_ms
    })
}

fn result_event_fenced_error(
    expected: &smw_job::Model,
    current: Option<&smw_job::Model>,
) -> WorkflowError {
    let current_state = current
        .map(|row| {
            format!(
                "status={}, attempt_count={}, update_ms={}, finished_ms={:?}",
                row.job_status, row.attempt_count, row.update_ms, row.finished_ms
            )
        })
        .unwrap_or_else(|| "missing".into());
    WorkflowError::InvalidInstanceState(format!(
        "RESULT_EVENT_FENCED: 作业 {} 的结果回灌预期 status=8, attempt_count={}, update_ms={}, finished_ms={:?}；当前 {current_state}",
        expected.id, expected.attempt_count, expected.update_ms, expected.finished_ms
    ))
}

fn is_result_event_fenced(error: &WorkflowError) -> bool {
    matches!(
        error,
        WorkflowError::InvalidInstanceState(message)
            if message.starts_with("RESULT_EVENT_FENCED:")
    )
}

/// 仅当作业仍是本次待回灌版本时记录退避；返回 false 表示状态已被 fenced。
async fn mark_result_event_retry<C: ConnectionTrait>(
    db: &C,
    job: &smw_job::Model,
    now: i64,
    error: &str,
) -> Result<bool, WorkflowError> {
    let changed = smw_job::Entity::update_many()
        .col_expr(
            smw_job::Column::JobStatus,
            Expr::value(JOB_RESULT_EVENT_PENDING),
        )
        .col_expr(smw_job::Column::NextAttemptMs, Expr::value(now + 1_000))
        .col_expr(
            smw_job::Column::ErrorClass,
            Expr::value(Some("RESULT_EVENT_PENDING".to_string())),
        )
        .col_expr(
            smw_job::Column::ErrorDetail,
            Expr::value(Some(truncate(error, 2_000))),
        )
        .col_expr(smw_job::Column::UpdateMs, Expr::value(now))
        .filter(smw_job::Column::Id.eq(job.id))
        .filter(smw_job::Column::JobStatus.eq(JOB_RESULT_EVENT_PENDING))
        .filter(smw_job::Column::AttemptCount.eq(job.attempt_count))
        .filter(smw_job::Column::UpdateMs.eq(job.update_ms))
        .filter(smw_job::Column::FinishedMs.eq(job.finished_ms))
        .exec(db)
        .await?;
    Ok(changed.rows_affected == 1)
}

/// HTTP 状态成功只是传输层结论；定义了 success_condition 时还必须满足业务条件。
/// 补偿作业沿用补偿动作自身的定义，但不重新套用正向动作的结果条件。
async fn apply_success_condition(
    db: &DatabaseConnection,
    job: &smw_job::Model,
    result: Result<ActionExecution, ActionFailure>,
) -> Result<ActionExecution, ActionFailure> {
    let Ok(execution) = result else {
        return result;
    };
    if job.job_kind == 4 {
        return Ok(execution);
    }
    let Some(action_id) = job.action_id.as_deref() else {
        return Ok(execution);
    };
    let definition =
        smw_api::mo::smw_definition_version::Entity::find_by_id(job.definition_version_id)
            .one(db)
            .await
            .map_err(|error| {
                ActionFailure::retryable(
                    "ACTION_DEFINITION_READ",
                    format!("读取动作定义失败：{error}"),
                )
            })?
            .ok_or_else(|| {
                ActionFailure::permanent(
                    "ACTION_DEFINITION_MISSING",
                    format!("动作绑定的定义版本 {} 不存在", job.definition_version_id),
                )
            })?;
    let definition: smw_core::model::ProcessDefinition =
        serde_json::from_value(definition.definition_json).map_err(|error| {
            ActionFailure::permanent(
                "ACTION_DEFINITION_INVALID",
                format!("动作定义无法反序列化：{error}"),
            )
        })?;
    let Some(condition) = definition
        .actions
        .iter()
        .find(|action| action.id == action_id)
        .and_then(|action| action.success_condition.as_ref())
    else {
        return Ok(execution);
    };
    // HTTP 执行记录外层含 status/headers/body；条件中的 response 只暴露响应体。
    // Rust 动作没有这层封装，直接把处理器返回 JSON 作为 response。
    let condition_response = execution
        .response_status
        .and_then(|_| execution.response_json.get("body"))
        .unwrap_or(&execution.response_json);
    match crate::action_template::evaluate_success_condition(
        condition,
        condition_response,
        execution.response_status,
    ) {
        Ok(true) => Ok(execution),
        Ok(false) => Err(ActionFailure {
            retryable: true,
            class: "SUCCESS_CONDITION_NOT_MET".into(),
            detail: "动作响应未满足成功条件".into(),
            response_status: execution.response_status,
            response_json: Some(execution.response_json),
        }),
        Err(error) => Err(ActionFailure {
            retryable: false,
            class: "SUCCESS_CONDITION_INVALID".into(),
            detail: format!("成功条件无法求值：{error}"),
            response_status: execution.response_status,
            response_json: Some(execution.response_json),
        }),
    }
}

async fn execute_job(
    registry: &ActionRegistry,
    config: &ActionWorkerConfig,
    request: &ActionRequest,
) -> Result<ActionExecution, ActionFailure> {
    // 补偿作业创建时已把目标动作的 method/URL/handler/subject 物化到作业行，
    // handler_code 的内部前缀仅用于选择执行器，不冒充业务 Rust handler。
    let execution_kind = if request.job.job_kind == 4 {
        match request.job.handler_code.as_deref() {
            Some("__compensation_event") => 2,
            Some("__compensation_http") => 1,
            _ => 3,
        }
    } else {
        request.job.job_kind
    };
    match execution_kind {
        1 => execute_http(registry, config, request).await,
        2 => {
            let publisher = registry.event_publisher.as_ref().ok_or_else(|| {
                ActionFailure::permanent("EVENT_PUBLISHER_MISSING", "未配置持久化事件发布器")
            })?;
            let subject = request.job.request_url.as_deref().ok_or_else(|| {
                ActionFailure::permanent("EVENT_SUBJECT_MISSING", "事件动作缺少 subject")
            })?;
            publisher
                .publish(subject, &request.payload, &request.idempotency_key)
                .await
                .map_err(|error| {
                    ActionFailure::retryable(
                        "EVENT_PUBLISH_FAILED",
                        sanitize(&sanitize(&error.to_string())),
                    )
                })?;
            Ok(ActionExecution {
                response_json: json!({"published": true, "subject": subject}),
                response_status: None,
            })
        }
        3 => {
            let handler = registry.rust_handler.as_ref().ok_or_else(|| {
                ActionFailure::permanent("HANDLER_NOT_FOUND", "未注册 Rust 动作处理器")
            })?;
            handler.execute(request).await
        }
        other => Err(ActionFailure::permanent(
            "UNSUPPORTED_JOB_KIND",
            format!("暂不支持作业类型 {other}"),
        )),
    }
}

async fn execute_http(
    registry: &ActionRegistry,
    config: &ActionWorkerConfig,
    request: &ActionRequest,
) -> Result<ActionExecution, ActionFailure> {
    let url = request
        .job
        .request_url
        .as_deref()
        .ok_or_else(|| ActionFailure::permanent("HTTP_URL_MISSING", "HTTP 动作缺少 URL"))?;
    validate_url(url, &config.http_policy)
        .map_err(|error| ActionFailure::permanent("HTTP_TARGET_FORBIDDEN", error.to_string()))?;
    let method = request.job.method.as_deref().unwrap_or("POST");
    let method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|_| {
        ActionFailure::permanent("HTTP_METHOD_INVALID", format!("非法 HTTP 方法 {method}"))
    })?;
    if !matches!(
        method,
        reqwest::Method::GET
            | reqwest::Method::POST
            | reqwest::Method::PUT
            | reqwest::Method::PATCH
            | reqwest::Method::DELETE
    ) {
        return Err(ActionFailure::permanent(
            "HTTP_METHOD_FORBIDDEN",
            "不支持的 HTTP 方法",
        ));
    }
    let timeout = Duration::from_millis(request.job.timeout_ms.max(1) as u64);
    let mut response = registry
        .http_client
        .request(method, url)
        .timeout(timeout)
        .header("Idempotency-Key", &request.idempotency_key)
        .header("X-SMW-Instance-Id", request.job.instance_id.to_string())
        .header("X-SMW-Job-Id", request.job.id.to_string())
        .json(&request.payload)
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                ActionFailure::retryable("HTTP_TIMEOUT", "HTTP 动作执行超时")
            } else {
                ActionFailure::retryable("HTTP_TRANSPORT", sanitize(&sanitize(&error.to_string())))
            }
        })?;
    let status = response.status().as_u16();
    let headers = response
        .headers()
        .iter()
        .filter(|(name, _)| !matches!(name.as_str(), "authorization" | "cookie" | "set-cookie"))
        .take(30)
        .map(|(name, value)| {
            (
                name.to_string(),
                value.to_str().unwrap_or("<non-utf8>").to_string(),
            )
        })
        .collect::<BTreeMap<_, _>>();
    let max_bytes = config.http_policy.max_response_bytes;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| {
        ActionFailure::retryable(
            "HTTP_RESPONSE_READ",
            sanitize(&sanitize(&error.to_string())),
        )
    })? {
        if bytes.len().saturating_add(chunk.len()) > max_bytes {
            // 立即终止读取并释放连接，不能先把完整超大响应缓冲进内存。
            return Err(ActionFailure {
                retryable: false,
                class: "RESPONSE_TOO_LARGE".into(),
                detail: format!("响应超过 {max_bytes} 字节"),
                response_status: Some(status as i32),
                response_json: None,
            });
        }
        bytes.extend_from_slice(&chunk);
    }
    let body: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| {
        json!({
            "body_preview": String::from_utf8_lossy(&bytes).chars().take(4_000).collect::<String>()
        })
    });
    let disposition = http_disposition(status);
    match disposition {
        AttemptDisposition::Success => Ok(ActionExecution {
            response_json: json!({"status": status, "headers": headers, "body": body}),
            response_status: Some(status as i32),
        }),
        AttemptDisposition::Retryable => Err(ActionFailure {
            retryable: true,
            class: format!("HTTP_{status}"),
            detail: format!("可重试 HTTP 状态 {status}"),
            response_status: Some(status as i32),
            response_json: Some(body),
        }),
        AttemptDisposition::PermanentFailure => Err(ActionFailure {
            retryable: false,
            class: format!("HTTP_{status}"),
            detail: format!("不可重试 HTTP 状态 {status}"),
            response_status: Some(status as i32),
            response_json: Some(body),
        }),
    }
}

fn retry_policy(job: &smw_job::Model, config: &ActionWorkerConfig) -> RetryPolicy {
    RetryPolicy {
        max_attempts: job.max_attempts.max(1) as u32,
        initial_backoff_ms: config.retry_initial_backoff.as_millis() as u64,
        max_backoff_ms: config.retry_max_backoff.as_millis() as u64,
        multiplier: 2.0,
        jitter: false,
    }
}

#[allow(clippy::too_many_arguments)]
async fn insert_attempt<C: ConnectionTrait>(
    db: &C,
    id: i64,
    job: &smw_job::Model,
    attempt_no: i32,
    worker_id: &str,
    started: i64,
    finished: i64,
    result: &Result<ActionExecution, ActionFailure>,
) -> Result<(), WorkflowError> {
    let sensitive_paths = store::load_version_by_id(db, job.definition_version_id)
        .await
        .map(|(_version, definition)| definition.variables.sensitive_paths)
        .unwrap_or_default();
    let redact_json = |mut value: Value| {
        crate::redaction::redact_json(&mut value, &sensitive_paths);
        value
    };
    let (status, http_status, error_class, error_detail, response) = match result {
        Ok(execution) => (
            1,
            execution.response_status,
            None,
            None,
            Some(redact_json(execution.response_json.clone())),
        ),
        Err(failure) => (
            if failure.retryable { 2 } else { 3 },
            failure.response_status,
            Some(failure.class.clone()),
            Some(truncate(
                &crate::redaction::redact_text(&failure.detail),
                2_000,
            )),
            failure.response_json.clone().map(redact_json),
        ),
    };
    smw_job_attempt::ActiveModel {
        id: sea_orm::ActiveValue::Set(id),
        job_id: sea_orm::ActiveValue::Set(job.id),
        attempt_no: sea_orm::ActiveValue::Set(attempt_no),
        attempt_status: sea_orm::ActiveValue::Set(status),
        worker_id: sea_orm::ActiveValue::Set(Some(worker_id.into())),
        started_ms: sea_orm::ActiveValue::Set(started),
        ended_ms: sea_orm::ActiveValue::Set(Some(finished)),
        duration_ms: sea_orm::ActiveValue::Set(Some(
            (finished - started).clamp(0, i32::MAX as i64) as i32,
        )),
        http_status: sea_orm::ActiveValue::Set(http_status),
        error_class: sea_orm::ActiveValue::Set(error_class),
        error_detail: sea_orm::ActiveValue::Set(error_detail),
        request_headers_json: sea_orm::ActiveValue::Set(Some(
            json!({"Idempotency-Key": job.idempotency_key}),
        )),
        request_json: sea_orm::ActiveValue::Set(job.request_json.clone().map(&redact_json)),
        response_headers_json: sea_orm::ActiveValue::Set(None),
        response_json: sea_orm::ActiveValue::Set(response),
        trace_id: sea_orm::ActiveValue::Set(job.trace_id.clone()),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(started),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(finished),
    }
    .insert(db)
    .await?;
    Ok(())
}

async fn mark_succeeded<C: ConnectionTrait>(
    db: &C,
    job: &smw_job::Model,
    execution: ActionExecution,
    now: i64,
    result_event_pending: bool,
) -> Result<(), WorkflowError> {
    let result = smw_job::Entity::update_many()
        .col_expr(
            smw_job::Column::JobStatus,
            Expr::value(if result_event_pending {
                JOB_RESULT_EVENT_PENDING
            } else {
                JOB_SUCCEEDED
            }),
        )
        .col_expr(
            smw_job::Column::NextAttemptMs,
            if result_event_pending {
                Expr::value(now)
            } else {
                Expr::value(Option::<i64>::None)
            },
        )
        .col_expr(
            smw_job::Column::LeaseOwner,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            smw_job::Column::LeaseUntilMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            smw_job::Column::HeartbeatMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(smw_job::Column::FinishedMs, Expr::value(now))
        .col_expr(
            smw_job::Column::ResponseJson,
            Expr::value(Some(execution.response_json)),
        )
        .col_expr(
            smw_job::Column::ResponseStatus,
            Expr::value(execution.response_status),
        )
        .col_expr(
            smw_job::Column::ErrorClass,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            smw_job::Column::ErrorDetail,
            Expr::value(Option::<String>::None),
        )
        .col_expr(smw_job::Column::UpdateMs, Expr::value(now))
        .filter(smw_job::Column::Id.eq(job.id))
        .filter(smw_job::Column::JobStatus.eq(JOB_RUNNING))
        .filter(smw_job::Column::LeaseOwner.eq(job.lease_owner.clone()))
        .filter(smw_job::Column::LeaseUntilMs.eq(job.lease_until_ms))
        .filter(smw_job::Column::AttemptCount.eq(job.attempt_count))
        .exec(db)
        .await?;
    ensure_execution_fence(job, "成功", result.rows_affected)
}

fn ensure_execution_fence(
    job: &smw_job::Model,
    outcome: &str,
    rows_affected: u64,
) -> Result<(), WorkflowError> {
    if rows_affected == 1 {
        return Ok(());
    }
    Err(WorkflowError::InvalidInstanceState(format!(
        "ACTION_LEASE_LOST: 作业 {job_id} 的{outcome}结果未通过执行 fencing（rows_affected={rows_affected}）；预期 id + status=2 + lease_owner={owner:?} + lease_until_ms={until:?} + attempt_count={attempt}。租约可能已过期并被回收，本次 attempt、结果与失败收敛必须回滚",
        job_id = job.id,
        owner = job.lease_owner,
        until = job.lease_until_ms,
        attempt = job.attempt_count,
    )))
}

fn is_lease_lost(error: &WorkflowError) -> bool {
    matches!(
        error,
        WorkflowError::InvalidInstanceState(message) if message.starts_with("ACTION_LEASE_LOST:")
    )
}

async fn mark_retry<C: ConnectionTrait>(
    db: &C,
    job: &smw_job::Model,
    failure: &ActionFailure,
    now: i64,
    delay_ms: i64,
) -> Result<(), WorkflowError> {
    let result = smw_job::Entity::update_many()
        .col_expr(smw_job::Column::JobStatus, Expr::value(JOB_RETRY))
        .col_expr(
            smw_job::Column::LeaseOwner,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            smw_job::Column::LeaseUntilMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(smw_job::Column::NextAttemptMs, Expr::value(now + delay_ms))
        .col_expr(smw_job::Column::BackoffMs, Expr::value(delay_ms))
        .col_expr(
            smw_job::Column::ErrorClass,
            Expr::value(Some(failure.class.clone())),
        )
        .col_expr(
            smw_job::Column::ErrorDetail,
            Expr::value(Some(truncate(&failure.detail, 2_000))),
        )
        .col_expr(
            smw_job::Column::ResponseStatus,
            Expr::value(failure.response_status),
        )
        .col_expr(
            smw_job::Column::ResponseJson,
            Expr::value(failure.response_json.clone()),
        )
        .col_expr(smw_job::Column::UpdateMs, Expr::value(now))
        .filter(smw_job::Column::Id.eq(job.id))
        .filter(smw_job::Column::JobStatus.eq(JOB_RUNNING))
        .filter(smw_job::Column::LeaseOwner.eq(job.lease_owner.clone()))
        .filter(smw_job::Column::LeaseUntilMs.eq(job.lease_until_ms))
        .filter(smw_job::Column::AttemptCount.eq(job.attempt_count))
        .exec(db)
        .await?;
    ensure_execution_fence(job, "重试", result.rows_affected)
}

async fn mark_dead_letter<C: ConnectionTrait>(
    db: &C,
    job: &smw_job::Model,
    failure: &ActionFailure,
    now: i64,
) -> Result<(), WorkflowError> {
    let result = smw_job::Entity::update_many()
        .col_expr(smw_job::Column::JobStatus, Expr::value(JOB_DEAD_LETTER))
        .col_expr(
            smw_job::Column::LeaseOwner,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            smw_job::Column::LeaseUntilMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(smw_job::Column::FinishedMs, Expr::value(now))
        .col_expr(
            smw_job::Column::ErrorClass,
            Expr::value(Some(failure.class.clone())),
        )
        .col_expr(
            smw_job::Column::ErrorDetail,
            Expr::value(Some(truncate(&failure.detail, 2_000))),
        )
        .col_expr(
            smw_job::Column::ResponseStatus,
            Expr::value(failure.response_status),
        )
        .col_expr(
            smw_job::Column::ResponseJson,
            Expr::value(failure.response_json.clone()),
        )
        .col_expr(smw_job::Column::UpdateMs, Expr::value(now))
        .filter(smw_job::Column::Id.eq(job.id))
        .filter(smw_job::Column::JobStatus.eq(JOB_RUNNING))
        .filter(smw_job::Column::LeaseOwner.eq(job.lease_owner.clone()))
        .filter(smw_job::Column::LeaseUntilMs.eq(job.lease_until_ms))
        .filter(smw_job::Column::AttemptCount.eq(job.attempt_count))
        .exec(db)
        .await?;
    ensure_execution_fence(job, "死信", result.rows_affected)
}

fn sanitize(error: &str) -> String {
    // reqwest 错误通常不含 header；仍移除 URL 用户信息和常见敏感键，防止
    // 未来错误文本带入凭据。完整请求头永不写入 attempt。
    truncate(&crate::redaction::redact_text(error), 2_000)
}

fn truncate(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &value[..end])
}

/// 锁定人工运维目标。顺序固定为 job → instance，与结果回灌一致；
/// 返回的是锁内当前行，避免调用方用等待实例锁前的旧状态做更新。
pub async fn lock_job_for_admin<C: ConnectionTrait>(
    db: &C,
    job_id: i64,
) -> Result<Option<smw_job::Model>, WorkflowError> {
    let statement = sea_orm::Statement::from_sql_and_values(
        sea_orm::DatabaseBackend::Postgres,
        "SELECT * FROM smw_job WHERE id = $1 FOR UPDATE",
        [job_id.into()],
    );
    smw_job::Entity::find()
        .from_raw_sql(statement)
        .one(db)
        .await
        .map_err(WorkflowError::from)
}

/// 人工重试死信：保留原幂等键与 attempt 历史，从下一次尝试继续。
/// 调用方必须处于事务中；job 行锁一直持有到运维审计和提交完成。
pub async fn retry_job<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    job_id: i64,
    now_ms: i64,
) -> Result<smw_job::Model, WorkflowError> {
    let job = lock_job_for_admin(db, job_id)
        .await?
        .ok_or_else(|| WorkflowError::Other(anyhow::anyhow!("作业不存在: {job_id}")))?;
    if job.app_code != app_code {
        return Err(WorkflowError::AppDomainForbidden(app_code.into()));
    }
    let instance = store::lock_instance(db, job.instance_id).await?;
    if matches!(instance.instance_status, 3 | 4 | 5 | 6) {
        return Err(WorkflowError::InvalidInstanceState(format!(
            "终态实例 {}（status={}）不能重试作业 {}；请通过新命令/新实例重新驱动业务",
            instance.id, instance.instance_status, job_id
        )));
    }
    if !matches!(job.job_status, JOB_DEAD_LETTER | JOB_RETRY) {
        return Err(WorkflowError::InvalidInstanceState(format!(
            "作业状态 {} 不允许重试",
            job.job_status
        )));
    }
    // 动作已经成功、仅结果事件回灌超限时，人工重试只重新回灌保存的响应，
    // 不再次执行外部副作用。普通动作失败仍走原幂等执行/退避路径。
    let result_event_recovery = job.error_class.as_deref() == Some("RESULT_EVENT_STEP_LIMIT")
        && job.response_json.is_some();
    let updated = smw_job::Entity::update_many()
        .col_expr(
            smw_job::Column::JobStatus,
            Expr::value(if result_event_recovery {
                JOB_RESULT_EVENT_PENDING
            } else {
                JOB_PENDING
            }),
        )
        .col_expr(smw_job::Column::NextAttemptMs, Expr::value(now_ms))
        .col_expr(
            smw_job::Column::LeaseOwner,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            smw_job::Column::LeaseUntilMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            smw_job::Column::FinishedMs,
            if result_event_recovery {
                // finished_ms 同时是首次外部动作成功时间和补偿 LIFO 依据，
                // 结果回灌重试不能清空或推迟它。
                Expr::col(smw_job::Column::FinishedMs).into()
            } else {
                Expr::value(Option::<i64>::None)
            },
        )
        .col_expr(
            smw_job::Column::ErrorClass,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            smw_job::Column::ErrorDetail,
            Expr::value(Option::<String>::None),
        )
        .col_expr(smw_job::Column::UpdateMs, Expr::value(now_ms))
        .filter(smw_job::Column::Id.eq(job_id))
        .filter(smw_job::Column::JobStatus.is_in([JOB_DEAD_LETTER, JOB_RETRY]))
        .filter(smw_job::Column::AttemptCount.eq(job.attempt_count))
        .filter(smw_job::Column::UpdateMs.eq(job.update_ms))
        .exec(db)
        .await?;
    if updated.rows_affected != 1 {
        return Err(WorkflowError::InvalidInstanceState(format!(
            "JOB_ADMIN_FENCED: 作业 {job_id} 在人工重试期间已被其他执行者改变"
        )));
    }
    smw_job::Entity::find_by_id(job_id)
        .one(db)
        .await?
        .ok_or_else(|| WorkflowError::Other(anyhow::anyhow!("作业不存在: {job_id}")))
}

/// 人工跳过只适用于失败/死信作业；成功作业不可跳过，避免掩盖已发生副作用。
pub async fn skip_job<C: ConnectionTrait>(
    db: &C,
    app_code: &str,
    job_id: i64,
    now_ms: i64,
) -> Result<(), WorkflowError> {
    let job = lock_job_for_admin(db, job_id)
        .await?
        .ok_or_else(|| WorkflowError::Other(anyhow::anyhow!("作业不存在: {job_id}")))?;
    if job.app_code != app_code {
        return Err(WorkflowError::AppDomainForbidden(app_code.into()));
    }
    let instance = store::lock_instance(db, job.instance_id).await?;
    if matches!(instance.instance_status, 3 | 4 | 5 | 6) {
        return Err(WorkflowError::InvalidInstanceState(format!(
            "终态实例 {}（status={}）不能跳过作业 {}；终态历史必须保留失败作业证据",
            instance.id, instance.instance_status, job_id
        )));
    }
    if job.error_class.as_deref() == Some("RESULT_EVENT_STEP_LIMIT")
        && job.response_json.is_some()
    {
        // 外部动作已经成功，只是结果事件超限。普通 skip 会改写 finished_ms
        // 并把它从补偿完成集合排除；只能重试结果回灌或走显式补偿流程。
        return Err(WorkflowError::InvalidInstanceState(format!(
            "作业 {job_id} 的外部动作已成功，仅结果事件回灌失败；不能普通跳过，请重试结果回灌或通过显式补偿流程处理"
        )));
    }
    let result = smw_job::Entity::update_many()
        .col_expr(smw_job::Column::JobStatus, Expr::value(JOB_SKIPPED))
        .col_expr(smw_job::Column::FinishedMs, Expr::value(now_ms))
        .col_expr(
            smw_job::Column::LeaseOwner,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            smw_job::Column::LeaseUntilMs,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(smw_job::Column::UpdateMs, Expr::value(now_ms))
        .filter(smw_job::Column::Id.eq(job_id))
        .filter(smw_job::Column::JobStatus.is_in([JOB_DEAD_LETTER, JOB_RETRY]))
        .filter(smw_job::Column::AttemptCount.eq(job.attempt_count))
        .filter(smw_job::Column::UpdateMs.eq(job.update_ms))
        .exec(db)
        .await?;
    if result.rows_affected != 1 {
        return Err(WorkflowError::InvalidInstanceState(format!(
            "JOB_ADMIN_FENCED: 只有未被其他执行者改变的失败/死信作业可以跳过（job={job_id}）"
        )));
    }
    Ok(())
}

pub fn spawn_worker<C, I>(
    db: Arc<DatabaseConnection>,
    clock: Arc<C>,
    ids: Arc<I>,
    registry: Arc<ActionRegistry>,
    config: ActionWorkerConfig,
    scan_interval: Duration,
) -> tokio::task::JoinHandle<()>
where
    C: Clock + 'static,
    I: IdGenerator + 'static,
{
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(scan_interval);
        loop {
            ticker.tick().await;
            let now = clock.now_ms();
            if let Err(error) = reclaim_expired_jobs_with_runtime(
                db.as_ref(),
                &crate::runtime::WorkflowRuntime::new(clock.as_ref(), ids.as_ref()),
                now,
                config.batch_size,
            )
            .await
            {
                tracing::error!(error = %error, "过期动作租约回收失败");
            }
            match scan_once(
                db.as_ref(),
                clock.as_ref(),
                ids.as_ref(),
                registry.as_ref(),
                &config,
            )
            .await
            {
                Ok(report) if report.claimed > 0 => tracing::info!(?report, "动作扫描完成"),
                Ok(_) => {}
                Err(error) => tracing::error!(error = %error, "动作扫描失败"),
            }
        }
    })
}
