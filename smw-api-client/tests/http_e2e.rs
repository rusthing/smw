//! 真实 HTTP 联调：仅在设置 SMW_TEST_HTTP_URL 时运行。
//! 使用独立 app/process/command 编码，可重复执行，不依赖外部 ADM 写库。

use serde_json::{Value, json};
use smw_api::dto::{
    SendEventDto, StartInstanceDto, TaskCompleteDto, TaskOperationDto, TaskVoteDto,
};
use smw_api_client::SmwClient;

fn unique(prefix: &str) -> String {
    format!("{prefix}_{}_{}", std::process::id(), chrono_like_now())
}

fn chrono_like_now() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis()
}

#[tokio::test]
async fn api_client_completes_publish_start_event_claim_and_task() {
    let Ok(base) = std::env::var("SMW_TEST_HTTP_URL") else {
        return;
    };
    if base.is_empty() {
        return;
    }
    let client = SmwClient::new(base).unwrap();
    let unique = unique("client_e2e");
    let app_code = format!("app_{unique}");
    let process_key = "approval".to_string();
    let command_prefix = format!("cmd_{unique}");
    let definition = definition(&app_code, &process_key);

    let validation = client
        .validate_definition(definition.clone())
        .await
        .unwrap();
    assert!(validation.valid, "{:?}", validation.errors);
    client
        .publish_definition(
            format!("{command_prefix}_publish"),
            definition,
            Some("client e2e".into()),
        )
        .await
        .unwrap();

    let start = StartInstanceDto {
        app_code: app_code.clone(),
        process_key: process_key.clone(),
        definition_version: Some(1),
        command_id: format!("{command_prefix}_start"),
        business_key: Some(format!("biz_{unique}")),
        input: json!({"order_id": "o-client"}),
        variables: json!({"order": {"id": "o-client"}}),
        expected_depth: None,
    };
    let started = client.start_instance(&start).await.unwrap();
    let instance_id = started.instance_id.to_string();
    assert!(!started.replayed);
    let replay = client.start_instance(&start).await.unwrap();
    assert!(replay.replayed);
    assert_eq!(replay.instance_id.to_string(), instance_id);

    let tasks = client.task_page(&app_code, "candidate", 50).await.unwrap();
    let items = tasks["items"].as_array().unwrap();
    let task = items
        .iter()
        .find(|task| task["instance_id"] == instance_id)
        .expect("新实例的候选任务应出现在待办中");
    let task_id = task["id"].as_str().unwrap().to_string();

    let claim = TaskOperationDto {
        app_code: app_code.clone(),
        command_id: format!("{command_prefix}_claim"),
        target_subjects: vec![],
        reason: None,
        expected_revision: None,
        return_to: None,
    };
    client
        .claim_task(&instance_id, &task_id, &claim)
        .await
        .unwrap();
    let complete = TaskCompleteDto {
        app_code: app_code.clone(),
        command_id: format!("{command_prefix}_complete"),
        vote: TaskVoteDto::Approve,
        comment: Some("API client e2e".into()),
        form_data: json!({"approved": true}),
        expected_revision: None,
    };
    let completed = client
        .complete_task(&instance_id, &task_id, &complete)
        .await
        .unwrap();
    assert!(completed["flow"]["finished"].as_bool().unwrap());
    assert_eq!(completed["flow"]["status"], "completed");

    let detail = client
        .instance_detail(&app_code, &instance_id)
        .await
        .unwrap();
    assert_eq!(detail["status"], 3);
    assert_eq!(detail["active_states"], json!(["done"]));

    // 已完成实例不再接受未定义事件；客户端必须提取 SMW 错误码和 HTTP 状态。
    let error = client
        .send_event(
            &instance_id,
            &SendEventDto {
                app_code: app_code.clone(),
                command_id: format!("{command_prefix}_bad_event"),
                event: "not-defined".into(),
                event_payload: json!({}),
                expected_revision: None,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(error.status.unwrap().as_u16(), 500);
    assert_eq!(error.code, "SMW_INVALID_INSTANCE_STATE");
    assert!(!error.message.is_empty());
}

fn definition(app_code: &str, process_key: &str) -> Value {
    json!({
        "schema_version": 1,
        "app_code": app_code,
        "process_key": process_key,
        "name": "API Client E2E",
        "states": [
            {"id":"__start","name":"开始","kind":"initial"},
            {"id":"approve","name":"审批","kind":"simple"},
            {"id":"done","name":"完成","kind":"final"}
        ],
        "transitions": [
            {"id":"start","source":"__start","target":"approve","trigger":{"kind":"automatic"}},
            {"id":"approved","source":"approve","target":"done","trigger":{"kind":"event","event":"task_complete"}}
        ],
        "tasks": [{
            "id":"approval","state_id":"approve","name":"客户端审批","mode":"single",
            "subjects":[{"kind":"user","value":"0"}], "claim_required":true,
            "complete_event":"task_complete"
        }]
    })
}
