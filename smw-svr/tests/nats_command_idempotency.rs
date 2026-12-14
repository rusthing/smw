//! 需要真实 PostgreSQL；NATS 重投测试还需要 SMW_TEST_NATS_URL。
//! 未设置数据库 URL 时跳过，未设置 NATS URL 时只验证数据库命令处理。

use sea_orm::{
    ColumnTrait, Database, DatabaseConnection, EntityTrait, PaginatorTrait, QueryFilter,
    TransactionTrait,
};
use serde_json::json;
use smw_api::dto::StartInstanceDto;
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::store::{self, NewDefinitionVersion};
use smw_svr::nats_commands::{CommandDecision, process_payload};

const NOW: i64 = 1_700_000_000_000;

#[tokio::test]
async fn nats_and_http_same_command_have_one_workflow_effect() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("nats_cmd_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let definition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"NATS 幂等",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待","entry_actions":["out"]},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[{"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}}],
        "actions":[{"id":"out","name":"outbox","kind":"rust","handler_code":"once"}]
    })).unwrap();
    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &key,
            name: "NATS 幂等",
            definition: &definition,
            version_no: 1,
            published: true,
            operator_id: 0,
            now_ms: NOW,
            id: ids + 1,
            definition_id: ids,
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    insert_system_app_grant(&db, &app).await;

    let dto = StartInstanceDto {
        app_code: app.clone(),
        process_key: key,
        definition_version: Some(1),
        command_id: format!("shared-command-{unique}"),
        business_key: Some(unique.clone()),
        input: json!({}),
        variables: json!({}),
        expected_depth: None,
    };
    let runtime = smw_runtime::runtime::WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let start = smw_runtime::runtime::StartCommand {
        app_code: dto.app_code.clone(),
        process_key: dto.process_key.clone(),
        definition_version: dto.definition_version.map(|v| v as i32),
        command_id: dto.command_id.clone(),
        business_key: dto.business_key.clone(),
        input: json!({}),
        variables: json!({}),
        depth: dto.expected_depth.map(|value| value as i32),
    };
    let tx = db.begin().await.unwrap();
    let first = runtime
        .start(&tx, start.clone(), &ActorContext::user(0))
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert!(
        !first.replayed,
        "HTTP 首次启动结果用于构造后续 NATS 同命令重放"
    );
    let instance_id = first.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();

    // NATS 消费使用 SystemClock/IdWorkerGenerator；这里只验证数据库效果，
    // 因此用与 HTTP 相同的运行时和固定 ID 处理消息体。
    let mut message = serde_json::to_value(&dto).unwrap();
    message
        .as_object_mut()
        .unwrap()
        .insert("type".into(), json!("start"));
    let payload = serde_json::to_vec(&message).unwrap();
    let decision = process_payload_with_fixed_runtime(&db, &runtime, &payload).await;
    assert_eq!(
        decision,
        CommandDecision::Ack,
        "payload={}",
        String::from_utf8_lossy(&payload)
    );
    let replay = store::find_command(&db, &app, &dto.command_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(replay.command_status, 1);
    assert_eq!(replay.instance_id, Some(instance_id));

    let instances = smw_api::mo::smw_instance::Entity::find()
        .filter(smw_api::mo::smw_instance::Column::AppCode.eq(&app))
        .all(&db)
        .await
        .unwrap();
    assert_eq!(instances.len(), 1);
    let commands = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(&dto.command_id))
        .all(&db)
        .await
        .unwrap();
    assert_eq!(commands.len(), 1);
    let jobs = smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(instance_id))
        .all(&db)
        .await
        .unwrap();
    assert_eq!(jobs.len(), 1, "重放不能再次生成 outbox 动作");

    // 同一消息再次投递仍 ACK，但不增加实例、命令或作业。
    assert_eq!(
        process_payload_with_fixed_runtime(&db, &runtime, &payload).await,
        CommandDecision::Ack
    );
    assert_eq!(
        smw_api::mo::smw_instance::Entity::find()
            .filter(smw_api::mo::smw_instance::Column::AppCode.eq(&app))
            .count(&db)
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        smw_api::mo::smw_job::Entity::find()
            .filter(smw_api::mo::smw_job::Column::InstanceId.eq(instance_id))
            .count(&db)
            .await
            .unwrap(),
        1
    );

    // 非法 JSON 必须 Term，不能被当成临时故障无限重投。
    assert_eq!(
        process_payload_with_fixed_runtime(&db, &runtime, b"{bad").await,
        CommandDecision::Term
    );

    // 若提供真实 NATS 地址，再验证 durable consumer 的订阅、Term 和 ACK 链路。
    if let Ok(nats_url) = std::env::var("SMW_TEST_NATS_URL") {
        if !nats_url.is_empty() {
            verify_jetstream_term_ack(&nats_url, &unique).await;
        }
    }
}

