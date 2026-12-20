//! 高级工作流命令服务。
//!
//! 与 [`crate::store`] 一样，本层不提交调用方事务。独立服务可在外层使用
//! `#[db_unwrap(transaction_required)]`，嵌入方则传入自己的 `DatabaseTransaction`。

use std::collections::{BTreeSet, HashMap};

use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, PaginatorTrait, QueryFilter, QueryOrder,
    TransactionSession, TransactionTrait,
};
use serde::Serialize;
use serde_json::{Value, json};
use smw_api::mo::{smw_command, smw_instance};
use smw_core::engine::{Execution, MachineSnapshot};
use smw_core::input::validate_input;
use smw_core::model::{ProcessDefinition, StateKind};
use smw_core::model::{SubjectRef, TimerKind};
use smw_core::variables::apply_changes;

use crate::actor::ActorContext;
use crate::clock::{Clock, IdGenerator};
use crate::command::{ensure_same_request, request_fingerprint, validate_command_id};
use crate::engine_runner;
use crate::error::WorkflowError;
use crate::store::{self, NewCommand};

pub struct WorkflowRuntime<C: Clock, I: IdGenerator> {
    clock: C,
    ids: I,
    /// 可选的独立审计连接。子流程深度/环拒绝发生在调用方事务中，而调用方
    /// 随后通常会回滚；用独立连接写入拒绝审计，避免错误记录随业务事务消失。
    audit_db: std::sync::RwLock<Option<sea_orm::DatabaseConnection>>,
    subprocess_policy: crate::subprocess::SubprocessPolicy,
}

impl<C: Clock, I: IdGenerator> Clock for WorkflowRuntime<C, I> {
    fn now_ms(&self) -> i64 {
        self.now()
    }
}

impl<C: Clock, I: IdGenerator> IdGenerator for WorkflowRuntime<C, I> {
    fn next_id(&self) -> Result<u64, WorkflowError> {
        self.ids.next_id()
    }
}

impl<C: Clock, I: IdGenerator> WorkflowRuntime<C, I> {
    pub fn new(clock: C, ids: I) -> Self {
        Self {
            clock,
            ids,
            audit_db: std::sync::RwLock::new(None),
            subprocess_policy: crate::subprocess::SubprocessPolicy::default(),
        }
    }

    /// 配置独立审计连接，用于会回滚业务事务的启动拒绝。嵌入方应传入与
    /// 运行时相同数据库的连接池；未配置时拒绝审计只能写入调用方事务。
    pub fn with_audit_database(self, db: sea_orm::DatabaseConnection) -> Self {
        *self
            .audit_db
            .write()
            .unwrap_or_else(|error| error.into_inner()) = Some(db);
        self
    }

    pub fn with_subprocess_policy(mut self, policy: crate::subprocess::SubprocessPolicy) -> Self {
        self.subprocess_policy = policy;
        self
    }

