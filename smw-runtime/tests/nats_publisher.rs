//! 真实 JetStream 发布测试。设置 SMW_TEST_NATS_URL 后运行；否则显式跳过。

use async_nats::jetstream::stream::Config;
use serde_json::json;
use smw_runtime::action_worker::EventPublisher;
use smw_runtime::nats_publisher::JetStreamEventPublisher;

#[tokio::test]
async fn publishes_with_stable_message_id_and_acknowledges_duplicate() {
    let Ok(url) = std::env::var("SMW_TEST_NATS_URL") else {
        eprintln!("跳过：未设置 SMW_TEST_NATS_URL");
        return;
    };
    let client = async_nats::connect(url).await.unwrap();
    let js = async_nats::jetstream::new(client);
    let unique = format!("{}_{}", std::process::id(), now());
    let stream_name = format!("SMW_TEST_{unique}");
    let subject = format!("smw.test.{unique}");
    let stream = js
        .create_stream(Config {
            name: stream_name.clone(),
            subjects: vec![subject.clone()],
            duplicate_window: std::time::Duration::from_secs(120),
            ..Default::default()
        })
        .await
        .unwrap();

    let result: Result<(), Box<dyn std::error::Error + Send + Sync>> = async {
        let publisher = JetStreamEventPublisher::new(js.clone());
        publisher
            .publish(&subject, &json!({"order_id": "o-1"}), "smw-test-key-1")
            .await
            .unwrap();
        publisher
            .publish(&subject, &json!({"order_id": "o-1"}), "smw-test-key-1")
            .await
            .unwrap();

        let consumer = stream
            .create_consumer(async_nats::jetstream::consumer::pull::Config {
                durable_name: Some(format!("consumer_{unique}")),
                filter_subject: subject.clone(),
                ..Default::default()
            })
            .await
            .unwrap();
        let messages = consumer
            .fetch()
            .max_messages(10)
            .expires(std::time::Duration::from_secs(2))
            .messages()
            .await
            .unwrap();
        use futures_util::StreamExt;
        let messages = messages.collect::<Vec<_>>().await;
        assert_eq!(
            messages.len(),
            1,
            "相同 Nats-Msg-Id 在重复窗口内应只落一条消息"
        );
        let message = messages[0].as_ref().unwrap();
        assert_eq!(message.payload.as_ref(), br#"{"order_id":"o-1"}"#);
        let headers = message.headers.as_ref().expect("消息头");
        assert_eq!(
            headers.get("Nats-Msg-Id").unwrap().as_str(),
            "smw-test-key-1"
        );
        message.ack().await.unwrap();
        Ok(())
    }
    .await;

    let delete_result = js.delete_stream(&stream_name).await;
    if let Err(error) = result {
        let _ = delete_result;
        panic!("{error:?}");
    }
    delete_result.unwrap();
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}
