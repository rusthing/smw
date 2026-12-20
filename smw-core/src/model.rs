//! 流程定义的可持久化 JSON 模型。
//!
//! 图采用扁平 `states + parent_id`：前端便于拖拽和连线，数据库便于建立
//! 引用索引；执行时再由 [`crate::validate::ValidatedDefinition`] 构建树。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

use crate::PROCESS_DEFINITION_SCHEMA_VERSION;

/// 未识别字段原样保留，避免前端高级模式与后续 schema 升级丢配置。
pub type Extensions = BTreeMap<String, Value>;

fn default_schema_version() -> u32 {
    PROCESS_DEFINITION_SCHEMA_VERSION
}

fn default_true() -> bool {
    true
}

fn default_priority() -> i32 {
    100
}

fn default_max_steps() -> u32 {
    1_000
}

fn default_max_depth() -> u32 {
    16
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ProcessDefinition {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub app_code: String,
    pub process_key: String,
    pub name: String,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    pub states: Vec<StateNode>,
    #[serde(default)]
    pub transitions: Vec<Transition>,
    #[serde(default)]
    pub tasks: Vec<TaskDefinition>,
    #[serde(default)]
    pub timers: Vec<TimerDefinition>,
    #[serde(default)]
    pub actions: Vec<ActionDefinition>,
    #[serde(default)]
    pub compensations: Vec<CompensationDefinition>,
    #[serde(default)]
    pub subprocesses: Vec<SubprocessDefinition>,
    #[serde(default)]
    pub business_key: BusinessKeyPolicy,
    #[serde(default)]
    pub variables: VariablePolicy,
    #[serde(default)]
    pub input_schema: Option<Value>,
    #[serde(default)]
    pub output_mapping: Option<Value>,
    #[serde(default = "default_max_steps")]
    pub max_steps_per_command: u32,
    #[serde(default = "default_max_depth")]
    pub max_subprocess_depth: u32,
    /// 没有任何可接受转移的事件是拒绝还是忽略。
    #[serde(default)]
    pub unhandled_event: UnhandledEventPolicy,
    /// 「申请人」任务 ID：由发起人在提交那一刻直接完成的那一步。
    ///
    /// 声明后，该任务所在状态就是流程入口的人环节：start 会当场把它办掉，
    /// 并留下一条已办理的任务记录，单据轨迹里因此有「申请人提交」这一笔。
    /// 后续审批人退回时，才有「退回发起人」这个落点；不声明则流程没有
    /// 发起环节，退回只能落在审批环节。
    #[serde(default)]
    pub initiator_task: Option<String>,
    #[serde(flatten, default)]
    pub extensions: Extensions,
}

impl ProcessDefinition {
    pub fn state(&self, id: &str) -> Option<&StateNode> {
        self.states.iter().find(|state| state.id == id)
    }

    pub fn transition(&self, id: &str) -> Option<&Transition> {
        self.transitions
            .iter()
            .find(|transition| transition.id == id)
    }

    pub fn children_of(&self, parent_id: Option<&str>) -> Vec<&StateNode> {
        self.states
            .iter()
            .filter(|state| state.parent_id.as_deref() == parent_id)
            .collect()
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum UnhandledEventPolicy {
    #[default]
    Reject,
    Ignore,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum StateKind {
    Simple,
    Compound,
    Parallel,
    Region,
    Final,
    Choice,
    Initial,
    History,
    Subprocess,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HistoryKind {
    Shallow,
    Deep,
}

impl Default for HistoryKind {
    fn default() -> Self {
        Self::Shallow
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct StateNode {
    pub id: String,
    pub name: String,
    pub kind: StateKind,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub history_kind: Option<HistoryKind>,
    /// 历史节点没有快照时使用的默认目标状态。
    #[serde(default)]
    pub default_history_target: Option<String>,
    #[serde(default)]
    pub entry_actions: Vec<String>,
    #[serde(default)]
    pub exit_actions: Vec<String>,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub width: Option<f64>,
    #[serde(default)]
    pub height: Option<f64>,
    #[serde(flatten, default)]
    pub extensions: Extensions,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Transition {
    pub id: String,
    pub source: String,
    pub target: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub trigger: TransitionTrigger,
    #[serde(default)]
    pub guard: Option<crate::condition::Condition>,
    #[serde(default)]
    pub actions: Vec<String>,
    /// 转移成功后、目标进入前应用的变量变更。
    #[serde(default)]
    pub variable_changes: Vec<crate::variables::VariableChange>,
    #[serde(default = "default_priority")]
    pub priority: i32,
    /// 内部转移不退出/重入源状态；外部转移按最近公共祖先执行退出和进入。
    #[serde(default)]
    pub internal: bool,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(flatten, default)]
    pub extensions: Extensions,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TransitionTrigger {
    Event {
        event: String,
    },
    #[default]
    Automatic,
    Delayed {
        delay_ms: u64,
    },
    Default,
    Error {
        error: Option<String>,
    },
}

/// 延时转移由持久化计时器注入的内部事件名。
///
/// 名称由转移 ID 确定，因此重投、多副本扫描和命令重放都使用同一事件。
pub fn delayed_event_name(transition_id: &str) -> String {
    format!("__smw_delayed_{transition_id}")
}

impl TransitionTrigger {
    pub fn event_name(&self) -> Option<&str> {
        match self {
            Self::Event { event } => Some(event),
            Self::Error { error: Some(error) } => Some(error),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TaskMode {
    Single,
    Or,
    All,
    Sequential,
}

impl Default for TaskMode {
    fn default() -> Self {
        Self::Single
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum SubjectRef {
    User(String),
    Role(String),
    Org(String),
    Expression(String),
    Provider(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TaskDefinition {
    pub id: String,
    pub state_id: String,
    pub name: String,
    #[serde(default)]
    pub mode: TaskMode,
    #[serde(default)]
    pub subjects: Vec<SubjectRef>,
    /// 会签/或签之外的可选完成条件；上下文包含 votes、approved、rejected。
    #[serde(default)]
    pub completion: Option<crate::condition::Condition>,
    #[serde(default)]
    pub complete_event: Option<String>,
    #[serde(default)]
    pub reject_event: Option<String>,
    #[serde(default)]
    pub claim_required: bool,
    #[serde(default)]
    pub allow_reassign: bool,
    /// 办理时是否允许把单据退回此前的环节。OA 驳回是常规操作，默认允许。
    #[serde(default = "default_true")]
    pub allow_return: bool,
    /// 允许退回的目标状态；空表示「任何在本次实例里流转过的人工环节」。
    #[serde(default)]
    pub return_states: Vec<String>,
    #[serde(default)]
    pub allow_delegate: bool,
    #[serde(default)]
    pub allow_add_sign: bool,
    #[serde(default)]
    pub due_ms: Option<u64>,
    #[serde(default)]
    pub reminder_ms: Option<u64>,
    #[serde(default)]
    pub form_schema: Option<Value>,
    #[serde(flatten, default)]
    pub extensions: Extensions,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TimerKind {
    StateTimeout,
    TaskDue,
    DelayEvent,
    Absolute,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TimerDefinition {
    pub id: String,
    #[serde(default)]
    pub state_id: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub transition_id: Option<String>,
    pub kind: TimerKind,
    #[serde(default)]
    pub delay_ms: Option<u64>,
    #[serde(default)]
    pub absolute_ms: Option<i64>,
    /// 到期后注入的内部事件；未配置时使用转移自身的 delayed 触发器。
    #[serde(default)]
    pub event: Option<String>,
    #[serde(default)]
    pub max_attempts: Option<u32>,
    #[serde(flatten, default)]
    pub extensions: Extensions,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ActionKind {
    Rust,
    Http,
    Event,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FailurePolicy {
    Retry,
    FailState,
    Suspend,
    Compensate,
    Ignore,
}

impl Default for FailurePolicy {
    fn default() -> Self {
        Self::Retry
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RetryPolicy {
    #[serde(default = "default_max_attempts")]
    pub max_attempts: u32,
    #[serde(default = "default_initial_backoff_ms")]
    pub initial_backoff_ms: u64,
    #[serde(default = "default_max_backoff_ms")]
    pub max_backoff_ms: u64,
    #[serde(default = "default_backoff_multiplier")]
    pub multiplier: f64,
    #[serde(default = "default_true")]
    pub jitter: bool,
}

fn default_max_attempts() -> u32 {
    8
}
fn default_initial_backoff_ms() -> u64 {
    1_000
}
fn default_max_backoff_ms() -> u64 {
    300_000
}
fn default_backoff_multiplier() -> f64 {
    2.0
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            max_attempts: default_max_attempts(),
            initial_backoff_ms: default_initial_backoff_ms(),
            max_backoff_ms: default_max_backoff_ms(),
            multiplier: default_backoff_multiplier(),
            jitter: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ActionDefinition {
    pub id: String,
    pub name: String,
    pub kind: ActionKind,
    #[serde(default)]
    pub handler_code: Option<String>,
    #[serde(default)]
    pub handler_version: Option<String>,
    #[serde(default)]
    pub endpoint_id: Option<String>,
    #[serde(default)]
    pub method: Option<String>,
    /// endpoint 已配置 base URL 时，这里只保存路径；未接入 endpoint 时可由
    /// 部署配置允许的受控绝对 URL。禁止在定义中保存密钥。
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub event_subject: Option<String>,
    #[serde(default)]
    pub payload_template: Option<Value>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default)]
    pub wait_for_result: bool,
    #[serde(default)]
    pub success_condition: Option<crate::condition::Condition>,
    #[serde(default)]
    pub result_event: Option<String>,
    #[serde(default)]
    pub failure_event: Option<String>,
    #[serde(default)]
    pub failure_policy: FailurePolicy,
    #[serde(default)]
    pub retry: RetryPolicy,
    #[serde(flatten, default)]
    pub extensions: Extensions,
}

fn default_timeout_ms() -> u64 {
    10_000
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CompensationDefinition {
    pub id: String,
    /// 被补偿的正向动作；一个正向动作最多映射一个补偿定义。
    pub action_id: String,
    pub compensation_action_id: String,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(flatten, default)]
    pub extensions: Extensions,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SubprocessVersionPolicy {
    LatestPublished,
    Pinned,
}

impl Default for SubprocessVersionPolicy {
    fn default() -> Self {
        Self::LatestPublished
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ChildFailurePolicy {
    FailParent,
    Ignore,
    Compensate,
}

impl Default for ChildFailurePolicy {
    fn default() -> Self {
        Self::FailParent
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ParentCancelPolicy {
    CancelChild,
    CompensateChild,
    KeepChild,
}

impl Default for ParentCancelPolicy {
    fn default() -> Self {
        Self::CancelChild
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SubprocessDefinition {
    pub id: String,
    pub state_id: String,
    pub app_code: String,
    pub process_key: String,
    #[serde(default)]
    pub version_policy: SubprocessVersionPolicy,
    #[serde(default)]
    pub pinned_version: Option<u32>,
    #[serde(default)]
    pub input_mapping: Option<Value>,
    #[serde(default)]
    pub output_mapping: Option<Value>,
    #[serde(default)]
    pub complete_event: Option<String>,
    #[serde(default)]
    pub failure_policy: ChildFailurePolicy,
    #[serde(default)]
    pub cancel_policy: ParentCancelPolicy,
    #[serde(flatten, default)]
    pub extensions: Extensions,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BusinessKeyPolicy {
    /// 同一 app_code + process_key + business_key 是否允许并存多个未结束实例。
    #[serde(default = "default_true")]
    pub allow_multiple_active: bool,
    #[serde(default)]
    pub required: bool,
}

impl Default for BusinessKeyPolicy {
    fn default() -> Self {
        Self {
            allow_multiple_active: true,
            required: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VariablePolicy {
    #[serde(default = "default_max_variable_bytes")]
    pub max_bytes: usize,
    #[serde(default = "default_max_array_len")]
    pub max_array_len: usize,
    #[serde(default = "default_variable_max_depth")]
    pub max_depth: usize,
    /// 敏感路径：**只作用于观测面**——命令请求存档的输出、审计 before/after/detail、
    /// 列表与文本掩码。单据本体（`smw_task.form_data_json`）、任务详情与审批链
    /// 节点表单都按原值保存与呈现：审批人要依据它判断，退回重填要带原值，守卫读
    /// `forms` 可能要对它做数值比较，任何一处打码都会让流程失去依据。
    ///
    /// 谁能读到单据由可见性控制（详情只对办理人、当前主体、发起人、管理员开放），
    /// 不靠把字打码来「保护」。
    #[serde(default)]
    pub sensitive_paths: Vec<String>,
    /// 允许写入的顶层变量名；为空表示不限制顶层名称。
    #[serde(default)]
    pub writable_top_level: Vec<String>,
}

fn default_max_variable_bytes() -> usize {
    256 * 1024
}
fn default_max_array_len() -> usize {
    1_000
}
fn default_variable_max_depth() -> usize {
    16
}

impl Default for VariablePolicy {
    fn default() -> Self {
        Self {
            max_bytes: default_max_variable_bytes(),
            max_array_len: default_max_array_len(),
            max_depth: default_variable_max_depth(),
            sensitive_paths: vec![],
            writable_top_level: vec![],
        }
    }
}
