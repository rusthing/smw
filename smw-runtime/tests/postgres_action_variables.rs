//! 事件后动作模板必须读取本次转移后的变量快照。

use sea_orm::{ColumnTrait, Database, EntityTrait, QueryFilter, TransactionTrait};
use serde_json::json;
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::runtime::{SendEventCommand, StartCommand, WorkflowRuntime};
use smw_runtime::store::{self, NewDefinitionVersion};

const NOW: i64 = 1_760_008_000_000;

#[tokio::test]
async fn event_action_template_uses_post_transition_variables() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("action_vars_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let actor = ActorContext::user(0);
    let definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"事件变量模板",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
            {"id":"finish","source":"waiting","target":"done","trigger":{"kind":"event","event":"finish"},
             "variable_changes":[{"op":"set","path":"order.status","value":"done"}],
             "actions":["after_finish"]}
        ],
        "actions":[{
            "id":"after_finish","name":"完成后事件","kind":"rust","handler_code":"test",
            "payload_template":{"status":"${variables.order.status}","event":"${event.finish}"}
        }]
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
    let started = runtime
        .start(
            &tx,
            StartCommand {
                app_code: app.clone(),
                process_key: key.clone(),
                definition_version: Some(1),
                command_id: format!("start-{unique}"),
                business_key: None,
                input: json!({}),
                variables: json!({"order":{"status":"pending"}}),
                depth: Some(0),
            },
            &actor,
        )
        .await
        .unwrap();
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    tx.commit().await.unwrap();

    let tx = db.begin().await.unwrap();
    runtime
        .send_event(
            &tx,
            &app,
            instance_id,
            SendEventCommand {
                command_id: format!("finish-{unique}"),
                event: "finish".into(),
                event_payload: json!({"finish":"yes"}),
                command_payload: json!({}),
                expected_revision: None,
            },
            &actor,
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let jobs = smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_job::Column::ActionId.eq("after_finish"))
        .all(&db)
        .await
        .unwrap();
    assert_eq!(jobs.len(), 1);
    assert_eq!(
        jobs[0].request_json,
        Some(json!({"status":"done","event":"yes"}))
    );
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
