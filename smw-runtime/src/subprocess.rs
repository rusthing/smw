//! 父子流程调用与结果传播。
//!
//! 子实例与 link 在父命令事务内创建；子流程完成后由结果扫描器注入父实例
//! 完成/失败事件。`result_command_id` 与命令唯一约束共同保证结果只回灌一次。
//! 跨应用调用目前要求显式信任配置，默认拒绝，避免仅靠流程定义绕过应用域。

use std::collections::HashSet;

use sea_orm::sea_query::Expr;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder,
    TransactionTrait,
};
use serde_json::{Value, json};
use smw_api::mo::{smw_audit_log, smw_instance, smw_instance_link};
use smw_core::model::{ChildFailurePolicy, ParentCancelPolicy, SubprocessDefinition};

use crate::actor::ActorContext;
use crate::clock::{Clock, IdGenerator};
use crate::command::{request_fingerprint, validate_command_id};
use crate::error::WorkflowError;
use crate::runtime::{CommandOutcome, SendEventCommand, StartCommand, WorkflowRuntime};
use crate::store::{self, NewCommand};

#[derive(Debug, Clone)]
pub struct SubprocessPolicy {
    /// 全局递归深度上限；实际还会与父定义的 `max_subprocess_depth` 取较小值。
    pub max_depth: i32,
    /// 取消/结果递归传播的最大实例数与深度，防止异常数据形成环或爆炸。
    pub max_propagation_instances: usize,
    pub max_propagation_depth: usize,
    /// 可选的调用等待超时；`None` 表示沿用定义中的普通状态计时器，不额外
    /// 创建子流程专用超时。
    pub result_timeout_ms: Option<i64>,
}

impl Default for SubprocessPolicy {
    fn default() -> Self {
        Self {
            max_depth: 10,
            max_propagation_instances: 1_000,
            max_propagation_depth: 100,
            result_timeout_ms: None,
        }
    }
}

const LINK_RUNNING: i16 = 1;
const LINK_COMPLETED: i16 = 2;
const LINK_FAILED: i16 = 3;
const LINK_CANCELLED: i16 = 4;
const LINK_TIMEOUT: i16 = 5;
const LINK_DETACHED: i16 = 6;
const LINK_IGNORED: i16 = 7;

#[allow(clippy::too_many_arguments)]
pub async fn start_for_parent<C: Clock, I: IdGenerator, DB: ConnectionTrait>(
    runtime: &WorkflowRuntime<C, I>,
    db: &DB,
    parent: &smw_instance::Model,
    parent_definition: &smw_core::model::ProcessDefinition,
    subprocess: &SubprocessDefinition,
    command_id: &str,
    now_ms: i64,
    policy: &SubprocessPolicy,
    caller: &ActorContext,
) -> Result<i64, WorkflowError> {
    let caller_subjects: Vec<String> = caller.subjects.iter().cloned().collect();
    let next_depth = parent.depth.saturating_add(1);
    let definition_limit =
        i32::try_from(parent_definition.max_subprocess_depth).unwrap_or(i32::MAX);
    let depth_limit = policy.max_depth.min(definition_limit);
    if parent.depth < 0 || next_depth > depth_limit {
        let error = WorkflowError::InvalidInstanceState(format!(
            "超过子流程最大深度: parent_depth={}, next_depth={next_depth}, limit={depth_limit}",
            parent.depth,
        ));
        record_start_rejection(
            runtime,
            db,
            parent,
            subprocess,
            caller,
            "SUBPROCESS_DEPTH_EXCEEDED",
            &error,
            now_ms,
        )
        .await;
        return Err(error);
    }
    if let Err(error) = validate_no_runtime_cycle(db, parent, subprocess, policy).await {
        record_start_rejection(
            runtime,
            db,
            parent,
            subprocess,
            caller,
            "SUBPROCESS_RUNTIME_CYCLE",
            &error,
            now_ms,
        )
        .await;
        return Err(error);
    }
    if subprocess.app_code != parent.app_code
        && let Err(error) = crate::grants::authorize_subprocess(
            db,
            &caller_subjects,
            &parent.app_code,
            &parent.process_key,
            &subprocess.app_code,
            &subprocess.process_key,
            now_ms,
        )
        .await
    {
        record_start_rejection(
            runtime,
            db,
            parent,
            subprocess,
            caller,
            "SUBPROCESS_UNAUTHORIZED",
            &error,
            now_ms,
        )
        .await;
        return Err(error);
    }
    let round = next_round(db, parent.id, &subprocess.id).await?;
    let existing = smw_instance_link::Entity::find()
        .filter(smw_instance_link::Column::ParentInstanceId.eq(parent.id))
        .filter(smw_instance_link::Column::CallNodeId.eq(&subprocess.id))
        .filter(smw_instance_link::Column::LinkRound.eq(round))
        .one(db)
        .await?;
    if let Some(existing) = existing {
        return Ok(existing.child_instance_id);
    }
    let version = match subprocess.version_policy {
        smw_core::model::SubprocessVersionPolicy::Pinned => {
            subprocess.pinned_version.map(|v| v as i32)
        }
        smw_core::model::SubprocessVersionPolicy::LatestPublished => None,
    };
    let input = map_input(&parent.variables_json, &subprocess.input_mapping)?;
    let child_command_id = bounded_derived_id(&format!(
        "subprocess-start:{command_id}:{}:{round}",
        subprocess.id
    ));
    let started = Box::pin(runtime.start(
        db,
        StartCommand {
            app_code: subprocess.app_code.clone(),
            process_key: subprocess.process_key.clone(),
            definition_version: version,
            command_id: child_command_id.clone(),
            business_key: parent.business_key.clone(),
            input,
            variables: json!({}),
            depth: Some(parent.depth + 1),
        },
        caller,
    ))
    .await;
    let (child_id, startup_step_limit) = match started {
        Ok(started) => {
            let child_id = started.result["instance_id"]
                .as_str()
                .ok_or_else(|| {
                    WorkflowError::Serialization("子流程启动结果缺少 instance_id".into())
                })?
                .parse::<i64>()
                .map_err(|error| {
                    WorkflowError::Serialization(format!("子实例 ID 非法: {error}"))
                })?;
            (child_id, false)
        }
        Err(error) if error.is_step_limit() => {
            // 子启动已经落实例/前缀并把启动命令置失败；必须从命令台账找回
            // child_id，先建立父子 link，再把 StepLimit 传给父命令边界。
            let child_command =
                crate::store::find_command(db, &subprocess.app_code, &child_command_id).await?;
            let child_id = child_command
                .and_then(|command| command.instance_id)
                .ok_or_else(|| {
                    WorkflowError::InvalidInstanceState(format!(
                        "子流程 {} 启动 StepLimit 未回填 instance_id，无法建立 link",
                        subprocess.id
                    ))
                })?;
            (child_id, true)
        }
        Err(error) => return Err(error),
    };
    let child = smw_instance::Entity::find_by_id(child_id)
        .one(db)
        .await?
        .ok_or_else(|| WorkflowError::InstanceNotFound(child_id.to_string()))?;
    let link_id = runtime.next_id_for_admin()?;
    smw_instance_link::ActiveModel {
        id: sea_orm::ActiveValue::Set(link_id),
        app_code: sea_orm::ActiveValue::Set(parent.app_code.clone()),
        parent_instance_id: sea_orm::ActiveValue::Set(parent.id),
        child_instance_id: sea_orm::ActiveValue::Set(child_id),
        parent_version_id: sea_orm::ActiveValue::Set(parent.definition_version_id),
        child_version_id: sea_orm::ActiveValue::Set(child.definition_version_id),
        call_state_id: sea_orm::ActiveValue::Set(subprocess.state_id.clone()),
        call_node_id: sea_orm::ActiveValue::Set(subprocess.id.clone()),
        link_round: sea_orm::ActiveValue::Set(round),
        link_status: sea_orm::ActiveValue::Set(if child.instance_status == 3 { 2 } else { 1 }),
        failure_policy: sea_orm::ActiveValue::Set(match subprocess.failure_policy {
            ChildFailurePolicy::FailParent => 1,
            ChildFailurePolicy::Ignore => 2,
            ChildFailurePolicy::Compensate => 3,
        }),
        cancel_policy: sea_orm::ActiveValue::Set(match subprocess.cancel_policy {
            ParentCancelPolicy::CancelChild => 1,
            ParentCancelPolicy::CompensateChild => 2,
            ParentCancelPolicy::KeepChild => 3,
        }),
        depth: sea_orm::ActiveValue::Set(parent.depth + 1),
        correlation_id: sea_orm::ActiveValue::Set(Some(bounded_derived_id(command_id))),
        result_command_id: sea_orm::ActiveValue::Set(Some(format!("subprocess-result:{link_id}"))),
        result_json: sea_orm::ActiveValue::Set(None),
        result_ms: sea_orm::ActiveValue::Set(None),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(now_ms),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(now_ms),
    }
    .insert(db)
    .await?;
    if startup_step_limit {
        return Err(WorkflowError::StepLimitExceeded);
    }
    Ok(child_id)
}

