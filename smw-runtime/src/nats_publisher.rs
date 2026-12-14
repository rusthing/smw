//! JetStream 事件动作发布器。
//!
//! 只等待发布 ACK，不宣称下游已经处理。事件作业保留数据库幂等键，重试时
//! 使用同一 NATS `Nats-Msg-Id`，让配置了重复窗口的 stream 可以去重。

use async_nats::jetstream::Context;
use async_trait::async_trait;
use bytes::Bytes;

use crate::action_worker::EventPublisher;

pub struct JetStreamEventPublisher {
    context: Context,
}

impl JetStreamEventPublisher {
    pub fn new(context: Context) -> Self {
        Self { context }
    }
}

#[async_trait]
impl EventPublisher for JetStreamEventPublisher {
    async fn publish(
        &self,
        subject: &str,
        payload: &serde_json::Value,
        idempotency_key: &str,
    ) -> anyhow::Result<()> {
        let mut headers = async_nats::HeaderMap::new();
        headers.insert("Nats-Msg-Id", idempotency_key);
        headers.insert("X-SMW-Idempotency-Key", idempotency_key);
        let body = serde_json::to_vec(payload)?;
        let ack = self
            .context
            .publish_with_headers(subject.to_string(), headers, Bytes::from(body))
            .await?
            .await?;
        tracing::debug!(
            stream = %ack.stream,
            sequence = ack.sequence,
            duplicate = ack.duplicate,
            subject,
            "SMW 事件动作已获得 JetStream ACK"
        );
        Ok(())
    }
}
