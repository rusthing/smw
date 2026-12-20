//! I-5 真实 PG 实例筛选、父子关系与命令台账查询。
//! 设置 SMW_TEST_DATABASE_URL 后运行；只使用随机 app_code 和 ID，不清理数据。

use sea_orm::{Database, EntityTrait, IntoActiveModel};
use serde_json::json;
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::command_query::{CommandFilter, command_detail, command_page};
use smw_runtime::query::{InstanceFilter, instance_page_filtered};
use smw_runtime::runtime::{StartCommand, WorkflowRuntime};
use smw_runtime::store::{self, NewDefinitionVersion};

const NOW: i64 = 1_760_011_000_000;

#[tokio::test]
async fn instance_filters_parent_root_and_command_queries_use_large_ids() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("query_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let key = format!("p_{unique}");
    let ids = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 1000),
    );
    let definition = serde_json::from_value(json!({
        "schema_version": 1, "app_code": app, "process_key": key, "name": "查询测试",
        "states": [
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}}
        ]
    }))
    .unwrap();
    store::insert_definition_with_version(
        &db,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &key,
            name: "查询测试",
            definition: &definition,
            version_no: 7,
            published: true,
            operator_id: 11,
            now_ms: NOW,
            id: ids + 1,
            definition_id: ids,
        },
    )
    .await
    .unwrap();

    let started = runtime
        .start(
            &db,
            StartCommand {
                app_code: app.clone(),
                process_key: key,
                definition_version: Some(7),
                command_id: format!("start-{unique}"),
                business_key: Some(format!("biz-{unique}")),
                input: json!({"password": "start-secret"}),
                variables: json!({}),
                depth: Some(0),
            },
            &ActorContext::user(11),
        )
        .await
        .unwrap();
    let root_id: i64 = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let version_id = started.result["definition_version_id"]
        .as_str()
        .and_then(|id| id.parse().ok())
        .unwrap_or(ids + 1);

    // 直接构造第二条实例与关系，避免子流程定义/授权掩盖查询意图。
    let child_id = runtime.next_id_for_admin().unwrap();
    let mut child = smw_api::mo::smw_instance::Entity::find_by_id(root_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap()
        .into_active_model();
    use sea_orm::ActiveModelTrait;
    use sea_orm::ActiveValue::Set;
    child.id = Set(child_id);
    child.business_key = Set(Some(format!("child-{unique}")));
    child.active_business_key = Set(None);
    child.creater_id = Set(22);
    child.create_ms = Set(NOW + 100);
    child.started_ms = Set(NOW + 100);
    child.revision = Set(1);
    child.insert(&db).await.unwrap();
    smw_api::mo::smw_instance_link::ActiveModel {
        id: Set(runtime.next_id_for_admin().unwrap()),
        app_code: Set(app.clone()),
        parent_instance_id: Set(root_id),
        child_instance_id: Set(child_id),
        parent_version_id: Set(version_id),
        child_version_id: Set(version_id),
        call_state_id: Set("call".into()),
        call_node_id: Set("call".into()),
        link_round: Set(1),
        link_status: Set(1),
        failure_policy: Set(1),
        cancel_policy: Set(1),
        depth: Set(1),
        correlation_id: Set(None),
        result_command_id: Set(None),
        result_json: Set(None),
        result_ms: Set(None),
        creater_id: Set(0),
        create_ms: Set(NOW + 100),
        updater_id: Set(0),
        update_ms: Set(NOW + 100),
    }
    .insert(&db)
    .await
    .unwrap();

    let by_ids = instance_page_filtered(
        &db,
        Some(&app),
        None,
        None,
        None,
        InstanceFilter {
            instance_ids: vec![root_id, child_id],
            ..Default::default()
        },
        10,
        0,
    )
    .await
    .unwrap();
    assert_eq!(by_ids["total"], 2);
    let by_version = instance_page_filtered(
        &db,
        Some(&app),
        None,
        None,
        None,
        InstanceFilter {
            version_no: Some(7),
            definition_version_id: Some(version_id),
            ..Default::default()
        },
        10,
        0,
    )
    .await
    .unwrap();
    assert_eq!(by_version["total"], 2);
    let by_operator = instance_page_filtered(
        &db,
        Some(&app),
        None,
        None,
        None,
        InstanceFilter {
            operator_id: Some(22),
            ..Default::default()
        },
        10,
        0,
    )
    .await
    .unwrap();
    assert_eq!(by_operator["items"][0]["id"], child_id.to_string());
    let by_create_range = instance_page_filtered(
        &db,
        Some(&app),
        None,
        None,
        None,
        InstanceFilter {
            create_ms_from: Some(NOW + 50),
            create_ms_to: Some(NOW + 150),
            ..Default::default()
        },
        10,
        0,
    )
    .await
    .unwrap();
    assert_eq!(by_create_range["total"], 1);
    let by_started_range = instance_page_filtered(
        &db,
        Some(&app),
        None,
        None,
        None,
        InstanceFilter {
            started_ms_from: Some(NOW),
            started_ms_to: Some(NOW),
            ..Default::default()
        },
        10,
        0,
    )
    .await
    .unwrap();
    assert_eq!(by_started_range["items"][0]["id"], root_id.to_string());
    let children = instance_page_filtered(
        &db,
        Some(&app),
        None,
        None,
        None,
        InstanceFilter {
            parent_instance_id: Some(root_id),
            ..Default::default()
        },
        10,
        0,
    )
    .await
    .unwrap();
    assert_eq!(children["items"][0]["id"], child_id.to_string());
    let tree = instance_page_filtered(
        &db,
        Some(&app),
        None,
        None,
        None,
        InstanceFilter {
            root_instance_id: Some(root_id),
            ..Default::default()
        },
        10,
        0,
    )
    .await
    .unwrap();
    assert_eq!(tree["total"], 2);
    let roots = instance_page_filtered(
        &db,
        Some(&app),
        None,
        None,
        None,
        InstanceFilter {
            root_only: Some(true),
            ..Default::default()
        },
        10,
        0,
    )
    .await
    .unwrap();
    assert_eq!(roots["items"][0]["id"], root_id.to_string());

    let command_id = format!("start-{unique}");
    let commands = command_page(
        &db,
        &app,
        CommandFilter {
            instance_id: Some(root_id),
            command_id: Some(&command_id),
            operator_id: Some(11),
            command_status: Some(1),
            create_ms_from: Some(NOW),
            create_ms_to: Some(NOW),
            ..Default::default()
        },
        10,
        0,
    )
    .await
    .unwrap();
    assert_eq!(commands["total"], 1, "{commands}");
    let record_id = commands["items"][0]["record_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    assert_eq!(commands["items"][0]["actor_json"]["subjects"][0], "user:11");
    assert_eq!(commands["items"][0]["request"]["input"]["password"], "***");
    assert!(commands["items"][0]["result"].is_object());
    assert!(
        commands["items"][0]["transition_ids"]
            .as_array()
            .unwrap()
            .len()
            >= 1
    );
    let detail = command_detail(&db, &app, record_id).await.unwrap();
    assert_eq!(detail["command_id"], command_id);
    assert_eq!(detail["instance"]["id"], root_id.to_string());

    let all_for_instance = command_page(
        &db,
        &app,
        CommandFilter {
            instance_id: Some(root_id),
            ..Default::default()
        },
        10,
        0,
    )
    .await
    .unwrap();
    assert!(all_for_instance["total"].as_u64().unwrap() >= 1);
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
    ID.fetch_add(100, Ordering::SeqCst)
}