/// 外部启动请求携带的 depth 也必须受限，不能靠调用方传入 0 绕过嵌套上限。
pub(crate) async fn validate_root_start_depth<C: ConnectionTrait, Cc: Clock, I: IdGenerator>(
    runtime: &WorkflowRuntime<Cc, I>,
    db: &C,
    definition: &smw_core::model::ProcessDefinition,
    definition_model: &smw_api::mo::smw_definition::Model,
    definition_version_id: i64,
    requested_depth: i32,
    caller: &ActorContext,
    now_ms: i64,
) -> Result<(), WorkflowError> {
    let definition_limit = i32::try_from(definition.max_subprocess_depth).unwrap_or(i32::MAX);
    let limit = runtime.subprocess_policy().max_depth.min(definition_limit);
    if requested_depth >= 0 && requested_depth <= limit {
        return Ok(());
    }
    let error = WorkflowError::InvalidInstanceState(format!(
        "启动 depth 超过子流程最大深度: requested={requested_depth}, limit={limit}"
    ));
    let pseudo_parent = smw_instance::Model {
        id: 0,
        app_code: definition_model.app_code.clone(),
        process_key: definition_model.process_key.clone(),
        definition_id: definition_model.id,
        definition_version_id,
        depth: requested_depth,
        ..Default::default()
    };
    let pseudo_subprocess = SubprocessDefinition {
        id: "__root_start_depth__".into(),
        state_id: String::new(),
        app_code: definition_model.app_code.clone(),
        process_key: definition_model.process_key.clone(),
        version_policy: smw_core::model::SubprocessVersionPolicy::LatestPublished,
        pinned_version: None,
        input_mapping: None,
        output_mapping: None,
        complete_event: None,
        failure_policy: ChildFailurePolicy::FailParent,
        cancel_policy: ParentCancelPolicy::CancelChild,
        extensions: Default::default(),
    };
    record_start_rejection(
        runtime,
        db,
        &pseudo_parent,
        &pseudo_subprocess,
        caller,
        "SUBPROCESS_DEPTH_EXCEEDED",
        &error,
        now_ms,
    )
    .await;
    Err(error)
}

/// 运行时再次检查目标流程是否就是当前实例的祖先。发布图校验防止定义环，
/// 但存量版本、直接写库或跨版本引用仍可能形成实例环；这里沿 child→parent
/// link 回溯，并使用 visited/深度/数量上限，脏数据不会导致无限查询。
async fn validate_no_runtime_cycle<C: ConnectionTrait>(
    db: &C,
    parent: &smw_instance::Model,
    subprocess: &SubprocessDefinition,
    policy: &SubprocessPolicy,
) -> Result<(), WorkflowError> {
    let mut current_id = parent.id;
    let mut visited = HashSet::new();
    for _ in 0..policy.max_propagation_depth.max(1) {
        if !visited.insert(current_id) {
            return Err(WorkflowError::InvalidInstanceState(
                "运行时子流程祖先链存在环".into(),
            ));
        }
        if let Some(instance) = smw_instance::Entity::find_by_id(current_id).one(db).await?
            && instance.app_code == subprocess.app_code
            && instance.process_key == subprocess.process_key
        {
            return Err(WorkflowError::InvalidInstanceState(format!(
                "拒绝运行时循环调用 {}/{}：祖先实例 {} 已是目标流程",
                subprocess.app_code, subprocess.process_key, instance.id,
            )));
        }
        let Some(link) = smw_instance_link::Entity::find()
            .filter(smw_instance_link::Column::ChildInstanceId.eq(current_id))
            .one(db)
            .await?
        else {
            return Ok(());
        };
        current_id = link.parent_instance_id;
    }
    Err(WorkflowError::InvalidInstanceState(
        "运行时子流程祖先链超过深度上限".into(),
    ))
}

async fn record_start_rejection<C: ConnectionTrait, Cc: Clock, I: IdGenerator>(
    runtime: &WorkflowRuntime<Cc, I>,
    db: &C,
    parent: &smw_instance::Model,
    subprocess: &SubprocessDefinition,
    caller: &ActorContext,
    action: &str,
    error: &WorkflowError,
    now_ms: i64,
) {
    let detail = json!({
        "call_node_id": subprocess.id,
        "target_app_code": subprocess.app_code,
        "target_process_key": subprocess.process_key,
        "parent_depth": parent.depth,
        "requested_depth": (parent.id == 0).then_some(parent.depth),
        "error_code": error.code(),
        "error": error.to_string(),
    });
    // 优先使用独立连接；否则写当前事务，至少保留可随成功提交的错误上下文。
    if let Some(audit_db) = runtime.audit_database() {
        if let Ok(id) = runtime.next_id_for_admin() {
            let model = rejection_audit_model(id, parent, caller, action, detail.clone(), now_ms);
            if let Err(audit_error) = model.insert(&audit_db).await {
                tracing::warn!(parent_instance_id = parent.id, error = %audit_error, "子流程拒绝审计写入失败");
            }
            return;
        }
    }
    if let Ok(id) = runtime.next_id_for_admin() {
        let _ = rejection_audit_model(id, parent, caller, action, detail, now_ms)
            .insert(db)
            .await;
    }
}

fn rejection_audit_model(
    id: i64,
    parent: &smw_instance::Model,
    caller: &ActorContext,
    action: &str,
    detail: Value,
    now_ms: i64,
) -> smw_audit_log::ActiveModel {
    smw_audit_log::ActiveModel {
        id: sea_orm::ActiveValue::Set(id),
        app_code: sea_orm::ActiveValue::Set(parent.app_code.clone()),
        instance_id: sea_orm::ActiveValue::Set(Some(parent.id)),
        definition_id: sea_orm::ActiveValue::Set(Some(parent.definition_id)),
        definition_version_id: sea_orm::ActiveValue::Set(Some(parent.definition_version_id)),
        task_id: sea_orm::ActiveValue::Set(None),
        job_id: sea_orm::ActiveValue::Set(None),
        command_record_id: sea_orm::ActiveValue::Set(None),
        audit_category: sea_orm::ActiveValue::Set(8),
        audit_action: sea_orm::ActiveValue::Set(action.into()),
        actor_id: sea_orm::ActiveValue::Set(caller.user_id as i64),
        actor_subject: sea_orm::ActiveValue::Set(caller.subjects.iter().next().cloned()),
        source: sea_orm::ActiveValue::Set("subprocess_runtime".into()),
        reason: sea_orm::ActiveValue::Set(Some("子流程启动被运行时策略拒绝".into())),
        before_json: sea_orm::ActiveValue::Set(None),
        after_json: sea_orm::ActiveValue::Set(None),
        detail_json: sea_orm::ActiveValue::Set(Some(detail)),
        trace_id: sea_orm::ActiveValue::Set(None),
        occurred_ms: sea_orm::ActiveValue::Set(now_ms),
        creater_id: sea_orm::ActiveValue::Set(0),
        create_ms: sea_orm::ActiveValue::Set(now_ms),
        updater_id: sea_orm::ActiveValue::Set(0),
        update_ms: sea_orm::ActiveValue::Set(now_ms),
    }
}

