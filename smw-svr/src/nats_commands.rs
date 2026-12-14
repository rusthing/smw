//! JetStream 命令接入。
//!
//! 消息格式与 REST DTO 一致，另以 `type=start|event` 区分命令。NATS 消息
//! 不携带可信用户身份，统一按系统主体 `user:0` 执行；需要代表具体用户的
//! 命令应通过已完成网关注入与授权的 REST 入口。
//!
//! 所有成功结果（包括重放）都 ACK；格式/业务拒绝 Term，避免毒消息无限
//! 重投；数据库等临时错误 NAK，由 JetStream 退避后重投。命令表保证
//! HTTP/NATS 同 `app_code + command_id` 不会产生第二次流程效果。

use std::sync::Arc;
use std::time::Duration;

use async_nats::HeaderMap;
use async_nats::jetstream::consumer::pull::Config as ConsumerConfig;
use async_nats::jetstream::consumer::{AckPolicy, DeliverPolicy};
use async_nats::jetstream::message::AckKind;
use async_nats::jetstream::stream::Config as StreamConfig;
use async_nats::jetstream::{Context, Message};
use futures_util::StreamExt;
use sea_orm::{DatabaseConnection, TransactionTrait};
use serde::Deserialize;
use serde_json::Value;
use smw_api::dto::{SendEventDto, StartInstanceDto};
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{Clock, IdWorkerGenerator, SystemClock};
use smw_runtime::grants::authorize_app;
use smw_runtime::runtime::{SendEventCommand, StartCommand, WorkflowRuntime};

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum NatsCommand {
    Start(StartInstanceDto),
    Event {
        instance_id: String,
        #[serde(flatten)]
        dto: SendEventDto,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandDecision {
    Ack,
    Term,
    Nak,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ProcessOutcome {
    decision: CommandDecision,
    reason: Option<String>,
}

impl ProcessOutcome {
    fn ack() -> Self {
        Self {
            decision: CommandDecision::Ack,
            reason: None,
        }
    }
    fn term(reason: impl Into<String>) -> Self {
        Self {
            decision: CommandDecision::Term,
            reason: Some(reason.into()),
        }
    }
    fn retry(reason: impl Into<String>) -> Self {
        Self {
            decision: CommandDecision::Nak,
            reason: Some(reason.into()),
        }
    }
}

pub async fn process_payload<C: Clock, I: smw_runtime::clock::IdGenerator>(
    db: &DatabaseConnection,
    runtime: &WorkflowRuntime<C, I>,
    payload: &[u8],
) -> CommandDecision {
    process_payload_as(db, runtime, payload, &ActorContext::user(0))
        .await
        .decision
}

async fn process_payload_detailed<C: Clock, I: smw_runtime::clock::IdGenerator>(
    db: &DatabaseConnection,
    runtime: &WorkflowRuntime<C, I>,
    payload: &[u8],
) -> ProcessOutcome {
    process_payload_as(db, runtime, payload, &ActorContext::user(0)).await
}

async fn process_payload_as<C: Clock, I: smw_runtime::clock::IdGenerator>(
    db: &DatabaseConnection,
    runtime: &WorkflowRuntime<C, I>,
    payload: &[u8],
    actor: &ActorContext,
) -> ProcessOutcome {
    let command: NatsCommand = match serde_json::from_slice(payload) {
        Ok(command) => command,
        Err(error) => {
            tracing::warn!(error = %error, "丢弃无法解析的 SMW NATS 命令");
            return ProcessOutcome::term(format!("invalid_json: {error}"));
        }
    };
    match command {
        NatsCommand::Start(dto) => {
            if let Err(error) = authorize_app(db, actor, &dto.app_code, SystemClock.now_ms()).await
            {
                return classify_runtime_error(error);
            }
            let request = StartCommand {
                app_code: dto.app_code,
                process_key: dto.process_key,
                definition_version: dto.definition_version.map(|v| v as i32),
                command_id: dto.command_id,
                business_key: dto.business_key,
                input: object_or_empty(dto.input),
                variables: object_or_empty(dto.variables),
                depth: dto.expected_depth.map(|v| v as i32),
            };
            let tx = match db.begin().await {
                Ok(tx) => tx,
                Err(error) => return temporary_error("begin", error),
            };
            match runtime.start(&tx, request, &actor).await {
                Ok(outcome) => {
                    if let Err(error) = tx.commit().await {
                        return temporary_error("commit", error);
                    }
                    tracing::info!(replayed = outcome.replayed, "SMW NATS 启动命令已处理");
                    ProcessOutcome::ack()
                }
                Err(error) => {
                    if error.is_step_limit() {
                        if let Err(commit_error) = tx.commit().await {
                            return temporary_error("commit-stuck", commit_error);
                        }
                    } else {
                        let _ = tx.rollback().await;
                    }
                    classify_runtime_error(error)
                }
            }
        }
        NatsCommand::Event { instance_id, dto } => {
            let Ok(instance_id) = instance_id.parse::<i64>() else {
                tracing::warn!(instance_id, "SMW NATS 事件 instance_id 不是十进制 i64");
                return ProcessOutcome::term("invalid_instance_id");
            };
            let app_code = dto.app_code;
            if let Err(error) = authorize_app(db, actor, &app_code, SystemClock.now_ms()).await {
                return classify_runtime_error(error);
            }
            let request = SendEventCommand {
                command_id: dto.command_id,
                event: dto.event,
                event_payload: object_or_empty(dto.event_payload),
                command_payload: Value::Object(Default::default()),
                expected_revision: dto.expected_revision,
            };
            let tx = match db.begin().await {
                Ok(tx) => tx,
                Err(error) => return temporary_error("begin", error),
            };
            match runtime
                .send_event(&tx, &app_code, instance_id, request, &actor)
                .await
            {
                Ok(outcome) => {
                    if let Err(error) = tx.commit().await {
                        return temporary_error("commit", error);
                    }
                    tracing::info!(replayed = outcome.replayed, "SMW NATS 事件命令已处理");
                    ProcessOutcome::ack()
                }
                Err(error) => {
                    if error.is_step_limit() {
                        if let Err(commit_error) = tx.commit().await {
                            return temporary_error("commit-stuck", commit_error);
                        }
                    } else {
                        let _ = tx.rollback().await;
                    }
                    classify_runtime_error(error)
                }
            }
        }
    }
}

fn object_or_empty(value: Value) -> Value {
    if value.is_null() {
        Value::Object(Default::default())
    } else {
        value
    }
}

fn temporary_error<E: std::fmt::Display>(stage: &str, error: E) -> ProcessOutcome {
    tracing::warn!(stage, error = %error, "SMW NATS 命令数据库操作暂时失败，将 NAK 重投");
    ProcessOutcome::retry(format!("{stage}: {error}"))
}

fn classify_runtime_error(error: smw_runtime::error::WorkflowError) -> ProcessOutcome {
    tracing::warn!(error_code = error.code(), error = %error, "SMW NATS 命令执行失败");
    let reason = format!("{}: {error}", error.code());
    if matches!(
        error.code(),
        "SMW_DB" | "SMW_DATABASE_ERROR" | "SMW_OTHER" | "SMW_INTERNAL_ERROR"
    ) {
        tracing::warn!(error = %error, "SMW NATS 命令遇到可重试基础设施错误");
        ProcessOutcome::retry(reason)
    } else {
        tracing::warn!(error = %error, "SMW NATS 命令被业务规则拒绝，Term 避免毒消息循环");
        ProcessOutcome::term(reason)
    }
}

#[derive(Debug, Clone)]
pub struct CommandConsumerConfig {
    pub stream_name: String,
    pub subject: String,
    pub durable: String,
    pub dlq_stream: String,
    pub dlq_subject: String,
    pub max_deliver: i64,
}

pub async fn run_consumer(
    context: Context,
    db: DatabaseConnection,
    config: CommandConsumerConfig,
) -> anyhow::Result<()> {
    let stream = context.get_stream(config.stream_name.clone()).await?;
    let dlq = context
        .get_or_create_stream(StreamConfig {
            name: config.dlq_stream.clone(),
            subjects: vec![config.dlq_subject.clone()],
            ..Default::default()
        })
        .await?;
    let consumer = stream
        .get_or_create_consumer(
            &config.durable,
            ConsumerConfig {
                durable_name: Some(config.durable.clone()),
                name: Some(config.durable.clone()),
                ack_policy: AckPolicy::Explicit,
                ack_wait: Duration::from_secs(30),
                max_deliver: config.max_deliver,
                filter_subject: config.subject,
                deliver_policy: DeliverPolicy::All,
                ..Default::default()
            },
        )
        .await?;
    let mut messages = consumer.messages().await?;
    let runtime = Arc::new(WorkflowRuntime::new(SystemClock, IdWorkerGenerator));
    while let Some(message) = messages.next().await {
        let message: Message = match message {
            Ok(message) => message,
            Err(error) => {
                tracing::warn!(error = %error, "读取 SMW NATS 命令失败，稍后继续");
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            }
        };
        let outcome = process_payload_detailed(&db, &runtime, &message.payload).await;
        let metadata = message
            .info()
            .ok()
            .map(|info| (info.stream.to_owned(), info.stream_sequence, info.delivered));
        let move_to_dlq = outcome.decision == CommandDecision::Term
            || (outcome.decision == CommandDecision::Nak
                && metadata
                    .as_ref()
                    .is_some_and(|(_, _, delivered)| *delivered >= config.max_deliver));
        if move_to_dlq {
            let reason = outcome
                .reason
                .clone()
                .unwrap_or_else(|| "command_rejected".into());
            let mut headers = HeaderMap::new();
            headers.insert("X-SMW-DLQ-Reason", sanitize_header(&reason, 2048));
            headers.insert("X-SMW-Original-Subject", message.subject.as_str());
            if let Some((stream, sequence, delivered)) = &metadata {
                headers.insert("X-SMW-Original-Stream", stream.as_str());
                headers.insert("X-SMW-Original-Sequence", sequence.to_string());
                headers.insert("X-SMW-Delivery-Count", delivered.to_string());
            }
            if let Err(error) = context
                .publish_with_headers(config.dlq_subject.clone(), headers, message.payload.clone())
                .await?
                .await
            {
                tracing::error!(error = %error, "SMW 命令 DLQ 发布未确认，原消息暂不终结");
                let _ = message
                    .ack_with(AckKind::Nak(Some(Duration::from_secs(5))))
                    .await;
                continue;
            }
            tracing::error!(
                original_subject = %message.subject,
                reason = %reason,
                dlq_stream = %config.dlq_stream,
                "SMW 命令已转入死信 stream"
            );
            // 等待 DLQ publish ack 后才 Term；Term 告知原 consumer 不再重投。
            if let Err(error) = message.ack_with(AckKind::Term).await {
                tracing::warn!(error = %error, "SMW 死信原消息 Term 失败，等待重投");
            }
            continue;
        }
        let ack = match outcome.decision {
            CommandDecision::Ack => message.double_ack().await,
            CommandDecision::Term => unreachable!("Term 已在上方转入 DLQ"),
            CommandDecision::Nak => message.ack_with(AckKind::Nak(None)).await,
        };
        if let Err(error) = ack {
            tracing::warn!(error = %error, "SMW NATS 命令确认失败，等待重投");
        }
    }
    drop(dlq);
    Ok(())
}

fn sanitize_header(value: &str, max_chars: usize) -> String {
    value
        .chars()
        .map(|ch| if ch == '\r' || ch == '\n' { ' ' } else { ch })
        .take(max_chars)
        .collect()
}
