//! 敏感字段读取与命令台账回归。设置 SMW_TEST_DATABASE_URL 后运行；
//! 未设置时安全跳过，测试只使用唯一 app_code/command_id。

use sea_orm::{ColumnTrait, Database, EntityTrait, QueryFilter, TransactionTrait};
use serde_json::json;
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::query::{instance_detail, transition_page};
use smw_runtime::runtime::{SendEventCommand, StartCommand, WorkflowRuntime};
use smw_runtime::store::{self, NewDefinitionVersion};

const NOW: i64 = 1_760_009_000_000;

#[tokio::test]
async fn command_replay_detail_and_history_never_return_sensitive_values() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("redact_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let actor = ActorContext::user(0);
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version": 1, "app_code": app, "process_key": key, "name": "脱敏测试",
        "states": [
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
            {"id":"finish","source":"waiting","target":"done","trigger":{"kind":"event","event":"finish"},
             "variable_changes":[{"op":"set","path":"card_number","value":"after-card"},
                                 {"op":"set","path":"order_id","value":"o-2"}]}
        ],
        "variables": {"sensitive_paths": ["card_number", "event_secret"]}
    })).unwrap();

    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &key,
            name: &definition.name,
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
    let start_command = format!("start-{unique}");
    let started = runtime
        .start(
            &tx,
            StartCommand {
                app_code: app.clone(),
                process_key: key.clone(),
                definition_version: Some(1),
                command_id: start_command.clone(),
                business_key: None,
                input: json!({"password": "start-password", "card_number": "62220000"}),
                variables: json!({"card_number": "62220000", "order_id": "o-1"}),
                depth: Some(0),
            },
            &actor,
        )
        .await
        .unwrap();
    assert!(!started.result.to_string().contains("62220000"));
    assert!(!started.result.to_string().contains("start-password"));
    let instance_id: i64 = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    tx.commit().await.unwrap();

    let command = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(&start_command))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    let stored = command.request_json.to_string();
    assert!(
        !stored.contains("62220000"),
        "命令 input 不得保存自定义敏感值: {stored}"
    );
    assert!(
        !stored.contains("start-password"),
        "命令 input 不得保存 password: {stored}"
    );
    assert!(
        !command
            .result_json
            .clone()
            .unwrap()
            .to_string()
            .contains("62220000")
    );

    let tx = db.begin().await.unwrap();
    let event_command = format!("event-{unique}");
    let event = SendEventCommand {
        command_id: event_command.clone(),
        event: "finish".into(),
        event_payload: json!({"event_secret": "event-secret", "public": true}),
        command_payload: json!({"password": "command-password"}),
        expected_revision: None,
    };
    let first = runtime
        .send_event(&tx, &app, instance_id, event.clone(), &actor)
        .await
        .unwrap();
    assert!(!first.result.to_string().contains("62220000"));
    tx.commit().await.unwrap();

    let replay = runtime
        .send_event(&db, &app, instance_id, event, &actor)
        .await
        .unwrap();
    assert!(replay.replayed);
    assert!(!replay.result.to_string().contains("62220000"));
    assert!(!replay.result.to_string().contains("event-secret"));

    let detail = instance_detail(&db, &app, instance_id).await.unwrap();
    assert_eq!(detail["variables"]["card_number"], "***");
    assert_eq!(detail["variables"]["order_id"], "o-2");
    let history = transition_page(&db, &app, instance_id, None, 20)
        .await
        .unwrap();
    assert!(history["items"].as_array().unwrap().len() <= 20);
    assert!(!history.to_string().contains("event-secret"));
    let history_items = history["items"].as_array().unwrap();
    let finish = history_items
        .iter()
        .find(|item| item["transition_id"] == "finish")
        .expect("finish 历史应存在");
    assert_eq!(finish["event_payload"]["event_secret"], "***");
    assert_eq!(finish["event_payload"]["public"], true);
    assert_eq!(finish["variable_diff"]["card_number"]["before"], "***");
    assert_eq!(finish["variable_diff"]["card_number"]["after"], "***");
    assert_eq!(finish["variable_diff"]["order_id"]["before"], "o-1");
    assert_eq!(finish["variable_diff"]["order_id"]["after"], "o-2");
    assert!(!history.to_string().contains("after-card"));

    let event_record = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(&event_command))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    let stored = event_record.request_json.to_string();
    assert!(!stored.contains("event-secret"), "{stored}");
    assert!(!stored.contains("command-password"), "{stored}");

    // 数据库中的执行变量仍可供运行时使用；对外副本必须遮蔽。
    let raw = smw_api::mo::smw_instance::Entity::find_by_id(instance_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(raw.variables_json["card_number"], "after-card");
}

fn runtime_ids() -> i64 {
    use std::sync::atomic::{AtomicI64, Ordering};
    static ID: AtomicI64 = AtomicI64::new(0);
    if ID.load(Ordering::SeqCst) == 0 {
        let millis = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        ID.store(millis.saturating_mul(1_000), Ordering::SeqCst);
    }
    ID.fetch_add(10_000, Ordering::SeqCst)
}