/// command_id 列上限 128；递归派生 ID 会逐层变长。超长时使用稳定摘要，
/// 保留前缀便于排查，相同父命令/节点/轮次仍得到同一个幂等键。
fn bounded_derived_id(value: &str) -> String {
    if value.len() <= 128 {
        return value.to_string();
    }
    use sha2::{Digest, Sha256};
    let digest = hex_like(&Sha256::digest(value.as_bytes()));
    let prefix_len = 128_usize.saturating_sub(1 + digest.len()).min(value.len());
    let mut prefix = value[..prefix_len].to_string();
    while !prefix.is_char_boundary(prefix.len()) {
        prefix.pop();
    }
    format!("{prefix}:{digest}")
}

fn hex_like(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 0x0f) as usize] as char);
    }
    output
}

async fn next_round<C: ConnectionTrait>(
    db: &C,
    parent_id: i64,
    call_node: &str,
) -> Result<i32, WorkflowError> {
    let latest = smw_instance_link::Entity::find()
        .filter(smw_instance_link::Column::ParentInstanceId.eq(parent_id))
        .filter(smw_instance_link::Column::CallNodeId.eq(call_node))
        .order_by_desc(smw_instance_link::Column::LinkRound)
        .one(db)
        .await?;
    Ok(latest.map_or(1, |link| link.link_round + 1))
}

fn map_input(variables: &Value, mapping: &Option<Value>) -> Result<Value, WorkflowError> {
    let Some(mapping) = mapping else {
        return Ok(json!({"variables": variables}));
    };
    // 支持简单对象映射：{"childField":"parent.variables.path"}；未配置时不传
    // 父变量，避免意外把整个业务上下文复制到子流程。
    let Some(map) = mapping.as_object() else {
        return Err(WorkflowError::InvalidDefinition(
            "子流程 input_mapping 必须是对象".into(),
        ));
    };
    let mut input = serde_json::Map::new();
    for (target, source) in map {
        let path = source.as_str().ok_or_else(|| {
            WorkflowError::InvalidDefinition("子流程输入映射值必须是 JSON 路径字符串".into())
        })?;
        let value = read_path(variables, path).cloned().unwrap_or(Value::Null);
        input.insert(target.clone(), value);
    }
    Ok(Value::Object(input))
}

fn read_path<'a>(mut value: &'a Value, path: &str) -> Option<&'a Value> {
    for segment in path.trim_start_matches("variables.").split('.') {
        if segment.is_empty() {
            continue;
        }
        value = value.get(segment)?;
    }
    Some(value)
}

fn read_context_path<'a>(mut value: &'a Value, path: &str) -> Option<&'a Value> {
    for segment in path.split('.') {
        if segment.is_empty() {
            continue;
        }
        value = value.get(segment)?;
    }
    Some(value)
}

fn map_output(
    child: &smw_instance::Model,
    mapping: Option<&Value>,
) -> Result<Vec<smw_core::variables::VariableChange>, WorkflowError> {
    let Some(mapping) = mapping else {
        return Ok(Vec::new());
    };
    let map = mapping.as_object().ok_or_else(|| {
        WorkflowError::InvalidDefinition("子流程 output_mapping 必须是对象".into())
    })?;
    let context = json!({
        "result": child.result_json,
        "variables": child.variables_json,
    });
    let mut changes = Vec::with_capacity(map.len());
    for (target, source) in map {
        let source = source.as_str().ok_or_else(|| {
            WorkflowError::InvalidDefinition("子流程输出映射值必须是 JSON 路径字符串".into())
        })?;
        let root = source.split('.').next().unwrap_or_default();
        if root != "result" && root != "variables" {
            return Err(WorkflowError::InvalidDefinition(format!(
                "子流程输出映射 {target} 的来源必须以 result. 或 variables. 开头"
            )));
        }
        let value = read_context_path(&context, source)
            .cloned()
            .unwrap_or(Value::Null);
        changes.push(smw_core::variables::VariableChange::Set {
            path: target.clone(),
            value,
        });
    }
    Ok(changes)
}

/// 扫描已结束或已超时但尚未回灌的子流程。每个 link 使用固定
/// result_command_id；处理事务按“父实例→link→子实例”加行锁，保证多个扫描
/// 副本不会同时生成补偿或重复推进父流程。
pub async fn scan_results<C: Clock, I: IdGenerator>(
    db: &sea_orm::DatabaseConnection,
    runtime: &WorkflowRuntime<C, I>,
    limit: u64,
) -> Result<u64, WorkflowError> {
    scan_results_for_app(db, runtime, None, limit).await
}

/// 独立服务按配置的 `action_app_code` 扫描，避免其他应用长期未完成的 link
/// 占满批次；嵌入模式可传 `None` 保持全局扫描。
pub async fn scan_results_for_app<C: Clock, I: IdGenerator>(
    db: &sea_orm::DatabaseConnection,
    runtime: &WorkflowRuntime<C, I>,
    app_code: Option<&str>,
    limit: u64,
) -> Result<u64, WorkflowError> {
    let batch = limit.clamp(1, 1_000);
    // 仅按 link.create_ms 取前 N 条会被大量长期等待、尚未超时的子流程占满，
    // 新完成的结果反而饥饿。先处理子实例已终结的 link；运行中/等待超时的
    // link 仍按创建时间排在后面，由同一事务再次判断是否到期。
    let sql = r#"
        SELECT l.* FROM smw_instance_link l
        JOIN smw_instance c ON c.id = l.child_instance_id
        WHERE l.link_status = $1
          AND ($3::text IS NULL OR l.app_code = $3)
        ORDER BY CASE WHEN c.instance_status IN (3, 4, 5, 6) THEN 0 ELSE 1 END,
                 l.create_ms ASC, l.id ASC
        LIMIT $2
    "#;
    let statement = sea_orm::Statement::from_sql_and_values(
        sea_orm::DatabaseBackend::Postgres,
        sql,
        [LINK_RUNNING.into(), (batch as i64).into(), app_code.into()],
    );
    let links = smw_instance_link::Entity::find()
        .from_raw_sql(statement)
        .all(db)
        .await?;
    let mut propagated = 0;
    for candidate in links {
        let tx = db.begin().await?;
        let result = process_link(&tx, runtime, &candidate, LinkProcessMode::Scan).await;
        match result {
            Ok(LinkProcessOutcome { changed: true, .. }) => {
                tx.commit().await?;
                propagated += 1;
            }
            Ok(_) => {
                tx.commit().await?;
            }
            Err(error) => {
                let _ = tx.rollback().await;
                tracing::warn!(link_id = candidate.id, error = %error, "子流程结果回灌失败，下轮重试");
            }
        }
    }
    Ok(propagated)
}

