//! 请假案例：定义文件是唯一事实源。
//!
//! `leave_definition_and_routing` 无需外部依赖；PostgreSQL 用例设置
//! `SMW_TEST_DATABASE_URL` 后运行，未设置时明确跳过。

use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};

use serde_json::{Value, json};
use smw_core::engine;
use smw_core::model::ProcessDefinition;
use smw_runtime::actor::ActorContext;
use smw_runtime::clock::{FixedClock, SequentialIdGenerator};
use smw_runtime::runtime::{StartCommand, WorkflowRuntime};

const LEAVE_JSON: &str = include_str!("../../smw-web/src/examples/leave-request.json");
const NOW: i64 = 1_765_200_000_000;
const MANAGER: u64 = 101;
const GENERAL_MANAGER: u64 = 201;

fn definition() -> ProcessDefinition {
    let definition: ProcessDefinition =
        serde_json::from_str(LEAVE_JSON).expect("请假 JSON 必须符合 DSL");
    let validation = smw_core::validate(&definition);
    assert!(
        validation.valid,
        "请假定义校验失败: {:?}",
        validation.errors
    );
    definition
}

fn input(days: f64) -> Value {
    json!({
        "employee_id": "employee-demo",
        "start_date": "2026-12-21",
        "end_date": if days > 3.0 { "2026-12-28" } else { "2026-12-22" },
        "days": days,
        "reason": "家中有事，申请休假"
    })
}

fn start_local(days: f64) -> engine::Execution {
    let definition = definition();
    engine::start(
        &definition,
        engine::StartCommand {
            event: None,
            input: Some(&input(days)),
            variables: Some(&json!({})),
            task: None,
            actor_subjects: &[],
            now_ms: NOW,
        },
    )
    .unwrap()
}

#[test]
fn leave_definition_is_valid_and_routes_by_days() {
    // 定义带申请人环节：start 先停在 applicant，申请人提交后才按天数分流。
    for (days, expected) in [
        (0.5, "manager_approval"),
        (3.0, "manager_approval"),
        (3.5, "general_manager_approval"),
        (10.0, "general_manager_approval"),
    ] {
        let started = start_local(days);
        assert!(
            started.snapshot.is_active("applicant"),
            "days={days} 起单后应先停在申请人环节，实际 {:?}",
            started.snapshot.active
        );
        assert!(!started.finished);

        // 申请人提交：办理口径与真实运行时一致，表单挂在 event.form_data 下。
        let form = input(days);
        let payload = json!({ "form_data": form });
        let submitted = engine::send_event(
            &definition(),
            &started.snapshot,
            engine::EventCommand {
                event: "submitted",
                event_payload: Some(&payload),
                command_payload: None,
                variables: Some(&started.variables),
                task: None,
                actor_subjects: &[],
                now_ms: NOW,
            },
        )
        .unwrap();
        assert!(
            submitted.snapshot.is_active(expected),
            "days={days} 提交后应进入 {expected}，实际 {:?}",
            submitted.snapshot.active
        );
        assert!(!submitted.finished);
    }

    for invalid in [
        json!({}),
        json!({ "days": 3 }),
        json!({
            "employee_id": "e1", "start_date": "2026-12-21", "end_date": "2026-12-22",
            "days": 0, "reason": "事由"
        }),
    ] {
        assert!(
            smw_core::input::validate_input(definition().input_schema.as_ref(), &invalid).is_err(),
            "非法申请必须被拒绝: {invalid}"
        );
    }
}

fn database_url() -> Option<String> {
    std::env::var("SMW_TEST_DATABASE_URL")
        .ok()
        .filter(|url| !url.trim().is_empty())
}

fn unique(scenario: &str) -> String {
    static SEQ: AtomicU64 = AtomicU64::new(1);
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    format!(
        "leave_{scenario}_{}_{millis}_{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::SeqCst)
    )
}

fn runtime_ids() -> i64 {
    // 同一进程内多个用例并行取 ID：基数只初始化一次，之后原子自增，
    // 否则并发首次调用会各自算出一个基数，撞上主键。
    static BASE: std::sync::OnceLock<i64> = std::sync::OnceLock::new();
    static OFFSET: AtomicI64 = AtomicI64::new(0);
    let base = *BASE.get_or_init(|| {
        let millis = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        millis.saturating_mul(1_000_000)
    });
    base + OFFSET.fetch_add(1_000_000, Ordering::SeqCst)
}

