//! 父子流程真实 PostgreSQL 测试。

use sea_orm::{
    ActiveModelTrait, ColumnTrait, Database, DatabaseConnection, EntityTrait, PaginatorTrait,
    QueryFilter, QueryOrder, TransactionTrait,
};
use serde_json::{Value, json};
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::error::WorkflowError;
use smw_runtime::runtime::{SendEventCommand, StartCommand, WorkflowRuntime};
use smw_runtime::store::{self, NewDefinitionVersion};
use smw_runtime::subprocess::{SubprocessPolicy, links_for_parent, scan_results_for_app};

const NOW: i64 = 1_760_005_000_000;

#[tokio::test]
async fn child_starts_atomically_and_result_propagates_once() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("sub_{}_{}", std::process::id(), NOW);
    let parent_app = format!("app_parent_{unique}");
    let child_app = format!("app_child_{unique}");
    let parent_key = format!("parent_{unique}");
    let child_key = format!("child_{unique}");
    let ids = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let actor = ActorContext::user(0);

    let child_def: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":child_app,"process_key":child_key,"name":"子流程",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
            {"id":"finish","source":"waiting","target":"done","trigger":{"kind":"event","event":"finish"},
             "variable_changes":[{"op":"set","path":"order_id","value":"o-2"}]}
        ]
    })).unwrap();
    let parent_def: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":parent_app,"process_key":parent_key,"name":"父流程",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"call","kind":"subprocess","name":"调用子流程"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[
            {"id":"start","source":"__start","target":"call","trigger":{"kind":"automatic"}},
            {"id":"child_done","source":"call","target":"done","trigger":{"kind":"event","event":"child_finished"}}
        ],
        "subprocesses":[{
            "id":"child_call","state_id":"call","app_code":child_app,"process_key":child_key,
            "version_policy":"pinned","pinned_version":1,"complete_event":"child_finished",
            "failure_policy":"fail_parent","cancel_policy":"keep_child",
            "input_mapping":{"order_id":"order.id"},
            "output_mapping":{"child_order":"variables.order_id","child_result":"result.finished"}
        }]
    })).unwrap();

    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &child_app,
            process_key: &child_key,
            name: &child_def.name,
            definition: &child_def,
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
    // 同应用域策略默认拒绝跨 app；测试显式把父定义中的子应用改成父应用不适用，
    // 因此先验证默认拒绝，再通过允许策略的直接启动函数验证跨应用路径。
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &parent_app,
            process_key: &parent_key,
            name: &parent_def.name,
            definition: &parent_def,
            version_no: 1,
            published: true,
            operator_id: 0,
            now_ms: NOW,
            id: ids + 2,
            definition_id: ids + 3,
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let tx = db.begin().await.unwrap();
    let error = runtime
        .start(
            &tx,
            StartCommand {
                app_code: parent_app.clone(),
                process_key: parent_key.clone(),
                definition_version: Some(1),
                command_id: format!("parent-start-{unique}"),
                business_key: Some("biz".into()),
                input: json!({}),
                variables: json!({"order":{"id":"o-1"}}),
                depth: Some(0),
            },
            &actor,
        )
        .await
        .unwrap_err();
    tx.rollback().await.unwrap();
    assert_eq!(
        error.code(),
        "SMW_APP_DOMAIN_FORBIDDEN",
        "默认不得跨应用启动子流程"
    );

    // 授权后使用同一父定义和命令重试：白名单必须允许精确的调用方、
    // 源流程与目标流程，且子实例/link/父命令在同一事务提交。
    let grant_id = runtime.next_id_for_admin().unwrap();
    smw_api::mo::smw_subprocess_grant::ActiveModel {
        id: sea_orm::ActiveValue::Set(grant_id),
        caller_subject: sea_orm::ActiveValue::Set("user:0".into()),
        source_app_code: sea_orm::ActiveValue::Set(parent_app.clone()),
        source_process_key: sea_orm::ActiveValue::Set(parent_key.clone()),
        target_app_code: sea_orm::ActiveValue::Set(child_app.clone()),
        target_process_key: sea_orm::ActiveValue::Set(child_key.clone()),
        enabled: sea_orm::ActiveValue::Set(true),
        expires_ms: sea_orm::ActiveValue::Set(None),
        granted_by: sea_orm::ActiveValue::Set(0),
        reason: sea_orm::ActiveValue::Set("子流程正向集成测试".into()),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(NOW),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(NOW),
    }
    .insert(&db)
    .await
    .unwrap();
    let tx = db.begin().await.unwrap();
    let authorized = runtime
        .start(
            &tx,
            StartCommand {
                app_code: parent_app.clone(),
                process_key: parent_key.clone(),
                definition_version: Some(1),
                command_id: format!("parent-start-authorized-{unique}"),
                business_key: Some("biz-cross".into()),
                input: json!({}),
                variables: json!({"order":{"id":"o-cross"}}),
                depth: Some(0),
            },
            &actor,
        )
        .await
        .unwrap();
    let cross_parent_id = authorized.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    tx.commit().await.unwrap();
    let cross_links = links_for_parent(&db, cross_parent_id).await.unwrap();
    assert_eq!(cross_links.len(), 1, "白名单命中后必须创建跨应用 link");
    let cross_child_id = cross_links[0]["child_instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    let cross_child = smw_api::mo::smw_instance::Entity::find_by_id(cross_child_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cross_child.app_code, child_app);

    // 改用同 app 的子流程定义，验证完整父子闭环。
    let same_app_child_key = format!("child_same_{unique}");
    let mut same_child = child_def.clone();
    same_child.app_code = parent_app.clone();
    same_child.process_key = same_app_child_key.clone();
    let mut same_parent = parent_def.clone();
    same_parent.subprocesses[0].app_code = parent_app.clone();
    same_parent.subprocesses[0].process_key = same_app_child_key;
    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &parent_app,
            process_key: &same_child.process_key,
            name: &same_child.name,
            definition: &same_child,
            version_no: 1,
            published: true,
            operator_id: 0,
            now_ms: NOW,
            id: ids + 4,
            definition_id: ids + 5,
        },
    )
    .await
    .unwrap();
    store::insert_version_only(
        &tx,
        NewDefinitionVersion {
            app_code: &parent_app,
            process_key: &parent_key,
            name: &same_parent.name,
            definition: &same_parent,
            version_no: 2,
            published: true,
            operator_id: 0,
            now_ms: NOW,
            id: ids + 6,
            definition_id: ids + 3,
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let tx = db.begin().await.unwrap();
    let parent = runtime
        .start(
            &tx,
            StartCommand {
                app_code: parent_app.clone(),
                process_key: parent_key,
                definition_version: Some(2),
                command_id: format!("parent-ok-{unique}"),
                business_key: Some("biz-2".into()),
                input: json!({}),
                variables: json!({"order":{"id":"o-2"}}),
                depth: Some(0),
            },
            &actor,
        )
        .await
        .unwrap();
    let parent_id = parent.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    tx.commit().await.unwrap();
    let links = links_for_parent(&db, parent_id).await.unwrap();
    assert_eq!(links.len(), 1);
    assert_eq!(links[0]["status"], 1);
    let child_id = links[0]["child_instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    let child_command = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::InstanceId.eq(child_id))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        child_command.request_json["input"]["order_id"],
        json!("o-2")
    );

    let tx = db.begin().await.unwrap();
    runtime
        .send_event(
            &tx,
            &parent_app,
            child_id,
            SendEventCommand {
                command_id: format!("child-finish-{unique}"),
                event: "finish".into(),
                event_payload: json!({}),
                command_payload: json!({}),
                expected_revision: None,
            },
            &actor,
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let propagated = scan_results_for_app(&db, &runtime, Some(&parent_app), 20)
        .await
        .unwrap();
    assert!(propagated >= 1);
    let parent_instance = smw_api::mo::smw_instance::Entity::find_by_id(parent_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(parent_instance.instance_status, 3);
    assert_eq!(parent_instance.variables_json["child_order"], json!("o-2"));
    assert_eq!(parent_instance.variables_json["child_result"], json!(true));
    let links = links_for_parent(&db, parent_id).await.unwrap();
    assert_eq!(links[0]["status"], 2);
    let link_model = smw_api::mo::smw_instance_link::Entity::find()
        .filter(smw_api::mo::smw_instance_link::Column::ParentInstanceId.eq(parent_id))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    let result_command_id = link_model
        .result_command_id
        .expect("成功回灌后必须持久化原结果命令 ID");
    let again = scan_results_for_app(&db, &runtime, Some(&parent_app), 20)
        .await
        .unwrap();
    assert_eq!(again, 0, "已回灌 link 不应重复处理");
    // 使用 link 上真实的结果命令重放：必须命中命令台账，而不是因终态或
    // 不存在的 command id 失败；输出映射和 revision 均不得再次推进。
    let before_replay = parent_instance.revision;
    let saved_command = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&parent_app))
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(&result_command_id))
        .one(&db)
        .await
        .unwrap()
        .expect("结果命令台账应存在");
    let saved_request = &saved_command.request_json;
    let outcome = runtime
        .send_event(
            &db,
            &parent_app,
            parent_id,
            SendEventCommand {
                command_id: result_command_id,
                event: saved_request["event"].as_str().unwrap().into(),
                event_payload: saved_request["event_payload"].clone(),
                command_payload: saved_request["command_payload"].clone(),
                expected_revision: saved_request["expected_revision"].as_u64(),
            },
            &actor,
        )
        .await
        .unwrap();
    assert!(outcome.replayed, "原结果命令应识别为重放");
    let after_replay = smw_api::mo::smw_instance::Entity::find_by_id(parent_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after_replay.revision, before_replay);
    assert_eq!(after_replay.variables_json["child_order"], json!("o-2"));
    assert_eq!(after_replay.variables_json["child_result"], json!(true));
    let after_link = smw_api::mo::smw_instance_link::Entity::find_by_id(link_model.id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after_link.link_status, 2);
    assert_eq!(after_link.result_ms, link_model.result_ms);
}