async fn lock_link(
    tx: &sea_orm::DatabaseTransaction,
    link_id: i64,
) -> Result<Option<smw_instance_link::Model>, WorkflowError> {
    let sql = "SELECT * FROM smw_instance_link WHERE id = $1 FOR UPDATE";
    let statement = sea_orm::Statement::from_sql_and_values(
        sea_orm::DatabaseBackend::Postgres,
        sql,
        [link_id.into()],
    );
    Ok(smw_instance_link::Entity::find()
        .from_raw_sql(statement)
        .one(tx)
        .await?)
}

pub const RETRY_RESULT_COMMAND_TYPE: i16 = 26;
pub const RETRY_RESULT_AUDIT_ACTION: &str = "RETRY_SUBPROCESS_RESULT";

#[derive(Debug, Clone, serde::Serialize)]
pub struct RetrySubprocessResultCommand {
    /// 路径资源同时参与命令指纹，防止同 command_id 被用于另一条 link。
    pub link_id: i64,
    pub command_id: String,
    pub reason: String,
    pub expected_revision: Option<u64>,
}

/// 受权运维发起的结果重投。调用方负责 COMMIT；StepLimit 与普通事件边界一样，
/// 会在当前事务内留下 stuck/失败命令/审计，由 HTTP 控制器提交这些诊断。
pub async fn retry_subprocess_result<C: Clock, I: IdGenerator>(
    runtime: &WorkflowRuntime<C, I>,
    tx: &sea_orm::DatabaseTransaction,
    app_code: &str,
    link_id: i64,
    mut command: RetrySubprocessResultCommand,
    actor: &ActorContext,
) -> Result<CommandOutcome, WorkflowError> {
    if command.link_id != link_id {
        return Err(WorkflowError::InvalidRequest(
            "命令载荷 link_id 与路径不一致".into(),
        ));
    }
    validate_command_id(&command.command_id)
        .map_err(|error| WorkflowError::InvalidDefinition(error.to_string()))?;
    if command.reason.trim().is_empty() {
        return Err(WorkflowError::TaskOperationInvalid(
            "重投子流程结果必须填写原因".into(),
        ));
    }
    if command.reason.trim().chars().count() > 2_000 {
        return Err(WorkflowError::InvalidRequest(
            "重投原因不能超过 2000 字".into(),
        ));
    }
    command.reason = command.reason.trim().to_string();
    let payload_hash = request_fingerprint(&command)?;
    if let Some(existing) = store::find_command(tx, app_code, &command.command_id).await? {
        return replay_retry_command(existing, &payload_hash);
    }
    let now = runtime.now_ms_for_worker();
    let command_record = store::insert_command(
        tx,
        NewCommand {
            id: runtime.next_id_for_admin()?,
            app_code,
            command_id: &command.command_id,
            command_type: RETRY_RESULT_COMMAND_TYPE,
            expected_revision: command.expected_revision.map(|revision| revision as i64),
            payload_hash: &payload_hash,
            request_json: serde_json::to_value(&command)?,
            operator_id: actor.user_id as i64,
            actor_subjects: &actor.subjects.iter().cloned().collect::<Vec<_>>(),
            source: "subprocess_result_admin",
            now_ms: now,
        },
    )
    .await?;
    let command_record = match command_record {
        Some(record) => record,
        None => {
            // 并发同键请求会等待首个事务结束；随后读取已提交台账并返回
            // 首次结果/错误，而不是把已完成命令误报为处理中。
            let existing = store::find_command(tx, app_code, &command.command_id)
                .await?
                .ok_or(WorkflowError::CommandInProgress)?;
            return replay_retry_command(existing, &payload_hash);
        }
    };

    let candidate = smw_instance_link::Entity::find_by_id(link_id)
        .one(tx)
        .await?
        .ok_or_else(|| {
            WorkflowError::InvalidInstanceState(format!("子流程 link {link_id} 不存在"))
        })?;
    if candidate.app_code != app_code {
        return Err(WorkflowError::AppDomainForbidden(app_code.into()));
    }

    // 显式按“父实例→link→子实例”顺序取锁；process_link 内会再次读取同一
    // 事务中的锁定行，并执行 expected_revision 与可恢复状态校验。
    let parent_before = store::lock_instance(tx, candidate.parent_instance_id).await?;
    if parent_before.app_code != app_code {
        return Err(WorkflowError::AppDomainForbidden(app_code.into()));
    }
    let link_before = lock_link(tx, link_id).await?.ok_or_else(|| {
        WorkflowError::InvalidInstanceState(format!("子流程 link {link_id} 不存在"))
    })?;
    if link_before.parent_instance_id != parent_before.id {
        return Err(WorkflowError::InvalidInstanceState(
            "子流程 link 的父实例关系不一致".into(),
        ));
    }

    let outcome = process_link(
        tx,
        runtime,
        &link_before,
        LinkProcessMode::ManualRetry {
            expected_revision: command.expected_revision,
        },
    )
    .await?;
    if !outcome.changed {
        return Err(WorkflowError::InvalidInstanceState(
            "当前 link 没有可重投的已结束子流程结果".into(),
        ));
    }
    let parent_after = store::lock_instance(tx, parent_before.id).await?;
    let result_summary = |value: &Value| {
        json!({
            "error_code": value.get("error_code"),
            "outcome": value.get("outcome"),
            "step_limit": value.get("step_limit"),
            "ignored": value.get("ignored"),
            "timed_out": value.get("timed_out"),
            "result_command_id": value.get("result_command_id"),
            "compensation_requested": value.get("compensation_requested"),
        })
    };
    let before = json!({
        "parent_status": parent_before.instance_status,
        "parent_revision": parent_before.revision,
        "link_status": link_before.link_status,
        "link_result_summary": link_before.result_json.as_ref().map(result_summary),
    });
    let after = json!({
        "parent_status": parent_after.instance_status,
        "parent_revision": parent_after.revision,
        "link_status": outcome.link_status,
        "outcome": outcome.outcome_code,
        "link_result_summary": result_summary(&outcome.link_result),
        "result_command_id": outcome.command_id,
        "event_replayed": outcome.event_replayed,
        "step_limit": outcome.step_limit,
    });
    let audit_id = runtime.next_id_for_admin()?;
    smw_audit_log::ActiveModel {
        id: sea_orm::ActiveValue::Set(audit_id),
        app_code: sea_orm::ActiveValue::Set(app_code.into()),
        instance_id: sea_orm::ActiveValue::Set(Some(parent_before.id)),
        definition_id: sea_orm::ActiveValue::Set(Some(parent_before.definition_id)),
        definition_version_id: sea_orm::ActiveValue::Set(Some(parent_before.definition_version_id)),
        task_id: sea_orm::ActiveValue::Set(None),
        job_id: sea_orm::ActiveValue::Set(None),
        command_record_id: sea_orm::ActiveValue::Set(Some(command_record.id)),
        audit_category: sea_orm::ActiveValue::Set(8),
        audit_action: sea_orm::ActiveValue::Set(RETRY_RESULT_AUDIT_ACTION.into()),
        actor_id: sea_orm::ActiveValue::Set(actor.user_id as i64),
        actor_subject: sea_orm::ActiveValue::Set(actor.subjects.iter().next().cloned()),
        source: sea_orm::ActiveValue::Set("subprocess_result_admin".into()),
        reason: sea_orm::ActiveValue::Set(Some(command.reason.clone())),
        before_json: sea_orm::ActiveValue::Set(Some(before)),
        after_json: sea_orm::ActiveValue::Set(Some(after.clone())),
        detail_json: sea_orm::ActiveValue::Set(Some(json!({
            "link_id": link_before.id.to_string(),
            "child_instance_id": link_before.child_instance_id.to_string(),
            "operation_command_id": command.command_id,
            "result_command_id": outcome.command_id,
            "expected_revision": command.expected_revision,
        }))),
        trace_id: sea_orm::ActiveValue::Set(None),
        occurred_ms: sea_orm::ActiveValue::Set(now),
        creater_id: sea_orm::ActiveValue::Set(actor.user_id as i64),
        create_ms: sea_orm::ActiveValue::Set(now),
        updater_id: sea_orm::ActiveValue::Set(actor.user_id as i64),
        update_ms: sea_orm::ActiveValue::Set(now),
    }
    .insert(tx)
    .await?;

    if outcome.step_limit {
        let error = WorkflowError::StepLimitExceeded;
        store::fail_command(tx, command_record.id, Some(parent_before.id), &error, now).await?;
        return Err(error);
    }

    let result = json!({
        "command_id": command.command_id,
        "replayed": false,
        "link_id": link_id.to_string(),
        "parent_instance_id": parent_before.id.to_string(),
        "child_instance_id": link_before.child_instance_id.to_string(),
        "result_command_id": outcome.command_id,
        "link_status": outcome.link_status,
        "parent_status": parent_after.instance_status,
        "parent_revision": parent_after.revision,
        "event_replayed": outcome.event_replayed,
        "audit_action": RETRY_RESULT_AUDIT_ACTION,
    });
    store::finish_command(tx, &command_record, parent_before.id, result.clone(), now).await?;
    Ok(CommandOutcome {
        result,
        replayed: false,
    })
}

