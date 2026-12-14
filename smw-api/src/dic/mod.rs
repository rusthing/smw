//! 状态值的稳定字符串编码用于开放 API；数据库数值枚举在实体任务中补齐。

pub const INSTANCE_STATUS_RUNNING: &str = "running";
pub const INSTANCE_STATUS_SUSPENDED: &str = "suspended";
pub const INSTANCE_STATUS_COMPLETED: &str = "completed";
pub const INSTANCE_STATUS_CANCELLED: &str = "cancelled";
pub const INSTANCE_STATUS_FAILED: &str = "failed";

pub const TASK_STATUS_PENDING: &str = "pending";
pub const TASK_STATUS_CLAIMED: &str = "claimed";
pub const TASK_STATUS_COMPLETED: &str = "completed";
pub const TASK_STATUS_REJECTED: &str = "rejected";
pub const TASK_STATUS_CANCELLED: &str = "cancelled";