struct Fixture {
    start_result: Value,
    db: sea_orm::DatabaseConnection,
    runtime: WorkflowRuntime<FixedClock, SequentialIdGenerator>,
    app: String,
    unique: String,
    instance_id: i64,
}

async fn start_postgres(scenario: &str, days: f64) -> Option<Fixture> {
    use sea_orm::{Database, TransactionTrait};
    use smw_runtime::store::{self, NewDefinitionVersion};

    let url = database_url()?;
    let db = Database::connect(url).await.unwrap();
    let unique = unique(scenario);
    let app = format!("app_{unique}");
    let process_key = format!("p_{unique}");
    let mut definition = definition();
    definition.app_code = app.clone();
    definition.process_key = process_key.clone();
    let ids = runtime_ids();
    let runtime = WorkflowRuntime::new(
        FixedClock::new(NOW),
        SequentialIdGenerator::new((ids + 100) as u64),
    );
    let tx = db.begin().await.unwrap();
    store::insert_definition_with_version(
        &tx,
        NewDefinitionVersion {
            app_code: &app,
            process_key: &process_key,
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
                process_key: process_key.clone(),
                definition_version: Some(1),
                command_id: format!("start-{unique}"),
                business_key: Some(format!("leave-{unique}")),
                input: input(days),
                variables: json!({}),
                depth: Some(0),
            },
            &ActorContext::user(900),
        )
        .await
        .unwrap();
    let instance_id = started.result["instance_id"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    tx.commit().await.unwrap();
    Some(Fixture {
        start_result: started.result,
        db,
        runtime,
        app,
        unique,
        instance_id,
    })
}

async fn active_task(fixture: &Fixture, expected_definition: &str) -> smw_api::mo::smw_task::Model {
    use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};
    let tasks = smw_api::mo::smw_task::Entity::find()
        .filter(smw_api::mo::smw_task::Column::InstanceId.eq(fixture.instance_id))
        .all(&fixture.db)
        .await
        .unwrap();
    tasks
        .into_iter()
        .find(|task| {
            task.task_definition_id == expected_definition && matches!(task.task_status, 1 | 2)
        })
        .unwrap_or_else(|| panic!("找不到活动任务 {expected_definition}"))
}

async fn complete_task(
    fixture: &Fixture,
    task: &smw_api::mo::smw_task::Model,
    actor: &ActorContext,
    approve: bool,
    command_suffix: &str,
) -> Result<smw_runtime::runtime::CommandOutcome, smw_runtime::error::WorkflowError> {
    complete_task_with_id(
        fixture,
        task,
        actor,
        approve,
        &format!("{}-{command_suffix}", fixture.unique),
    )
    .await
}

/// 审批表单：请假单给审批节点定义了 form_schema，办理必须按字段填写。
fn approval_form(task: &smw_api::mo::smw_task::Model, approve: bool) -> Value {
    let decision = if approve { "approve" } else { "reject" };
    let opinion = if approve {
        "同意，注意工作交接"
    } else {
        "请假时间与发布窗口冲突，请调整"
    };
    if task.task_definition_id == "general_manager_approval_task" {
        json!({ "decision": decision, "opinion": opinion })
    } else {
        json!({ "decision": decision, "opinion": opinion, "approved_days": 2, "handover_done": true })
    }
}

async fn complete_task_with_id(
    fixture: &Fixture,
    task: &smw_api::mo::smw_task::Model,
    actor: &ActorContext,
    approve: bool,
    command_id: &str,
) -> Result<smw_runtime::runtime::CommandOutcome, smw_runtime::error::WorkflowError> {
    use sea_orm::TransactionTrait;
    use smw_runtime::task_ops::{TaskCommand, TaskOperation};

    let tx = fixture.db.begin().await.unwrap();
    let command = TaskCommand {
        command_id: command_id.to_owned(),
        operation: TaskOperation::Complete,
        targets: vec![],
        reason: None,
        vote: Some(if approve {
            smw_core::tasks::Vote::Approve
        } else {
            smw_core::tasks::Vote::Reject
        }),
        comment: Some(if approve {
            "同意，注意工作交接".into()
        } else {
            "请假时间与发布窗口冲突，请调整".into()
        }),
        form_data: approval_form(task, approve),
        expected_revision: None,
        return_to: None,
    };
    let result = fixture
        .runtime
        .execute_task(
            &tx,
            &fixture.app,
            fixture.instance_id,
            task.id,
            command,
            actor,
            false,
        )
        .await;
    match result {
        Ok(outcome) => {
            tx.commit().await.unwrap();
            Ok(outcome)
        }
        Err(error) => {
            tx.rollback().await.unwrap();
            Err(error)
        }
    }
}

