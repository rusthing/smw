//! 运行时错误分类。HTTP 层据此映射可识别的业务码，不把所有失败都包装成 500。

use smw_core::engine::EngineError;
use smw_core::variables::VariableError;

#[derive(Debug, thiserror::Error)]
pub enum WorkflowError {
    #[error("请求参数不合法: {0}")]
    InvalidRequest(String),
    #[error("流程定义校验失败: {0}")]
    InvalidDefinition(String),
    #[error("流程定义不存在: {0}")]
    DefinitionNotFound(String),
    #[error("流程实例不存在: {0}")]
    InstanceNotFound(String),
    #[error("任务不存在或已结束: {0}")]
    TaskNotFound(String),
    #[error("任务已由其他办理人响应: {0}")]
    TaskAlreadyResponded(String),
    #[error("任务操作与当前状态或办理模式不匹配: {0}")]
    TaskOperationInvalid(String),
    #[error("表单校验失败: {0}")]
    FormInvalid(String),
    #[error("命令正在处理中，请使用相同 command_id 重试")]
    CommandInProgress,
    #[error("命令已处理，重放结果与当前请求不一致")]
    CommandPayloadMismatch,
    #[error("实例版本冲突，请刷新后重试")]
    RevisionConflict,
    #[error("无权执行该操作")]
    Forbidden,
    #[error("应用域不可用或未授权: {0}")]
    AppDomainForbidden(String),
    #[error("实例当前状态不允许该操作: {0}")]
    InvalidInstanceState(String),
    #[error("事件不可接受: {0}")]
    UnhandledEvent(String),
    #[error("自动转移超过上限，实例已暂停")]
    StepLimitExceeded,
    #[error("外部动作可重试失败: {0}")]
    ActionRetryable(String),
    #[error("外部动作永久失败: {0}")]
    ActionPermanent(String),
    #[error("数据库操作失败: {0}")]
    Database(String),
    #[error("序列化失败: {0}")]
    Serialization(String),
    #[error(transparent)]
    Other(#[from] anyhow::Error),
    /// 从命令台账恢复的未知历史错误码；已知错误码仍还原为上述具体变体。
    #[error("{message}")]
    PersistedCommand { code: String, message: String },
}

impl WorkflowError {
    pub fn code(&self) -> &str {
        match self {
            Self::InvalidRequest(_) => "SMW_INVALID_REQUEST",
            Self::InvalidDefinition(_) => "SMW_DEFINITION_INVALID",
            Self::DefinitionNotFound(_) => "SMW_DEFINITION_NOT_FOUND",
            Self::InstanceNotFound(_) => "SMW_INSTANCE_NOT_FOUND",
            Self::TaskNotFound(_) => "SMW_TASK_NOT_FOUND",
            Self::TaskAlreadyResponded(_) => "SMW_TASK_ALREADY_RESPONDED",
            Self::TaskOperationInvalid(_) => "SMW_TASK_OPERATION_INVALID",
            Self::FormInvalid(_) => "SMW_FORM_INVALID",
            Self::CommandInProgress => "SMW_COMMAND_IN_PROGRESS",
            Self::CommandPayloadMismatch => "SMW_COMMAND_PAYLOAD_MISMATCH",
            Self::RevisionConflict => "SMW_REVISION_CONFLICT",
            Self::Forbidden => "SMW_FORBIDDEN",
            Self::AppDomainForbidden(_) => "SMW_APP_DOMAIN_FORBIDDEN",
            Self::InvalidInstanceState(_) => "SMW_INVALID_INSTANCE_STATE",
            Self::UnhandledEvent(_) => "SMW_EVENT_UNHANDLED",
            Self::StepLimitExceeded => "SMW_STEP_LIMIT_EXCEEDED",
            Self::ActionRetryable(_) => "SMW_ACTION_RETRYABLE",
            Self::ActionPermanent(_) => "SMW_ACTION_PERMANENT",
            Self::Database(_) => "SMW_DATABASE_ERROR",
            Self::Serialization(_) => "SMW_SERIALIZATION_ERROR",
            Self::Other(_) => "SMW_INTERNAL_ERROR",
            Self::PersistedCommand { code, .. } => code,
        }
    }

