//! SMW 可选持久化运行时。
//!
//! 仓储、命令去重、实例锁、计时器和动作作业位于本 crate。调用方传入的
//! 数据库连接或事务由调用方控制提交边界，运行时不擅自提交外部事务。
//!
//! 嵌入方应把业务写入和流程命令放在同一个 `DatabaseTransaction` 中：
//!
//! ```no_run
//! use sea_orm::{DatabaseConnection, TransactionTrait};
//! use smw_runtime::{
//!     ActorContext, CommandOutcome, StartCommand, WorkflowError, WorkflowRuntime,
//! };
//!
//! async fn start_with_business_transaction(
//!     db: &DatabaseConnection,
//!     runtime: &WorkflowRuntime<smw_runtime::FixedClock, smw_runtime::SequentialIdGenerator>,
//!     request: StartCommand,
//!     actor: &ActorContext,
//! ) -> Result<CommandOutcome, WorkflowError> {
//!     let tx = db.begin().await?;
//!     // 业务写入也使用 &tx；任一业务或流程失败都回滚整个事务。
//!     let outcome = match runtime.start(&tx, request, actor).await {
//!         Ok(outcome) => outcome,
//!         Err(error) => {
//!             tx.rollback().await?;
//!             return Err(error);
//!         }
//!     };
//!     tx.commit().await?;
//!     Ok(outcome)
//! }
//! ```
//!
//! 直接传 `DatabaseConnection` 时，运行时不会自动把整个命令包装成事务，
//! 也无法把调用方业务表写入纳入同一提交边界。独立服务应使用事务控制器，
//! 或显式调用 `start_in_transaction` 等自行管理事务的便捷方法。

pub mod action_template;
pub mod approval_chain;
pub mod action_worker;
pub mod actor;
pub mod admin;
pub mod audit_query;
pub mod clock;
pub mod command;
pub mod command_query;
pub mod compensation;
pub mod delegation;
pub mod engine_runner;
pub mod error;
pub mod failure;
pub mod grants;
pub mod http_security;
pub mod job_query;
pub mod nats_publisher;
pub mod query;
pub mod redaction;
pub mod retention;
pub mod retry;
pub mod return_flow;
pub mod runtime;
pub mod store;
pub mod subprocess;
pub mod task_ops;
pub mod task_query;
pub mod task_runtime;
pub mod timer_worker;
pub mod timers;
pub mod version_migration;
pub mod withdraw;

pub use actor::ActorContext;
pub use clock::{FixedClock, IdWorkerGenerator, SequentialIdGenerator, SystemClock};
pub use error::WorkflowError;
pub use runtime::{CommandOutcome, SendEventCommand, StartCommand, WorkflowRuntime};
pub use smw_core;
