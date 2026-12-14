//! 运行时错误到 HTTP 控制器错误的映射。
//!
//! 框架当前没有专门的工作流错误变体；在不修改 robotech 的前提下，业务冲突
//! 使用带稳定 code 的 anyhow 消息前缀，后续可在网关/统一响应中识别。

use anyhow::anyhow;
use robotech::web::CtrlError;
use smw_runtime::error::WorkflowError;

pub fn http_error(error: WorkflowError) -> CtrlError {
    let code = error.code();
    if let WorkflowError::InvalidRequest(message) = &error {
        let mut validation = validator::ValidationError::new("SMW_INVALID_REQUEST");
        validation.message = Some(message.clone().into());
        return CtrlError::Validation(validation);
    }
    match error {
        WorkflowError::InvalidDefinition(_)
        | WorkflowError::CommandPayloadMismatch
        | WorkflowError::RevisionConflict
        | WorkflowError::UnhandledEvent(_)
        | WorkflowError::InvalidInstanceState(_)
        | WorkflowError::Forbidden
        | WorkflowError::AppDomainForbidden(_)
        | WorkflowError::TaskNotFound(_)
        | WorkflowError::TaskAlreadyResponded(_)
        | WorkflowError::TaskOperationInvalid(_)
        | WorkflowError::InstanceNotFound(_)
        | WorkflowError::DefinitionNotFound(_) => CtrlError::Runtime(anyhow!("{code}: {error}")),
        other => CtrlError::Runtime(anyhow!("{}: {other}", other.code())),
    }
}
