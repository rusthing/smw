//! SMW 后台 worker 装配。
//!
//! 计时器与后续动作 worker 共用应用配置和数据库连接。具体领取/推进逻辑在
//! `smw-runtime`，本模块只负责进程生命周期与默认系统身份。

use std::sync::Arc;
use std::time::Duration;

use arc_swap::ArcSwapOption;

use smw_runtime::action_worker::{
    ActionRegistry, ActionWorkerConfig, spawn_worker as spawn_action_worker,
};
use smw_runtime::clock::{Clock, IdWorkerGenerator, SystemClock};
use smw_runtime::runtime::WorkflowRuntime;
use smw_runtime::timer_worker::{TimerWorkerConfig, spawn_worker};

use crate::config::WorkerConfig;

static WORKER_CONFIG: ArcSwapOption<WorkerConfig> = ArcSwapOption::const_empty();

pub fn worker_config() -> WorkerConfig {
    WORKER_CONFIG
        .load_full()
        .map(|config| (*config).clone())
        .unwrap_or_default()
}

pub fn start_workers(config: &WorkerConfig) {
    WORKER_CONFIG.store(Some(Arc::new(config.clone())));
    if config.nats_command_consumer_enabled {
        let client = robotech::mq::nats::get_nats_client().expect("NATS 已在服务启动时初始化");
        let context = async_nats::jetstream::new(client);
        let consumer_db = robotech::db::get_db_conn()
            .expect("数据库连接已初始化")
            .clone();
        let consumer_config = crate::nats_commands::CommandConsumerConfig {
            stream_name: config.nats_command_stream.clone(),
            subject: config.nats_command_subject.clone(),
            durable: config.nats_command_durable.clone(),
            dlq_stream: config.nats_command_dlq_stream.clone(),
            dlq_subject: config.nats_command_dlq_subject.clone(),
            max_deliver: config.nats_command_max_deliver,
        };
        tokio::spawn(async move {
            loop {
                match crate::nats_commands::run_consumer(
                    context.clone(),
                    consumer_db.as_ref().clone(),
                    consumer_config.clone(),
                )
                .await
                {
                    Ok(()) => tracing::warn!("SMW NATS 命令消费流结束，1 秒后重建"),
                    Err(error) => {
                        tracing::warn!(error = %error, "SMW NATS 命令消费者启动/运行失败，5 秒后重试")
                    }
                }
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        });
    }
    if !config.enabled {
        tracing::info!("SMW 后台 worker 已通过 worker.enabled=false 关闭");
        return;
    }
    let Ok(db) = robotech::db::get_db_conn() else {
        tracing::error!("数据库连接尚未初始化，计时器 worker 未启动");
        return;
    };
    let runtime = Arc::new(WorkflowRuntime::new(SystemClock, IdWorkerGenerator));
    let timer_config = TimerWorkerConfig {
        scan_interval: Duration::from_millis(config.timer_scan_interval_ms),
        batch_size: config.timer_batch_size,
        lease_duration: Duration::from_millis(config.timer_lease_ms),
        recovery_batch_size: config.timer_recovery_batch_size,
        ..TimerWorkerConfig::default()
    };
    let handle = spawn_worker(db.clone(), runtime.clone(), timer_config);
    // 服务进程退出时 Tokio 会回收任务；保留句柄仅用于明确任务已创建。
    std::mem::forget(handle);

    let action_config = ActionWorkerConfig {
        batch_size: config.action_batch_size,
        lease_duration: Duration::from_millis(config.action_lease_ms),
        app_code: config.action_app_code.clone(),
        ..ActionWorkerConfig::default()
    };
    let mut action_registry = ActionRegistry::default();
    if config.nats_publisher_enabled {
        let client = robotech::mq::nats::get_nats_client().expect("NATS 已在服务启动时初始化");
        action_registry.event_publisher = Some(Arc::new(
            smw_runtime::nats_publisher::JetStreamEventPublisher::new(async_nats::jetstream::new(
                client,
            )),
        ));
    }
    let action_registry = Arc::new(action_registry);
    let _action_handle = spawn_action_worker(
        db.clone(),
        runtime.clone(),
        Arc::new(IdWorkerGenerator),
        action_registry,
        action_config,
        Duration::from_secs(1),
    );
    let subprocess_db = db.clone();
    let subprocess_runtime = runtime.clone();
    let subprocess_app_code = config.action_app_code.clone();
    let subprocess_handle = tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(1));
        loop {
            ticker.tick().await;
            if let Err(error) = smw_runtime::subprocess::scan_results_for_app(
                subprocess_db.as_ref(),
                subprocess_runtime.as_ref(),
                subprocess_app_code.as_deref(),
                50,
            )
            .await
            {
                tracing::warn!(error = %error, "子流程结果扫描失败，下轮重试");
            }
        }
    });
    if config.retention.enabled {
        let retention_db = db.clone();
        let retention_config = config.retention.clone();
        let app_code = config.action_app_code.clone();
        let retention_handle = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_millis(
                retention_config.scan_interval_ms.max(1),
            ));
            loop {
                ticker.tick().await;
                let policy = smw_runtime::retention::RetentionPolicy {
                    app_code: app_code.clone(),
                    batch_size: retention_config.batch_size,
                    max_batches_per_run: retention_config.max_batches_per_run,
                    history_retention_ms: retention_config.history_retention_ms,
                    audit_retention_ms: retention_config.audit_retention_ms,
                    job_retention_ms: retention_config.job_retention_ms,
                    command_retention_ms: retention_config.command_retention_ms,
                };
                let now = smw_runtime::clock::SystemClock.now_ms();
                match smw_runtime::retention::cleanup_once(retention_db.as_ref(), now, &policy)
                    .await
                {
                    Ok(report) if report.has_deletions() => {
                        tracing::info!(?report, "SMW 历史保留清理完成");
                        if let Err(error) = smw_runtime::retention::record_cleanup_audit(
                            retention_db.as_ref(),
                            now,
                            app_code.as_deref(),
                            report,
                            &policy,
                        )
                        .await
                        {
                            // 审计写入失败不能中断后续清理周期；下一轮仍会重新扫描。
                            tracing::warn!(
                                error = %error,
                                "SMW 保留清理结果审计写入失败，不影响下一轮清理"
                            );
                        }
                    }
                    Ok(report) if report != Default::default() => {
                        tracing::debug!(?report, "SMW 历史保留清理仅遇到引用跳过，无实际删除");
                    }
                    Ok(_) => {}
                    Err(error) => tracing::warn!(error = %error, "SMW 历史保留清理失败，下轮重试"),
                }
            }
        });
        std::mem::forget(retention_handle);
    }
    std::mem::forget(subprocess_handle);
    tracing::info!(
        scan_interval_ms = config.timer_scan_interval_ms,
        batch_size = config.timer_batch_size,
        "SMW 计时器 worker 已启动"
    );
}