#[tokio::test]
async fn parent_cancel_policy_controls_child_and_compensation() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    for (policy, expected_child_status, expected_link_status, expect_compensation) in [
        ("keep_child", 1_i16, 6_i16, false),
        ("cancel_child", 5, 4, false),
        ("compensate_child", 1, 6, true),
    ] {
        let unique = format!("policy_{}_{}_{}", std::process::id(), NOW, policy);
        let app = format!("app_{unique}");
        let parent_key = format!("parent_{unique}");
        let child_key = format!("child_{unique}");
        let ids = runtime_ids();
        let clock = FixedClock::new(NOW);
        let runtime = WorkflowRuntime::new(&clock, SequentialIdGenerator::new(ids as u64 + 100));
        let actor = ActorContext::user(0);
        let child_def: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
            "schema_version":1,"app_code":app,"process_key":child_key,"name":"子流程",
            "states":[
                {"id":"__start","kind":"initial","name":"开始"},
                {"id":"waiting","kind":"simple","name":"等待","entry_actions":["forward"]},
                {"id":"done","kind":"final","name":"完成"}
            ],
            "transitions":[
                {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
                {"id":"finish","source":"waiting","target":"done","trigger":{"kind":"event","event":"finish"}}
            ],
            "actions":[{
                "id":"forward","name":"正向动作","kind":"rust","handler_code":"forward"
            },{
                "id":"reverse","name":"补偿动作","kind":"rust","handler_code":"reverse"
            }],
            "compensations":[{"id":"comp","action_id":"forward","compensation_action_id":"reverse"}]
        })).unwrap();
        let parent_def: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
            "schema_version":1,"app_code":app,"process_key":parent_key,"name":"父流程",
            "states":[
                {"id":"__start","kind":"initial","name":"开始"},
                {"id":"call","kind":"subprocess","name":"调用子流程"},
                {"id":"done","kind":"final","name":"完成"}
            ],
            "transitions":[
                {"id":"start","source":"__start","target":"call","trigger":{"kind":"automatic"}},
                {"id":"child_done","source":"call","target":"done","trigger":{"kind":"event","event":"child_finished"}}
            ],
            "subprocesses":[{
                "id":"child_call","state_id":"call","app_code":app,"process_key":child_key,
                "version_policy":"pinned","pinned_version":1,"complete_event":"child_finished",
                "failure_policy":"fail_parent","cancel_policy":policy
            }]
        })).unwrap();

        let tx = db.begin().await.unwrap();
        store::insert_definition_with_version(
            &tx,
            NewDefinitionVersion {
                app_code: &app,
                process_key: &child_key,
                name: &child_def.name,
                definition: &child_def,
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
        store::insert_definition_with_version(
            &tx,
            NewDefinitionVersion {
                app_code: &app,
                process_key: &parent_key,
                name: &parent_def.name,
                definition: &parent_def,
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

        let tx = db.begin().await.unwrap();
        let parent = runtime
            .start(
                &tx,
                StartCommand {
                    app_code: app.clone(),
                    process_key: parent_key,
                    definition_version: Some(1),
                    command_id: format!("parent-{unique}"),
                    business_key: Some(format!("biz-{unique}")),
                    input: json!({}),
                    variables: json!({}),
                    depth: Some(0),
                },
                &actor,
            )
            .await
            .unwrap();
        let parent_id = parent.result["instance_id"]
            .as_str()
            .unwrap()
            .parse::<i64>()
            .unwrap();
        let links = links_for_parent(&tx, parent_id).await.unwrap();
        let child_id = links[0]["child_instance_id"]
            .as_str()
            .unwrap()
            .parse::<i64>()
            .unwrap();
        let child_job = smw_api::mo::smw_job::Entity::find()
            .filter(smw_api::mo::smw_job::Column::InstanceId.eq(child_id))
            .one(&tx)
            .await
            .unwrap()
            .expect("子流程应有一个正向动作作业");
        // 人工构造一个已完成的正向动作，供 compensate_child 生成 LIFO 补偿。
        smw_api::mo::smw_job::Entity::update_many()
            .col_expr(
                smw_api::mo::smw_job::Column::JobStatus,
                sea_orm::sea_query::Expr::value(3),
            )
            .col_expr(
                smw_api::mo::smw_job::Column::FinishedMs,
                sea_orm::sea_query::Expr::value(NOW),
            )
            .filter(smw_api::mo::smw_job::Column::Id.eq(child_job.id))
            .exec(&tx)
            .await
            .unwrap();
        let parent_model = smw_api::mo::smw_instance::Entity::find_by_id(parent_id)
            .one(&tx)
            .await
            .unwrap()
            .unwrap();
        let link_model = smw_api::mo::smw_instance_link::Entity::find()
            .filter(smw_api::mo::smw_instance_link::Column::ParentInstanceId.eq(parent_id))
            .one(&tx)
            .await
            .unwrap()
            .unwrap();
        let propagated = smw_runtime::subprocess::propagate_parent_cancellation(
            &tx,
            &parent_model,
            NOW + 10,
            || Ok(runtime.next_id_for_admin()?),
        )
        .await
        .unwrap();
        assert_eq!(propagated, 1, "policy={policy}, link={link_model:?}");
        tx.commit().await.unwrap();

        let child = smw_api::mo::smw_instance::Entity::find_by_id(child_id)
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            child.instance_status, expected_child_status,
            "policy={policy}"
        );
        let links = links_for_parent(&db, parent_id).await.unwrap();
        assert_eq!(links[0]["status"], expected_link_status, "policy={policy}");
        let compensations = smw_api::mo::smw_job::Entity::find()
            .filter(smw_api::mo::smw_job::Column::InstanceId.eq(child_id))
            .filter(smw_api::mo::smw_job::Column::JobKind.eq(4))
            .all(&db)
            .await
            .unwrap();
        assert_eq!(
            !compensations.is_empty(),
            expect_compensation,
            "policy={policy}"
        );
        if expect_compensation {
            assert_eq!(compensations[0].compensation_for_job_id, Some(child_job.id));
        }
    }
}

#[tokio::test]
async fn failed_child_compensation_is_atomic_with_result_and_not_duplicated() {
    let Ok(url) = std::env::var("SMW_TEST_DATABASE_URL") else {
        return;
    };
    if url.is_empty() {
        return;
    }
    let db = Database::connect(url).await.unwrap();
    let unique = format!("failed_comp_{}_{}", std::process::id(), NOW);
    let app = format!("app_{unique}");
    let parent_key = format!("parent_{unique}");
    let child_key = format!("child_{unique}");
    let ids = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let actor = ActorContext::user(0);
    let child_def: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":child_key,"name":"失败补偿子流程",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待","entry_actions":["forward"]},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[{"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}}],
        "actions":[
            {"id":"forward","name":"正向","kind":"rust","handler_code":"forward"},
            {"id":"reverse","name":"逆向","kind":"rust","handler_code":"reverse"}
        ],
        "compensations":[{"id":"comp","action_id":"forward","compensation_action_id":"reverse"}]
    })).unwrap();
    let parent_def: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":parent_key,"name":"失败补偿父流程",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"call","kind":"subprocess","name":"调用"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[
            {"id":"start","source":"__start","target":"call","trigger":{"kind":"automatic"}},
            {"id":"child_failed","source":"call","target":"done",
             "trigger":{"kind":"event","event":"subprocess_failed_child_call"}}
        ],
        "subprocesses":[{
            "id":"child_call","state_id":"call","app_code":app,"process_key":child_key,
            "version_policy":"pinned","pinned_version":1,
            "failure_policy":"compensate","cancel_policy":"keep_child"
        }]
    }))
    .unwrap();
    // 该测试验证失败事件不可接收时的补偿兜底；保留 child_failed→done 会
    // 成为“事件已接收”，按 I-20 不应提前生成补偿。
    let mut parent_def = parent_def;
    parent_def
        .transitions
        .retain(|transition| transition.id != "child_failed");
    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &child_key,
            name: &child_def.name,
            definition: &child_def,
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
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &parent_key,
            name: &parent_def.name,
            definition: &parent_def,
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
    let parent = runtime
        .start(
            &tx,
            StartCommand {
                app_code: app.clone(),
                process_key: parent_key,
                definition_version: Some(1),
                command_id: format!("parent-{unique}"),
                business_key: None,
                input: json!({}),
                variables: json!({}),
                depth: Some(0),
            },
            &actor,
        )
        .await
        .unwrap();
    let parent_id = parent.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    let links = links_for_parent(&tx, parent_id).await.unwrap();
    let child_id = links[0]["child_instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    let child_job = smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(child_id))
        .one(&tx)
        .await
        .unwrap()
        .unwrap();
    smw_api::mo::smw_job::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_job::Column::JobStatus,
            sea_orm::sea_query::Expr::value(3),
        )
        .col_expr(
            smw_api::mo::smw_job::Column::FinishedMs,
            sea_orm::sea_query::Expr::value(NOW),
        )
        .filter(smw_api::mo::smw_job::Column::Id.eq(child_job.id))
        .exec(&tx)
        .await
        .unwrap();
    smw_api::mo::smw_instance::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_instance::Column::InstanceStatus,
            sea_orm::sea_query::Expr::value(4),
        )
        .col_expr(
            smw_api::mo::smw_instance::Column::EndedMs,
            sea_orm::sea_query::Expr::value(NOW),
        )
        .filter(smw_api::mo::smw_instance::Column::Id.eq(child_id))
        .exec(&tx)
        .await
        .unwrap();
    // 父实例挂起会使结果事件失败，补偿计划必须随事务一起回滚。
    smw_api::mo::smw_instance::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_instance::Column::InstanceStatus,
            sea_orm::sea_query::Expr::value(2),
        )
        .filter(smw_api::mo::smw_instance::Column::Id.eq(parent_id))
        .exec(&tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    scan_results_for_app(&db, &runtime, Some(&app), 100)
        .await
        .unwrap();
    let compensations = || {
        let db = &db;
        let child_id = child_id;
        async move {
            smw_api::mo::smw_job::Entity::find()
                .filter(smw_api::mo::smw_job::Column::InstanceId.eq(child_id))
                .filter(smw_api::mo::smw_job::Column::JobKind.eq(4))
                .all(db)
                .await
                .unwrap()
        }
    };
    assert!(
        compensations().await.is_empty(),
        "父事件失败后不能留下补偿作业"
    );
    let command_count = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::InstanceId.eq(parent_id))
        .filter(smw_api::mo::smw_command::Column::CommandId.like("subprocess-result:%"))
        .count(&db)
        .await
        .unwrap();
    assert_eq!(command_count, 0);
    assert_eq!(
        links_for_parent(&db, parent_id).await.unwrap()[0]["status"],
        1
    );

    smw_api::mo::smw_instance::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_instance::Column::InstanceStatus,
            sea_orm::sea_query::Expr::value(1),
        )
        .filter(smw_api::mo::smw_instance::Column::Id.eq(parent_id))
        .exec(&db)
        .await
        .unwrap();
    scan_results_for_app(&db, &runtime, Some(&app), 100)
        .await
        .unwrap();
    let jobs = compensations().await;
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0].compensation_for_job_id, Some(child_job.id));
    let links = links_for_parent(&db, parent_id).await.unwrap();
    assert_eq!(links[0]["status"], 3);
    assert_eq!(
        links[0]["result"]["compensation_job_ids"][0],
        json!(jobs[0].id.to_string())
    );
    let parent = smw_api::mo::smw_instance::Entity::find_by_id(parent_id)
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        parent.instance_status, 2,
        "不可接收失败事件 + compensate 应挂起父实例等待人工处理"
    );

    scan_results_for_app(&db, &runtime, Some(&app), 100)
        .await
        .unwrap();
    assert_eq!(compensations().await.len(), 1, "重复扫描不能重复生成补偿");
}