async fn assert_final_state(fixture: &Fixture, expected: &str) {
    use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};
    let instance = smw_api::mo::smw_instance::Entity::find_by_id(fixture.instance_id)
        .one(&fixture.db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(instance.current_state_json["active"], json!([expected]));
    let tasks = smw_api::mo::smw_task::Entity::find()
        .filter(smw_api::mo::smw_task::Column::InstanceId.eq(fixture.instance_id))
        .all(&fixture.db)
        .await
        .unwrap();
    assert!(tasks.iter().all(|task| matches!(task.task_status, 3 | 4)));
}

#[tokio::test]
async fn short_leave_manager_approves_and_replay_is_marked() {
    let Some(fixture) = start_postgres("short_approve", 2.0).await else {
        eprintln!("SMW_TEST_DATABASE_URL 未设置：跳过 PostgreSQL 请假闭环");
        return;
    };
    let manager = ActorContext::user(MANAGER);
    let task = active_task(&fixture, "manager_approval_task").await;
    let command_id = format!("{}-approve", fixture.unique);
    let approved = complete_task_with_id(&fixture, &task, &manager, true, &command_id)
        .await
        .unwrap();
    assert!(!approved.replayed);
    let replay = complete_task_with_id(&fixture, &task, &manager, true, &command_id)
        .await
        .unwrap();
    assert!(replay.replayed);
    assert_eq!(replay.result["replayed"], true);
    assert_final_state(&fixture, "approved").await;
}

#[tokio::test]
async fn blank_approval_form_is_rejected_with_stable_code() {
    let Some(fixture) = start_postgres("blank_form", 2.0).await else {
        eprintln!("SMW_TEST_DATABASE_URL 未设置：跳过表单校验");
        return;
    };
    use sea_orm::TransactionTrait;
    use smw_runtime::task_ops::{TaskCommand, TaskOperation};

    let manager = ActorContext::user(MANAGER);
    let task = active_task(&fixture, "manager_approval_task").await;
    let detail = smw_runtime::task_query::task_detail(
        &fixture.db,
        &fixture.app,
        task.id,
        &manager,
        false,
        NOW,
    )
    .await
    .unwrap();
    assert_eq!(
        detail["task"]["form_schema"]["required"],
        json!(["decision", "opinion"]),
        "任务详情必须带出办理表单 schema"
    );
    let tx = fixture.db.begin().await.unwrap();
    let command = TaskCommand {
        command_id: format!("{}-blank-form", fixture.unique),
        operation: TaskOperation::Complete,
        targets: vec![],
        reason: None,
        vote: Some(smw_core::tasks::Vote::Approve),
        comment: Some("同意".into()),
        form_data: json!({ "decision": "approve", "opinion": "  " }),
        expected_revision: None,
        return_to: None,
    };
    let error = fixture
        .runtime
        .execute_task(
            &tx,
            &fixture.app,
            fixture.instance_id,
            task.id,
            command,
            &manager,
            false,
        )
        .await
        .expect_err("空白审批意见必须被拒");
    tx.rollback().await.unwrap();
    assert_eq!(error.code(), "SMW_FORM_INVALID");
    assert!(
        error.to_string().contains("opinion"),
        "错误信息要指向具体字段: {error}"
    );
}

#[tokio::test]
async fn long_leave_requires_general_manager_then_manager() {
    let Some(fixture) = start_postgres("long_approve", 5.0).await else {
        return;
    };
    let manager = ActorContext::user(MANAGER);
    let general_manager = ActorContext::user(GENERAL_MANAGER);

    let gm_task = active_task(&fixture, "general_manager_approval_task").await;
    assert_eq!(
        complete_task(&fixture, &gm_task, &manager, true, "gm_forbidden")
            .await
            .unwrap_err()
            .code(),
        "SMW_FORBIDDEN"
    );
    assert!(
        complete_task(&fixture, &gm_task, &general_manager, true, "gm_approve")
            .await
            .is_ok()
    );
    let manager_task = active_task(&fixture, "manager_approval_task").await;
    assert!(
        complete_task(&fixture, &manager_task, &manager, true, "manager_approve")
            .await
            .is_ok()
    );
    assert_final_state(&fixture, "approved").await;
}