fn replay_retry_command(
    existing: smw_api::mo::smw_command::Model,
    payload_hash: &str,
) -> Result<CommandOutcome, WorkflowError> {
    crate::command::ensure_same_request(&existing.payload_hash, payload_hash)
        .map_err(|_| WorkflowError::CommandPayloadMismatch)?;
    match existing.command_status {
        0 => Err(WorkflowError::CommandInProgress),
        1 => {
            let mut result = existing
                .result_json
                .ok_or_else(|| WorkflowError::Serialization("运维命令缺少首次结果".into()))?;
            if let Some(object) = result.as_object_mut() {
                object.insert("replayed".into(), Value::Bool(true));
            }
            Ok(CommandOutcome {
                result,
                replayed: true,
            })
        }
        2 => {
            let code = existing
                .error_code
                .ok_or_else(|| WorkflowError::InvalidInstanceState("COMMAND_FAILED".into()))?;
            Err(WorkflowError::from_persisted(
                code,
                existing.error_message.unwrap_or_default(),
            ))
        }
        _ => Err(WorkflowError::CommandInProgress),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LinkProcessMode {
    Scan,
    ManualRetry { expected_revision: Option<u64> },
}

#[derive(Debug, Clone)]
struct LinkProcessOutcome {
    changed: bool,
    step_limit: bool,
    command_id: Option<String>,
    link_status: i16,
    link_result: Value,
    outcome_code: &'static str,
    event_replayed: bool,
}

impl LinkProcessOutcome {
    fn unchanged() -> Self {
        Self {
            changed: false,
            step_limit: false,
            command_id: None,
            link_status: LINK_RUNNING,
            link_result: Value::Null,
            outcome_code: "",
            event_replayed: false,
        }
    }
}

async fn validate_manual_retry_link<C: ConnectionTrait>(
    db: &C,
    link: &smw_instance_link::Model,
    child_terminal: bool,
) -> Result<(), WorkflowError> {
    match link.link_status {
        LINK_RUNNING if child_terminal => Ok(()),
        LINK_FAILED => {
            if !child_terminal {
                return Err(WorkflowError::InvalidInstanceState(
                    "失败 link 的子实例尚未终态，不能重投结果；请先恢复并结束子实例".into(),
                ));
            }
            let result = link.result_json.as_ref();
            let step_limit = result.is_some_and(|value| {
                value.get("step_limit").and_then(Value::as_bool) == Some(true)
                    || value.get("error_code").and_then(Value::as_str)
                        == Some("SMW_STEP_LIMIT_EXCEEDED")
            });
            let redelivery_required = result.is_some_and(|value| {
                value
                    .get("result_redelivery_required")
                    .and_then(Value::as_bool)
                    == Some(true)
            });
            if !step_limit && !redelivery_required {
                return Err(WorkflowError::InvalidInstanceState(
                    "仅允许重投 StepLimit 或明确标记为结果回灌失败的 link；失败策略已收敛的终态 link 不得重投".into(),
                ));
            }
            let result_command_id = result
                .and_then(|value| value.get("result_command_id"))
                .and_then(Value::as_str)
                .or(link.result_command_id.as_deref());
            if let Some(command_id) = result_command_id
                && let Some(command) = store::find_command(db, &link.app_code, command_id).await?
                && command.command_status == 1
            {
                return Err(WorkflowError::InvalidInstanceState(
                    "该 link 的结果命令已成功，不能作为失败结果再次重投".into(),
                ));
            }
            Ok(())
        }
        LINK_RUNNING => Err(WorkflowError::InvalidInstanceState(
            "子实例尚未进入终态，不能人工重投结果；请先恢复/完成子实例".into(),
        )),
        LINK_COMPLETED | LINK_CANCELLED | LINK_IGNORED => {
            Err(WorkflowError::InvalidInstanceState(format!(
                "link 状态 {} 已完成/取消/忽略，禁止重投结果",
                link.link_status
            )))
        }
        status => Err(WorkflowError::InvalidInstanceState(format!(
            "link 状态 {status} 不属于可重投的失败结果或停滞结果"
        ))),
    }
}

async fn process_link<C: Clock, I: IdGenerator>(
    tx: &sea_orm::DatabaseTransaction,
    runtime: &WorkflowRuntime<C, I>,
    candidate: &smw_instance_link::Model,
    mode: LinkProcessMode,
) -> Result<LinkProcessOutcome, WorkflowError> {
    // 与实例管控保持相同加锁顺序，避免父实例/link 交叉死锁。
    let parent = crate::store::lock_instance(tx, candidate.parent_instance_id).await?;
    if parent.app_code != candidate.app_code {
        return Err(WorkflowError::AppDomainForbidden(
            candidate.app_code.clone(),
        ));
    }
    let Some(link) = lock_link(tx, candidate.id).await? else {
        return Ok(LinkProcessOutcome::unchanged());
    };
    if link.parent_instance_id != parent.id || link.app_code != parent.app_code {
        return Err(WorkflowError::InvalidInstanceState(format!(
            "子流程 link {} 与父实例关系或应用域不一致",
            link.id
        )));
    }
    if mode == LinkProcessMode::Scan && link.link_status != LINK_RUNNING {
        return Ok(LinkProcessOutcome::unchanged());
    }
    if let LinkProcessMode::ManualRetry { expected_revision } = mode
        && expected_revision.is_some_and(|expected| expected != parent.revision as u64)
    {
        return Err(WorkflowError::RevisionConflict);
    }
    if matches!(mode, LinkProcessMode::ManualRetry { .. }) && parent.instance_status != 1 {
        return Err(WorkflowError::InvalidInstanceState(format!(
            "父实例状态 {} 不允许重投结果；仅运行中(1)可操作，卡住(7)需先 Unstick，挂起(2)/失败(4)/取消(5)/终止(6)/完成(3)均拒绝",
            parent.instance_status
        )));
    }
    let (version, definition) =
        crate::store::load_version_by_id(tx, parent.definition_version_id).await?;
    if version.definition_id != parent.definition_id {
        return Err(WorkflowError::InvalidDefinition(
            "实例版本与定义关联不一致".into(),
        ));
    }
    let Some(subprocess) = definition
        .subprocesses
        .iter()
        .find(|item| item.id == link.call_node_id)
    else {
        return Err(WorkflowError::InvalidDefinition(format!(
            "子流程 link {} 的节点 {} 在绑定版本中不存在",
            link.id, link.call_node_id
        )));
    };
    let mut child = crate::store::lock_instance(tx, link.child_instance_id).await?;
    // 7=卡住待人工 Unstick，不是终态；不能提前向父流程回灌失败。
    let child_terminal = matches!(child.instance_status, 3 | 4 | 5 | 6);
    if matches!(mode, LinkProcessMode::ManualRetry { .. }) {
        validate_manual_retry_link(tx, &link, child_terminal).await?;
    }
    let timeout_ms = subprocess
        .extensions
        .get("timeout_ms")
        .and_then(Value::as_i64)
        .filter(|value| *value > 0)
        .or(runtime.subprocess_policy().result_timeout_ms);
    // 卡住实例需要人工诊断/Unstick；其等待时间不能被误判为子流程执行超时，
    // 否则仍会绕过“非终态”判断提前向父流程回灌 timeout。
    let child_stuck = child.instance_status == 7;
    let timed_out = !child_terminal
        && !child_stuck
        && timeout_ms.is_some_and(|timeout| {
            runtime.now_ms_for_worker() >= link.create_ms.saturating_add(timeout)
        });

    // 父实例已通过其他事件路径结束时，结果事件不再可接受。按父级取消策略
    // 收敛仍在运行的子实例，避免 link 永远停在 running 或留下无记录子实例。
    if matches!(parent.instance_status, 3 | 4 | 5 | 6) {
        // 复用同一套递归策略，确保父级异常结束/并行区域结束时孙流程也不会
        // 失去传播。当前 link 已加锁，事务内重复读取/更新是幂等的。
        let processed = propagate_parent_cancellation_with_policy(
            tx,
            &parent,
            runtime.now_ms_for_worker(),
            || runtime.next_id_for_admin(),
            runtime.subprocess_policy(),
        )
        .await?;
        return Ok(LinkProcessOutcome {
            changed: processed > 0,
            ..LinkProcessOutcome::unchanged()
        });
    }

    if !child_terminal && !timed_out {
        return Ok(LinkProcessOutcome::unchanged());
    }

    let outcome = if timed_out {
        ChildOutcome::Timeout
    } else {
        match child.instance_status {
            3 => ChildOutcome::Completed,
            5 | 6 => ChildOutcome::Cancelled,
            _ => ChildOutcome::Failed,
        }
    };

    if timed_out {
        // 超时是父级等待截止，不伪称子流程自身失败；按既有取消策略决定
        // 取消、补偿后保留，或明确保留独立运行。link 最终置为 5（超时）。
        match subprocess.cancel_policy {
            ParentCancelPolicy::CancelChild => {
                cancel_active_instance(tx, &child, runtime.now_ms_for_worker(), "子流程等待超时")
                    .await?;
                child.instance_status = 5;
            }
            ParentCancelPolicy::CompensateChild => {
                let _ = crate::compensation::create_for_instance(
                    tx,
                    child.id,
                    || runtime.next_id_for_admin(),
                    runtime.now_ms_for_worker(),
                )
                .await?;
            }
            ParentCancelPolicy::KeepChild => {}
        }
    }

    // Failed 结果的补偿必须等失败事件判定：事件已接收或 StepLimit 时不能
    // 提前生成；只有 rejected/ignored 后进入 converge_failed_parent 才创建。
    // 取消/超时保留原有事件前补偿行为。
    let compensation_job_ids = if !matches!(outcome, ChildOutcome::Failed)
        && !outcome.succeeded()
        && matches!(subprocess.failure_policy, ChildFailurePolicy::Compensate)
    {
        crate::compensation::create_for_instance(
            tx,
            child.id,
            || runtime.next_id_for_admin(),
            runtime.now_ms_for_worker(),
        )
        .await?
    } else {
        Vec::new()
    };

    if !outcome.succeeded() && matches!(subprocess.failure_policy, ChildFailurePolicy::Ignore) {
        let result = json!({
            "ignored": true,
            "outcome": outcome.code(),
            "child_status": child.instance_status,
            "timed_out": timed_out,
        });
        mark_link(
            tx,
            &link,
            LINK_IGNORED,
            result.clone(),
            runtime.now_ms_for_worker(),
        )
        .await?;
        return Ok(LinkProcessOutcome {
            changed: true,
            step_limit: false,
            command_id: None,
            link_status: LINK_IGNORED,
            link_result: result,
            outcome_code: outcome.code(),
            event_replayed: false,
        });
    }

    let event = match outcome {
        ChildOutcome::Completed => subprocess
            .complete_event
            .clone()
            .unwrap_or_else(|| format!("subprocess_completed_{}", subprocess.id)),
        ChildOutcome::Failed => subprocess
            .extensions
            .get("failure_event")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("subprocess_failed_{}", subprocess.id)),
        ChildOutcome::Cancelled => subprocess
            .extensions
            .get("cancel_event")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("subprocess_cancelled_{}", subprocess.id)),
        ChildOutcome::Timeout => subprocess
            .extensions
            .get("timeout_event")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("subprocess_timeout_{}", subprocess.id)),
    };
    let base_command_id = link
        .result_command_id
        .clone()
        .unwrap_or_else(|| format!("subprocess-result:{}", link.id));
    let command_id =
        crate::store::step_limit_recovery_command_id(tx, &link.app_code, &base_command_id).await?;
    let variable_changes = map_output(&child, subprocess.output_mapping.as_ref())?;
    let event_payload = json!({
        "link_id": link.id.to_string(),
        "child_instance_id": child.id.to_string(),
        "child_status": child.instance_status,
        "outcome": outcome.code(),
        "timed_out": timed_out,
        "result": child.result_json,
        "compensation_requested": !compensation_job_ids.is_empty(),
    });
    let result = runtime.send_event_with_source_and_changes(tx, &link.app_code, parent.id, SendEventCommand {
        command_id: command_id.clone(),
        event,
        event_payload: event_payload.clone(),
        command_payload: json!({"source": "subprocess_result", "link_id": link.id.to_string()}),
        expected_revision: None,
    }, &ActorContext::user(0), "subprocess_result", &variable_changes).await;
    let result = match result {
        Ok(result) => result,
        Err(error) if error.is_step_limit() => {
            // 命令链路已提交前写入 stuck 和失败命令；这里关闭自动结果回灌，
            // 防止同一 command_id 每轮重放同一个 StepLimit。父实例等待 Unstick。
            let result = json!({
                "step_limit": true,
                "error_code": error.code(),
                "child_instance_id": child.id.to_string(),
                "outcome": outcome.code(),
                "result_command_id": command_id,
            });
            mark_link(
                tx,
                &link,
                LINK_FAILED,
                result.clone(),
                runtime.now_ms_for_worker(),
            )
            .await?;
            return Ok(LinkProcessOutcome {
                changed: true,
                step_limit: true,
                command_id: Some(command_id),
                link_status: LINK_FAILED,
                link_result: result,
                outcome_code: outcome.code(),
                event_replayed: false,
            });
        }
        Err(error @ WorkflowError::UnhandledEvent(_))
            if matches!(outcome, ChildOutcome::Failed)
                && !matches!(subprocess.failure_policy, ChildFailurePolicy::Ignore) =>
        {
            crate::failure::reject_unhandled_failure_command(
                tx,
                &link.app_code,
                &command_id,
                parent.id,
                &error,
                runtime.now_ms_for_worker(),
            )
            .await?;
            let detail = crate::failure::failure_result(
                "subprocess",
                outcome.code(),
                &error.to_string(),
                event_payload,
            );
            let reason = format!(
                "子流程 {} 失败且失败事件不可接收：{error}",
                link.call_node_id
            );
            converge_failed_parent(
                tx,
                runtime,
                parent.id,
                &link,
                &subprocess.failure_policy,
                reason,
                detail.clone(),
            )
            .await?;
            return Ok(LinkProcessOutcome {
                changed: true,
                step_limit: false,
                command_id: Some(command_id),
                link_status: LINK_FAILED,
                link_result: detail,
                outcome_code: outcome.code(),
                event_replayed: false,
            });
        }
        Err(error) => return Err(error),
    };
    // unhandled_event=ignore 时命令会成功返回 ignored=true，而不是抛
    // UnhandledEvent。动作失败路径同样需要识别该结果，否则子流程 link 会被
    // 当作“事件已处理”关闭，fail_parent/compensate 却没有收敛父实例。
    if result.result["ignored"].as_bool() == Some(true)
        && matches!(outcome, ChildOutcome::Failed)
        && !matches!(subprocess.failure_policy, ChildFailurePolicy::Ignore)
    {
        let detail = crate::failure::failure_result(
            "subprocess",
            outcome.code(),
            "失败事件被父流程定义忽略",
            event_payload,
        );
        let reason = format!(
            "子流程 {} 失败且失败事件被父流程定义忽略，按 failure_policy 兜底",
            link.call_node_id
        );
        converge_failed_parent(
            tx,
            runtime,
            parent.id,
            &link,
            &subprocess.failure_policy,
            reason,
            detail.clone(),
        )
        .await?;
        return Ok(LinkProcessOutcome {
            changed: true,
            step_limit: false,
            command_id: Some(command_id),
            link_status: LINK_FAILED,
            link_result: detail,
            outcome_code: outcome.code(),
            event_replayed: result.replayed,
        });
    }
    if result.replayed {
        tracing::info!(link_id = link.id, "子流程结果命令重放，继续完成 link 收敛");
    }

    let mut link_result = child.result_json.clone().unwrap_or(Value::Null);
    if !compensation_job_ids.is_empty() {
        let ids = json!(
            compensation_job_ids
                .iter()
                .map(|id| id.to_string())
                .collect::<Vec<_>>()
        );
        if let Some(object) = link_result.as_object_mut() {
            object.insert("compensation_job_ids".into(), ids);
        } else {
            link_result = json!({"child_result": link_result, "compensation_job_ids": ids});
        }
    }
    if timed_out {
        if let Some(object) = link_result.as_object_mut() {
            object.insert("timed_out".into(), Value::Bool(true));
        } else {
            link_result = json!({"child_result": link_result, "timed_out": true});
        }
    }
    mark_link(
        tx,
        &link,
        outcome.link_status(),
        link_result.clone(),
        runtime.now_ms_for_worker(),
    )
    .await?;
    Ok(LinkProcessOutcome {
        changed: true,
        step_limit: false,
        command_id: Some(command_id),
        link_status: outcome.link_status(),
        link_result,
        outcome_code: outcome.code(),
        event_replayed: result.replayed,
    })
}

