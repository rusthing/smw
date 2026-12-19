//! SMW 纯状态图内核。
//!
//! 本 crate 不依赖数据库、网络、全局 ID 或系统时钟。定义校验、守卫求值和
//! 状态转移规划均通过显式上下文输入，供独立服务与嵌入运行时共用。

/// 当前支持的流程定义 schema 版本。
pub const PROCESS_DEFINITION_SCHEMA_VERSION: u32 = 1;

pub mod compensation;
pub mod condition;
pub mod engine;
pub mod form;
pub mod input;
pub mod model;
pub mod tasks;
pub mod trial;
pub mod validate;
pub mod variables;

pub use condition::{
    Condition, EvalContext, GuardResult, GuardTrace, evaluate, evaluate_with_trace,
};
pub use model::ProcessDefinition;
pub use validate::{
    DefinitionDiff, DefinitionValidationError, IssueSeverity, ValidationIssue, ValidationReport,
    canonical_json, definition_digest, diff_definitions, validate, validate_subprocess_graph,
};

/// 内核错误类型；运行时错误由 `smw-runtime` 转换为服务错误。
#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error("流程定义错误: {0}")]
    InvalidDefinition(String),
    #[error("守卫求值错误: {0}")]
    Guard(#[from] condition::EvalError),
}