#[tokio::test]
async fn result_matrix_is_idempotent_for_failure_cancel_timeout_and_duplicate_commands() {
    let Some(db) = connect().await else {
        return;
    };
    for outcome in ["failed", "cancelled", "timeout"] {
        let unique = format!("matrix_{outcome}_{}", unique_suffix());
        let app = format!("app_{unique}");
        let parent_key = format!("parent_{unique}");
        let child_key = format!("child_{unique}");
        let ids = runtime_ids();
        let clock = FixedClock::new(NOW);
        let runtime = WorkflowRuntime::new(&clock, SequentialIdGenerator::new(ids as u64 + 100))
            .with_audit_database(db.clone());
        let actor = ActorContext::service("matrix-worker");
        let event = format!("child_{outcome}");
        let event_key = match outcome {
            "failed" => "failure_event",
            "cancelled" => "cancel_event",
            _ => "timeout_event",
        };
        let child_def = waiting_definition(&app, &child_key, "矩阵子流程", json!({}));
        let parent_def = parent_definition(
            &app,
            &parent_key,
            &child_key,
            "fail_parent",
            "keep_child",
            json!({ event_key: event, "timeout_ms": 1_000 }),
        );
        insert_pair(&db, ids, &child_def, &parent_def).await;

        let tx = db.begin().await.unwrap();
        let parent = runtime
            .start(
                &tx,
                start_command(&app, &parent_key, &format!("start-{unique}")),
                &actor,
            )
            .await
            .unwrap();
        let parent_id = instance_id(&parent);
        tx.commit().await.unwrap();
        let replay = runtime
            .start(
                &db,
                start_command(&app, &parent_key, &format!("start-{unique}")),
                &actor,
            )
            .await
            .unwrap();
        assert!(replay.replayed, "父启动命令重放应命中命令台账");
        assert_eq!(
            links_for_parent(&db, parent_id).await.unwrap().len(),
            1,
            "重复启动命令不能新增 link"
        );
        let links = links_for_parent(&db, parent_id).await.unwrap();
        let child_id = links[0]["child_instance_id"]
            .as_str()
            .unwrap()
            .parse::<i64>()
            .unwrap();

        if outcome != "timeout" {
            let status = if outcome == "failed" { 4 } else { 5 };
            finish_child_with_status(&db, child_id, status, NOW).await;
        } else {
            assert_eq!(
                scan_results_for_app(&db, &runtime, Some(&app), 20)
                    .await
                    .unwrap(),
                0,
                "未到超时不能回灌"
            );
            clock.advance(1_001);
        }

        let (first_scan, second_scan) = tokio::join!(
            scan_results_for_app(&db, &runtime, Some(&app), 20),
            scan_results_for_app(&db, &runtime, Some(&app), 20),
        );
        assert_eq!(
            first_scan.unwrap() + second_scan.unwrap(),
            1,
            "并发扫描只能回灌一次 outcome={outcome}"
        );
        let parent_after = get_instance(&db, parent_id).await;
        assert_eq!(
            parent_after.instance_status, 3,
            "outcome={outcome} 父流程应消费明确结果事件"
        );
        let revision = parent_after.revision;
        let transitions = count_transitions(&db, parent_id).await;
        let link = only_link(&db, parent_id).await;
        let expected_link_status = match outcome {
            "failed" => 3,
            "cancelled" => 4,
            _ => 5,
        };
        assert_eq!(link.link_status, expected_link_status, "outcome={outcome}");
        assert!(link.result_command_id.is_some());
        let result_command_id = link.result_command_id.clone().unwrap();

        assert_eq!(
            scan_results_for_app(&db, &runtime, Some(&app), 20)
                .await
                .unwrap(),
            0,
            "重复扫描必须无效果"
        );
        assert_eq!(
            scan_results_for_app(&db, &runtime, Some(&app), 20)
                .await
                .unwrap(),
            0
        );
        let replay =
            replay_result_command(&db, &runtime, &app, parent_id, &result_command_id, &actor).await;
        assert!(replay.replayed, "重复结果命令必须走命令台账");
        assert_eq!(get_instance(&db, parent_id).await.revision, revision);
        assert_eq!(count_transitions(&db, parent_id).await, transitions);
        assert_eq!(only_link(&db, parent_id).await.result_ms, link.result_ms);
        assert_eq!(count_result_commands(&db, parent_id).await, 1);
    }
}