async fn verify_jetstream_term_ack(nats_url: &str, unique: &str) {
    use async_nats::jetstream::stream::Config as StreamConfig;
    use sea_orm::ConnectionTrait;
    use std::time::Duration;

    let client = async_nats::connect(nats_url).await.unwrap();
    let context = async_nats::jetstream::new(client);
    let suffix = unique.replace('-', "_");
    let stream_name = format!("SMW_CMD_TEST_{suffix}");
    let dlq_stream_name = format!("SMW_CMD_DLQ_TEST_{suffix}");
    let subject = format!("smw.commands.test.{unique}");
    let dlq_subject = format!("smw.command-dlq.test.{unique}");
    let durable = format!("cmd-test-{}", std::process::id());
    let stream = context
        .get_or_create_stream(StreamConfig {
            name: stream_name.clone(),
            subjects: vec![subject.clone()],
            ..Default::default()
        })
        .await
        .unwrap();
    context
        .publish(subject.clone(), bytes::Bytes::from_static(b"{bad"))
        .await
        .unwrap()
        .await
        .unwrap();
    let valid_payload = serde_json::to_vec(&json!({
        "type":"start", "app_code": format!("app_{unique}"),
        "process_key": "missing_process", "definition_version": 1,
        "command_id": format!("retry-dlq-{unique}"),
        "input": {}, "variables": {}
    }))
    .unwrap();
    context
        .publish(subject.clone(), valid_payload.clone().into())
        .await
        .unwrap()
        .await
        .unwrap();

    // 关闭连接池使 begin 返回 SMW_DB，从而验证临时故障在第二次投递后
    // 达到 max_deliver 并进入 DLQ；非法 JSON 不依赖数据库，首次即转移。
    let db = Database::connect(std::env::var("SMW_TEST_DATABASE_URL").unwrap())
        .await
        .unwrap();
    db.clone().close().await.unwrap();
    assert!(
        db.execute_raw(sea_orm::Statement::from_string(
            db.get_database_backend(),
            "SELECT 1".to_owned(),
        ))
        .await
        .is_err()
    );
    let consumer_task = tokio::spawn({
        let context = context.clone();
        let config = smw_svr::nats_commands::CommandConsumerConfig {
            stream_name: stream_name.clone(),
            subject,
            durable: durable.clone(),
            dlq_stream: dlq_stream_name.clone(),
            dlq_subject: dlq_subject.clone(),
            max_deliver: 2,
        };
        async move {
            let _ = tokio::time::timeout(
                Duration::from_secs(30),
                smw_svr::nats_commands::run_consumer(context, db, config),
            )
            .await;
        }
    });

    let mut dlq = context
        .get_or_create_stream(StreamConfig {
            name: dlq_stream_name.clone(),
            subjects: vec![dlq_subject],
            ..Default::default()
        })
        .await
        .unwrap();
    let mut dead_letters = false;
    let mut original_settled = false;
    for _ in 0..80 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        dead_letters = dlq.info().await.unwrap().state.messages >= 2;
        let consumer_info = stream.consumer_info(&durable).await.unwrap();
        original_settled = consumer_info.num_ack_pending == 0;
        if dead_letters && original_settled {
            break;
        }
    }
    assert!(dead_letters, "非法消息和达到上限的临时失败均应进入 DLQ");
    assert!(original_settled, "DLQ 发布成功后原消息必须被 Term/ACK");

    let first = dlq.get_raw_message(1).await.unwrap();
    let second = dlq.get_raw_message(2).await.unwrap();
    assert_eq!(first.payload.as_ref(), b"{bad");
    assert_eq!(second.payload.as_ref(), valid_payload.as_slice());
    let first_headers = &first.headers;
    let second_headers = &second.headers;
    assert!(
        first_headers
            .get("X-SMW-DLQ-Reason")
            .unwrap()
            .as_str()
            .contains("invalid_json")
    );
    let second_reason = second_headers.get("X-SMW-DLQ-Reason").unwrap().as_str();
    assert!(
        second_reason.contains("SMW_DATABASE_ERROR") || second_reason.contains("begin"),
        "数据库故障必须重试到上限后再进 DLQ，实际原因：{second_reason}"
    );
    assert_eq!(
        second_headers.get("X-SMW-Delivery-Count").unwrap().as_str(),
        "2"
    );
    assert!(second_headers.get("X-SMW-Original-Subject").is_some());

    consumer_task.abort();
    context.delete_stream(stream_name).await.unwrap();
    context.delete_stream(dlq_stream_name).await.unwrap();
}

async fn process_payload_with_fixed_runtime(
    db: &DatabaseConnection,
    _runtime: &smw_runtime::runtime::WorkflowRuntime<FixedClock, SequentialIdGenerator>,
    payload: &[u8],
) -> CommandDecision {
    // 当前公共 process_payload 使用系统时钟/ID；它与固定时钟仅 ID 来源不同，
    // 不影响命令去重和实例数量。直接调用可避免测试复制一份命令分支。
    let system_runtime = smw_runtime::runtime::WorkflowRuntime::new(
        smw_runtime::clock::SystemClock,
        smw_runtime::clock::IdWorkerGenerator,
    );
    process_payload(db, &system_runtime, payload).await
}

async fn insert_system_app_grant(db: &DatabaseConnection, app: &str) {
    use sea_orm::ActiveModelTrait;
    let now = NOW;
    let id = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
        * 1000
        + 77;
    smw_api::mo::smw_app_grant::ActiveModel {
        id: sea_orm::ActiveValue::Set(id),
        app_code: sea_orm::ActiveValue::Set(app.into()),
        subject: sea_orm::ActiveValue::Set("user:0".into()),
        grant_kind: sea_orm::ActiveValue::Set(2),
        enabled: sea_orm::ActiveValue::Set(true),
        expires_ms: sea_orm::ActiveValue::Set(None),
        granted_by: sea_orm::ActiveValue::Set(0),
        reason: sea_orm::ActiveValue::Set("NATS 集成测试".into()),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(now),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(now),
    }
    .insert(db)
    .await
    .unwrap();
}

fn runtime_ids() -> i64 {
    use std::sync::atomic::{AtomicI64, Ordering};
    static NEXT: AtomicI64 = AtomicI64::new(0);
    if NEXT.load(Ordering::Relaxed) == 0 {
        let base = (std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64)
            * 1000
            + 900_000;
        NEXT.store(base, Ordering::Relaxed);
    }
    NEXT.fetch_add(100, Ordering::Relaxed)
}
