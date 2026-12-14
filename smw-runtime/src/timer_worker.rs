//! 到期计时器扫描与事件注入。
//!
//! 扫描器只负责领取和编排；真正的状态推进复用 `WorkflowRuntime::send_event`，
//! 因而命令幂等、实例锁、历史和 outbox 与 HTTP 入口完全一致。领取和触发结果
//! 在同一事务中确认，失败时整个业务事务回滚，再按错误类型退避或死信。

use std::sync::Arc;
use std::time::Duration;

use sea_orm::{DatabaseConnection, EntityTrait, TransactionTrait};
use serde_json::json;
use smw_api::mo::smw_timer;
use smw_core::model::TransitionTrigger;

use crate::actor::ActorContext;
use crate::clock::{Clock, IdGenerator};
use crate::error::WorkflowError;
use crate::retry::{AttemptDisposition, retry_delay_ms};
use crate::runtime::{SendEventCommand, WorkflowRuntime};
use crate::{store, timers};

#[derive(Debug, Clone)]
pub struct TimerWorkerConfig {
    pub scan_interval: Duration,
    pub batch_size: u64,
    pub lease_duration: Duration,
    pub retry_initial_backoff: Duration,
    pub retry_max_backoff: Duration,
    pub recovery_batch_size: u64,
    pub worker_id: String,
}