#[tokio::test]
async fn stuck_child_waits_for_unstick_completion_and_cancel_policy() {
    let Some(db) = connect().await else {
        return;
    };
    for cancel_after_stuck in [false, true] {
        let unique = format!("stuck_{cancel_after_stuck}_{}", unique_suffix());
        let app = format!("app_{unique}");
        let parent_key = format!("parent_{unique}");
        let child_key = format!("child_{unique}");
        let ids = runtime_ids();
        let runtime = WorkflowRuntime::new(
            FixedClock::new(NOW),
            SequentialIdGenerator::new(ids as u64 + 100),
        );
        let actor = ActorContext::user(0);
        let child_def = waiting_definition(&app, &child_key, "卡住子流程", json!({}));
        let parent_def = parent_definition(
            &app,
            &parent_key,
            &child_key,
            "fail_parent",
            "cancel_child",
            json!({"timeout_ms": 1}),
        );
        insert_pair(&db, ids, &child_def, &parent_def).await;
        let tx = db.begin().await.unwrap();
        let started = runtime
            .start(
                &tx,
                start_command(&app, &parent_key, &format!("start-{unique}")),
                &actor,
            )
            .await
            .unwrap();
        let parent_id = instance_id(&started);
        tx.commit().await.unwrap();
        let link = only_link(&db, parent_id).await;
        let child_id = link.child_instance_id;
        let parent_revision = get_instance(&db, parent_id).await.revision;

        smw_api::mo::smw_instance::Entity::update_many()
            .col_expr(
                smw_api::mo::smw_instance::Column::InstanceStatus,
                sea_orm::sea_query::Expr::value(7),
            )
            .col_expr(
                smw_api::mo::smw_instance::Column::StuckSinceMs,
                sea_orm::sea_query::Expr::value(Some(NOW)),
            )
            .filter(smw_api::mo::smw_instance::Column::Id.eq(child_id))
            .exec(&db)
            .await
            .unwrap();
        assert_eq!(
            scan_results_for_app(&db, &runtime, Some(&app), 20)
                .await
                .unwrap(),
            0
        );
        assert_eq!(only_link(&db, parent_id).await.link_status, 1);
        assert_eq!(get_instance(&db, parent_id).await.revision, parent_revision);
        assert_eq!(count_result_commands(&db, parent_id).await, 0);

        if cancel_after_stuck {
            let parent = get_instance(&db, parent_id).await;
            let processed = smw_runtime::subprocess::propagate_parent_cancellation(
                &db,
                &parent,
                NOW + 10,
                || Ok(runtime.next_id_for_admin()?),
            )
            .await
            .unwrap();
            assert_eq!(processed, 1);
            assert_eq!(get_instance(&db, child_id).await.instance_status, 5);
            assert_eq!(only_link(&db, parent_id).await.link_status, 4);
            assert_eq!(
                scan_results_for_app(&db, &runtime, Some(&app), 20)
                    .await
                    .unwrap(),
                0
            );
            continue;
        }

        let tx = db.begin().await.unwrap();
        smw_runtime::admin::execute_instance_admin(
            &runtime,
            &tx,
            &app,
            child_id,
            smw_runtime::admin::InstanceAdminAction::Unstick,
            smw_runtime::admin::InstanceAdminCommand {
                command_id: format!("unstick-{unique}"),
                reason: "恢复子流程".into(),
                expected_revision: None,
            },
            &actor,
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();
        let tx = db.begin().await.unwrap();
        runtime
            .send_event(
                &tx,
                &app,
                child_id,
                SendEventCommand {
                    command_id: format!("finish-{unique}"),
                    event: "finish".into(),
                    event_payload: json!({}),
                    command_payload: json!({}),
                    expected_revision: None,
                },
                &actor,
            )
            .await
            .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(
            scan_results_for_app(&db, &runtime, Some(&app), 20)
                .await
                .unwrap(),
            1
        );
        assert_eq!(get_instance(&db, parent_id).await.instance_status, 3);
        assert_eq!(only_link(&db, parent_id).await.link_status, 2);
        let transitions = count_transitions(&db, parent_id).await;
        let commands = count_result_commands(&db, parent_id).await;
        assert_eq!(
            scan_results_for_app(&db, &runtime, Some(&app), 20)
                .await
                .unwrap(),
            0
        );
        assert_eq!(count_transitions(&db, parent_id).await, transitions);
        assert_eq!(count_result_commands(&db, parent_id).await, commands);
        assert_eq!(commands, 1);
    }
}

#[tokio::test]
async fn recursive_cancel_visits_grandchildren_once_and_keep_child_remains_traceable() {
    let Some(db) = connect().await else {
        return;
    };
    for policy in ["cancel_child", "compensate_child", "keep_child"] {
        let unique = format!("recursive_{policy}_{}", unique_suffix());
        let app = format!("app_{unique}");
        let root_key = format!("root_{unique}");
        let middle_key = format!("middle_{unique}");
        let leaf_key = format!("leaf_{unique}");
        let ids = runtime_ids();
        let runtime = WorkflowRuntime::new(
            FixedClock::new(NOW),
            SequentialIdGenerator::new(ids as u64 + 100),
        );
        let actor = ActorContext::user(0);

        // 叶子也有一个运行中的曾孙实例，用于验证队列至少穿透父→子→孙并继续
        // 收敛下一层；每层 link 都必须可查询且不重复处理。
        let leaf_def = parent_definition(
            &app,
            &leaf_key,
            &format!("twig_{unique}"),
            "fail_parent",
            policy,
            json!({}),
        );
        let twig_def = waiting_definition(&app, &format!("twig_{unique}"), "曾孙", json!({}));
        let middle_def = parent_definition(
            &app,
            &middle_key,
            &leaf_key,
            "fail_parent",
            policy,
            json!({}),
        );
        let root_def = parent_definition(
            &app,
            &root_key,
            &middle_key,
            "fail_parent",
            policy,
            json!({}),
        );
        let tx = db.begin().await.unwrap();
        for (index, definition) in [&twig_def, &leaf_def, &middle_def, &root_def]
            .iter()
            .enumerate()
        {
            let key = definition.process_key.clone();
            store::insert_definition_with_version(
                &tx,
                NewDefinitionVersion {
                    app_code: &app,
                    process_key: &key,
                    name: &definition.name,
                    definition,
                    version_no: 1,
                    published: true,
                    operator_id: 0,
                    now_ms: NOW,
                    id: ids + 1 + index as i64 * 2,
                    definition_id: ids + index as i64 * 2,
                },
            )
            .await
            .unwrap();
        }
        let root = runtime
            .start(
                &tx,
                start_command(&app, &root_key, &format!("start-{unique}")),
                &actor,
            )
            .await
            .unwrap();
        let root_id = instance_id(&root);
        tx.commit().await.unwrap();

        let middle_id = only_link(&db, root_id).await.child_instance_id;
        let leaf_id = only_link(&db, middle_id).await.child_instance_id;
        let twig_id = only_link(&db, leaf_id).await.child_instance_id;
        let middle_revision_before = get_instance(&db, middle_id).await.revision;
        let root_model = get_instance(&db, root_id).await;
        let processed = smw_runtime::subprocess::propagate_parent_cancellation_with_policy(
            &db,
            &root_model,
            NOW + 10,
            || Ok(runtime.next_id_for_admin()?),
            &SubprocessPolicy {
                max_propagation_instances: 10,
                max_propagation_depth: 8,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let expected_processed = if policy == "keep_child" { 1 } else { 3 };
        assert_eq!(processed, expected_processed, "policy={policy}");
        for id in [middle_id, leaf_id, twig_id] {
            let instance = get_instance(&db, id).await;
            if policy == "cancel_child" {
                assert_eq!(instance.instance_status, 5, "后代 {id} 应被取消");
            } else {
                assert_eq!(
                    instance.instance_status, 1,
                    "非 cancel_child 不应取消后代 {id}"
                );
            }
        }
        for (index, id) in [root_id, middle_id, leaf_id].into_iter().enumerate() {
            let link = only_link(&db, id).await;
            let expected = if policy == "keep_child" && index > 0 {
                1
            } else if policy == "cancel_child" {
                4
            } else {
                6
            };
            assert_eq!(link.link_status, expected, "parent={id}");
            assert!(links_for_parent(&db, id).await.unwrap()[0]["child_instance_id"].is_string());
        }
        let again = smw_runtime::subprocess::propagate_parent_cancellation(
            &db,
            &root_model,
            NOW + 20,
            || Ok(runtime.next_id_for_admin()?),
        )
        .await
        .unwrap();
        assert_eq!(again, 0, "重复取消扫描不能重复处理 link");
        let middle_revision_after = get_instance(&db, middle_id).await.revision;
        if policy == "cancel_child" {
            assert_eq!(middle_revision_after, middle_revision_before + 1);
        } else {
            assert_eq!(middle_revision_after, middle_revision_before);
        }
    }
}

#[tokio::test]
async fn depth_and_runtime_cycle_rejections_are_audited_and_service_grant_is_exact() {
    let Some(db) = connect().await else {
        return;
    };
    let unique = format!("depth_service_{}", unique_suffix());
    let parent_app = format!("parent_app_{unique}");
    let child_app = format!("child_app_{unique}");
    let parent_key = format!("parent_{unique}");
    let child_key = format!("child_{unique}");
    let ids = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    )
    .with_audit_database(db.clone())
    .with_subprocess_policy(SubprocessPolicy {
        max_depth: 1,
        ..Default::default()
    });
    let service = ActorContext::service("order-worker");
    assert!(service.subjects.contains("service:order-worker"));
    assert!(!service.subjects.contains("user:0"));
    let child_def = waiting_definition(&child_app, &child_key, "服务子流程", json!({}));
    let mut parent_def = parent_definition(
        &parent_app,
        &parent_key,
        &child_key,
        "fail_parent",
        "cancel_child",
        json!({}),
    );
    parent_def.max_subprocess_depth = 1;
    parent_def.subprocesses[0].app_code = child_app.clone();
    insert_pair(&db, ids, &child_def, &parent_def).await;

    // 外部 depth 同样受限，且拒绝审计使用独立连接，业务事务回滚后仍可查。
    let tx = db.begin().await.unwrap();
    let error = runtime
        .start(
            &tx,
            StartCommand {
                depth: Some(2),
                ..start_command(&parent_app, &parent_key, &format!("depth-root-{unique}"))
            },
            &service,
        )
        .await
        .unwrap_err();
    tx.rollback().await.unwrap();
    assert_eq!(error.code(), "SMW_INVALID_INSTANCE_STATE");
    let depth_audit = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::AppCode.eq(&parent_app))
        .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq("SUBPROCESS_DEPTH_EXCEEDED"))
        .one(&db)
        .await
        .unwrap()
        .expect("深度拒绝必须可查询");
    assert_eq!(
        depth_audit.actor_subject.as_deref(),
        Some("service:order-worker")
    );
    assert_eq!(
        depth_audit.detail_json.as_ref().unwrap()["requested_depth"],
        json!(2)
    );
    assert_eq!(depth_audit.detail_json.as_ref().unwrap()["parent_depth"], 2);

    // 无白名单时默认拒绝。
    let tx = db.begin().await.unwrap();
    let error = runtime
        .start(
            &tx,
            start_command(&parent_app, &parent_key, &format!("unauth-{unique}")),
            &service,
        )
        .await
        .unwrap_err();
    tx.rollback().await.unwrap();
    assert_eq!(error.code(), "SMW_APP_DOMAIN_FORBIDDEN");
    assert_audit_action(&db, &parent_app, "SUBPROCESS_UNAUTHORIZED").await;

    // 精确 service 白名单存在后，user:0、role:* 和其他 service 仍不得复用。
    insert_subprocess_grant(
        &db,
        "service:order-worker",
        &parent_app,
        &parent_key,
        &child_app,
        &child_key,
    )
    .await;
    let mut role_actor = ActorContext::user(0);
    role_actor.subjects.insert("role:order-worker".into());
    for (suffix, wrong_actor) in [
        ("user", &ActorContext::user(0)),
        ("role", &role_actor),
        ("other-service", &ActorContext::service("other-worker")),
    ] {
        let tx = db.begin().await.unwrap();
        let error = runtime
            .start(
                &tx,
                start_command(
                    &parent_app,
                    &parent_key,
                    &format!("wrong-{suffix}-{unique}"),
                ),
                wrong_actor,
            )
            .await
            .unwrap_err();
        tx.rollback().await.unwrap();
        assert_eq!(
            error.code(),
            "SMW_APP_DOMAIN_FORBIDDEN",
            "{suffix} 不得复用 service 白名单"
        );
    }
    let tx = db.begin().await.unwrap();
    let started = runtime
        .start(
            &tx,
            start_command(&parent_app, &parent_key, &format!("service-ok-{unique}")),
            &service,
        )
        .await
        .unwrap();
    let parent_id = instance_id(&started);
    tx.commit().await.unwrap();
    assert_eq!(links_for_parent(&db, parent_id).await.unwrap().len(), 1);

    // 构造一个目标为祖先流程的已存在 link，再从子实例尝试“回调”父流程。
    // 发布图校验之外的运行时回溯必须拒绝并写 SUBPROCESS_RUNTIME_CYCLE。
    let child_id = only_link(&db, parent_id).await.child_instance_id;
    let parent_model = get_instance(&db, child_id).await;
    let child_bound_def = store::load_version_by_id(&db, parent_model.definition_version_id)
        .await
        .unwrap()
        .1;
    let mut back_call = parent_definition(
        &child_app,
        &child_key,
        &parent_key,
        "fail_parent",
        "cancel_child",
        json!({}),
    );
    back_call.app_code = child_app.clone();
    back_call.process_key = child_key.clone();
    back_call.subprocesses[0].app_code = parent_app.clone();
    back_call.subprocesses[0].process_key = parent_key.clone();
    let error = smw_runtime::subprocess::start_for_parent(
        &runtime,
        &db,
        &parent_model,
        &child_bound_def,
        &back_call.subprocesses[0],
        &format!("cycle-{unique}"),
        NOW,
        &SubprocessPolicy {
            max_depth: 10,
            ..Default::default()
        },
        &service,
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "SMW_INVALID_INSTANCE_STATE");
    assert!(error.to_string().contains("循环调用"), "{error}");
    assert_audit_action(&db, &child_app, "SUBPROCESS_RUNTIME_CYCLE").await;
}