    pub(crate) fn audit_database(&self) -> Option<sea_orm::DatabaseConnection> {
        self.audit_db
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    pub fn subprocess_policy(&self) -> &crate::subprocess::SubprocessPolicy {
        &self.subprocess_policy
    }

    fn now(&self) -> i64 {
        self.clock.now_ms()
    }

    pub fn now_ms_for_worker(&self) -> i64 {
        self.now()
    }

    fn next_id(&self) -> Result<i64, WorkflowError> {
        self.next_id_for_admin()
    }

    pub fn next_id_for_admin(&self) -> Result<i64, WorkflowError> {
        // 数据库主键为 INT8；idworker 生成的 u64 在实际配置中不会超过 i64::MAX。
        self.ids.next_id().map(|id| id as i64)
    }

    pub async fn start<DB: ConnectionTrait>(
        &self,
        db: &DB,
        request: StartCommand,
        actor: &ActorContext,
    ) -> Result<CommandOutcome, WorkflowError> {
        validate_command_id(&request.command_id)
            .map_err(|error| WorkflowError::InvalidDefinition(error.to_string()))?;
        let payload_hash = request_fingerprint(&request)
            .map_err(|error| WorkflowError::Serialization(error.to_string()))?;
        if let Some(existing) =
            store::find_command(db, &request.app_code, &request.command_id).await?
        {
            return replay_command(db, existing, &payload_hash).await;
        }
        let now = self.now();
        let Some(command_record) = store::insert_command(
            db,
            NewCommand {
                id: self.next_id()?,
                app_code: &request.app_code,
                command_id: &request.command_id,
                command_type: 1,
                expected_revision: None,
                payload_hash: &payload_hash,
                request_json: serde_json::to_value(&request)?,
                operator_id: actor.user_id as i64,
                actor_subjects: &actor.subjects.iter().cloned().collect::<Vec<_>>(),
                source: "api",
                now_ms: now,
            },
        )
        .await?
        else {
            let existing = store::find_command(db, &request.app_code, &request.command_id)
                .await?
                .ok_or(WorkflowError::CommandInProgress)?;
            return replay_command(db, existing, &payload_hash).await;
        };

        let (instance, execution, revision, accepted) = self
            .start_new(db, &request, actor, now, &command_record)
            .await?;
        let sensitive_paths = store::load_version_by_id(db, instance.definition_version_id)
            .await?
            .1
            .variables
            .sensitive_paths;

        // 声明了申请人任务时，start 这一步本身就是申请人的「提交」：
        // 当场按普通办理链路办掉那一步（记投票、表单一并落库、发 complete_event），
        // 单据轨迹里留一条已办理的申请人任务，退回到发起人才有落点。
        let auto_submitted = self
            .submit_initiator_task(db, &request, &instance, actor, now)
            .await?;
        if let Some(outcome) = auto_submitted {
            // 申请人那一步的结果只描述该任务；起单接口的契约仍是实例视角，
            // 所以按提交后的实例重新组装，再把任务信息挂到 initiator 下。
            let mut result = outcome.result;
            if let Some(object) = result.as_object_mut() {
                object.insert("command_id".into(), json!(request.command_id));
                object.insert("auto_submitted".into(), json!(true));
            }
            crate::redaction::redact_json(&mut result, &sensitive_paths);
            store::finish_command(db, &command_record, instance.id, result.clone(), now).await?;
            return Ok(CommandOutcome {
                result,
                replayed: false,
            });
        }

        let mut result = command_result(
            &request.command_id,
            &instance,
            revision,
            &execution,
            accepted,
            false,
        );
        crate::redaction::redact_json(&mut result, &sensitive_paths);
        store::finish_command(db, &command_record, instance.id, result.clone(), now).await?;
        Ok(CommandOutcome {
            result,
            replayed: false,
        })
    }

    /// 把 start 当作申请人的一次「提交」，办掉流程入口的申请人任务。
    ///
    /// 只在定义声明了 `initiator_task` 且该环节确实刚开出待办时动作；没有声明
    /// 的流程保持原样（start 之外不产生任何任务命令）。走的是与人工办理完全
    /// 相同的 [`Self::execute_task`] 链路，所以投票、表单校验、complete_event
    /// 与普通提交没有区别，只是办理人固定为发起人本人。
    async fn submit_initiator_task<DB: ConnectionTrait>(
        &self,
        db: &DB,
        request: &StartCommand,
        instance: &smw_instance::Model,
        actor: &ActorContext,
        now: i64,
    ) -> Result<Option<CommandOutcome>, WorkflowError> {
        let (_version, definition) =
            store::load_version_by_id(db, instance.definition_version_id).await?;
        let Some(task_definition_id) = definition.initiator_task.clone() else {
            return Ok(None);
        };
        let Some(task) = smw_api::mo::smw_task::Entity::find()
            .filter(smw_api::mo::smw_task::Column::InstanceId.eq(instance.id))
            .filter(smw_api::mo::smw_task::Column::TaskDefinitionId.eq(&task_definition_id))
            .filter(smw_api::mo::smw_task::Column::TaskStatus.is_in([1, 2]))
            .order_by_desc(smw_api::mo::smw_task::Column::Id)
            .one(db)
            .await?
        else {
            return Ok(None);
        };
        let outcome = self
            .execute_task(
                db,
                &request.app_code,
                instance.id,
                task.id,
                crate::task_ops::TaskCommand {
                    command_id: format!("{}:submit", request.command_id),
                    operation: crate::task_ops::TaskOperation::Complete,
                    targets: vec![],
                    reason: None,
                    vote: Some(smw_core::tasks::Vote::Approve),
                    comment: None,
                    form_data: request.input.clone(),
                    expected_revision: None,
                    return_to: None,
                },
                actor,
                false,
            )
            .await?;
        let _ = now;
        // 任务命令的结果不含实例快照，起单响应需要 instance_id / revision / 活动状态，
        // 这些以提交后重新读出的实例为准，任务结果整体收进 initiator 字段。
        let current = smw_api::mo::smw_instance::Entity::find_by_id(instance.id)
            .one(db)
            .await?
            .ok_or_else(|| WorkflowError::InstanceNotFound(instance.id.to_string()))?;
        let snapshot: MachineSnapshot = serde_json::from_value(current.current_state_json.clone())?;
        let finished = snapshot.active.iter().any(|state_id| {
            definition
                .state(state_id)
                .is_some_and(|state| state.parent_id.is_none() && state.kind == StateKind::Final)
        });
        let execution = Execution {
            snapshot,
            variables: current.variables_json.clone(),
            steps: vec![],
            effects: vec![],
            internal_events: vec![],
            finished,
            paused: false,
            ignored: false,
        };
        let mut result = command_result(
            &request.command_id,
            &current,
            current.revision,
            &execution,
            vec![],
            false,
        );
        if let Some(object) = result.as_object_mut() {
            object.insert(
                "initiator".into(),
                json!({
                    "task_id": task.id.to_string(),
                    "task_definition_id": task_definition_id,
                    "task_name": task.task_name,
                    "task_command_id": outcome.result.get("command_id"),
                }),
            );
        }
        Ok(Some(CommandOutcome {
            result,
            replayed: false,
        }))
    }

    async fn start_new<DB: ConnectionTrait>(
        &self,
        db: &DB,
        request: &StartCommand,
        actor: &ActorContext,
        now: i64,
        command_record: &smw_command::Model,
    ) -> Result<(smw_instance::Model, Execution, i64, Vec<String>), WorkflowError> {
        let (definition_model, version, definition) = store::load_published_definition(
            db,
            &request.app_code,
            &request.process_key,
            request.definition_version,
        )
        .await?;
        validate_definition_for_start(&definition)?;
        store::redact_command_request(
            db,
            command_record.id,
            serde_json::to_value(request)?,
            &definition.variables.sensitive_paths,
        )
        .await?;
        crate::subprocess::validate_root_start_depth(
            self,
            db,
            &definition,
            &definition_model,
            version.id,
            request.depth.unwrap_or(0),
            actor,
            now,
        )
        .await?;
        if definition.business_key.required
            && request.business_key.as_deref().unwrap_or("").is_empty()
        {
            return Err(WorkflowError::InvalidDefinition("business_key 必填".into()));
        }
        validate_input(definition.input_schema.as_ref(), &request.input).map_err(|errors| {
            WorkflowError::InvalidDefinition(
                errors
                    .iter()
                    .map(|e| format!("{}: {}", e.path, e.message))
                    .join("; "),
            )
        })?;
        let variables = apply_changes(&request.variables, &[], &definition.variables)?;
        let subjects: Vec<String> = actor.subjects.iter().cloned().collect();
        let (execution, step_limit) = match engine_runner::start_instance_detailed(
            &definition,
            &request.input,
            &variables,
            engine_runner::ActorInput {
                subjects: &subjects,
                now_ms: now,
            },
        ) {
            Ok(execution) => (execution, false),
            Err((error, Some(partial))) if error.is_step_limit() => (partial, true),
            Err((error, _)) => return Err(error),
        };
        let instance_id = self.next_id()?;
        let initial_revision = execution.steps.len().max(1) as i64;
        let context = json!({
            "input": request.input,
            "business_key": request.business_key,
            "source": "api",
        });
        let instance = store::insert_instance(
            db,
            instance_id,
            &definition_model,
            &version,
            &definition,
            request.business_key.as_deref(),
            execution.variables.clone(),
            &execution.snapshot,
            context,
            initial_revision,
            request.depth.unwrap_or(0),
            actor.user_id as i64,
            now,
        )
        .await?;
        let before = MachineSnapshot::default();
        let mut id_mut = || self.next_id();
        store::replace_state_tokens(
            db,
            &mut id_mut,
            instance.id,
            &definition,
            &execution.snapshot,
            actor.user_id as i64,
            now,
        )
        .await?;
        let history_ids = store::insert_transition_history(
            db,
            &mut id_mut,
            &instance,
            command_record.id,
            &request.command_id,
            &before,
            &execution,
            actor.user_id as i64,
            "api",
            now,
            0,
            Some(&request.input),
        )
        .await?;
        store::enqueue_action_jobs(
            db,
            &mut id_mut,
            &definition,
            &instance,
            command_record.id,
            &request.command_id,
            &history_ids,
            &execution,
            now,
            Some(&request.input),
            None,
        )
        .await?;
        let task_records = self
            .sync_tasks(db, &definition, &instance, &execution, now)
            .await?;
        if let Err(error) = self
            .sync_subprocesses(
                db,
                &definition,
                &instance,
                &execution,
                &request.command_id,
                now,
                actor,
            )
            .await
        {
            if error.is_step_limit() {
                // 子流程启动超限已建立 child/link；父启动命令也必须终结并
                // 回填 instance_id，否则重放只会得到 CommandInProgress。
                store::mark_instance_stuck(db, instance.id, now).await?;
                store::fail_command(db, command_record.id, Some(instance.id), &error, now).await?;
            }
            return Err(error);
        }
        self.sync_timers(
            db,
            &definition,
            &instance,
            &execution,
            &task_records,
            true,
            now,
        )
        .await?;
        let accepted = store::accepted_event_names(&definition, &execution.snapshot);
        if step_limit {
            store::mark_instance_stuck(db, instance.id, now).await?;
            let error = WorkflowError::StepLimitExceeded;
            store::fail_command(db, command_record.id, Some(instance.id), &error, now).await?;
            return Err(error);
        }
        Ok((instance, execution, initial_revision, accepted))
    }

    pub async fn send_event<DB: ConnectionTrait>(
        &self,
        db: &DB,
        app_code: &str,
        instance_id: i64,
        request: SendEventCommand,
        actor: &ActorContext,
    ) -> Result<CommandOutcome, WorkflowError> {
        self.send_event_with_source(db, app_code, instance_id, request, actor, "api")
            .await
    }

    /// 后台 worker 使用同一命令链路，但保留真实来源用于审计与轨迹筛选。
    pub async fn send_event_with_source<DB: ConnectionTrait>(
        &self,
        db: &DB,
        app_code: &str,
        instance_id: i64,
        request: SendEventCommand,
        actor: &ActorContext,
        source: &str,
    ) -> Result<CommandOutcome, WorkflowError> {
        self.send_event_with_source_and_changes(
            db,
            app_code,
            instance_id,
            request,
            actor,
            source,
            &[],
        )
        .await
    }

    /// 子流程结果回灌使用的内部入口：输出映射在父实例行锁之后、事件求值之前应用。
    pub(crate) async fn send_event_with_source_and_changes<DB: ConnectionTrait>(
        &self,
        db: &DB,
        app_code: &str,
        instance_id: i64,
        request: SendEventCommand,
        actor: &ActorContext,
        source: &str,
        initial_variable_changes: &[smw_core::variables::VariableChange],
    ) -> Result<CommandOutcome, WorkflowError> {
        validate_command_id(&request.command_id)
            .map_err(|error| WorkflowError::InvalidDefinition(error.to_string()))?;
        if request.event.starts_with("__smw_delayed_") && source != "timer" {
            return Err(WorkflowError::Forbidden);
        }
        let payload_hash = request_fingerprint(&request)
            .map_err(|error| WorkflowError::Serialization(error.to_string()))?;
        if let Some(existing) = store::find_command(db, app_code, &request.command_id).await? {
            return replay_command(db, existing, &payload_hash).await;
        }
        let now = self.now();
        let Some(command_record) = store::insert_command(
            db,
            NewCommand {
                id: self.next_id()?,
                app_code,
                command_id: &request.command_id,
                command_type: 2,
                expected_revision: request.expected_revision.map(|v| v as i64),
                payload_hash: &payload_hash,
                request_json: serde_json::to_value(&request)?,
                operator_id: actor.user_id as i64,
                actor_subjects: &actor.subjects.iter().cloned().collect::<Vec<_>>(),
                source,
                now_ms: now,
            },
        )
        .await?
        else {
            let existing = store::find_command(db, app_code, &request.command_id)
                .await?
                .ok_or(WorkflowError::CommandInProgress)?;
            return replay_command(db, existing, &payload_hash).await;
        };

        let (instance, execution, revision, accepted) = match self
            .dispatch_new(
                db,
                app_code,
                instance_id,
                &request,
                actor,
                source,
                now,
                &command_record,
                initial_variable_changes,
            )
            .await
        {
            Ok(outcome) => outcome,
            Err(WorkflowError::StepLimitExceeded) => {
                let _stuck = store::mark_instance_stuck(db, instance_id, now).await?;
                let error = WorkflowError::StepLimitExceeded;
                store::fail_command(db, command_record.id, Some(instance_id), &error, now).await?;
                return Err(error);
            }
            Err(error) => return Err(error),
        };
        let sensitive_paths = store::load_version_by_id(db, instance.definition_version_id)
            .await?
            .1
            .variables
            .sensitive_paths;
        let mut result = command_result(
            &request.command_id,
            &instance,
            revision,
            &execution,
            accepted,
            false,
        );
        crate::redaction::redact_json(&mut result, &sensitive_paths);
        store::finish_command(db, &command_record, instance.id, result.clone(), now).await?;
        Ok(CommandOutcome {
            result,
            replayed: false,
        })
    }

    /// 所有人工任务操作的统一幂等入口。调用方控制事务提交。
    pub async fn execute_task<DB: ConnectionTrait>(
        &self,
        db: &DB,
        app_code: &str,
        instance_id: i64,
        task_id: i64,
        command: crate::task_ops::TaskCommand,
        actor: &ActorContext,
        admin: bool,
    ) -> Result<CommandOutcome, WorkflowError> {
        use crate::task_ops::TaskOperation;

        crate::command::validate_command_id(&command.command_id)
            .map_err(|error| WorkflowError::InvalidDefinition(error.to_string()))?;
        let payload_hash = request_fingerprint(&command)
            .map_err(|error| WorkflowError::Serialization(error.to_string()))?;
        if let Some(existing) = store::find_command(db, app_code, &command.command_id).await? {
            return replay_command(db, existing, &payload_hash).await;
        }
        let now = self.now();
        let command_record = store::insert_command(
            db,
            NewCommand {
                id: self.next_id()?,
                app_code,
                command_id: &command.command_id,
                command_type: command.operation.command_type(),
                expected_revision: command.expected_revision.map(|revision| revision as i64),
                payload_hash: &payload_hash,
                request_json: serde_json::to_value(&command)?,
                operator_id: actor.user_id as i64,
                actor_subjects: &actor.subjects.iter().cloned().collect::<Vec<_>>(),
                source: if admin { "task_admin" } else { "task" },
                now_ms: now,
            },
        )
        .await?
        .ok_or_else(|| WorkflowError::CommandInProgress)?;
        if command_record.command_status != 0 {
            return replay_command(db, command_record, &payload_hash).await;
        }

        let instance = store::lock_instance(db, instance_id).await?;
        if instance.app_code != app_code {
            return Err(WorkflowError::AppDomainForbidden(app_code.into()));
        }
        let task = crate::task_ops::lock_task(db, task_id).await?;
        if task.instance_id != instance_id {
            return Err(WorkflowError::TaskNotFound(task_id.to_string()));
        }
        if task.app_code != app_code {
            return Err(WorkflowError::AppDomainForbidden(app_code.into()));
        }
        if let Some(expected) = command.expected_revision
            && expected != task.revision as u64
        {
            return Err(WorkflowError::RevisionConflict);
        }
        // 催办不改变办理权，只是提醒：实例发起人也在被允许之列。其余操作仍走
        // 办理人 / 被委托人 / 管理员三条口径。
        let subjects = if command.operation == crate::task_ops::TaskOperation::Remind && !admin {
            crate::task_ops::assert_can_remind(db, &task, actor, instance.creater_id, now).await?
        } else {
            crate::task_ops::assert_can_operate(db, &task, actor, admin, now).await?
        };
        let (_version, definition) =
            store::load_version_by_id(db, instance.definition_version_id).await?;
        let before = json!({
            "task": crate::task_ops::task_snapshot(&task),
            "subjects": crate::task_ops::subject_snapshots(&subjects),
        });
        let targets = command
            .targets
            .iter()
            .map(|target| crate::task_ops::parse_subject(target))
            .collect::<Result<Vec<_>, _>>()?;
        let next_task;
        let mut flow_outcome: Option<Value> = None;
        let mut detail = json!({"targets": command.targets});

        match command.operation {
            TaskOperation::Claim => {
                next_task = crate::task_ops::claim(db, &task, actor, now).await?;
            }
            TaskOperation::Unclaim => {
                next_task = crate::task_ops::unclaim(db, &task, actor, now).await?;
            }
            TaskOperation::Complete => {
                let vote = command.vote.ok_or_else(|| {
                    WorkflowError::TaskOperationInvalid("办理操作缺少 vote".into())
                })?;
                let task_definition = definition
                    .tasks
                    .iter()
                    .find(|item| item.id == task.task_definition_id)
                    .cloned()
                    .ok_or_else(|| {
                        WorkflowError::InvalidDefinition(format!(
                            "任务定义 {} 不存在",
                            task.task_definition_id
                        ))
                    })?;
                // 表单在落库前校验：单据一旦进终态就成了审计事实，事后无法补救。
                smw_core::form::validate_submission(
                    task_definition.form_schema.as_ref(),
                    &command.form_data,
                )
                .map_err(|violations| {
                    WorkflowError::FormInvalid(smw_core::form::describe(&violations))
                })?;
                // 单据本体按原值落库：`sensitive_paths` 是**观测面**口径——命令存档、
                // 审计 before/after、审批链、列表里不该出现原文；但 `smw_task.form_data_json`
                // 是这张单子的业务事实，打码会连带打掉三件必须成立的事：
                // ① 审批人看到的是 `***`，等于无法审；
                // ② 退回发起人重填时只能把 `***` 铺回表单；
                // ③ 守卫读 `forms` 做跨环节判断（如"天数超 3 要报总经理"）会拿到字符串，
                //    数值比较直接不成立。
                // 谁能读由可见性控制（任务详情只对办理人/主体/发起人/管理员开放）。
                let stored_form = command.form_data.clone();
                store::redact_command_request(
                    db,
                    command_record.id,
                    serde_json::to_value(&command)?,
                    &definition.variables.sensitive_paths,
                )
                .await?;
                if task_definition.claim_required && task.assignee_id != Some(actor.user_id as i64)
                {
                    return Err(WorkflowError::TaskOperationInvalid(
                        "该任务必须先签收再办理".into(),
                    ));
                }
                let (votes, duplicate_identity) = crate::task_ops::record_vote(
                    db,
                    &task,
                    actor,
                    &subjects,
                    vote,
                    command.comment.as_deref(),
                    stored_form,
                    now,
                )
                .await?;
                detail["duplicate_candidate_roles_collapsed"] = json!(duplicate_identity);
                let completion =
                    evaluate_task_completion(db, &task_definition, &task, &votes).await?;
                detail["completion"] = json!({
                    "finished": completion.finished,
                    "rejected": completion.rejected,
                    "next_subjects": completion.next_subjects,
                });
                if completion.finished {
                    crate::task_ops::finish_task(
                        db,
                        &task,
                        completion.rejected,
                        if completion.rejected { 2 } else { 1 },
                        now,
                    )
                    .await?;
                    crate::timers::cancel_task_timers(db, task.id, now).await?;
                    let event = if completion.rejected {
                        task_definition.reject_event.as_deref()
                    } else {
                        task_definition.complete_event.as_deref()
                    };
                    if let Some(event) = event {
                        // 任务命令已经落了 command 记录，流程事件使用独立的派生
                        // command_id，避免同一唯一键出现两种请求指纹。
                        let flow_command_id = format!("{}:flow", command.command_id);
                        let flow_result = self.send_event_with_source(
                            db, app_code, instance_id, SendEventCommand {
                                command_id: flow_command_id,
                                event: event.to_string(),
                                event_payload: json!({
                                    "task_id": task.id.to_string(),
                                    "task_definition_id": task.task_definition_id,
                                    "vote": vote,
                                    "comment": command.comment,
                                    "form_data": command.form_data,
                                }),
                                command_payload: json!({"source": "task", "task_command_id": command.command_id}),
                                expected_revision: None,
                            }, actor, if admin { "task_admin" } else { "task" },
                        ).await;
                        let outcome = match flow_result {
                            Ok(outcome) => outcome,
                            Err(error) if error.is_step_limit() => {
                                // 内层派生事件已标记 flow command failed；外层任务
                                // 命令也必须终结，否则 Unstick 后同 command_id 仍卡在处理中。
                                store::fail_command(
                                    db,
                                    command_record.id,
                                    Some(instance_id),
                                    &error,
                                    now,
                                )
                                .await?;
                                return Err(error);
                            }
                            Err(error) => return Err(error),
                        };
                        flow_outcome = Some(outcome.result);
                    }
                } else if !completion.next_subjects.is_empty() {
                    let next_round = task.round_no.saturating_add(1);
                    let resolved =
                        resolve_next_round_subjects(&task_definition, &completion.next_subjects)?;
                    crate::task_ops::advance_round(
                        db,
                        &task,
                        next_round,
                        &resolved,
                        || self.next_id(),
                        now,
                    )
                    .await?;
                }
                next_task = crate::task_ops::lock_task(db, task.id).await?;
            }
            TaskOperation::Transfer | TaskOperation::Delegate | TaskOperation::Reassign => {
                if targets.is_empty() {
                    return Err(WorkflowError::TaskOperationInvalid(
                        "转办/委派/改派至少指定一个目标主体".into(),
                    ));
                }
                let definition = store::load_version_by_id(db, instance.definition_version_id)
                    .await?
                    .1;
                let task_definition = definition
                    .tasks
                    .iter()
                    .find(|item| item.id == task.task_definition_id);
                match command.operation {
                    TaskOperation::Reassign if !admin => {
                        // 管理员改派是独立高危权限，不能因调用方同时是候选人
                        // 就从公共运行时绕过。普通转办使用 Transfer。
                        return Err(WorkflowError::Forbidden);
                    }
                    TaskOperation::Reassign
                        if command.reason.as_deref().unwrap_or("").trim().is_empty() =>
                    {
                        return Err(WorkflowError::TaskOperationInvalid(
                            "管理员改派必须填写原因".into(),
                        ));
                    }
                    TaskOperation::Transfer
                        if !admin && !task_definition.is_some_and(|item| item.allow_reassign) =>
                    {
                        return Err(WorkflowError::Forbidden);
                    }
                    TaskOperation::Delegate
                        if !admin && !task_definition.is_some_and(|item| item.allow_delegate) =>
                    {
                        return Err(WorkflowError::Forbidden);
                    }
                    _ => {}
                }
                let source = if admin { 4 } else { 4 };
                crate::task_ops::replace_candidates(
                    db,
                    &task,
                    &targets,
                    source,
                    command.reason.as_deref(),
                    || self.next_id(),
                    now,
                )
                .await?;
                next_task = crate::task_ops::lock_task(db, task.id).await?;
            }
            TaskOperation::AddSign => {
                let definition = store::load_version_by_id(db, instance.definition_version_id)
                    .await?
                    .1;
                let allowed = definition
                    .tasks
                    .iter()
                    .find(|item| item.id == task.task_definition_id)
                    .is_some_and(|item| item.allow_add_sign);
                if !admin && !allowed {
                    return Err(WorkflowError::Forbidden);
                }
                let added = crate::task_ops::append_candidates(db, &task, &targets, 4, now, || {
                    self.next_id()
                })
                .await?;
                detail["added"] = json!(added);
                next_task = crate::task_ops::lock_task(db, task.id).await?;
            }
            TaskOperation::RemoveSign => {
                let removed = crate::task_ops::remove_candidates(db, &task, &targets, now).await?;
                detail["removed"] = json!(removed);
                next_task = crate::task_ops::lock_task(db, task.id).await?;
            }
            TaskOperation::Return => {
                let target_state = command.return_to.clone().ok_or_else(|| {
                    WorkflowError::TaskOperationInvalid("退回操作缺少目标环节".into())
                })?;
                // 目标是否成立完全交给同一套规则判定：退回列表能给什么，这里就收什么。
                let state_name = crate::return_flow::assert_can_return(
                    db,
                    instance.id,
                    &definition,
                    &task,
                    &target_state,
                )
                .await?;
                let before_snapshot: MachineSnapshot =
                    serde_json::from_value(instance.current_state_json.clone())?;
                crate::task_ops::finish_task(db, &task, true, 2, now).await?;
                crate::timers::cancel_task_timers(db, task.id, now).await?;
                let subjects: Vec<String> = actor.subjects.iter().cloned().collect();
                let execution = engine_runner::return_to(
                    &definition,
                    &before_snapshot,
                    &target_state,
                    &instance.variables_json,
                    engine_runner::ActorInput {
                        subjects: &subjects,
                        now_ms: now,
                    },
                )?;
                let mut id_mut = || self.next_id();
                store::update_instance_execution(
                    db,
                    &mut id_mut,
                    &definition,
                    &instance,
                    &execution,
                    actor.user_id as i64,
                    now,
                )
                .await?;
                let event_payload = json!({
                    "return_to": target_state,
                    "from_state": task.state_id,
                    "task_id": task.id.to_string(),
                    "task_definition_id": task.task_definition_id,
                    "reason": command.reason,
                });
                let history_ids = store::insert_transition_history(
                    db,
                    &mut id_mut,
                    &instance,
                    command_record.id,
                    &command.command_id,
                    &before_snapshot,
                    &execution,
                    actor.user_id as i64,
                    if admin { "task_admin" } else { "task" },
                    now,
                    instance.revision,
                    Some(&event_payload),
                )
                .await?;
                store::enqueue_action_jobs(
                    db,
                    &mut id_mut,
                    &definition,
                    &instance,
                    command_record.id,
                    &command.command_id,
                    &history_ids,
                    &execution,
                    now,
                    Some(&event_payload),
                    Some(&serde_json::to_value(&command)?),
                )
                .await?;
                let task_records = self
                    .sync_tasks(db, &definition, &instance, &execution, now)
                    .await?;
                self.sync_subprocesses(
                    db,
                    &definition,
                    &instance,
                    &execution,
                    &command.command_id,
                    now,
                    actor,
                )
                .await?;
                self.sync_timers(
                    db,
                    &definition,
                    &instance,
                    &execution,
                    &task_records,
                    false,
                    now,
                )
                .await?;
                detail["return"] = json!({
                    "target_state": target_state,
                    "target_name": state_name,
                    "from_state": task.state_id,
                    "steps": execution.steps.len(),
                    "created_tasks": task_records.len(),
                });
                flow_outcome = Some(json!({
                    "returned": true,
                    "target_state": target_state,
                    "steps": execution.steps.len(),
                }));
                next_task = crate::task_ops::lock_task(db, task.id).await?;
            }
            TaskOperation::Remind => {
                // 频控按「任务 + 操作人」算：发起人催过不该吃掉办理人自己的窗口，
                // 管理员也不再无频控（只是窗口放宽），避免误点把整条链路轰炸两遍。
                let window_ms = crate::task_ops::remind_window_ms(admin);
                if let Some(last) =
                    crate::task_ops::remind_throttled(db, task.id, actor.user_id as i64, now, admin)
                        .await?
                {
                    let wait_s = ((last + window_ms - now) / 1000).max(1);
                    return Err(WorkflowError::TaskOperationInvalid(format!(
                        "催办过于频繁，请 {wait_s} 秒后再试"
                    )));
                }
                smw_api::mo::smw_task::Entity::update_many()
                    .col_expr(
                        smw_api::mo::smw_task::Column::RemindedMs,
                        sea_orm::sea_query::Expr::value(now),
                    )
                    .filter(smw_api::mo::smw_task::Column::Id.eq(task.id))
                    .exec(db)
                    .await?;
                // 催办的落库动作到此为止：真正的投递在调用方事务提交之后做
                // （见 smw-svr 的 notify::remind）。这里只把「通知谁、通知什么」
                // 组装成结构化载荷，免得投递侧再拼一遍业务字段。
                let (remind_targets, target_source) =
                    crate::task_ops::remind_targets(&task, &subjects);
                let notice = json!({
                    "app_code": app_code,
                    "instance_id": instance_id.to_string(),
                    "task_id": task.id.to_string(),
                    "task_definition_id": task.task_definition_id,
                    "task_name": task.task_name,
                    "state_id": task.state_id,
                    "process_key": task.process_key,
                    "business_key": task.business_key,
                    "round_no": task.round_no,
                    "due_ms": task.due_ms,
                    "reminded_ms": now,
                    "operator_id": actor.user_id.to_string(),
                    // 发起人催办与办理人自催在审计里要能分开：两者的依据不同，
                    // 一条是「这单是我提的」，一条是「这活该我干」。管理员代催
                    // 单独标一位，跟「本人是发起人」不再互相掩盖。
                    "operator_is_initiator": instance.creater_id == actor.user_id as i64,
                    "operator_is_admin": admin,
                    "subjects": subjects.iter().map(crate::task_ops::subject_text).collect::<Vec<_>>(),
                    // 实际收件人：本轮还没给出结论的主体（签收人在内，加签人一并）。
                    "targets": remind_targets,
                    "target_source": target_source,
                });
                detail["reminder"] = json!({
                    "recorded": true,
                    "window_ms": window_ms,
                    "throttle_relaxed": admin,
                    "targets": remind_targets,
                    "notification": {
                        "dispatched": false,
                        "reason": "pending_after_commit",
                        "notice": notice
                    }
                });
                next_task = crate::task_ops::lock_task(db, task.id).await?;
            }
        }

        let after_subjects = crate::task_ops::current_subjects(db, &next_task).await?;
        let after = json!({
            "task": crate::task_ops::task_snapshot(&next_task),
            "subjects": crate::task_ops::subject_snapshots(&after_subjects),
        });
        let audit_id = self.next_id()?;
        crate::task_ops::audit(
            db,
            audit_id,
            app_code,
            instance_id,
            &task,
            command_record.id,
            command.operation,
            actor,
            command.reason.as_deref(),
            before,
            after.clone(),
            detail.clone(),
            now,
        )
        .await?;
        let mut result = json!({
            "command_id": command.command_id,
            "replayed": false,
            "task_id": task.id.to_string(),
            "task": after["task"].clone(),
            "after": after,
            "detail": detail,
            "flow": flow_outcome,
        });
        crate::redaction::redact_json(&mut result, &definition.variables.sensitive_paths);
        store::finish_command(db, &command_record, instance.id, result.clone(), now).await?;
        Ok(CommandOutcome {
            result,
            replayed: false,
        })
    }

    /// 兼容原有人工完成入口；内部转为统一任务命令。
    #[allow(clippy::too_many_arguments)]
    pub async fn complete_task<DB: ConnectionTrait>(
        &self,
        db: &DB,
        app_code: &str,
        instance_id: i64,
        task_id: i64,
        request: SendEventCommand,
        actor: &ActorContext,
        vote: smw_core::tasks::Vote,
        comment: Option<&str>,
        form_data: Value,
    ) -> Result<CommandOutcome, WorkflowError> {
        self.execute_task(
            db,
            app_code,
            instance_id,
            task_id,
            crate::task_ops::TaskCommand {
                command_id: request.command_id,
                operation: crate::task_ops::TaskOperation::Complete,
                targets: vec![],
                reason: None,
                vote: Some(vote),
                comment: comment.map(str::to_string),
                form_data,
                expected_revision: request.expected_revision,
                return_to: None,
            },
            actor,
            false,
        )
        .await
    }

    async fn dispatch_new<DB: ConnectionTrait>(
        &self,
        db: &DB,
        app_code: &str,
        instance_id: i64,
        request: &SendEventCommand,
        actor: &ActorContext,
        source: &str,
        now: i64,
        command_record: &smw_command::Model,
        initial_variable_changes: &[smw_core::variables::VariableChange],
    ) -> Result<(smw_instance::Model, Execution, i64, Vec<String>), WorkflowError> {
        let instance = store::lock_instance(db, instance_id).await?;
        if instance.app_code != app_code {
            return Err(WorkflowError::AppDomainForbidden(app_code.into()));
        }
        if let Some(expected) = request.expected_revision
            && expected != instance.revision as u64
        {
            return Err(WorkflowError::RevisionConflict);
        }
        if matches!(instance.instance_status, 2 | 7) {
            return Err(WorkflowError::InvalidInstanceState(
                if instance.instance_status == 2 {
                    "实例已挂起，恢复后才能接收事件".into()
                } else {
                    "实例已暂停在卡住状态，需管理员恢复".into()
                },
            ));
        }
        if matches!(instance.instance_status, 3 | 4 | 5 | 6) {
            return Err(WorkflowError::InvalidInstanceState("实例已结束".into()));
        }
        let (version, definition) =
            store::load_version_by_id(db, instance.definition_version_id).await?;
        store::redact_command_request(
            db,
            command_record.id,
            serde_json::to_value(request)?,
            &definition.variables.sensitive_paths,
        )
        .await?;
        if version.definition_id != instance.definition_id {
            return Err(WorkflowError::InvalidDefinition(
                "实例版本与定义关联不一致".into(),
            ));
        }
        let before: MachineSnapshot = serde_json::from_value(instance.current_state_json.clone())?;
        let variables = if initial_variable_changes.is_empty() {
            instance.variables_json.clone()
        } else {
            smw_core::variables::apply_changes(
                &instance.variables_json,
                initial_variable_changes,
                &definition.variables,
            )?
        };
        let subjects: Vec<String> = actor.subjects.iter().cloned().collect();
        let forms = crate::task_query::handled_forms(db, instance_id).await?;
        // 历史轮次是同一批已办数据的另一种折叠：`forms` 回答「现在的值」，
        // `forms_history` 回答「被驳回过没有 / 上一版是多少 / 办过几轮」。
        let forms_history = crate::task_query::handled_form_history(db, instance_id).await?;
        let execution = engine_runner::dispatch_event(
            &definition,
            &before,
            &request.event,
            &request.event_payload,
            &request.command_payload,
            &variables,
            Some(&forms),
            Some(&forms_history),
            engine_runner::ActorInput {
                subjects: &subjects,
                now_ms: now,
            },
        )?;
        let mut id_mut = || self.next_id();
        let revision = store::update_instance_execution(
            db,
            &mut id_mut,
            &definition,
            &instance,
            &execution,
            actor.user_id as i64,
            now,
        )
        .await?;
        let history_ids = store::insert_transition_history(
            db,
            &mut id_mut,
            &instance,
            command_record.id,
            &request.command_id,
            &before,
            &execution,
            actor.user_id as i64,
            source,
            now,
            instance.revision,
            Some(&request.event_payload),
        )
        .await?;
        store::enqueue_action_jobs(
            db,
            &mut id_mut,
            &definition,
            &instance,
            command_record.id,
            &request.command_id,
            &history_ids,
            &execution,
            now,
            Some(&request.event_payload),
            Some(&request.command_payload),
        )
        .await?;
        let task_records = self
            .sync_tasks(db, &definition, &instance, &execution, now)
            .await?;
        self.sync_subprocesses(
            db,
            &definition,
            &instance,
            &execution,
            &request.command_id,
            now,
            actor,
        )
        .await?;
        self.sync_timers(
            db,
            &definition,
            &instance,
            &execution,
            &task_records,
            false,
            now,
        )
        .await?;
        let accepted = store::accepted_event_names(&definition, &execution.snapshot);
        Ok((instance, execution, revision, accepted))
    }

    async fn sync_timers<DB: ConnectionTrait>(
        &self,
        db: &DB,
        definition: &ProcessDefinition,
        instance: &smw_instance::Model,
        execution: &Execution,
        task_records: &HashMap<String, smw_api::mo::smw_task::Model>,
        initial_start: bool,
        now: i64,
    ) -> Result<(), WorkflowError> {
        for step in &execution.steps {
            for state_id in &step.exited {
                crate::timers::cancel_state_timers(db, instance.id, state_id, now).await?;
            }
        }

        let mut registered = BTreeSet::new();
        for effect in &execution.effects {
            let smw_core::engine::EngineEffect::RegisterTimer { timer_id, state_id } = effect
            else {
                continue;
            };
            let Some(timer) = definition.timers.iter().find(|timer| &timer.id == timer_id) else {
                return Err(WorkflowError::InvalidDefinition(format!(
                    "计时器 {timer_id} 不存在"
                )));
            };
            // TaskDue 必须在下方与新建任务记录一起登记；此处若先注册会丢失
            // task_record_id，到期 worker 无法校验并取消原任务。
            if timer.kind == TimerKind::TaskDue {
                continue;
            }
            let state_id = state_id.clone().or_else(|| timer.state_id.clone());
            let Some(state_id) = state_id else { continue };
            if !execution.snapshot.active.contains(&state_id) {
                continue;
            }
            self.register_definition_timer(
                db,
                instance,
                timer,
                Some(state_id),
                None,
                now,
                &mut registered,
            )
            .await?;
        }

        // 任务到期与任务同时创建。状态重入会产生新的任务记录和新一代计时器。
        for timer in &definition.timers {
            if timer.kind != TimerKind::TaskDue {
                continue;
            }
            let Some(task_definition_id) = timer.task_id.as_deref() else {
                return Err(WorkflowError::InvalidDefinition(format!(
                    "任务到期计时器 {} 缺少 task_id",
                    timer.id
                )));
            };
            let Some(task_record) = task_records.get(task_definition_id) else {
                continue;
            };
            let state_id = timer.state_id.clone().or_else(|| {
                definition
                    .tasks
                    .iter()
                    .find(|task| task.id == task_definition_id)
                    .map(|task| task.state_id.clone())
            });
            self.register_definition_timer(
                db,
                instance,
                timer,
                state_id,
                Some(task_record),
                now,
                &mut registered,
            )
            .await?;
        }

        // 无状态归属的实例级计时器只在首次启动登记；有状态归属的由进入 effect 登记。
        if initial_start {
            for timer in &definition.timers {
                if timer.state_id.is_some() || timer.kind == TimerKind::TaskDue {
                    continue;
                }
                self.register_definition_timer(
                    db,
                    instance,
                    timer,
                    None,
                    None,
                    now,
                    &mut registered,
                )
                .await?;
            }
        }

        // delayed 转移是语法糖：本次新进入的每个源状态都启动其延迟计时。
        // 超时边与把该状态带入活动配置的边通常不是同一条转移。
        let entered_states: BTreeSet<&str> = execution
            .steps
            .iter()
            .flat_map(|step| step.entered.iter().map(String::as_str))
            .collect();
        for transition in &definition.transitions {
            let delay_ms = match &transition.trigger {
                smw_core::model::TransitionTrigger::Delayed { delay_ms } => *delay_ms,
                _ => continue,
            };
            if !entered_states.contains(transition.source.as_str())
                || !execution.snapshot.active.contains(&transition.source)
            {
                continue;
            }
            let timer_id = format!("__delayed_{}", transition.id);
            if registered.contains(&timer_id) {
                continue;
            }
            registered.insert(timer_id.clone());
            crate::timers::register_timer(
                db,
                crate::timers::NewTimer {
                    id: self.next_id()?,
                    instance_id: instance.id,
                    definition_version_id: instance.definition_version_id,
                    task_record_id: None,
                    timer_definition_id: timer_id,
                    timer_kind: 3,
                    state_id: Some(transition.source.clone()),
                    due_ms: now.saturating_add(delay_ms as i64),
                    max_attempts: 8,
                    now_ms: now,
                },
            )
            .await?;
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn register_definition_timer<DB: ConnectionTrait>(
        &self,
        db: &DB,
        instance: &smw_instance::Model,
        timer: &smw_core::model::TimerDefinition,
        state_id: Option<String>,
        task_record: Option<&smw_api::mo::smw_task::Model>,
        now: i64,
        registered: &mut BTreeSet<String>,
    ) -> Result<(), WorkflowError> {
        if !registered.insert(timer.id.clone()) {
            return Ok(());
        }
        let due_ms = match timer.kind {
            TimerKind::Absolute => timer.absolute_ms.unwrap_or(now),
            TimerKind::TaskDue => task_record
                .and_then(|task| task.due_ms)
                .unwrap_or_else(|| now.saturating_add(timer.delay_ms.unwrap_or(0) as i64)),
            _ => now.saturating_add(timer.delay_ms.unwrap_or(0) as i64),
        };
        let kind = match timer.kind {
            TimerKind::StateTimeout => 1,
            TimerKind::TaskDue => 2,
            TimerKind::DelayEvent => 3,
            TimerKind::Absolute => 4,
        };
        crate::timers::register_timer(
            db,
            crate::timers::NewTimer {
                id: self.next_id()?,
                instance_id: instance.id,
                definition_version_id: instance.definition_version_id,
                task_record_id: task_record.map(|task| task.id),
                timer_definition_id: timer.id.clone(),
                timer_kind: kind,
                state_id,
                due_ms,
                max_attempts: timer.max_attempts.unwrap_or(8) as i32,
                now_ms: now,
            },
        )
        .await
    }

    async fn sync_tasks<DB: ConnectionTrait>(
        &self,
        db: &DB,
        definition: &ProcessDefinition,
        instance: &smw_instance::Model,
        execution: &Execution,
        now: i64,
    ) -> Result<HashMap<String, smw_api::mo::smw_task::Model>, WorkflowError> {
        let mut created_records = HashMap::new();
        for step in &execution.steps {
            for state_id in &step.exited {
                smw_api::mo::smw_task::Entity::update_many()
                    .col_expr(
                        smw_api::mo::smw_task::Column::TaskStatus,
                        sea_orm::sea_query::Expr::value(5),
                    )
                    .col_expr(
                        smw_api::mo::smw_task::Column::UpdateMs,
                        sea_orm::sea_query::Expr::value(now),
                    )
                    .filter(smw_api::mo::smw_task::Column::InstanceId.eq(instance.id))
                    .filter(smw_api::mo::smw_task::Column::StateId.eq(state_id))
                    .filter(smw_api::mo::smw_task::Column::TaskStatus.is_in([1, 2]))
                    .exec(db)
                    .await?;
            }
        }
        for effect in &execution.effects {
            let smw_core::engine::EngineEffect::CreateTask { task_id } = effect else {
                continue;
            };
            let Some(task) = definition.tasks.iter().find(|task| &task.id == task_id) else {
                return Err(WorkflowError::InvalidDefinition(format!(
                    "任务 {task_id} 不存在"
                )));
            };
            // 同一环节可能被二次进入（退回、循环回退），轮次必须递增而不是回到 1。
            let round_no = crate::task_runtime::next_round_no(db, instance.id, &task.id).await?;
            let created = crate::task_runtime::create_task(
                db,
                crate::task_runtime::NewTask {
                    id: self.next_id()?,
                    instance_id: instance.id,
                    definition_version_id: instance.definition_version_id,
                    app_code: instance.app_code.clone(),
                    process_key: instance.process_key.clone(),
                    business_key: instance.business_key.clone(),
                    task_definition_id: task.id.clone(),
                    state_id: task.state_id.clone(),
                    task_name: task.name.clone(),
                    task_mode: crate::task_runtime::task_mode_code(&task.mode),
                    round_no,
                    task_seq: 0,
                    completion_rule_json: serde_json::to_value(&task.completion)?,
                    due_ms: task.due_ms.map(|delay| now.saturating_add(delay as i64)),
                    reminder_ms: task
                        .reminder_ms
                        .map(|delay| now.saturating_add(delay as i64)),
                    now_ms: now,
                },
            )
            .await?;
            for subject in &task.subjects {
                let (kind, subject_id) = match subject {
                    SubjectRef::User(id) => (1, id.clone()),
                    SubjectRef::Role(id) => (2, id.clone()),
                    SubjectRef::Org(id) => (3, id.clone()),
                    SubjectRef::Provider(id) => (5, id.clone()),
                    SubjectRef::Expression(expression) => {
                        let resolved = crate::actor::resolve_task_subjects(
                            &crate::actor::SubjectResolveRequest {
                                app_code: &instance.app_code,
                                process_key: &instance.process_key,
                                task_definition_id: &task.id,
                                expression,
                                instance_id: instance.id,
                                initiator_id: instance.creater_id,
                                business_key: instance.business_key.as_deref(),
                            },
                        )
                        .await?;
                        for subject in resolved {
                            let (kind, subject_id) = crate::task_ops::parse_subject(&subject)?;
                            crate::task_runtime::add_subject_with_source(
                                db,
                                self.next_id()?,
                                created.id,
                                kind,
                                &subject_id,
                                round_no,
                                1,
                                2,
                                now,
                            )
                            .await?;
                        }
                        continue;
                    }
                };
                crate::task_runtime::add_subject(
                    db,
                    self.next_id()?,
                    created.id,
                    kind,
                    &subject_id,
                    round_no,
                    now,
                )
                .await?;
            }
            if definition.initiator_task.as_deref() == Some(task.id.as_str()) {
                // 申请人任务的候选主体就是发起人本人：定义里不写死用户，
                // 由运行时按实例的发起人绑定，退回后重新开出的也是发起人的待办。
                crate::task_runtime::add_subject(
                    db,
                    self.next_id()?,
                    created.id,
                    1,
                    &instance.creater_id.to_string(),
                    round_no,
                    now,
                )
                .await?;
            }
            created_records.insert(task.id.clone(), created);
        }
        Ok(created_records)
    }

    async fn sync_subprocesses<DB: ConnectionTrait>(
        &self,
        db: &DB,
        definition: &ProcessDefinition,
        instance: &smw_instance::Model,
        execution: &Execution,
        command_id: &str,
        now: i64,
        actor: &ActorContext,
    ) -> Result<(), WorkflowError> {
        for effect in &execution.effects {
            let smw_core::engine::EngineEffect::StartSubprocess {
                subprocess_id,
                state_id,
            } = effect
            else {
                continue;
            };
            if !execution.snapshot.active.contains(state_id) {
                continue;
            }
            let Some(subprocess) = definition
                .subprocesses
                .iter()
                .find(|item| &item.id == subprocess_id)
            else {
                return Err(WorkflowError::InvalidDefinition(format!(
                    "子流程配置 {subprocess_id} 不存在"
                )));
            };
            crate::subprocess::start_for_parent(
                self,
                db,
                instance,
                definition,
                subprocess,
                command_id,
                now,
                self.subprocess_policy(),
                actor,
            )
            .await?;
        }
        Ok(())
    }

    /// 供独立服务开启事务的便捷方法；连接池实现 `TransactionTrait`。
    pub async fn start_in_transaction<DB: TransactionTrait>(
        &self,
        db: &DB,
        request: StartCommand,
        actor: &ActorContext,
    ) -> Result<CommandOutcome, WorkflowError> {
        let tx = db.begin().await.map_err(WorkflowError::from)?;
        match self.start(&tx, request, actor).await {
            Ok(outcome) => {
                tx.commit().await?;
                Ok(outcome)
            }
            Err(error) => {
                tx.rollback().await?;
                Err(error)
            }
        }
    }
}

async fn evaluate_task_completion<DB: ConnectionTrait>(
    db: &DB,
    definition: &smw_core::model::TaskDefinition,
    task: &smw_api::mo::smw_task::Model,
    votes: &[smw_core::tasks::VoteRecord],
) -> Result<smw_core::tasks::TaskCompletion, WorkflowError> {
    let mut scoped: Vec<_> = votes
        .iter()
        .filter(|vote| vote.round == task.round_no as u32)
        .map(|vote| {
            let mut vote = vote.clone();
            // 持久化 round_no 从 1 开始；纯语义测试与计算使用从 0 开始的序号。
            vote.round = vote.round.saturating_sub(1);
            vote
        })
        .collect();
    if matches!(
        definition.mode,
        smw_core::model::TaskMode::Single | smw_core::model::TaskMode::Or
    ) {
        scoped.sort_by(|left, right| left.subject.cmp(&right.subject));
        scoped.dedup_by(|left, right| left.subject == right.subject);
        if scoped.len() > 1 {
            scoped.truncate(1);
        }
    }
    let expected_voters = smw_api::mo::smw_task_subject::Entity::find()
        .filter(smw_api::mo::smw_task_subject::Column::TaskId.eq(task.id))
        .filter(smw_api::mo::smw_task_subject::Column::RoundNo.eq(task.round_no))
        .filter(smw_api::mo::smw_task_subject::Column::IsCurrent.eq(true))
        .count(db)
        .await? as usize;
    Ok(smw_core::tasks::evaluate_completion_with_voter_count(
        definition,
        &scoped,
        expected_voters,
    ))
}

fn resolve_next_round_subjects(
    definition: &smw_core::model::TaskDefinition,
    next: &[String],
) -> Result<Vec<(i16, String)>, WorkflowError> {
    next.iter()
        .map(|subject| {
            if subject.contains(':') {
                crate::task_ops::parse_subject(subject)
            } else {
                // 纯语义计算只返回主体 ID；按定义中的原始 SubjectRef 恢复类型。
                let source = definition
                    .subjects
                    .iter()
                    .find(|candidate| match candidate {
                        SubjectRef::User(id)
                        | SubjectRef::Role(id)
                        | SubjectRef::Org(id)
                        | SubjectRef::Provider(id) => id == subject,
                        SubjectRef::Expression(_) => false,
                    })
                    .ok_or_else(|| {
                        WorkflowError::InvalidDefinition(format!(
                            "顺序审批下一轮主体 {subject} 不存在"
                        ))
                    })?;
                match source {
                    SubjectRef::User(id) => Ok((1, id.clone())),
                    SubjectRef::Role(id) => Ok((2, id.clone())),
                    SubjectRef::Org(id) => Ok((3, id.clone())),
                    SubjectRef::Provider(id) => Ok((5, id.clone())),
                    SubjectRef::Expression(_) => unreachable!(),
                }
            }
        })
        .collect()
}

fn validate_definition_for_start(definition: &ProcessDefinition) -> Result<(), WorkflowError> {
    let report = smw_core::validate(definition);
    if !report.valid {
        return Err(WorkflowError::InvalidDefinition(
            report
                .errors
                .iter()
                .map(|issue| format!("{}: {}", issue.path, issue.message))
                .join("; "),
        ));
    }
    Ok(())
}

async fn replay_command<DB: ConnectionTrait>(
    db: &DB,
    existing: smw_command::Model,
    payload_hash: &str,
) -> Result<CommandOutcome, WorkflowError> {
    ensure_same_request(&existing.payload_hash, payload_hash)
        .map_err(|_| WorkflowError::CommandPayloadMismatch)?;
    match existing.command_status {
        0 => Err(WorkflowError::CommandInProgress),
        1 | 2 if existing.result_json.is_some() => replay_command_result(db, existing).await,
        1 => Err(WorkflowError::Serialization("命令成功但缺少结果".into())),
        2 => {
            let Some(error_code) = existing.error_code else {
                return Err(WorkflowError::InvalidInstanceState("COMMAND_FAILED".into()));
            };
            Err(WorkflowError::from_persisted(
                error_code,
                existing.error_message.unwrap_or_default(),
            ))
        }
        4 => Err(WorkflowError::ActionRetryable(
            existing.error_message.unwrap_or_default(),
        )),
        _ => Err(WorkflowError::InvalidInstanceState(format!(
            "命令状态 {}",
            existing.command_status
        ))),
    }
}

async fn replay_command_result<DB: ConnectionTrait>(
    db: &DB,
    existing: smw_command::Model,
) -> Result<CommandOutcome, WorkflowError> {
    let mut result = existing
        .result_json
        .ok_or_else(|| WorkflowError::Serialization("命令缺少可重放结果".into()))?;
    let mut paths = Vec::new();
    if let Some(instance_id) = existing.instance_id
        && let Some(instance) = smw_instance::Entity::find_by_id(instance_id)
            .one(db)
            .await?
        && let Ok((_version, definition)) =
            store::load_version_by_id(db, instance.definition_version_id).await
    {
        paths = definition.variables.sensitive_paths;
    }
    crate::redaction::redact_json(&mut result, &paths);
    // 持久化的是首次执行结果，其中 `replayed` 恒为 false。重放返回时必须
    // 覆盖该传输层标记，否则调用方无法区分首次执行与幂等命中。
    if let Some(object) = result.as_object_mut() {
        object.insert("replayed".to_owned(), Value::Bool(true));
    }
    Ok(CommandOutcome {
        result,
        replayed: true,
    })
}

fn command_result(
    command_id: &str,
    instance: &smw_instance::Model,
    revision: i64,
    execution: &Execution,
    accepted: Vec<String>,
    replayed: bool,
) -> Value {
    json!({
        "command_id": command_id,
        "replayed": replayed,
        "instance_id": instance.id.to_string(),
        "revision": revision,
        "status": if execution.finished { "completed" } else { "running" },
        "active_states": execution.snapshot.active.iter().collect::<Vec<_>>(),
        "variables": execution.variables,
        "accepted_events": accepted,
        "finished": execution.finished,
        "ignored": execution.ignored,
    })
}

#[derive(Debug, Clone, Serialize)]
pub struct StartCommand {
    pub app_code: String,
    pub process_key: String,
    pub definition_version: Option<i32>,
    pub command_id: String,
    pub business_key: Option<String>,
    pub input: Value,
    pub variables: Value,
    pub depth: Option<i32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SendEventCommand {
    pub command_id: String,
    pub event: String,
    pub event_payload: Value,
    pub command_payload: Value,
    pub expected_revision: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct CommandOutcome {
    pub result: Value,
    pub replayed: bool,
}

/// Itertools 风格的小工具，避免仅为 join 引入新依赖。
trait JoinMessages {
    fn join(self, separator: &str) -> String;
}

impl<I: Iterator<Item = String>> JoinMessages for I {
    fn join(self, separator: &str) -> String {
        self.collect::<Vec<_>>().join(separator)
    }
}