/// 失败事件未被定义接收（拒绝或显式 ignore）时执行父级失败策略。
/// 命令链路在 `unhandled_event=ignore` 下可能已经推进过实例 revision，因此
/// 这里必须重新加锁读取父实例，不能继续使用事件发送前的快照。
async fn converge_failed_parent<C: Clock, I: IdGenerator>(
    tx: &sea_orm::DatabaseTransaction,
    runtime: &WorkflowRuntime<C, I>,
    parent_id: i64,
    link: &smw_instance_link::Model,
    failure_policy: &ChildFailurePolicy,
    reason: String,
    mut detail: Value,
) -> Result<(), WorkflowError> {
    let parent = crate::store::lock_instance(tx, parent_id).await?;
    let compensation_job_ids = if matches!(failure_policy, ChildFailurePolicy::Compensate) {
        crate::compensation::create_for_instance(
            tx,
            link.child_instance_id,
            || runtime.next_id_for_admin(),
            runtime.now_ms_for_worker(),
        )
        .await?
    } else {
        Vec::new()
    };
    if let Some(object) = detail.as_object_mut() {
        object.insert(
            "compensation_job_ids".into(),
            json!(
                compensation_job_ids
                    .iter()
                    .map(|id| id.to_string())
                    .collect::<Vec<_>>()
            ),
        );
        object.insert(
            "compensation_requested".into(),
            json!(!compensation_job_ids.is_empty()),
        );
    }
    // 先关闭当前 link，避免随后的失败取消传播再次按 cancel_policy 改写它。
    mark_link(
        tx,
        link,
        LINK_FAILED,
        detail.clone(),
        runtime.now_ms_for_worker(),
    )
    .await?;
    if matches!(failure_policy, ChildFailurePolicy::Compensate) {
        crate::failure::suspend_instance(
            tx,
            &parent,
            runtime.now_ms_for_worker(),
            &reason,
            json!({
                "failure": detail,
                "compensation_job_ids": compensation_job_ids.iter().map(|id| id.to_string()).collect::<Vec<_>>()
            }),
            None,
            None,
            || runtime.next_id_for_admin(),
        )
        .await?;
    } else {
        crate::failure::fail_instance(
            tx,
            &parent,
            runtime.now_ms_for_worker(),
            &reason,
            detail,
            None,
            None,
            || runtime.next_id_for_admin(),
        )
        .await?;
    }
    Ok(())
}