#[tokio::test]
async fn failed_child_without_receivable_event_applies_policy_once() {
    let Some(db) = connect().await else {
        return;
    };
    for unhandled_event in ["reject", "ignore"] {
        for failure_policy in ["fail_parent", "compensate", "ignore"] {
            let unique = format!("fb_{unhandled_event}_{failure_policy}_{}", unique_suffix());
            let app = format!("app_{unique}");
            let parent_key = format!("parent_{unique}");
            let child_key = format!("child_{unique}");
            let business_key = format!("biz_{unique}");
            let ids = runtime_ids();
            let runtime = WorkflowRuntime::new(
                FixedClock::new(NOW),
                SequentialIdGenerator::new(ids as u64 + 100),
            );
            let actor = ActorContext::user(0);
            let mut child_def = waiting_definition(&app, &child_key, "失败策略子流程", json!({}));
            enable_forward_compensation(&mut child_def);
            let mut parent_def = parent_definition(
                &app,
                &parent_key,
                &child_key,
                failure_policy,
                "keep_child",
                json!({}),
            );
            parent_def.business_key.allow_multiple_active = false;
            parent_def.business_key.required = true;
            if unhandled_event == "ignore" {
                parent_def.unhandled_event = smw_core::model::UnhandledEventPolicy::Ignore;
            }
            insert_pair(&db, ids, &child_def, &parent_def).await;

            let mut start = start_command(&app, &parent_key, &format!("start-{unique}"));
            start.business_key = Some(business_key.clone());
            let tx = db.begin().await.unwrap();
            let started = runtime.start(&tx, start, &actor).await.unwrap();
            let parent_id = instance_id(&started);
            tx.commit().await.unwrap();
            let link = only_link(&db, parent_id).await;
            let child_id = link.child_instance_id;
            let child_job = smw_api::mo::smw_job::Entity::find()
                .filter(smw_api::mo::smw_job::Column::InstanceId.eq(child_id))
                .one(&db)
                .await
                .unwrap()
                .expect("子流程应有正向动作作业");
            smw_api::mo::smw_job::Entity::update_many()
                .col_expr(
                    smw_api::mo::smw_job::Column::JobStatus,
                    sea_orm::sea_query::Expr::value(3),
                )
                .col_expr(
                    smw_api::mo::smw_job::Column::FinishedMs,
                    sea_orm::sea_query::Expr::value(NOW),
                )
                .filter(smw_api::mo::smw_job::Column::Id.eq(child_job.id))
                .exec(&db)
                .await
                .unwrap();
            finish_child_with_status(&db, child_id, 4, NOW).await;
            assert_eq!(
                get_instance(&db, parent_id)
                    .await
                    .active_business_key
                    .as_deref(),
                Some(business_key.as_str())
            );

            assert_eq!(
                scan_results_for_app(&db, &runtime, Some(&app), 20)
                    .await
                    .unwrap(),
                1,
                "unhandled={unhandled_event}, policy={failure_policy}"
            );
            let parent = get_instance(&db, parent_id).await;
            let expected_status = match failure_policy {
                "fail_parent" => 4,
                "compensate" => 2,
                _ => 1,
            };
            assert_eq!(
                parent.instance_status, expected_status,
                "unhandled={unhandled_event}, policy={failure_policy}"
            );
            assert_eq!(parent.business_key.as_deref(), Some(business_key.as_str()));
            let expected_active = if failure_policy == "fail_parent" {
                None
            } else {
                Some(business_key.as_str())
            };
            assert_eq!(
                parent.active_business_key.as_deref(),
                expected_active,
                "只有失败终态释放活跃业务键；挂起和忽略仍保留恢复/等待槽位"
            );

            let link = only_link(&db, parent_id).await;
            let expected_link_status = if failure_policy == "ignore" { 7 } else { 3 };
            assert_eq!(link.link_status, expected_link_status);
            assert!(link.result_ms.is_some());
            if failure_policy == "ignore" {
                assert_eq!(link.result_json.as_ref().unwrap()["ignored"], json!(true));
            }

            let audit_action = if failure_policy == "fail_parent" {
                "INSTANCE_FAILED"
            } else if failure_policy == "compensate" {
                "INSTANCE_SUSPENDED_FOR_FAILURE"
            } else {
                "NO_FAILURE_AUDIT"
            };
            let audits = count_instance_audits(&db, parent_id, audit_action).await;
            let compensations = count_compensation_jobs(&db, child_id).await;
            let result_commands = count_result_commands(&db, parent_id).await;
            assert_eq!(audits, if failure_policy == "ignore" { 0 } else { 1 });
            assert_eq!(
                compensations,
                if failure_policy == "compensate" { 1 } else { 0 }
            );
            assert_eq!(
                result_commands,
                if failure_policy == "ignore" { 0 } else { 1 }
            );
            if failure_policy == "compensate" {
                let jobs = compensation_jobs(&db, child_id).await;
                assert_eq!(jobs[0].compensation_for_job_id, Some(child_job.id));
                let detail = parent_audit_detail(&db, parent_id, audit_action).await;
                assert_eq!(
                    detail["compensation_job_ids"][0],
                    json!(jobs[0].id.to_string())
                );
            }

            let revision = parent.revision;
            let transitions = count_transitions(&db, parent_id).await;
            let result_ms = link.result_ms;
            for _ in 0..2 {
                assert_eq!(
                    scan_results_for_app(&db, &runtime, Some(&app), 20)
                        .await
                        .unwrap(),
                    0,
                    "重复扫描不得再次处理 link"
                );
            }
            let parent_again = get_instance(&db, parent_id).await;
            assert_eq!(parent_again.revision, revision);
            assert_eq!(count_transitions(&db, parent_id).await, transitions);
            assert_eq!(only_link(&db, parent_id).await.result_ms, result_ms);
            assert_eq!(
                count_instance_audits(&db, parent_id, audit_action).await,
                audits,
                "重复扫描不得重复审计"
            );
            assert_eq!(
                count_compensation_jobs(&db, child_id).await,
                compensations,
                "重复扫描不得重复生成补偿"
            );
            assert_eq!(count_result_commands(&db, parent_id).await, result_commands);

            if failure_policy == "ignore" {
                let tx = db.begin().await.unwrap();
                runtime
                    .send_event(
                        &tx,
                        &app,
                        parent_id,
                        SendEventCommand {
                            command_id: format!("complete-after-ignored-child-{unique}"),
                            event: "child_finished".into(),
                            event_payload: json!({}),
                            command_payload: json!({}),
                            expected_revision: None,
                        },
                        &actor,
                    )
                    .await
                    .unwrap();
                tx.commit().await.unwrap();
                assert_eq!(
                    get_instance(&db, parent_id).await.instance_status,
                    3,
                    "ignore 只忽略本次子流程失败，不应破坏父流程后续接收事件的能力"
                );
            }
        }
    }
}

#[tokio::test]
async fn receivable_failure_event_still_advances_parent_instead_of_policy_terminal() {
    let Some(db) = connect().await else {
        return;
    };
    for failure_policy in ["fail_parent", "compensate"] {
        let unique = format!("ev_{failure_policy}_{}", unique_suffix());
        let app = format!("app_{unique}");
        let parent_key = format!("parent_{unique}");
        let child_key = format!("child_{unique}");
        let ids = runtime_ids();
        let runtime = WorkflowRuntime::new(
            FixedClock::new(NOW),
            SequentialIdGenerator::new(ids as u64 + 100),
        );
        let actor = ActorContext::user(0);
        let mut child_def = waiting_definition(&app, &child_key, "事件失败子流程", json!({}));
        enable_forward_compensation(&mut child_def);
        let parent_def = parent_definition(
            &app,
            &parent_key,
            &child_key,
            failure_policy,
            "keep_child",
            json!({"failure_event": "child_failed"}),
        );
        insert_pair(&db, ids, &child_def, &parent_def).await;

        let tx = db.begin().await.unwrap();
        let started = runtime
            .start(
                &tx,
                start_command(&app, &parent_key, &format!("start-{unique}")),
                &actor,
            )
            .await
            .unwrap();
        let parent_id = instance_id(&started);
        tx.commit().await.unwrap();
        let child_id = only_link(&db, parent_id).await.child_instance_id;
        complete_single_forward_job(&db, child_id).await;
        finish_child_with_status(&db, child_id, 4, NOW).await;

        assert_eq!(
            scan_results_for_app(&db, &runtime, Some(&app), 20)
                .await
                .unwrap(),
            1
        );
        let parent = get_instance(&db, parent_id).await;
        assert_eq!(parent.instance_status, 3, "可接收事件应推进到原终态");
        assert!(parent.end_reason.is_none(), "不得额外执行失败/挂起兜底");
        assert_eq!(only_link(&db, parent_id).await.link_status, 3);
        assert_eq!(
            count_instance_audits(&db, parent_id, "INSTANCE_FAILED").await,
            0
        );
        assert_eq!(
            count_instance_audits(&db, parent_id, "INSTANCE_SUSPENDED_FOR_FAILURE").await,
            0
        );
        assert_eq!(
            count_compensation_jobs(&db, child_id).await,
            0,
            "failure_event 已被父流程接收时不得提前补偿（policy={failure_policy}）"
        );

        let revision = parent.revision;
        let transitions = count_transitions(&db, parent_id).await;
        let commands = count_result_commands(&db, parent_id).await;
        assert_eq!(
            scan_results_for_app(&db, &runtime, Some(&app), 20)
                .await
                .unwrap(),
            0
        );
        assert_eq!(get_instance(&db, parent_id).await.revision, revision);
        assert_eq!(count_transitions(&db, parent_id).await, transitions);
        assert_eq!(count_result_commands(&db, parent_id).await, commands);
    }
}

#[tokio::test]
async fn subprocess_result_step_limit_closes_link_and_recovery_command_is_opt_in() {
    let Some(db) = connect().await else {
        return;
    };
    let unique = format!("sl_{}", unique_suffix());
    let app = format!("app_{unique}");
    let parent_key = format!("parent_{unique}");
    let child_key = format!("child_{unique}");
    let ids = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let actor = ActorContext::user(0);
    let child_def = waiting_definition(&app, &child_key, "超限子流程", json!({}));
    let mut parent_def = parent_definition(
        &app,
        &parent_key,
        &child_key,
        "fail_parent",
        "keep_child",
        json!({"failure_event": "child_failed"}),
    );
    parent_def.max_steps_per_command = 5;
    parent_def.states.extend(
        serde_json::from_value::<Vec<smw_core::model::StateNode>>(json!([
            {"id":"loop_a","kind":"simple","name":"环 A"},
            {"id":"loop_b","kind":"simple","name":"环 B"}
        ]))
        .unwrap(),
    );
    parent_def
        .transitions
        .retain(|transition| transition.id != "child_done");
    parent_def.transitions.extend(
        serde_json::from_value::<Vec<smw_core::model::Transition>>(json!([
            {"id":"failure_enter_loop","source":"call","target":"loop_a",
             "trigger":{"kind":"event","event":"child_failed"}},
            {"id":"loop_ab","source":"loop_a","target":"loop_b","trigger":{"kind":"automatic"}},
            {"id":"loop_ba","source":"loop_b","target":"loop_a","trigger":{"kind":"automatic"}}
        ]))
        .unwrap(),
    );
    insert_pair(&db, ids, &child_def, &parent_def).await;

    let tx = db.begin().await.unwrap();
    let started = runtime
        .start(
            &tx,
            start_command(&app, &parent_key, &format!("start-{unique}")),
            &actor,
        )
        .await
        .unwrap();
    let parent_id = instance_id(&started);
    tx.commit().await.unwrap();
    let link = only_link(&db, parent_id).await;
    let child_id = link.child_instance_id;
    let base_command_id = link.result_command_id.clone().unwrap();
    finish_child_with_status(&db, child_id, 4, NOW).await;

    assert_eq!(
        scan_results_for_app(&db, &runtime, Some(&app), 20)
            .await
            .unwrap(),
        1
    );
    assert_eq!(get_instance(&db, parent_id).await.instance_status, 7);
    let link = only_link(&db, parent_id).await;
    assert_eq!(link.link_status, 3, "StepLimit 后不得继续自动扫描同一 link");
    assert_eq!(
        link.result_json.as_ref().unwrap()["error_code"],
        json!("SMW_STEP_LIMIT_EXCEEDED")
    );
    let result_commands = subprocess_result_commands(&db, parent_id).await;
    assert_eq!(result_commands.len(), 1);
    assert_eq!(result_commands[0].command_id, base_command_id);
    assert_eq!(result_commands[0].command_status, 2);
    assert_eq!(
        result_commands[0].error_code.as_deref(),
        Some("SMW_STEP_LIMIT_EXCEEDED")
    );

    let revision = get_instance(&db, parent_id).await.revision;
    let transitions = count_transitions(&db, parent_id).await;
    assert_eq!(
        scan_results_for_app(&db, &runtime, Some(&app), 20)
            .await
            .unwrap(),
        0
    );
    assert_eq!(get_instance(&db, parent_id).await.revision, revision);
    assert_eq!(count_transitions(&db, parent_id).await, transitions);
    assert_eq!(subprocess_result_commands(&db, parent_id).await.len(), 1);

    smw_runtime::admin::execute_instance_admin(
        &runtime,
        &db,
        &app,
        parent_id,
        smw_runtime::admin::InstanceAdminAction::Unstick,
        smw_runtime::admin::InstanceAdminCommand {
            command_id: format!("unstick-{unique}"),
            reason: "子流程结果事件 StepLimit 后人工恢复".into(),
            expected_revision: None,
        },
        &actor,
    )
    .await
    .unwrap();
    assert_eq!(get_instance(&db, parent_id).await.instance_status, 1);
    assert_eq!(
        scan_results_for_app(&db, &runtime, Some(&app), 20)
            .await
            .unwrap(),
        0,
        "Unstick 只恢复实例；没有正式重开 link 时不会自动重投结果"
    );
    assert_eq!(subprocess_result_commands(&db, parent_id).await.len(), 1);

    let recovery_command_id = store::step_limit_recovery_command_id(&db, &app, &base_command_id)
        .await
        .unwrap();
    assert_eq!(recovery_command_id, format!("{base_command_id}:recovery:1"));

    // 正式运维入口从失败诊断重投；再次 StepLimit 时命令与审计必须随诊断提交，
    // link 保持失败并退出自动扫描。
    let operation_command_id = format!("retry-step-limit-{unique}");
    let error = retry_admin(
        &db,
        &runtime,
        &app,
        link.id,
        RetryArgs::new(&operation_command_id, "故障未排除时验证再次超限"),
    )
    .await
    .unwrap_err();
    assert!(error.is_step_limit());
    assert_eq!(get_instance(&db, parent_id).await.instance_status, 7);
    assert_eq!(only_link(&db, parent_id).await.link_status, 3);
    let result_commands = subprocess_result_commands(&db, parent_id).await;
    assert_eq!(result_commands.len(), 2);
    assert_eq!(result_commands[0].command_id, base_command_id);
    assert_eq!(result_commands[1].command_id, recovery_command_id);
    for command in &result_commands {
        assert_eq!(command.command_status, 2);
        assert_eq!(
            command.error_code.as_deref(),
            Some("SMW_STEP_LIMIT_EXCEEDED")
        );
    }
    assert_eq!(
        scan_results_for_app(&db, &runtime, Some(&app), 20)
            .await
            .unwrap(),
        0
    );
    assert_eq!(subprocess_result_commands(&db, parent_id).await.len(), 2);
    let operation = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(&operation_command_id))
        .one(&db)
        .await
        .unwrap()
        .expect("运维命令必须落账");
    assert_eq!(operation.command_type, 26);
    assert_eq!(operation.command_status, 2);
    assert_eq!(
        operation.error_code.as_deref(),
        Some("SMW_STEP_LIMIT_EXCEEDED")
    );
    let replayed = retry_admin(
        &db,
        &runtime,
        &app,
        link.id,
        RetryArgs::new(&operation_command_id, "故障未排除时验证再次超限"),
    )
    .await
    .unwrap_err();
    assert!(replayed.is_step_limit(), "失败运维命令重放返回首次错误");
    assert_eq!(subprocess_result_commands(&db, parent_id).await.len(), 2);
}

