//! 真实 HTTP StepLimit 独立事务提交测试。
//! 需要 SMW_TEST_DATABASE_URL；默认请求本机 19017，可用 SMW_TEST_HTTP_URL 覆盖。

use sea_orm::{
    ColumnTrait, Database, DatabaseConnection, EntityTrait, PaginatorTrait, QueryFilter,
    TransactionTrait,
};
use serde_json::{Value, json};
use smw_runtime::store::{self, NewDefinitionVersion};

const NOW: i64 = 1_700_000_900_000;

#[tokio::test]
async fn http_step_limit_returns_error_and_commits_stuck_diagnostics() {
    let Ok(database_url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if database_url.is_empty() {
        return;
    }
    let Ok(base) = std::env::var("SMW_TEST_HTTP_URL") else {
        eprintln!("SMW_TEST_HTTP_URL 未设置：跳过真实 HTTP StepLimit 测试");
        return;
    };
    if base.is_empty() {
        return;
    }
    let db = Database::connect(database_url).await.unwrap();
    let unique = format!("http_step_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let definition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":key,"name":"HTTP 自动环",
        "max_steps_per_command":5,
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"},
            {"id":"a","kind":"simple","name":"A"},
            {"id":"b","kind":"simple","name":"B"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
            {"id":"loop_start","source":"waiting","target":"a","trigger":{"kind":"event","event":"loop"}},
            {"id":"approved","source":"waiting","target":"a","trigger":{"kind":"event","event":"approved"}},
            {"id":"ab","source":"a","target":"b","trigger":{"kind":"automatic"}},
            {"id":"ba","source":"b","target":"a","trigger":{"kind":"automatic"}}
        ],
        "tasks":[{
            "id":"approval_task","state_id":"waiting","name":"审批","mode":"single",
            "subjects":[{"kind":"user","value":"0"}],"claim_required":false,
            "complete_event":"approved"
        }]
    })).unwrap();
    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &key,
            name: "HTTP 自动环",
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
    insert_grant(&db, &app, "user:0").await;

    let http = reqwest::Client::new();
    let response = http
        .post(format!("{base}/smw/instance/start"))
        .header("content-type", "application/json")
        .header("X-User-Id", "0")
        .json(&json!({
            "app_code":app, "process_key":key, "definition_version":1,
            "command_id":format!("start-{unique}"), "input":{}, "variables":{}
        }))
        .send()
        .await
        .unwrap();
    assert!(
        response.status().is_success(),
        "start HTTP {}",
        response.status()
    );
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["result"], 1, "{body}");
    let instance_id = body["extra"]["instance_id"].as_str().unwrap();

    let command_id = format!("loop-{unique}");
    let response = http
        .post(format!("{base}/smw/instance/{instance_id}/event"))
        .header("content-type", "application/json")
        .header("X-User-Id", "0")
        .json(&json!({
            "app_code":app, "command_id":command_id, "event":"loop", "event_payload":{}
        }))
        .send()
        .await
        .unwrap();
    let status = response.status();
    let body: Value = response.json().await.unwrap();
    let text = body.to_string();
    assert!(
        status.is_server_error() || status.is_client_error(),
        "StepLimit 应返回业务错误: {status} {text}"
    );
    assert!(text.contains("SMW_STEP_LIMIT_EXCEEDED"), "{status} {text}");

    let instance =
        smw_api::mo::smw_instance::Entity::find_by_id(instance_id.parse::<i64>().unwrap())
            .one(&db)
            .await
            .unwrap()
            .unwrap();
    assert_eq!(instance.instance_status, 7);
    assert!(instance.stuck_since_ms.is_some());
    let command = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(&command_id))
        .one(&db)
        .await
        .unwrap()
        .expect("HTTP 返回错误后命令记录必须已提交");
    assert_eq!(command.command_status, 2);
    assert_eq!(
        command.error_code.as_deref(),
        Some("SMW_STEP_LIMIT_EXCEEDED")
    );

    // NATS 共用处理函数也必须提交 stuck 诊断，并 Term 毒消息而非无限重投。
    let nats_command_id = format!("nats-loop-{unique}");
    let payload = serde_json::to_vec(&json!({
        "type":"event", "instance_id":instance_id, "app_code":app,
        "command_id":nats_command_id, "event":"loop", "event_payload":{}
    }))
    .unwrap();
    let runtime = smw_runtime::runtime::WorkflowRuntime::new(
        smw_runtime::clock::FixedClock::new(NOW + 100),
        smw_runtime::clock::SequentialIdGenerator::new(ids as u64 + 10_000),
    );
    // 先 Unstick 并回到可处理事件的状态，避免重复命令被状态检查提前拒绝。
    let tx = db.begin().await.unwrap();
    smw_runtime::admin::execute_instance_admin(
        &runtime,
        &tx,
        &app,
        instance_id.parse().unwrap(),
        smw_runtime::admin::InstanceAdminAction::Unstick,
        smw_runtime::admin::InstanceAdminCommand {
            command_id: format!("unstick-nats-{unique}"),
            reason: "NATS 测试恢复".into(),
            expected_revision: None,
        },
        &smw_runtime::actor::ActorContext::user(0),
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let decision = smw_svr::nats_commands::process_payload(&db, &runtime, &payload).await;
    assert_eq!(decision, smw_svr::nats_commands::CommandDecision::Term);
    let nats_command = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(&nats_command_id))
        .one(&db)
        .await
        .unwrap()
        .expect("NATS StepLimit 失败命令必须已提交");
    assert_eq!(nats_command.command_status, 2);
    let instance =
        smw_api::mo::smw_instance::Entity::find_by_id(instance_id.parse::<i64>().unwrap())
            .one(&db)
            .await
            .unwrap()
            .unwrap();
    assert_eq!(instance.instance_status, 7);

    // 任务办理派生的 approved 事件走同一 StepLimit 边界；先从 NATS 造成的
    // stuck 恢复，外层任务命令和 flow 命令都必须失败落账。
    let tx = db.begin().await.unwrap();
    smw_runtime::admin::execute_instance_admin(
        &runtime,
        &tx,
        &app,
        instance_id.parse().unwrap(),
        smw_runtime::admin::InstanceAdminAction::Unstick,
        smw_runtime::admin::InstanceAdminCommand {
            command_id: format!("unstick-task-{unique}"),
            reason: "任务 HTTP 测试恢复".into(),
            expected_revision: None,
        },
        &smw_runtime::actor::ActorContext::user(0),
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let task = smw_api::mo::smw_task::Entity::find()
        .filter(smw_api::mo::smw_task::Column::InstanceId.eq(instance_id.parse::<i64>().unwrap()))
        .one(&db)
        .await
        .unwrap()
        .expect("启动后应生成审批任务");
    let task_command_id = format!("complete-{unique}");
    let response = http
        .post(format!(
            "{base}/smw/instance/{instance_id}/task/{}/complete",
            task.id
        ))
        .header("content-type", "application/json")
        .header("X-User-Id", "0")
        .json(&json!({
            "app_code":app, "command_id":task_command_id, "vote":"approve",
            "comment":"自动环审批", "form_data":{}
        }))
        .send()
        .await
        .unwrap();
    let body: Value = response.json().await.unwrap();
    assert!(
        body.to_string().contains("SMW_STEP_LIMIT_EXCEEDED"),
        "{body}"
    );
    for command_id in [task_command_id.clone(), format!("{task_command_id}:flow")] {
        let command = smw_api::mo::smw_command::Entity::find()
            .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
            .filter(smw_api::mo::smw_command::Column::CommandId.eq(&command_id))
            .one(&db)
            .await
            .unwrap()
            .unwrap_or_else(|| panic!("缺少 {command_id}"));
        assert_eq!(command.command_status, 2, "{command_id}");
        assert_eq!(command.instance_id, Some(instance_id.parse().unwrap()));
    }

    // 启动阶段自动环也必须保留已创建实例、启动前缀和失败命令，而不是整笔回滚。
    let start_key = format!("start_loop_{unique}");
    let start_definition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":start_key,"name":"HTTP 启动自动环",
        "max_steps_per_command":5,
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"a","kind":"simple","name":"A"},
            {"id":"b","kind":"simple","name":"B"}
        ],
        "transitions":[
            {"id":"start","source":"__start","target":"a","trigger":{"kind":"automatic"}},
            {"id":"ab","source":"a","target":"b","trigger":{"kind":"automatic"}},
            {"id":"ba","source":"b","target":"a","trigger":{"kind":"automatic"}}
        ]
    }))
    .unwrap();
    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &start_key,
            name: "HTTP 启动自动环",
            definition: &start_definition,
            version_no: 1,
            published: true,
            operator_id: 0,
            now_ms: NOW,
            id: ids + 3,
            definition_id: ids + 2,
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let start_command_id = format!("start-loop-{unique}");
    let response = http
        .post(format!("{base}/smw/instance/start"))
        .header("content-type", "application/json")
        .header("X-User-Id", "0")
        .json(&json!({
            "app_code":app, "process_key":start_key, "definition_version":1,
            "command_id":start_command_id, "business_key":"http-start-loop",
            "input":{}, "variables":{}
        }))
        .send()
        .await
        .unwrap();
    let status = response.status();
    let body: Value = response.json().await.unwrap();
    assert!(
        body.to_string().contains("SMW_STEP_LIMIT_EXCEEDED"),
        "{status} {body}"
    );
    let start_command = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(&start_command_id))
        .one(&db)
        .await
        .unwrap()
        .expect("启动失败命令必须已提交");
    assert_eq!(start_command.command_status, 2);
    assert_eq!(
        start_command.error_code.as_deref(),
        Some("SMW_STEP_LIMIT_EXCEEDED")
    );
    let start_instance_id = start_command.instance_id.expect("启动命令必须回填实例");
    let start_instance = smw_api::mo::smw_instance::Entity::find_by_id(start_instance_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(start_instance.instance_status, 7);
    assert_eq!(
        start_instance.business_key.as_deref(),
        Some("http-start-loop")
    );
    assert!(
        smw_api::mo::smw_transition::Entity::find()
            .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(start_instance_id))
            .count(&db)
            .await
            .unwrap()
            >= 2
    );
}

async fn insert_grant(db: &DatabaseConnection, app: &str, subject: &str) {
    use sea_orm::ActiveModelTrait;
    let id = runtime_ids();
    smw_api::mo::smw_app_grant::ActiveModel {
        id: sea_orm::ActiveValue::Set(id),
        app_code: sea_orm::ActiveValue::Set(app.into()),
        subject: sea_orm::ActiveValue::Set(subject.into()),
        grant_kind: sea_orm::ActiveValue::Set(2),
        enabled: sea_orm::ActiveValue::Set(true),
        expires_ms: sea_orm::ActiveValue::Set(None),
        granted_by: sea_orm::ActiveValue::Set(0),
        reason: sea_orm::ActiveValue::Set("HTTP StepLimit 测试".into()),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(NOW),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(NOW),
    }
    .insert(db)
    .await
    .unwrap();
}

fn runtime_ids() -> i64 {
    use std::sync::atomic::{AtomicI64, Ordering};
    static NEXT: AtomicI64 = AtomicI64::new(0);
    if NEXT.load(Ordering::Relaxed) == 0 {
        let base = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
            * 1000
            + 700_000;
        NEXT.store(base, Ordering::Relaxed);
    }
    NEXT.fetch_add(100, Ordering::Relaxed)
}