#[derive(Debug, Clone, Copy)]
enum ChildOutcome {
    Completed,
    Failed,
    Cancelled,
    Timeout,
}

impl ChildOutcome {
    fn succeeded(self) -> bool {
        matches!(self, Self::Completed)
    }

    fn code(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Timeout => "timeout",
        }
    }

    fn link_status(self) -> i16 {
        match self {
            Self::Completed => LINK_COMPLETED,
            Self::Failed => LINK_FAILED,
            Self::Cancelled => LINK_CANCELLED,
            Self::Timeout => LINK_TIMEOUT,
        }
    }
}

async fn mark_link<C: ConnectionTrait>(
    db: &C,
    link: &smw_instance_link::Model,
    status: i16,
    result: Value,
    now: i64,
) -> Result<(), WorkflowError> {
    let changed = smw_instance_link::Entity::update_many()
        .col_expr(smw_instance_link::Column::LinkStatus, Expr::value(status))
        .col_expr(
            smw_instance_link::Column::ResultJson,
            Expr::value(Some(result)),
        )
        .col_expr(smw_instance_link::Column::ResultMs, Expr::value(now))
        .col_expr(smw_instance_link::Column::UpdateMs, Expr::value(now))
        .filter(smw_instance_link::Column::Id.eq(link.id))
        // link 已在本事务中锁定；条件更新防止调用方持旧快照覆盖并发收敛，
        // 同时允许人工重投从 3 进入新的终态。
        .filter(smw_instance_link::Column::LinkStatus.eq(link.link_status))
        .exec(db)
        .await?;
    if changed.rows_affected != 1 {
        return Err(WorkflowError::RevisionConflict);
    }
    Ok(())
}

/// 父实例取消/终止时按定义策略处理子流程。使用队列迭代，避免递归 async fn。
pub async fn propagate_parent_cancellation<C: ConnectionTrait>(
    db: &C,
    parent: &smw_instance::Model,
    now_ms: i64,
    next_id: impl FnMut() -> Result<i64, WorkflowError>,
) -> Result<u64, WorkflowError> {
    propagate_parent_cancellation_with_policy(
        db,
        parent,
        now_ms,
        next_id,
        &SubprocessPolicy::default(),
    )
    .await
}

