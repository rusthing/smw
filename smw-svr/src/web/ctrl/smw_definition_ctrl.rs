use axum::Json;
use axum::http::HeaderMap;
use robotech::api::Ro;
use robotech::web::CtrlError;
use smw_api::dto::{TrialDefinitionDto, ValidateDefinitionDto};
use smw_api::vo::{DefinitionValidationVo, ValidationIssueVo};
use smw_core::engine::MachineSnapshot;
use smw_core::model::ProcessDefinition;
use smw_core::trial::{TrialInput, trial_event};
use smw_core::{definition_digest, diff_definitions, validate};
use validator::ValidationError;

fn invalid_definition(message: impl Into<String>) -> CtrlError {
    let mut error = ValidationError::new("invalid_definition_json");
    error.message = Some(message.into().into());
    CtrlError::Validation(error)
}

#[utoipa::path(
    post,
    path = "/smw/definition/validate",
    request_body = ValidateDefinitionDto,
    responses((status = OK, body = Ro<DefinitionValidationVo>))
)]
pub async fn validate_definition(
    Json(dto): Json<ValidateDefinitionDto>,
) -> Result<Json<Ro<DefinitionValidationVo>>, CtrlError> {
    let definition: ProcessDefinition = serde_json::from_value(dto.definition)
        .map_err(|error| invalid_definition(error.to_string()))?;
    let report = validate(&definition);
    let digest = definition_digest(&definition).ok();
    Ok(Json(Ro::success("校验完成".into()).extra(Some(
        DefinitionValidationVo {
            valid: report.valid,
            errors: report.errors.into_iter().map(to_issue).collect(),
            warnings: report.warnings.into_iter().map(to_issue).collect(),
            digest,
        },
    ))))
}

#[utoipa::path(
    post,
    path = "/smw/definition/trial",
    request_body = TrialDefinitionDto,
    responses((status = OK, body = Ro<serde_json::Value>))
)]
pub async fn trial_definition(
    headers: HeaderMap,
    Json(dto): Json<TrialDefinitionDto>,
) -> Result<Json<Ro<serde_json::Value>>, CtrlError> {
    // 只接受网关注入的可信主体；DTO 没有 actor/role 字段，请求体无法提权。
    let actor = crate::web::auth::current_actor(&headers)
        .await
        .map_err(crate::error::http_error)?;
    let definition: ProcessDefinition = serde_json::from_value(dto.definition)
        .map_err(|error| invalid_definition(error.to_string()))?;
    let report = validate(&definition);
    if !report.valid {
        let messages = report
            .errors
            .iter()
            .map(|issue| format!("{}: {}", issue.path, issue.message))
            .collect::<Vec<_>>()
            .join("; ");
        return Err(invalid_definition(format!("定义未通过校验: {messages}")));
    }
    let mut snapshot = match dto.snapshot {
        Some(value) => Some(
            serde_json::from_value::<MachineSnapshot>(value)
                .map_err(|error| invalid_definition(format!("snapshot 无效: {error}")))?,
        ),
        None => None,
    };
    if let Some(active_states) = dto.active_states {
        if snapshot.is_none() {
            snapshot = Some(MachineSnapshot::default());
        }
        if let Some(snapshot) = snapshot.as_mut() {
            snapshot.active = active_states.into_iter().collect();
        }
    }
    let input = TrialInput {
        event: dto.event,
        event_payload: dto.event_payload,
        command_payload: dto.command_payload,
        variables: dto.variables,
        snapshot,
        actor_subjects: actor.subjects.into_iter().collect(),
        // 守卫中的 now 只用于确定性试跑；HTTP 不读取请求体自报时间。
        now_ms: 0,
    };
    let result = trial_event(&definition, &input)
        .map_err(|error| invalid_definition(format!("试跑失败: {error}")))?;
    let mut value =
        serde_json::to_value(result).map_err(|error| CtrlError::Runtime(anyhow::anyhow!(error)))?;
    // 试跑变量预览同样执行默认敏感键与定义路径脱敏。
    if let Some(preview) = value.get_mut("variable_preview") {
        crate::runtime::redaction::redact_json(preview, &definition.variables.sensitive_paths);
    }
    if let Some(steps) = value.get_mut("steps") {
        crate::runtime::redaction::redact_json(steps, &definition.variables.sensitive_paths);
    }
    if let Some(object) = value.as_object_mut() {
        object.insert(
            "side_effects".into(),
            serde_json::json!({
                "persisted": false,
                "instance_created": false,
                "command_created": false,
                "task_created": false,
                "job_created": false,
                "actions_executed": false,
                "published_required": false,
            }),
        );
    }
    Ok(Json(
        Ro::success("试跑完成；未产生真实实例、命令、任务、作业或动作".into()).extra(Some(value)),
    ))
}

#[utoipa::path(
    post,
    path = "/smw/definition/diff",
    request_body = serde_json::Value,
    responses((status = OK, body = Ro<serde_json::Value>))
)]
pub async fn diff_definition(
    Json(payload): Json<serde_json::Value>,
) -> Result<Json<Ro<serde_json::Value>>, CtrlError> {
    let old: ProcessDefinition = serde_json::from_value(
        payload
            .get("old")
            .cloned()
            .unwrap_or(serde_json::Value::Null),
    )
    .map_err(|error| invalid_definition(format!("old 定义无效: {error}")))?;
    let new: ProcessDefinition = serde_json::from_value(
        payload
            .get("new")
            .cloned()
            .unwrap_or(serde_json::Value::Null),
    )
    .map_err(|error| invalid_definition(format!("new 定义无效: {error}")))?;
    let diff = diff_definitions(&old, &new);
    let value =
        serde_json::to_value(diff).map_err(|error| invalid_definition(error.to_string()))?;
    Ok(Json(Ro::success("比较完成".into()).extra(Some(value))))
}

fn to_issue(issue: smw_core::ValidationIssue) -> ValidationIssueVo {
    ValidationIssueVo {
        code: issue.code,
        path: issue.path,
        message: issue.message,
        node_id: issue.node_id,
        severity: format!("{:?}", issue.severity).to_lowercase(),
    }
}