#[tokio::test]
async fn retry_result_is_authorized_state_checked_idempotent_and_converges_once() {
    let Some(db) = connect().await else {
        return;
    };
    let unique = format!("retry_result_{}", unique_suffix());
    let app = format!("app_{unique}");
    let other_app = format!("other_{unique}");
    let parent_key = format!("parent_{unique}");
    let child_key = format!("child_{unique}");
    let ids = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new(ids as u64 + 100),
    );
    let actor = ActorContext::user(0);
    let mut child_def = waiting_definition(&app, &child_key, "重投子流程", json!({}));
    enable_forward_compensation(&mut child_def);
    let mut parent_def = parent_definition(
        &app,
        &parent_key,
        &child_key,
        "compensate",
        "keep_child",
        json!({"failure_event": "child_failed"}),
    );
    parent_def.max_steps_per_command = 5;
    parent_def.states.extend(
        serde_json::from_value::<Vec<smw_core::model::StateNode>>(json!([
            {"id":"loop_a","kind":"simple","name":"环 A"},
            {"id":"loop_b","kind":"simple","name":"环 B"}
        ]))
        .unwrap(),
    );
    parent_def
        .transitions
        .retain(|transition| transition.id != "child_done");
    parent_def.transitions.extend(
        serde_json::from_value::<Vec<smw_core::model::Transition>>(json!([
            {"id":"prepare_retry","source":"call","target":"call","internal":true,
             "trigger":{"kind":"event","event":"prepare_retry"},
             "variable_changes":[{"op":"set","path":"retry_ready","value":true}]},
            {"id":"failure_recover","source":"call","target":"done","priority":100,
             "trigger":{"kind":"event","event":"child_failed"},
             "guard":{"op":"eq","path":"variables.retry_ready","value":true}},
            {"id":"failure_loop","source":"call","target":"loop_a",
             "trigger":{"kind":"event","event":"child_failed"},
             "guard":{"op":"eq","path":"variables.retry_ready","value":false}},
            {"id":"loop_ab","source":"loop_a","target":"loop_b","trigger":{"kind":"automatic"}},
            {"id":"loop_ba","source":"loop_b","target":"loop_a","trigger":{"kind":"automatic"}}
        ]))
        .unwrap(),
    );
    parent_def.subprocesses[0].output_mapping = Some(json!({
        "child_order": "variables.order_id",
        "child_result": "result.finished"
    }));
    insert_pair(&db, ids, &child_def, &parent_def).await;

    let mut start = start_command(&app, &parent_key, &format!("start-{unique}"));
    start.variables = json!({"retry_ready": false});
    let tx = db.begin().await.unwrap();
    let started = runtime.start(&tx, start, &actor).await.unwrap();
    let parent_id = instance_id(&started);
    tx.commit().await.unwrap();
    let link = only_link(&db, parent_id).await;
    let child_id = link.child_instance_id;
    let base_command_id = link.result_command_id.clone().unwrap();
    let child_job = smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(child_id))
        .one(&db)
        .await
        .unwrap()
        .expect("子流程应有正向动作作业");
    smw_api::mo::smw_job::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_job::Column::JobStatus,
            sea_orm::sea_query::Expr::value(3_i16),
        )
        .col_expr(
            smw_api::mo::smw_job::Column::FinishedMs,
            sea_orm::sea_query::Expr::value(NOW),
        )
        .filter(smw_api::mo::smw_job::Column::Id.eq(child_job.id))
        .exec(&db)
        .await
        .unwrap();

    smw_api::mo::smw_instance::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_instance::Column::InstanceStatus,
            sea_orm::sea_query::Expr::value(4_i16),
        )
        .col_expr(
            smw_api::mo::smw_instance::Column::EndedMs,
            sea_orm::sea_query::Expr::value(NOW),
        )
        .col_expr(
            smw_api::mo::smw_instance::Column::ResultJson,
            sea_orm::sea_query::Expr::value(Some(json!({"finished": true}))),
        )
        .col_expr(
            smw_api::mo::smw_instance::Column::VariablesJson,
            sea_orm::sea_query::Expr::value(json!({"order_id": "o-retry"})),
        )
        .filter(smw_api::mo::smw_instance::Column::Id.eq(child_id))
        .exec(&db)
        .await
        .unwrap();
    assert_eq!(
        scan_results_for_app(&db, &runtime, Some(&app), 20)
            .await
            .unwrap(),
        1
    );
    assert_eq!(get_instance(&db, parent_id).await.instance_status, 7);
    let failed_link = only_link(&db, parent_id).await;
    assert_eq!(failed_link.link_status, 3);

    let error = retry_admin(
        &db,
        &runtime,
        &app,
        failed_link.id,
        RetryArgs::new(&format!("retry-before-unstick-{unique}"), "首次重投"),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "SMW_INVALID_INSTANCE_STATE");

    smw_runtime::admin::execute_instance_admin(
        &runtime,
        &db,
        &app,
        parent_id,
        smw_runtime::admin::InstanceAdminAction::Unstick,
        smw_runtime::admin::InstanceAdminCommand {
            command_id: format!("unstick-retry-{unique}"),
            reason: "恢复后验证结果重投".into(),
            expected_revision: None,
        },
        &actor,
    )
    .await
    .unwrap();

    for status in [2_i16, 3, 4, 5, 6, 7] {
        smw_api::mo::smw_instance::Entity::update_many()
            .col_expr(
                smw_api::mo::smw_instance::Column::InstanceStatus,
                sea_orm::sea_query::Expr::value(status),
            )
            .filter(smw_api::mo::smw_instance::Column::Id.eq(parent_id))
            .exec(&db)
            .await
            .unwrap();
        let error = retry_admin(
            &db,
            &runtime,
            &app,
            failed_link.id,
            RetryArgs::new(&format!("retry-parent-{status}-{unique}"), "错误父状态"),
        )
        .await
        .unwrap_err();
        assert_eq!(
            error.code(),
            "SMW_INVALID_INSTANCE_STATE",
            "parent status={status}"
        );
    }
    smw_api::mo::smw_instance::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_instance::Column::InstanceStatus,
            sea_orm::sea_query::Expr::value(1_i16),
        )
        .filter(smw_api::mo::smw_instance::Column::Id.eq(parent_id))
        .exec(&db)
        .await
        .unwrap();

    let error = retry_admin(
        &db,
        &runtime,
        &other_app,
        failed_link.id,
        RetryArgs::new(&format!("retry-wrong-app-{unique}"), "跨域"),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "SMW_APP_DOMAIN_FORBIDDEN");
    let error = retry_admin(
        &db,
        &runtime,
        &app,
        failed_link.id,
        RetryArgs::new(&format!("retry-blank-{unique}"), "   "),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "SMW_TASK_OPERATION_INVALID");
    let error = retry_admin(
        &db,
        &runtime,
        &app,
        failed_link.id,
        RetryArgs::new(&format!("retry-revision-{unique}"), "版本冲突")
            .expected_revision(Some(i64::MAX as u64)),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "SMW_REVISION_CONFLICT");

    for status in [LINK_COMPLETED_FOR_TEST, 4, 6, 7] {
        update_link_status(&db, failed_link.id, status, failed_link.result_json.clone()).await;
        let error = retry_admin(
            &db,
            &runtime,
            &app,
            failed_link.id,
            RetryArgs::new(&format!("retry-link-{status}-{unique}"), "终态 link"),
        )
        .await
        .unwrap_err();
        assert_eq!(
            error.code(),
            "SMW_INVALID_INSTANCE_STATE",
            "link status={status}"
        );
    }
    update_link_status(&db, failed_link.id, 3, Some(json!({"failed": true}))).await;
    let error = retry_admin(
        &db,
        &runtime,
        &app,
        failed_link.id,
        RetryArgs::new(&format!("retry-policy-failed-{unique}"), "普通失败收敛"),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "SMW_INVALID_INSTANCE_STATE");
    update_link_status(&db, failed_link.id, 3, failed_link.result_json.clone()).await;
    smw_api::mo::smw_instance::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_instance::Column::InstanceStatus,
            sea_orm::sea_query::Expr::value(7_i16),
        )
        .filter(smw_api::mo::smw_instance::Column::Id.eq(child_id))
        .exec(&db)
        .await
        .unwrap();
    let error = retry_admin(
        &db,
        &runtime,
        &app,
        failed_link.id,
        RetryArgs::new(&format!("retry-child-running-{unique}"), "子实例未终态"),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code(), "SMW_INVALID_INSTANCE_STATE");
    smw_api::mo::smw_instance::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_instance::Column::InstanceStatus,
            sea_orm::sea_query::Expr::value(4_i16),
        )
        .filter(smw_api::mo::smw_instance::Column::Id.eq(child_id))
        .exec(&db)
        .await
        .unwrap();

    let tx = db.begin().await.unwrap();
    runtime
        .send_event(
            &tx,
            &app,
            parent_id,
            SendEventCommand {
                command_id: format!("prepare-retry-{unique}"),
                event: "prepare_retry".into(),
                event_payload: json!({}),
                command_payload: json!({}),
                expected_revision: None,
            },
            &actor,
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let operation_command_id = format!("retry-ok-{unique}");
    let parent_before = get_instance(&db, parent_id).await;
    let transitions_before = count_transitions(&db, parent_id).await;
    let compensations_before = count_compensation_jobs(&db, child_id).await;
    assert_eq!(
        compensations_before, 0,
        "首次结果事件 StepLimit 时不应提前生成补偿"
    );
    let outcome = retry_admin(
        &db,
        &runtime,
        &app,
        failed_link.id,
        RetryArgs::new(&operation_command_id, "  故障已排除，允许重投  ")
            .expected_revision(Some(parent_before.revision as u64)),
    )
    .await
    .unwrap();
    assert!(!outcome.replayed);
    assert_eq!(outcome.result["link_status"], json!(3));
    assert_eq!(outcome.result["parent_status"], json!(3));
    let parent = get_instance(&db, parent_id).await;
    assert_eq!(parent.instance_status, 3);
    assert_eq!(parent.variables_json["child_order"], json!("o-retry"));
    assert_eq!(parent.variables_json["child_result"], json!(true));
    let recovered = only_link(&db, parent_id).await;
    assert_eq!(recovered.link_status, 3);
    assert!(recovered.result_ms.is_some());
    let recovery_command_id = format!("{base_command_id}:recovery:1");
    let recovery = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(&recovery_command_id))
        .one(&db)
        .await
        .unwrap()
        .expect("必须生成 recovery:1 结果命令");
    assert_eq!(recovery.command_status, 1);
    assert_eq!(count_result_commands(&db, parent_id).await, 2);
    assert_eq!(
        count_transitions(&db, parent_id).await,
        transitions_before + 1
    );
    assert_eq!(
        count_compensation_jobs(&db, child_id).await,
        compensations_before
    );
    let audits = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::AppCode.eq(&app))
        .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq("RETRY_SUBPROCESS_RESULT"))
        .all(&db)
        .await
        .unwrap();
    assert_eq!(audits.len(), 1, "失败的尝试均回滚，只有成功运维操作留审计");
    assert_eq!(audits[0].audit_category, 8);
    assert_eq!(audits[0].reason.as_deref(), Some("故障已排除，允许重投"));
    assert_eq!(audits[0].actor_id, 0);
    assert_eq!(audits[0].command_record_id.is_some(), true);
    assert_eq!(
        audits[0].before_json.as_ref().unwrap()["link_status"],
        json!(3)
    );
    assert_eq!(
        audits[0].after_json.as_ref().unwrap()["link_status"],
        json!(3)
    );
    assert!(
        audits[0]
            .after_json
            .as_ref()
            .unwrap()
            .get("link_result")
            .is_none()
    );
    assert_eq!(
        audits[0].after_json.as_ref().unwrap()["outcome"],
        json!("failed")
    );
    assert_eq!(
        audits[0].detail_json.as_ref().unwrap()["link_id"],
        json!(failed_link.id.to_string())
    );

    let transitions_after = count_transitions(&db, parent_id).await;
    let revision_after = get_instance(&db, parent_id).await.revision;
    let replay = retry_admin(
        &db,
        &runtime,
        &app,
        failed_link.id,
        RetryArgs::new(&operation_command_id, "故障已排除，允许重投")
            .expected_revision(Some(parent_before.revision as u64)),
    )
    .await
    .unwrap();
    assert!(replay.replayed, "同 command_id 必须返回首次成功结果");
    assert_eq!(
        replay.result["parent_revision"],
        outcome.result["parent_revision"]
    );
    assert_eq!(count_transitions(&db, parent_id).await, transitions_after);
    assert_eq!(get_instance(&db, parent_id).await.revision, revision_after);
    assert_eq!(count_result_commands(&db, parent_id).await, 2);
    assert_eq!(
        count_compensation_jobs(&db, child_id).await,
        compensations_before
    );
    assert_eq!(
        smw_api::mo::smw_audit_log::Entity::find()
            .filter(smw_api::mo::smw_audit_log::Column::AppCode.eq(&app))
            .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq("RETRY_SUBPROCESS_RESULT"))
            .count(&db)
            .await
            .unwrap(),
        1
    );

    let mismatch = retry_admin(
        &db,
        &runtime,
        &app,
        failed_link.id,
        RetryArgs::new(&operation_command_id, "不同原因"),
    )
    .await
    .unwrap_err();
    assert_eq!(mismatch.code(), "SMW_COMMAND_PAYLOAD_MISMATCH");
}