#[tokio::test]
async fn general_manager_rejection_skips_manager_and_finishes() {
    let Some(fixture) = start_postgres("gm_reject", 8.0).await else {
        return;
    };
    let general_manager = ActorContext::user(GENERAL_MANAGER);
    let task = active_task(&fixture, "general_manager_approval_task").await;
    complete_task(&fixture, &task, &general_manager, false, "gm_reject")
        .await
        .unwrap();
    assert_final_state(&fixture, "rejected").await;
}

#[tokio::test]
async fn manager_rejection_finishes_in_rejected_state() {
    let Some(fixture) = start_postgres("reject", 1.0).await else {
        return;
    };
    let manager = ActorContext::user(MANAGER);
    let task = active_task(&fixture, "manager_approval_task").await;
    assert!(
        complete_task(&fixture, &task, &manager, false, "reject")
            .await
            .is_ok()
    );
    assert_final_state(&fixture, "rejected").await;
}

/// 退回：长假走完总经理后，经理把单据退回总经理环节重审。
#[tokio::test]
async fn postgres_manager_returns_to_general_manager() {
    use sea_orm::{ColumnTrait, EntityTrait, QueryFilter, TransactionTrait};
    use smw_runtime::task_ops::{TaskCommand, TaskOperation};

    let Some(fixture) = start_postgres("return_gm", 10.0).await else {
        eprintln!("SMW_TEST_DATABASE_URL 未设置：跳过 PostgreSQL 退回闭环");
        return;
    };
    let manager = ActorContext::user(MANAGER);
    let general_manager = ActorContext::user(GENERAL_MANAGER);

    let gm_task = active_task(&fixture, "general_manager_approval_task").await;
    complete_task(
        &fixture,
        &gm_task,
        &general_manager,
        true,
        "gm_approve_before_return",
    )
    .await
    .unwrap();
    let manager_task = active_task(&fixture, "manager_approval_task").await;

    // 可退回清单只列已流转过的人工环节：总经理环节在，当前环节自己不在。
    let definition = {
        let instance = smw_api::mo::smw_instance::Entity::find_by_id(fixture.instance_id)
            .one(&fixture.db)
            .await
            .unwrap()
            .unwrap();
        smw_runtime::store::load_version_by_id(&fixture.db, instance.definition_version_id)
            .await
            .unwrap()
            .1
    };
    let targets = smw_runtime::return_flow::targets(
        &fixture.db,
        fixture.instance_id,
        &definition,
        &manager_task,
    )
    .await
    .unwrap();
    assert_eq!(
        targets
            .iter()
            .map(|target| target.state_id.as_str())
            .collect::<Vec<_>>(),
        vec!["applicant", "general_manager_approval"],
        "可退回申请人环节与已流转过的总经理环节",
    );
    assert_eq!(
        targets[0].kind,
        smw_runtime::return_flow::ReturnTargetKind::Initiator,
        "申请人环节排在第一位，并标记为 initiator"
    );
    assert_eq!(
        targets[1].kind,
        smw_runtime::return_flow::ReturnTargetKind::Handled,
        "审批环节标记为已办"
    );

    // 未流转过的开始环节、结束环节都不能退。
    let tx = fixture.db.begin().await.unwrap();
    let rejected = fixture
        .runtime
        .execute_task(
            &tx,
            &fixture.app,
            fixture.instance_id,
            manager_task.id,
            TaskCommand {
                command_id: format!("{}-return-bad", fixture.unique),
                operation: TaskOperation::Return,
                targets: vec![],
                reason: Some("退错地方".into()),
                vote: None,
                comment: None,
                form_data: json!({}),
                expected_revision: None,
                return_to: Some("__start".into()),
            },
            &manager,
            false,
        )
        .await
        .expect_err("未流转过的环节不能退回");
    tx.rollback().await.unwrap();
    assert_eq!(rejected.code(), "SMW_TASK_OPERATION_INVALID");

    let tx = fixture.db.begin().await.unwrap();
    let outcome = fixture
        .runtime
        .execute_task(
            &tx,
            &fixture.app,
            fixture.instance_id,
            manager_task.id,
            TaskCommand {
                command_id: format!("{}-return", fixture.unique),
                operation: TaskOperation::Return,
                targets: vec![],
                reason: Some("请假天数与调休抵扣不一致，请总经理复核".into()),
                vote: None,
                comment: None,
                form_data: json!({}),
                expected_revision: None,
                return_to: Some("general_manager_approval".into()),
            },
            &manager,
            false,
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(
        outcome.result["detail"]["return"]["target_state"],
        json!("general_manager_approval")
    );

    let instance = smw_api::mo::smw_instance::Entity::find_by_id(fixture.instance_id)
        .one(&fixture.db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        instance.current_state_json["active"],
        json!(["general_manager_approval"]),
        "执行点回到总经理环节"
    );

    let tasks = smw_api::mo::smw_task::Entity::find()
        .filter(smw_api::mo::smw_task::Column::InstanceId.eq(fixture.instance_id))
        .all(&fixture.db)
        .await
        .unwrap();
    let returned = tasks
        .iter()
        .find(|task| task.id == manager_task.id)
        .unwrap();
    assert_eq!(returned.task_status, 4, "被退回的任务以已驳回结束");
    let reopened = tasks
        .iter()
        .find(|task| task.id != manager_task.id && task.task_status == 1)
        .expect("总经理环节要重新生成待办");
    assert_eq!(reopened.task_definition_id, "general_manager_approval_task");

    // 流转历史里要留下退回这一步，并带上专用转移 ID 与退回原因。
    let step = smw_api::mo::smw_transition::Entity::find()
        .filter(smw_api::mo::smw_transition::Column::InstanceId.eq(fixture.instance_id))
        .filter(
            smw_api::mo::smw_transition::Column::TransitionId
                .eq("__smw_return_to:general_manager_approval"),
        )
        .one(&fixture.db)
        .await
        .unwrap()
        .expect("退回必须写入流转历史");
    assert_eq!(step.source, "task");
    assert_eq!(
        step.event_payload_json.unwrap()["reason"],
        json!("请假天数与调休抵扣不一致，请总经理复核")
    );
}

/// 催办只负责「记录 + 产出通知载荷」，投递由 smw-svr 在事务提交后做：
/// 这里断言载荷字段齐全（谁、哪张单、哪个环节、到期时间），以及 60s 频控。
#[tokio::test]
async fn postgres_remind_records_notice_for_message_center() {
    use sea_orm::TransactionTrait;
    use smw_runtime::task_ops::{TaskCommand, TaskOperation};

    let Some(fixture) = start_postgres("remind_notice", 3.0).await else {
        eprintln!("SMW_TEST_DATABASE_URL 未设置：跳过 PostgreSQL 催办载荷");
        return;
    };
    let manager = ActorContext::user(MANAGER);
    let task = active_task(&fixture, "manager_approval_task").await;

    let tx = fixture.db.begin().await.unwrap();
    let outcome = fixture
        .runtime
        .execute_task(
            &tx,
            &fixture.app,
            fixture.instance_id,
            task.id,
            TaskCommand {
                command_id: format!("{}-remind", fixture.unique),
                operation: TaskOperation::Remind,
                targets: vec![],
                reason: Some("请尽快处理".into()),
                vote: None,
                comment: None,
                form_data: json!({}),
                expected_revision: None,
                return_to: None,
            },
            &manager,
            false,
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let reminder = &outcome.result["detail"]["reminder"];
    assert_eq!(reminder["recorded"], json!(true));
    let notification = &reminder["notification"];
    assert_eq!(notification["dispatched"], json!(false));
    assert_eq!(notification["reason"], json!("pending_after_commit"));
    let notice = &notification["notice"];
    assert_eq!(notice["task_id"], json!(task.id.to_string()));
    assert_eq!(notice["task_name"], json!(task.task_name));
    assert_eq!(notice["state_id"], json!("manager_approval"));
    assert_eq!(notice["process_key"], json!(task.process_key));
    assert_eq!(notice["round_no"], json!(task.round_no));
    assert_eq!(
        notice["business_key"],
        json!(format!("leave-{}", fixture.unique))
    );
    assert!(
        notice["subjects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|subject| subject == &json!(format!("user:{MANAGER}"))),
        "催办对象必须包含当前办理人：{notice}"
    );
    assert!(
        notice["reminded_ms"].as_i64().unwrap() >= NOW,
        "载荷要带上本次催办时刻，作为消息中心幂等键"
    );

    // 60s 内重复催办按频控拒绝，避免同一个人被连点刷屏。
    let tx = fixture.db.begin().await.unwrap();
    let again = fixture
        .runtime
        .execute_task(
            &tx,
            &fixture.app,
            fixture.instance_id,
            task.id,
            TaskCommand {
                command_id: format!("{}-remind-2", fixture.unique),
                operation: TaskOperation::Remind,
                targets: vec![],
                reason: None,
                vote: None,
                comment: None,
                form_data: json!({}),
                expected_revision: None,
                return_to: None,
            },
            &manager,
            false,
        )
        .await
        .expect_err("60s 内重复催办必须拒绝");
    tx.rollback().await.unwrap();
    assert_eq!(again.code(), "SMW_TASK_OPERATION_INVALID");
}

/// 定义声明了申请人环节时：起单即提交、退回发起人后能重填再走。
#[tokio::test]
async fn postgres_initiator_task_submits_on_start_and_accepts_return() {
    use sea_orm::{ColumnTrait, EntityTrait, QueryFilter, TransactionTrait};
    use smw_runtime::task_ops::{TaskCommand, TaskOperation};

    let Some(fixture) = start_postgres("initiator_flow", 2.0).await else {
        eprintln!("SMW_TEST_DATABASE_URL 未设置：跳过 PostgreSQL 申请人环节闭环");
        return;
    };
    let applicant = ActorContext::user(900);
    let manager = ActorContext::user(MANAGER);

    // 1) 起单当场把申请人那一步办掉：实例已推进到主管审批，任务留痕为已办理。
    assert_eq!(fixture.start_result["auto_submitted"], json!(true));
    assert_eq!(
        fixture.start_result["active_states"],
        json!(["manager_approval"])
    );
    let initiator = &fixture.start_result["initiator"];
    assert_eq!(initiator["task_definition_id"], json!("applicant_task"));
    let initiator_task_id: i64 = initiator["task_id"].as_str().unwrap().parse().unwrap();
    let initiator_task = smw_api::mo::smw_task::Entity::find_by_id(initiator_task_id)
        .one(&fixture.db)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(initiator_task.task_status, 3, "申请人任务应已办结");
    let initiator_subjects = smw_runtime::task_ops::current_subjects(&fixture.db, &initiator_task)
        .await
        .unwrap();
    assert_eq!(
        initiator_subjects
            .iter()
            .map(|subject| subject.subject_id.as_str())
            .collect::<Vec<_>>(),
        vec!["900"],
        "申请人任务的主体绑定为发起人本人"
    );

    // 2) 主管退回申请人：目标清单里申请人排第一，退回到它。
    let manager_task = active_task(&fixture, "manager_approval_task").await;
    let tx = fixture.db.begin().await.unwrap();
    let returned = fixture
        .runtime
        .execute_task(
            &tx,
            &fixture.app,
            fixture.instance_id,
            manager_task.id,
            TaskCommand {
                command_id: format!("{}-return-applicant", fixture.unique),
                operation: TaskOperation::Return,
                targets: vec![],
                reason: Some("金额填写有误，请重填".into()),
                vote: None,
                comment: None,
                form_data: json!({}),
                expected_revision: None,
                return_to: Some("applicant".into()),
            },
            &manager,
            false,
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(returned.result["flow"]["returned"], json!(true));

    // 3) 申请人重新办理：新的待办落在发起人头上，提交后回到主管审批。
    let resubmit_task = active_task(&fixture, "applicant_task").await;
    let resubmit_task = {
        let subjects = smw_runtime::task_ops::current_subjects(&fixture.db, &resubmit_task)
            .await
            .unwrap();
        assert!(
            subjects.iter().any(|subject| subject.subject_id == "900"),
            "重填待办应派给发起人：{:?}",
            subjects
        );
        resubmit_task
    };
    let tx = fixture.db.begin().await.unwrap();
    fixture
        .runtime
        .execute_task(
            &tx,
            &fixture.app,
            fixture.instance_id,
            resubmit_task.id,
            TaskCommand {
                command_id: format!("{}-resubmit", fixture.unique),
                operation: TaskOperation::Complete,
                targets: vec![],
                reason: None,
                vote: Some(smw_core::tasks::Vote::Approve),
                comment: Some("已按意见修改".into()),
                form_data: input(2.0),
                expected_revision: None,
                return_to: None,
            },
            &applicant,
            false,
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let manager_again = active_task(&fixture, "manager_approval_task").await;
    assert_eq!(
        manager_again.task_status, 1,
        "重填提交后应重新开出主管审批待办"
    );
}