pub async fn propagate_parent_cancellation_with_policy<C: ConnectionTrait>(
    db: &C,
    parent: &smw_instance::Model,
    now_ms: i64,
    mut next_id: impl FnMut() -> Result<i64, WorkflowError>,
    policy: &SubprocessPolicy,
) -> Result<u64, WorkflowError> {
    let mut queue = std::collections::VecDeque::from([(parent.id, 0_usize)]);
    let mut visited = HashSet::from([parent.id]);
    let mut processed = 0_u64;
    while let Some((parent_id, depth)) = queue.pop_front() {
        let parent_instance = if parent_id == parent.id {
            parent.clone()
        } else {
            crate::store::lock_instance(db, parent_id).await?
        };
        let (_version, definition) =
            crate::store::load_version_by_id(db, parent_instance.definition_version_id).await?;
        let links = smw_instance_link::Entity::find()
            .filter(smw_instance_link::Column::ParentInstanceId.eq(parent_id))
            .filter(smw_instance_link::Column::LinkStatus.eq(LINK_RUNNING))
            .all(db)
            .await?;
        for link in links {
            let subprocess = definition
                .subprocesses
                .iter()
                .find(|item| item.id == link.call_node_id)
                .ok_or_else(|| {
                    WorkflowError::InvalidDefinition(format!(
                        "子流程 link {} 的节点 {} 在绑定版本中不存在",
                        link.id, link.call_node_id
                    ))
                })?;
            let mut enqueue_child = false;
            if matches!(subprocess.cancel_policy, ParentCancelPolicy::KeepChild) {
                // 明确选择独立运行：只解除父级等待，不触碰子实例及其后代。
                update_link_status(db, &link, LINK_DETACHED, None, now_ms).await?;
            } else if matches!(
                subprocess.cancel_policy,
                ParentCancelPolicy::CompensateChild
            ) {
                let job_ids = crate::compensation::create_for_instance(
                    db,
                    link.child_instance_id,
                    &mut next_id,
                    now_ms,
                )
                .await?;
                // 补偿是独立恢复动作，不能随后把实例直接取消；子实例保留，
                // link 记录补偿作业。仍遍历它的下游调用，避免孙流程失去传播。
                update_link_status(db, &link, LINK_DETACHED, Some(json!({
                    "compensation_job_ids": job_ids.iter().map(|id| id.to_string()).collect::<Vec<_>>(),
                    "compensation_requested_ms": now_ms,
                })), now_ms).await?;
                enqueue_child = true;
            } else {
                let child = crate::store::lock_instance(db, link.child_instance_id).await?;
                let was_active = matches!(child.instance_status, 1 | 2 | 7);
                cancel_active_instance(db, &child, now_ms, "父流程取消/终止传播").await?;
                if was_active {
                    update_link_status(db, &link, LINK_CANCELLED, None, now_ms).await?;
                } else {
                    let status = match child.instance_status {
                        3 => LINK_COMPLETED,
                        5 | 6 => LINK_CANCELLED,
                        _ => LINK_FAILED,
                    };
                    update_link_status(
                        db,
                        &link,
                        status,
                        Some(json!({
                            "child_status": child.instance_status,
                            "child_result": child.result_json,
                            "recorded_during_parent_cancellation": true,
                        })),
                        now_ms,
                    )
                    .await?;
                }
                enqueue_child = true;
            }
            if enqueue_child {
                let next_depth = depth.saturating_add(1);
                if next_depth > policy.max_propagation_depth {
                    return Err(WorkflowError::InvalidInstanceState(format!(
                        "子流程取消传播超过深度上限 {}",
                        policy.max_propagation_depth
                    )));
                }
                if visited.insert(link.child_instance_id) {
                    if visited.len() > policy.max_propagation_instances {
                        return Err(WorkflowError::InvalidInstanceState(format!(
                            "子流程取消传播超过实例上限 {}",
                            policy.max_propagation_instances
                        )));
                    }
                    queue.push_back((link.child_instance_id, next_depth));
                }
            }
            processed = processed.saturating_add(1);
        }
    }
    Ok(processed)
}

async fn cancel_active_instance<C: ConnectionTrait>(
    db: &C,
    child: &smw_instance::Model,
    now_ms: i64,
    reason: &str,
) -> Result<bool, WorkflowError> {
    if !matches!(child.instance_status, 1 | 2 | 7) {
        return Ok(false);
    }
    let changed = smw_instance::Entity::update_many()
        .col_expr(smw_instance::Column::InstanceStatus, Expr::value(5))
        .col_expr(
            smw_instance::Column::ActiveBusinessKey,
            Expr::value(Option::<String>::None),
        )
        .col_expr(smw_instance::Column::EndedMs, Expr::value(now_ms))
        .col_expr(
            smw_instance::Column::EndReason,
            Expr::value(Some(reason.to_string())),
        )
        .col_expr(
            smw_instance::Column::Revision,
            Expr::value(child.revision.saturating_add(1)),
        )
        .col_expr(smw_instance::Column::UpdateMs, Expr::value(now_ms))
        .filter(smw_instance::Column::Id.eq(child.id))
        .filter(smw_instance::Column::Revision.eq(child.revision))
        .filter(smw_instance::Column::InstanceStatus.is_in([1, 2, 7]))
        .exec(db)
        .await?;
    if changed.rows_affected != 1 {
        return Err(WorkflowError::RevisionConflict);
    }
    let snapshot: smw_core::engine::MachineSnapshot =
        serde_json::from_value(child.current_state_json.clone())?;
    for state_id in snapshot.active {
        crate::timers::cancel_state_timers(db, child.id, &state_id, now_ms).await?;
    }
    smw_api::mo::smw_task::Entity::update_many()
        .col_expr(smw_api::mo::smw_task::Column::TaskStatus, Expr::value(5))
        .col_expr(smw_api::mo::smw_task::Column::UpdateMs, Expr::value(now_ms))
        .filter(smw_api::mo::smw_task::Column::InstanceId.eq(child.id))
        .filter(smw_api::mo::smw_task::Column::TaskStatus.is_in([1, 2]))
        .exec(db)
        .await?;
    Ok(true)
}

async fn update_link_status<C: ConnectionTrait>(
    db: &C,
    link: &smw_instance_link::Model,
    status: i16,
    result: Option<Value>,
    now_ms: i64,
) -> Result<(), WorkflowError> {
    let mut update = smw_instance_link::Entity::update_many()
        .col_expr(smw_instance_link::Column::LinkStatus, Expr::value(status))
        .col_expr(smw_instance_link::Column::ResultMs, Expr::value(now_ms))
        .col_expr(smw_instance_link::Column::UpdateMs, Expr::value(now_ms))
        .filter(smw_instance_link::Column::Id.eq(link.id))
        .filter(smw_instance_link::Column::LinkStatus.eq(LINK_RUNNING));
    if let Some(result) = result {
        update = update.col_expr(
            smw_instance_link::Column::ResultJson,
            Expr::value(Some(result)),
        );
    }
    update.exec(db).await?;
    Ok(())
}

pub async fn links_for_parent<C: ConnectionTrait>(
    db: &C,
    parent_id: i64,
) -> Result<Vec<Value>, WorkflowError> {
    let links = smw_instance_link::Entity::find()
        .filter(smw_instance_link::Column::ParentInstanceId.eq(parent_id))
        .order_by_asc(smw_instance_link::Column::CreateMs)
        .all(db)
        .await?;
    Ok(links
        .into_iter()
        .map(|link| {
            json!({
                "id": link.id.to_string(),
                "result_command_id": link.result_command_id,
                "child_instance_id": link.child_instance_id.to_string(),
                "call_node_id": link.call_node_id,
                "call_state_id": link.call_state_id,
                "round": link.link_round,
                "status": link.link_status,
                "depth": link.depth,
                "result": link.result_json,
                "result_ms": link.result_ms,
            })
        })
        .collect())
}