const LINK_COMPLETED_FOR_TEST: i16 = 2;

struct RetryArgs {
    command_id: String,
    reason: String,
    expected_revision: Option<u64>,
}

impl RetryArgs {
    fn new(command_id: &str, reason: &str) -> Self {
        Self {
            command_id: command_id.into(),
            reason: reason.into(),
            expected_revision: None,
        }
    }

    fn expected_revision(mut self, expected_revision: Option<u64>) -> Self {
        self.expected_revision = expected_revision;
        self
    }
}

async fn retry_admin(
    db: &DatabaseConnection,
    runtime: &WorkflowRuntime<smw_runtime::clock::FixedClock, SequentialIdGenerator>,
    app: &str,
    link_id: i64,
    args: RetryArgs,
) -> Result<smw_runtime::CommandOutcome, WorkflowError> {
    let tx = db.begin().await.unwrap();
    let result = smw_runtime::subprocess::retry_subprocess_result(
        runtime,
        &tx,
        app,
        link_id,
        smw_runtime::subprocess::RetrySubprocessResultCommand {
            link_id,
            command_id: args.command_id,
            reason: args.reason,
            expected_revision: args.expected_revision,
        },
        &ActorContext::user(0),
    )
    .await;
    match &result {
        Ok(_) => tx.commit().await.unwrap(),
        Err(error) if error.is_step_limit() => tx.commit().await.unwrap(),
        Err(_) => tx.rollback().await.unwrap(),
    }
    result
}

async fn update_link_status(
    db: &DatabaseConnection,
    link_id: i64,
    status: i16,
    result: Option<Value>,
) {
    smw_api::mo::smw_instance_link::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_instance_link::Column::LinkStatus,
            sea_orm::sea_query::Expr::value(status),
        )
        .col_expr(
            smw_api::mo::smw_instance_link::Column::ResultJson,
            sea_orm::sea_query::Expr::value(result),
        )
        .filter(smw_api::mo::smw_instance_link::Column::Id.eq(link_id))
        .exec(db)
        .await
        .unwrap();
}

async fn connect() -> Option<DatabaseConnection> {
    let url = std::env::var("SMW_TEST_DATABASE_URL")
        .ok()
        .filter(|url| !url.is_empty())?;
    Some(Database::connect(url).await.unwrap())
}