    /// 按命令台账中的首次错误码恢复具体错误；未知代码也不能被改写。
    pub(crate) fn from_persisted(code: String, message: String) -> Self {
        fn detail(message: &str, prefix: &str) -> String {
            message.strip_prefix(prefix).unwrap_or(message).to_owned()
        }

        match code.as_str() {
            "SMW_INVALID_REQUEST" => Self::InvalidRequest(detail(&message, "请求参数不合法: ")),
            "SMW_DEFINITION_INVALID" => {
                Self::InvalidDefinition(detail(&message, "流程定义校验失败: "))
            }
            "SMW_DEFINITION_NOT_FOUND" => {
                Self::DefinitionNotFound(detail(&message, "流程定义不存在: "))
            }
            "SMW_INSTANCE_NOT_FOUND" => {
                Self::InstanceNotFound(detail(&message, "流程实例不存在: "))
            }
            "SMW_TASK_NOT_FOUND" => Self::TaskNotFound(detail(&message, "任务不存在或已结束: ")),
            "SMW_TASK_ALREADY_RESPONDED" => {
                Self::TaskAlreadyResponded(detail(&message, "任务已由其他办理人响应: "))
            }
            "SMW_TASK_OPERATION_INVALID" => {
                Self::TaskOperationInvalid(detail(&message, "任务操作与当前状态或办理模式不匹配: "))
            }
            "SMW_FORM_INVALID" => Self::FormInvalid(detail(&message, "表单校验失败: ")),
            "SMW_COMMAND_IN_PROGRESS" => Self::CommandInProgress,
            "SMW_COMMAND_PAYLOAD_MISMATCH" => Self::CommandPayloadMismatch,
            "SMW_REVISION_CONFLICT" => Self::RevisionConflict,
            "SMW_FORBIDDEN" => Self::Forbidden,
            "SMW_APP_DOMAIN_FORBIDDEN" => {
                Self::AppDomainForbidden(detail(&message, "应用域不可用或未授权: "))
            }
            "SMW_INVALID_INSTANCE_STATE" => {
                Self::InvalidInstanceState(detail(&message, "实例当前状态不允许该操作: "))
            }
            "SMW_EVENT_UNHANDLED" => Self::UnhandledEvent(detail(&message, "事件不可接受: ")),
            "SMW_STEP_LIMIT_EXCEEDED" => Self::StepLimitExceeded,
            "SMW_ACTION_RETRYABLE" => {
                Self::ActionRetryable(detail(&message, "外部动作可重试失败: "))
            }
            "SMW_ACTION_PERMANENT" => Self::ActionPermanent(detail(&message, "外部动作永久失败: ")),
            "SMW_DATABASE_ERROR" => Self::Database(detail(&message, "数据库操作失败: ")),
            "SMW_SERIALIZATION_ERROR" => Self::Serialization(detail(&message, "序列化失败: ")),
            "SMW_INTERNAL_ERROR" => Self::Other(anyhow::anyhow!(message)),
            _ => Self::PersistedCommand { code, message },
        }
    }

    /// 自动环超限已在当前事务中写入 stuck 状态和失败命令。独立服务入口
    /// 应提交这些诊断记录；嵌入调用方仍可自行决定是否回滚整个业务事务。
    pub fn is_step_limit(&self) -> bool {
        matches!(self, Self::StepLimitExceeded)
    }

    pub fn is_retryable(&self) -> bool {
        matches!(
            self,
            Self::CommandInProgress
                | Self::RevisionConflict
                | Self::ActionRetryable(_)
                | Self::Database(_)
        )
    }
}

impl From<EngineError> for WorkflowError {
    fn from(error: EngineError) -> Self {
        match error {
            EngineError::UnhandledEvent { event } => Self::UnhandledEvent(event),
            EngineError::StepLimitExceeded(_) => Self::StepLimitExceeded,
            EngineError::InvalidDefinition(message) | EngineError::Guard { message, .. } => {
                Self::InvalidDefinition(message)
            }
            EngineError::NotStarted => Self::InvalidInstanceState("not_started".into()),
            EngineError::UnknownState(id) => Self::InvalidDefinition(format!("未知状态 {id}")),
            EngineError::ReturnNeedsSingleToken { count } => Self::TaskOperationInvalid(format!(
                "实例有 {count} 个活动分支，退回指定环节只支持单线流程"
            )),
            EngineError::InvalidReturnTarget(id) => {
                Self::TaskOperationInvalid(format!("环节 {id} 不能作为退回目标"))
            }
            EngineError::Variables(error) => Self::InvalidDefinition(error.to_string()),
        }
    }
}

impl From<VariableError> for WorkflowError {
    fn from(error: VariableError) -> Self {
        Self::InvalidDefinition(error.to_string())
    }
}

impl From<serde_json::Error> for WorkflowError {
    fn from(error: serde_json::Error) -> Self {
        Self::Serialization(error.to_string())
    }
}

impl From<sea_orm::DbErr> for WorkflowError {
    fn from(error: sea_orm::DbErr) -> Self {
        Self::Database(error.to_string())
    }
}