impl Default for TimerWorkerConfig {
    fn default() -> Self {
        Self {
            scan_interval: Duration::from_secs(1),
            batch_size: 50,
            lease_duration: Duration::from_secs(30),
            retry_initial_backoff: Duration::from_secs(1),
            retry_max_backoff: Duration::from_secs(300),
            recovery_batch_size: 100,
            worker_id: format!("smw-timer-{}", std::process::id()),
        }
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct TimerScanReport {
    pub recovered: u64,
    pub claimed: usize,
    pub fired: usize,
    pub failed: usize,
    pub dead_letter: usize,
}

/// 执行一轮过期租约回收和到期扫描。适合独立 worker 循环、启动恢复及测试调用。
pub async fn scan_once<C: Clock, I: IdGenerator>(
    db: &DatabaseConnection,
    runtime: &WorkflowRuntime<C, I>,
    config: &TimerWorkerConfig,
) -> Result<TimerScanReport, WorkflowError> {
    let now = runtime.now_ms_for_worker();
    let recovered = timers::reclaim_expired_leases(db, now, config.recovery_batch_size).await?;
    let timers = timers::claim_due_timers(
        db,
        now,
        now + config.lease_duration.as_millis() as i64,
        &config.worker_id,
        config.batch_size,
    )
    .await?;
    let mut report = TimerScanReport {
        recovered,
        claimed: timers.len(),
        ..TimerScanReport::default()
    };
    for timer in timers {
        let attempt = timer.attempt_count.max(1) as u32;
        let retry_policy = smw_core::model::RetryPolicy {
            max_attempts: timer.max_attempts.max(1) as u32,
            initial_backoff_ms: config.retry_initial_backoff.as_millis() as u64,
            max_backoff_ms: config.retry_max_backoff.as_millis() as u64,
            multiplier: 2.0,
            jitter: false,
        };
        let retry_delay = retry_delay_ms(&retry_policy, attempt, 1.0) as i64;
        let tx = db.begin().await?;
        let result = trigger_in_transaction(&tx, runtime, &timer, now).await;
        match result {
            Ok(()) => {
                tx.commit().await?;
                report.fired += 1;
            }
            Err(error) if error.is_step_limit() => {
                // 自动环诊断必须保留；计时器 fired 标记与 stuck/失败命令一起提交。
                if let Err(commit_error) = tx.commit().await {
                    tracing::error!(timer_id = timer.id, error = %commit_error, "stuck 诊断提交失败");
                }
                report.failed += 1;
                report.dead_letter += 1;
                tracing::error!(
                    timer_id = timer.id,
                    instance_id = timer.instance_id,
                    "自动转移超限，实例已标记 stuck"
                );
            }
            Err(error) => {
                // PostgreSQL 事务出错后必须整体回滚，不能在同一事务内更新计时器。
                let _ = tx.rollback().await;
                let retryable = error_disposition(&error) == AttemptDisposition::Retryable;
                let released = timers::release_timer_for_retry(
                    db,
                    &timer,
                    runtime.now_ms_for_worker(),
                    &error.to_string(),
                    retry_delay,
                    retryable,
                )
                .await?;
                if released {
                    report.failed += 1;
                    if !retryable || timer.attempt_count >= timer.max_attempts {
                        report.dead_letter += 1;
                    }
                }
                tracing::warn!(
                    timer_id = timer.id,
                    instance_id = timer.instance_id,
                    error = %error,
                    retryable,
                    "计时器触发失败，已释放租约"
                );
            }
        }
    }
    Ok(report)
}

async fn trigger_in_transaction<C: Clock, I: IdGenerator>(
    tx: &sea_orm::DatabaseTransaction,
    runtime: &WorkflowRuntime<C, I>,
    timer: &smw_timer::Model,
    now: i64,
) -> Result<(), WorkflowError> {
    // 先锁实例，与普通命令串行；锁内再次确认计时器仍属于当前有效状态。
    let instance = store::lock_instance(tx, timer.instance_id).await?;
    let (version, definition) =
        store::load_version_by_id(tx, instance.definition_version_id).await?;
    if version.definition_id != instance.definition_id {
        return Err(WorkflowError::InvalidDefinition(
            "实例版本与定义关联不一致".into(),
        ));
    }
    let built_in_delayed = timer.timer_definition_id.starts_with("__delayed_");
    let timer_def = if built_in_delayed {
        None
    } else {
        Some(
            definition
                .timers
                .iter()
                .find(|item| item.id == timer.timer_definition_id)
                .ok_or_else(|| {
                    WorkflowError::InvalidDefinition(format!(
                        "计时器定义 {} 不存在",
                        timer.timer_definition_id
                    ))
                })?,
        )
    };

    // 状态退出会把 status 改为取消并清空 lease；此处防止旧领取者在取消后继续。
    let current = smw_timer::Entity::find_by_id(timer.id)
        .one(tx)
        .await?
        .ok_or_else(|| WorkflowError::InvalidInstanceState("计时器记录不存在".into()))?;
    if current.timer_status != timers::TIMER_CLAIMED
        || current.lease_owner != timer.lease_owner
        || current.generation_no != timer.generation_no
    {
        return Err(WorkflowError::RevisionConflict);
    }
    let state_id = timer.state_id.clone().or_else(|| {
        timer_def
            .as_ref()
            .and_then(|definition| definition.state_id.clone())
    });
    if let Some(state_id) = state_id {
        let snapshot: smw_core::engine::MachineSnapshot =
            serde_json::from_value(instance.current_state_json.clone())?;
        if !snapshot.active.contains(&state_id) {
            return Err(WorkflowError::RevisionConflict);
        }
    }
    if timer.timer_kind == 2 {
        let task_id = timer.task_record_id.ok_or_else(|| {
            WorkflowError::InvalidDefinition("任务到期计时器缺少 task_record_id".into())
        })?;
        let task = crate::task_runtime::load_task(tx, task_id).await?;
        if task.instance_id != timer.instance_id
            || !matches!(
                task.task_status,
                crate::task_runtime::TASK_PENDING | crate::task_runtime::TASK_CLAIMED
            )
        {
            return Err(WorkflowError::InvalidInstanceState(
                "关联人工任务已结束或不属于该实例".into(),
            ));
        }
    }

    let event = if built_in_delayed {
        let transition_id = timer
            .timer_definition_id
            .strip_prefix("__delayed_")
            .unwrap_or_default();
        let transition = definition.transition(transition_id).ok_or_else(|| {
            WorkflowError::InvalidDefinition(format!("延时转移 {transition_id} 不存在"))
        })?;
        let TransitionTrigger::Delayed { .. } = &transition.trigger else {
            return Err(WorkflowError::InvalidDefinition(format!(
                "{} 不再是 delayed 转移",
                transition.id
            )));
        };
        smw_core::model::delayed_event_name(transition_id)
    } else {
        resolve_event(&definition, timer_def.expect("非内置计时器必有定义"))?
    };
    let command_id = format!("timer:{}:{}", timer.id, timer.generation_no);
    // 必须先标记 fired：随后的状态退出会取消 pending/claimed 计时器。
    // 若事件处理失败，整个事务回滚，该标记也会撤销并恢复 claimed。
    timers::mark_timer_fired(tx, timer, &command_id, now).await?;
    let payload = timer.payload_json.clone().unwrap_or_else(|| {
        json!({
            "timer_id": timer.timer_definition_id,
            "timer_record_id": timer.id.to_string(),
            "generation": timer.generation_no,
            "scheduled_due_ms": timer.due_ms,
        })
    });
    let actor = ActorContext::user(0);
    let outcome = runtime
        .send_event_with_source(
            tx,
            &instance.app_code,
            timer.instance_id,
            SendEventCommand {
                command_id: command_id.clone(),
                event,
                event_payload: payload,
                command_payload: json!({
                    "source": "timer",
                    "timer_id": timer.timer_definition_id,
                    "timer_record_id": timer.id.to_string(),
                    "generation": timer.generation_no,
                }),
                expected_revision: None,
            },
            &actor,
            "timer",
        )
        .await?;
    if outcome.result["ignored"].as_bool().unwrap_or(false) {
        // ignore 策略下没有状态迁移，但本次到期已经被明确消费，不应无限重投。
        tracing::info!(timer_id = timer.id, "计时器事件被定义为忽略");
    }
    Ok(())
}

fn resolve_event(
    definition: &smw_core::model::ProcessDefinition,
    timer: &smw_core::model::TimerDefinition,
) -> Result<String, WorkflowError> {
    if let Some(event) = timer
        .event
        .as_deref()
        .filter(|event| !event.trim().is_empty())
    {
        return Ok(event.to_string());
    }
    let transition_id = timer.transition_id.as_deref().ok_or_else(|| {
        WorkflowError::InvalidDefinition(format!(
            "计时器 {} 未配置 event 或 transition_id",
            timer.id
        ))
    })?;
    let transition = definition.transition(transition_id).ok_or_else(|| {
        WorkflowError::InvalidDefinition(format!(
            "计时器 {} 关联的转移 {transition_id} 不存在",
            timer.id
        ))
    })?;
    match &transition.trigger {
        TransitionTrigger::Event { event } => Ok(event.clone()),
        TransitionTrigger::Error { error: Some(error) } => Ok(error.clone()),
        TransitionTrigger::Delayed { .. } => Ok(smw_core::model::delayed_event_name(transition_id)),
        _ => Err(WorkflowError::InvalidDefinition(format!(
            "计时器 {} 关联的转移 {transition_id} 没有可注入事件，请配置 timer.event",
            timer.id
        ))),
    }
}

fn error_disposition(error: &WorkflowError) -> AttemptDisposition {
    match error {
        WorkflowError::Database(_)
        | WorkflowError::RevisionConflict
        | WorkflowError::CommandInProgress
        | WorkflowError::UnhandledEvent(_)
        | WorkflowError::ActionRetryable(_) => AttemptDisposition::Retryable,
        _ => AttemptDisposition::PermanentFailure,
    }
}

/// 启动后台扫描。返回的 JoinHandle 可由调用方在关停时 abort；循环内单轮错误
/// 不会终止 worker，下一轮继续扫描。
pub fn spawn_worker<C, I>(
    db: Arc<DatabaseConnection>,
    runtime: Arc<WorkflowRuntime<C, I>>,
    config: TimerWorkerConfig,
) -> tokio::task::JoinHandle<()>
where
    C: Clock + 'static,
    I: IdGenerator + 'static,
{
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(config.scan_interval);
        loop {
            interval.tick().await;
            match scan_once(db.as_ref(), runtime.as_ref(), &config).await {
                Ok(report) if report.claimed > 0 => {
                    tracing::info!(?report, "计时器扫描完成");
                }
                Ok(_) => {}
                Err(error) => {
                    tracing::error!(error = %error, "计时器扫描失败，下一轮重试");
                }
            }
        }
    })
}