fn unique_suffix() -> String {
    format!(
        "{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    )
}

fn start_command(app: &str, key: &str, command_id: &str) -> StartCommand {
    StartCommand {
        app_code: app.into(),
        process_key: key.into(),
        definition_version: Some(1),
        command_id: command_id.into(),
        business_key: None,
        input: json!({}),
        variables: json!({}),
        depth: Some(0),
    }
}

fn instance_id(outcome: &smw_runtime::CommandOutcome) -> i64 {
    outcome.result["instance_id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap()
}

#[tokio::test]
async fn child_start_step_limit_persists_link_and_fails_parent_command() {
    let Some(db) = connect().await else {
        return;
    };
    let unique = format!("start_limit_{}", unique_suffix());
    let app = format!("app_{unique}");
    let parent_key = format!("parent_{unique}");
    let child_key = format!("child_{unique}");
    let ids = runtime_ids();
    let clock = FixedClock::new(NOW);
    let runtime = WorkflowRuntime::new(&clock, SequentialIdGenerator::new(ids as u64 + 100));
    let actor = ActorContext::user(0);

    let child_def: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version":1,"app_code":app,"process_key":child_key,"name":"子启动环",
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
    let parent_def = parent_definition(
        &app,
        &parent_key,
        &child_key,
        "fail_parent",
        "keep_child",
        json!({}),
    );
    insert_pair(&db, ids, &child_def, &parent_def).await;

    // 嵌入事务回滚必须同时撤销父/子实例、命令和 link。
    let rollback_command = format!("parent-start-rollback-{unique}");
    let tx = db.begin().await.unwrap();
    let error = runtime
        .start(
            &tx,
            start_command(&app, &parent_key, &rollback_command),
            &actor,
        )
        .await
        .unwrap_err();
    assert!(error.is_step_limit());
    tx.rollback().await.unwrap();
    assert_eq!(
        smw_api::mo::smw_command::Entity::find()
            .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
            .filter(smw_api::mo::smw_command::Column::CommandId.eq(&rollback_command))
            .count(&db)
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        smw_api::mo::smw_instance_link::Entity::find()
            .filter(smw_api::mo::smw_instance_link::Column::AppCode.eq(&app))
            .count(&db)
            .await
            .unwrap(),
        0
    );

    let command_id = format!("parent-start-{unique}");
    let tx = db.begin().await.unwrap();
    let error = runtime
        .start(&tx, start_command(&app, &parent_key, &command_id), &actor)
        .await
        .unwrap_err();
    assert!(error.is_step_limit());
    tx.commit().await.unwrap();

    let parent_command = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(&command_id))
        .one(&db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(parent_command.command_status, 2);
    assert_eq!(
        parent_command.error_code.as_deref(),
        Some("SMW_STEP_LIMIT_EXCEEDED")
    );
    let parent_id = parent_command
        .instance_id
        .expect("父命令必须回填 instance_id");
    let parent = get_instance(&db, parent_id).await;
    assert_eq!(parent.instance_status, 7);
    let link = only_link(&db, parent_id).await;
    assert_eq!(
        link.link_status, 1,
        "子实例仍 stuck，link 保持运行等待人工恢复"
    );
    let child = get_instance(&db, link.child_instance_id).await;
    assert_eq!(child.instance_status, 7);
    assert!(link.result_command_id.is_some());

    let child_commands = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(&app))
        .filter(smw_api::mo::smw_command::Column::CommandId.like("subprocess-start:%"))
        .all(&db)
        .await
        .unwrap();
    assert_eq!(child_commands.len(), 1);
    assert_eq!(child_commands[0].command_status, 2);
    assert_eq!(child_commands[0].instance_id, Some(child.id));

    let children_before = smw_api::mo::smw_instance::Entity::find()
        .filter(smw_api::mo::smw_instance::Column::DefinitionId.eq(child.definition_id))
        .count(&db)
        .await
        .unwrap();
    let replay = runtime
        .start(&db, start_command(&app, &parent_key, &command_id), &actor)
        .await
        .unwrap_err();
    assert!(
        replay.is_step_limit(),
        "同 command_id 必须重放首次错误而非 CommandInProgress"
    );
    assert_eq!(
        smw_api::mo::smw_instance::Entity::find()
            .filter(smw_api::mo::smw_instance::Column::DefinitionId.eq(child.definition_id))
            .count(&db)
            .await
            .unwrap(),
        children_before
    );
    assert_eq!(only_link(&db, parent_id).await.id, link.id);
}

fn waiting_definition(
    app: &str,
    key: &str,
    name: &str,
    extra: Value,
) -> smw_core::model::ProcessDefinition {
    let mut definition: smw_core::model::ProcessDefinition = serde_json::from_value(json!({
        "schema_version": 1, "app_code": app, "process_key": key, "name": name,
        "states": [
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"waiting","kind":"simple","name":"等待"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[
            {"id":"start","source":"__start","target":"waiting","trigger":{"kind":"automatic"}},
            {"id":"finish","source":"waiting","target":"done","trigger":{"kind":"event","event":"finish"}}
        ]
    })).unwrap();
    if let Some(object) = extra.as_object() {
        definition.extensions = object
            .iter()
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
    }
    definition
}

fn parent_definition(
    app: &str,
    parent_key: &str,
    child_key: &str,
    failure_policy: &str,
    cancel_policy: &str,
    extra: Value,
) -> smw_core::model::ProcessDefinition {
    let mut subprocess = json!({
        "id":"child_call", "state_id":"call", "app_code":app, "process_key":child_key,
        "version_policy":"pinned", "pinned_version":1, "complete_event":"child_finished",
        "failure_policy":failure_policy, "cancel_policy":cancel_policy
    });
    if let (Some(target), Some(extra)) = (subprocess.as_object_mut(), extra.as_object()) {
        target.extend(
            extra
                .iter()
                .map(|(key, value)| (key.clone(), value.clone())),
        );
    }
    serde_json::from_value(json!({
        "schema_version":1, "app_code":app, "process_key":parent_key, "name":"父流程",
        "states":[
            {"id":"__start","kind":"initial","name":"开始"},
            {"id":"call","kind":"subprocess","name":"调用子流程"},
            {"id":"done","kind":"final","name":"完成"}
        ],
        "transitions":[
            {"id":"start","source":"__start","target":"call","trigger":{"kind":"automatic"}},
            {"id":"child_done","source":"call","target":"done","trigger":{"kind":"event","event":result_event(&extra)}}
        ],
        "subprocesses":[subprocess]
    })).unwrap()
}

fn result_event(extra: &Value) -> String {
    for key in ["failure_event", "cancel_event", "timeout_event"] {
        if let Some(event) = extra.get(key).and_then(Value::as_str) {
            return event.to_string();
        }
    }
    "child_finished".to_string()
}

async fn insert_pair(
    db: &DatabaseConnection,
    ids: i64,
    child: &smw_core::model::ProcessDefinition,
    parent: &smw_core::model::ProcessDefinition,
) {
    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &child.app_code,
            process_key: &child.process_key,
            name: &child.name,
            definition: child,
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
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &parent.app_code,
            process_key: &parent.process_key,
            name: &parent.name,
            definition: parent,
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
}

async fn get_instance(db: &DatabaseConnection, id: i64) -> smw_api::mo::smw_instance::Model {
    smw_api::mo::smw_instance::Entity::find_by_id(id)
        .one(db)
        .await
        .unwrap()
        .unwrap()
}

async fn only_link(
    db: &DatabaseConnection,
    parent_id: i64,
) -> smw_api::mo::smw_instance_link::Model {
    smw_api::mo::smw_instance_link::Entity::find()
        .filter(smw_api::mo::smw_instance_link::Column::ParentInstanceId.eq(parent_id))
        .one(db)
        .await
        .unwrap()
        .unwrap()
}

async fn finish_child_with_status(db: &DatabaseConnection, child_id: i64, status: i16, now: i64) {
    smw_api::mo::smw_instance::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_instance::Column::InstanceStatus,
            sea_orm::sea_query::Expr::value(status),
        )
        .col_expr(
            smw_api::mo::smw_instance::Column::EndedMs,
            sea_orm::sea_query::Expr::value(now),
        )
        .filter(smw_api::mo::smw_instance::Column::Id.eq(child_id))
        .exec(db)
        .await
        .unwrap();
}

async fn count_transitions(db: &DatabaseConnection, parent_id: i64) -> u64 {
    smw_api::mo::smw_transition::Entity::find()
        .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(parent_id))
        .count(db)
        .await
        .unwrap()
}

async fn count_result_commands(db: &DatabaseConnection, parent_id: i64) -> u64 {
    smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::InstanceId.eq(parent_id))
        .filter(smw_api::mo::smw_command::Column::CommandId.like("subprocess-result:%"))
        .count(db)
        .await
        .unwrap()
}

async fn subprocess_result_commands(
    db: &DatabaseConnection,
    parent_id: i64,
) -> Vec<smw_api::mo::smw_command::Model> {
    smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::InstanceId.eq(parent_id))
        .filter(smw_api::mo::smw_command::Column::CommandId.like("subprocess-result:%"))
        .order_by_asc(smw_api::mo::smw_command::Column::Id)
        .all(db)
        .await
        .unwrap()
}

async fn count_instance_audits(db: &DatabaseConnection, instance_id: i64, action: &str) -> u64 {
    smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq(action))
        .count(db)
        .await
        .unwrap()
}

async fn parent_audit_detail(db: &DatabaseConnection, instance_id: i64, action: &str) -> Value {
    smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::InstanceId.eq(instance_id))
        .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq(action))
        .one(db)
        .await
        .unwrap()
        .unwrap()
        .detail_json
        .unwrap()
}

async fn compensation_jobs(
    db: &DatabaseConnection,
    child_id: i64,
) -> Vec<smw_api::mo::smw_job::Model> {
    smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(child_id))
        .filter(smw_api::mo::smw_job::Column::JobKind.eq(4))
        .order_by_asc(smw_api::mo::smw_job::Column::Id)
        .all(db)
        .await
        .unwrap()
}

async fn count_compensation_jobs(db: &DatabaseConnection, child_id: i64) -> u64 {
    smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(child_id))
        .filter(smw_api::mo::smw_job::Column::JobKind.eq(4))
        .count(db)
        .await
        .unwrap()
}

fn enable_forward_compensation(definition: &mut smw_core::model::ProcessDefinition) {
    definition
        .states
        .iter_mut()
        .find(|state| state.id == "waiting")
        .unwrap()
        .entry_actions = vec!["forward".into()];
    definition.actions = serde_json::from_value(json!([
        {"id":"forward","name":"正向","kind":"rust","handler_code":"forward"},
        {"id":"reverse","name":"逆向","kind":"rust","handler_code":"reverse"}
    ]))
    .unwrap();
    definition.compensations = serde_json::from_value(json!([
        {"id":"comp","action_id":"forward","compensation_action_id":"reverse"}
    ]))
    .unwrap();
}

async fn complete_single_forward_job(db: &DatabaseConnection, child_id: i64) {
    let job = smw_api::mo::smw_job::Entity::find()
        .filter(smw_api::mo::smw_job::Column::InstanceId.eq(child_id))
        .one(db)
        .await
        .unwrap()
        .expect("子流程应有正向动作作业");
    smw_api::mo::smw_job::Entity::update_many()
        .col_expr(
            smw_api::mo::smw_job::Column::JobStatus,
            sea_orm::sea_query::Expr::value(3),
        )
        .col_expr(
            smw_api::mo::smw_job::Column::FinishedMs,
            sea_orm::sea_query::Expr::value(NOW),
        )
        .filter(smw_api::mo::smw_job::Column::Id.eq(job.id))
        .exec(db)
        .await
        .unwrap();
}

async fn replay_result_command(
    db: &DatabaseConnection,
    runtime: &WorkflowRuntime<&FixedClock, SequentialIdGenerator>,
    app: &str,
    parent_id: i64,
    command_id: &str,
    actor: &ActorContext,
) -> smw_runtime::CommandOutcome {
    let saved = smw_api::mo::smw_command::Entity::find()
        .filter(smw_api::mo::smw_command::Column::AppCode.eq(app))
        .filter(smw_api::mo::smw_command::Column::CommandId.eq(command_id))
        .one(db)
        .await
        .unwrap()
        .unwrap();
    let request = &saved.request_json;
    runtime
        .send_event(
            db,
            app,
            parent_id,
            SendEventCommand {
                command_id: command_id.into(),
                event: request["event"].as_str().unwrap().into(),
                event_payload: request["event_payload"].clone(),
                command_payload: request["command_payload"].clone(),
                expected_revision: request["expected_revision"].as_u64(),
            },
            actor,
        )
        .await
        .unwrap()
}

#[allow(clippy::too_many_arguments)]
async fn insert_subprocess_grant(
    db: &DatabaseConnection,
    caller: &str,
    source_app: &str,
    source_key: &str,
    target_app: &str,
    target_key: &str,
) {
    smw_api::mo::smw_subprocess_grant::ActiveModel {
        id: sea_orm::ActiveValue::Set(runtime_ids()),
        caller_subject: sea_orm::ActiveValue::Set(caller.into()),
        source_app_code: sea_orm::ActiveValue::Set(source_app.into()),
        source_process_key: sea_orm::ActiveValue::Set(source_key.into()),
        target_app_code: sea_orm::ActiveValue::Set(target_app.into()),
        target_process_key: sea_orm::ActiveValue::Set(target_key.into()),
        enabled: sea_orm::ActiveValue::Set(true),
        expires_ms: sea_orm::ActiveValue::Set(None),
        granted_by: sea_orm::ActiveValue::Set(0),
        reason: sea_orm::ActiveValue::Set("服务主体精确授权测试".into()),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(NOW),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(NOW),
    }
    .insert(db)
    .await
    .unwrap();
}

async fn assert_audit_action(db: &DatabaseConnection, app: &str, action: &str) {
    let found = smw_api::mo::smw_audit_log::Entity::find()
        .filter(smw_api::mo::smw_audit_log::Column::AppCode.eq(app))
        .filter(smw_api::mo::smw_audit_log::Column::AuditAction.eq(action))
        .order_by_desc(smw_api::mo::smw_audit_log::Column::OccurredMs)
        .one(db)
        .await
        .unwrap();
    assert!(found.is_some(), "缺少审计 {action}");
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
