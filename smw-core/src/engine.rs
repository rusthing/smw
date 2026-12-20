//! 确定性状态图解释器。
//!
//! 一次命令从 [`MachineSnapshot`] 出发，输出完整的新快照和待持久化效果。
//! 不直接执行动作、不访问时钟/数据库；延时由运行时根据定义另行登记。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, VecDeque};

use crate::condition::{EvalContext, GuardTrace, evaluate_with_trace};
use crate::model::*;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct MachineSnapshot {
    /// 所有活动节点（含活动复合状态、并行状态、区域和叶子）。
    #[serde(default)]
    pub active: BTreeSet<String>,
    /// history 节点 -> 离开父状态时的活动后代配置。
    #[serde(default)]
    pub history: BTreeMap<String, BTreeSet<String>>,
    /// 已产生完成事件的并行状态，防止自动完成转移重复执行。
    #[serde(default)]
    pub completed_regions: BTreeSet<String>,
}

impl MachineSnapshot {
    pub fn is_active(&self, state_id: &str) -> bool {
        self.active.contains(state_id)
    }

    pub fn active_leaves<'a>(
        &'a self,
        definition: &'a ProcessDefinition,
    ) -> impl Iterator<Item = &'a str> + 'a {
        self.active.iter().filter_map(move |id| {
            definition.state(id).and_then(|state| {
                let has_active_child = state
                    .children_of(definition)
                    .iter()
                    .any(|child| self.active.contains(&child.id));
                (!has_active_child
                    && !matches!(state.kind, StateKind::Initial | StateKind::History))
                .then_some(id.as_str())
            })
        })
    }
}

trait ChildrenExt {
    fn children_of<'a>(&self, definition: &'a ProcessDefinition) -> Vec<&'a StateNode>;
}

impl ChildrenExt for StateNode {
    fn children_of<'a>(&self, definition: &'a ProcessDefinition) -> Vec<&'a StateNode> {
        definition.children_of(Some(&self.id))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TransitionRecord {
    pub transition_id: String,
    pub source: String,
    pub target: String,
    pub event: Option<String>,
    pub priority: i32,
    pub guard_traces: Vec<GuardTrace>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum EngineEffect {
    Action {
        action_id: String,
        phase: ActionPhase,
    },
    CreateTask {
        task_id: String,
    },
    CancelTasks {
        state_id: String,
    },
    RegisterTimer {
        timer_id: String,
        state_id: Option<String>,
    },
    CancelTimers {
        state_id: Option<String>,
    },
    StartSubprocess {
        subprocess_id: String,
        state_id: String,
    },
    Complete {
        state_id: String,
    },
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ActionPhase {
    Entry,
    Exit,
    Transition,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Step {
    pub record: TransitionRecord,
    pub entered: Vec<String>,
    pub exited: Vec<String>,
    /// 本步骤实际变化的变量路径及前后值；不包含未变化的大变量。
    #[serde(default)]
    pub variable_diff: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Execution {
    pub snapshot: MachineSnapshot,
    pub variables: Value,
    pub steps: Vec<Step>,
    pub effects: Vec<EngineEffect>,
    pub internal_events: Vec<String>,
    pub finished: bool,
    pub paused: bool,
    pub ignored: bool,
}

#[derive(Debug, thiserror::Error, Clone, PartialEq)]
pub enum EngineError {
    #[error("定义尚未通过校验: {0}")]
    InvalidDefinition(String),
    #[error("实例没有活动初始状态")]
    NotStarted,
    #[error("事件 {event} 在当前状态不可接受")]
    UnhandledEvent { event: String },
    #[error("单次命令超过最大转移步数 {0}，已暂停")]
    StepLimitExceeded(u32),
    #[error("守卫 {transition_id} 求值失败: {message}")]
    Guard {
        transition_id: String,
        message: String,
    },
    #[error("状态 {0} 不存在")]
    UnknownState(String),
    #[error("实例有 {count} 个活动分支，退回指定状态只支持单线流程")]
    ReturnNeedsSingleToken { count: usize },
    #[error("退回目标 {0} 不能是初始、历史或结束节点")]
    InvalidReturnTarget(String),
    #[error("变量变更失败: {0}")]
    Variables(#[from] crate::variables::VariableError),
}

pub struct StartCommand<'a> {
    pub event: Option<&'a str>,
    pub input: Option<&'a Value>,
    pub variables: Option<&'a Value>,
    pub task: Option<&'a Value>,
    pub actor_subjects: &'a [String],
    pub now_ms: i64,
}

pub struct EventCommand<'a> {
    pub event: &'a str,
    pub event_payload: Option<&'a Value>,
    pub command_payload: Option<&'a Value>,
    pub variables: Option<&'a Value>,
    pub task: Option<&'a Value>,
    pub actor_subjects: &'a [String],
    pub now_ms: i64,
}

/// 退回指定状态。
///
/// 与 [`send_event`] 的区别：不要求存在对应转移，直接把执行点搬到
/// `target_state`。语义上是「办理人把单据退回某个环节重办」，所以退出当前
/// 分支（取消任务与计时器、记历史）、进入目标状态（建任务、登记计时器）
/// 都与普通转移一致，只是没有转移上的动作与变量变更。
pub struct ReturnCommand<'a> {
    pub target_state: &'a str,
    pub variables: Option<&'a Value>,
    pub task: Option<&'a Value>,
    pub actor_subjects: &'a [String],
    pub now_ms: i64,
}

/// 退回产生的转移记录 ID 前缀。历史与审计据此区分人工退回与定义里的转移。
pub const RETURN_TRANSITION_PREFIX: &str = "__smw_return_to:";

#[derive(Debug, Clone)]
struct Candidate<'a> {
    transition: &'a Transition,
    traces: Vec<GuardTrace>,
}

pub fn start(
    definition: &ProcessDefinition,
    command: StartCommand<'_>,
) -> Result<Execution, EngineError> {
    start_detailed(definition, command).map_err(|(error, _partial)| error)
}

/// 启动自动环超限时仍返回已执行前缀，供持久化层保存实例和诊断。
/// 普通调用方可忽略第二个元素；嵌入事务回滚时仍不会提交任何内容。
pub fn start_detailed(
    definition: &ProcessDefinition,
    command: StartCommand<'_>,
) -> Result<Execution, (EngineError, Option<Execution>)> {
    let initial = definition
        .states
        .iter()
        .find(|state| state.parent_id.is_none() && state.kind == StateKind::Initial)
        .ok_or_else(|| EngineError::InvalidDefinition("缺少顶层 initial".into()))
        .map_err(|error| (error, None))?;
    let mut engine = Engine::new(
        definition,
        command.variables,
        command.task,
        command.actor_subjects,
        command.now_ms,
    )
    .with_payload(command.input, None);
    let mut snapshot = MachineSnapshot::default();
    let mut steps = Vec::new();
    let mut effects = Vec::new();
    let internal_events = Vec::new();
    let entered = engine
        .enter(&initial.id, None, &mut snapshot, &mut effects)
        .map_err(|error| (error, None))?;
    steps.push(Step {
        record: TransitionRecord {
            transition_id: "__start__".into(),
            source: "__none__".into(),
            target: initial
                .target_first_child(definition)
                .unwrap_or(&initial.id)
                .to_string(),
            event: command.event.map(str::to_string),
            priority: 0,
            guard_traces: vec![],
        },
        entered,
        exited: vec![],
        variable_diff: Value::Object(Default::default()),
    });
    if let Err(error) = engine.run_automatic(&mut snapshot, &mut steps, &mut effects) {
        let partial = Execution {
            snapshot,
            variables: engine.variables.clone(),
            steps,
            effects,
            internal_events,
            finished: false,
            paused: true,
            ignored: false,
        };
        return Err((error, Some(partial)));
    }
    let finished = is_finished(definition, &snapshot);
    Ok(Execution {
        snapshot,
        variables: engine.variables.clone(),
        steps,
        effects,
        internal_events,
        finished,
        paused: false,
        ignored: false,
    })
}

pub fn send_event(
    definition: &ProcessDefinition,
    snapshot: &MachineSnapshot,
    command: EventCommand<'_>,
) -> Result<Execution, EngineError> {
    send_event_forms(definition, snapshot, command, None, None)
}

/// 与 [`send_event`] 相同，额外带上已办环节的表单快照，供守卫按
/// `forms.<task_definition_id>.<字段>` 做跨环节判断。
///
/// 快照由运行时从实例已落库的办理结果组装，只读；守卫轨迹不记录取值，
/// 因此不会把表单内容带进审计。旧调用方保持 [`send_event`] 的 `None` 行为不变。
pub fn send_event_forms(
    definition: &ProcessDefinition,
    snapshot: &MachineSnapshot,
    command: EventCommand<'_>,
    forms: Option<&Value>,
    forms_history: Option<&Value>,
) -> Result<Execution, EngineError> {
    if snapshot.active.is_empty() {
        return Err(EngineError::NotStarted);
    }
    let mut next = snapshot.clone();
    let mut engine = Engine::new(
        definition,
        command.variables,
        command.task,
        command.actor_subjects,
        command.now_ms,
    )
    .with_payload(command.event_payload, command.command_payload)
    .with_forms(forms)
    .with_forms_history(forms_history);
    let candidates = engine.candidates(&next, Some(command.event), false)?;
    let Some(candidate) = candidates.first().cloned() else {
        if definition.unhandled_event == UnhandledEventPolicy::Ignore {
            return Ok(Execution {
                snapshot: next,
                variables: engine.variables.clone(),
                steps: vec![],
                effects: vec![],
                internal_events: vec![],
                finished: is_finished(definition, snapshot),
                paused: false,
                ignored: true,
            });
        }
        return Err(EngineError::UnhandledEvent {
            event: command.event.into(),
        });
    };
    let mut steps = Vec::new();
    let mut effects = Vec::new();
    let mut internal_events = Vec::new();
    engine.apply_transition(candidate, &mut next, &mut steps, &mut effects)?;
    engine.run_automatic(&mut next, &mut steps, &mut effects)?;
    engine.collect_completion_events(&mut next, &mut internal_events);
    settle_internal_events(
        definition,
        &mut engine,
        &mut next,
        &mut steps,
        &mut effects,
        &internal_events,
    )?;
    let finished = is_finished(definition, &next);
    Ok(Execution {
        snapshot: next,
        variables: engine.variables.clone(),
        steps,
        effects,
        internal_events,
        finished,
        paused: false,
        ignored: false,
    })
}

trait InitialTarget {
    fn target_first_child<'d>(&self, definition: &'d ProcessDefinition) -> Option<&'d str>;
}

impl InitialTarget for StateNode {
    fn target_first_child<'d>(&self, definition: &'d ProcessDefinition) -> Option<&'d str> {
        definition
            .transitions
            .iter()
            .find(|transition| transition.source == self.id)
            .map(|transition| transition.target.as_str())
            .or_else(|| {
                definition
                    .children_of(self.parent_id.as_deref())
                    .iter()
                    .find(|state| state.kind != StateKind::Initial)
                    .map(|state| state.id.as_str())
            })
    }
}

/// 把进入状态后产生的并行完成等内部事件推进完，避免留下半完成的分支。
fn settle_internal_events<'a>(
    definition: &ProcessDefinition,
    engine: &mut Engine<'a>,
    next: &mut MachineSnapshot,
    steps: &mut Vec<Step>,
    effects: &mut Vec<EngineEffect>,
    internal_events: &[String],
) -> Result<(), EngineError> {
    if internal_events.is_empty() {
        return Ok(());
    }
    let mut queue: VecDeque<String> = internal_events.iter().cloned().collect();
    while let Some(event) = queue.pop_front() {
        let candidates = engine.candidates(next, Some(&event), true)?;
        if let Some(candidate) = candidates.first().cloned() {
            engine.apply_transition(candidate, next, steps, effects)?;
            engine.run_automatic(next, steps, effects)?;
        }
        for generated in engine.drain_internal_events(next) {
            queue.push_back(generated);
        }
        if (steps.len() as u32) > definition.max_steps_per_command {
            return Err(EngineError::StepLimitExceeded(
                definition.max_steps_per_command,
            ));
        }
    }
    Ok(())
}

/// 把执行点退回指定状态。
///
/// 不做转移查找：调用方（运行时）已经按业务规则校验过目标是否允许退回。
/// 退出与进入复用同一条 [`Engine::shift`] 路径，因此任务取消、计时器登记、
/// 历史快照和动作效果与普通转移完全一致，区别是转移上没有动作与变量变更。
pub fn return_to(
    definition: &ProcessDefinition,
    snapshot: &MachineSnapshot,
    command: ReturnCommand<'_>,
) -> Result<Execution, EngineError> {
    if snapshot.active.is_empty() {
        return Err(EngineError::NotStarted);
    }
    let target = definition
        .state(command.target_state)
        .ok_or_else(|| EngineError::UnknownState(command.target_state.into()))?;
    if matches!(
        target.kind,
        StateKind::Initial | StateKind::History | StateKind::Final
    ) {
        return Err(EngineError::InvalidReturnTarget(target.id.clone()));
    }
    // 并行多分支时「退回」没有唯一执行点含义，宁可拒绝也不猜一条分支。
    let leaves: Vec<String> = snapshot
        .active_leaves(definition)
        .map(str::to_string)
        .collect();
    if leaves.len() != 1 {
        return Err(EngineError::ReturnNeedsSingleToken {
            count: leaves.len(),
        });
    }
    let source_id = leaves.into_iter().next().expect("长度已校验");
    let mut next = snapshot.clone();
    let mut engine = Engine::new(
        definition,
        command.variables,
        command.task,
        command.actor_subjects,
        command.now_ms,
    );
    let mut steps = Vec::new();
    let mut effects = Vec::new();
    let (exited, entered, variable_diff) = engine.shift(
        &source_id,
        &target.id,
        false,
        &[],
        &[],
        &mut next,
        &mut effects,
    )?;
    steps.push(Step {
        record: TransitionRecord {
            transition_id: format!("{RETURN_TRANSITION_PREFIX}{}", target.id),
            source: source_id,
            target: target.id.clone(),
            event: None,
            priority: 0,
            guard_traces: vec![],
        },
        entered,
        exited,
        variable_diff,
    });
    engine.run_automatic(&mut next, &mut steps, &mut effects)?;
    let mut internal_events = Vec::new();
    engine.collect_completion_events(&mut next, &mut internal_events);
    settle_internal_events(
        definition,
        &mut engine,
        &mut next,
        &mut steps,
        &mut effects,
        &internal_events,
    )?;
    let finished = is_finished(definition, &next);
    Ok(Execution {
        snapshot: next,
        variables: engine.variables.clone(),
        steps,
        effects,
        internal_events,
        finished,
        paused: false,
        ignored: false,
    })
}

fn is_finished(definition: &ProcessDefinition, snapshot: &MachineSnapshot) -> bool {
    definition.states.iter().any(|state| {
        state.kind == StateKind::Final
            && snapshot.active.contains(&state.id)
            && state.parent_id.as_ref().is_none_or(|parent| {
                definition
                    .state(parent)
                    .is_none_or(|parent_state| parent_state.kind != StateKind::Region)
            })
    })
}

struct Engine<'a> {
    definition: &'a ProcessDefinition,
    variables: Value,
    task: Option<&'a Value>,
    actor_subjects: &'a [String],
    now_ms: i64,
    event_payload: Option<&'a Value>,
    command_payload: Option<&'a Value>,
    /// 已办环节的表单快照，供守卫做跨环节判断（见 `EvalContext::forms`）。
    forms: Option<&'a Value>,
    /// 已办环节的全轮次表单快照（见 `EvalContext::forms_history`）。
    forms_history: Option<&'a Value>,
    pending_internal: Vec<String>,
}

impl<'a> Engine<'a> {
    fn new(
        definition: &'a ProcessDefinition,
        variables: Option<&'a Value>,
        task: Option<&'a Value>,
        actor_subjects: &'a [String],
        now_ms: i64,
    ) -> Self {
        Self {
            definition,
            variables: variables
                .cloned()
                .unwrap_or_else(|| Value::Object(Default::default())),
            task,
            actor_subjects,
            now_ms,
            event_payload: None,
            command_payload: None,
            forms: None,
            forms_history: None,
            pending_internal: vec![],
        }
    }

    fn with_payload(mut self, event: Option<&'a Value>, command: Option<&'a Value>) -> Self {
        self.event_payload = event;
        self.command_payload = command;
        self
    }

    fn with_forms(mut self, forms: Option<&'a Value>) -> Self {
        self.forms = forms;
        self
    }

    fn with_forms_history(mut self, forms_history: Option<&'a Value>) -> Self {
        self.forms_history = forms_history;
        self
    }

    fn candidates(
        &mut self,
        snapshot: &MachineSnapshot,
        event: Option<&str>,
        automatic_only: bool,
    ) -> Result<Vec<Candidate<'a>>, EngineError> {
        let mut result = Vec::new();
        let active_states: Vec<String> = snapshot.active.iter().cloned().collect();
        for transition in &self.definition.transitions {
            if !snapshot.active.contains(&transition.source) {
                continue;
            }
            let trigger_matches = match (&transition.trigger, event, automatic_only) {
                (TransitionTrigger::Event { event: expected }, Some(actual), _) => {
                    expected == actual
                }
                (TransitionTrigger::Delayed { .. }, Some(actual), _) => {
                    *actual == crate::model::delayed_event_name(&transition.id)
                }
                (TransitionTrigger::Error { error }, Some(actual), _) => {
                    error.as_deref().is_none_or(|expected| expected == actual)
                }
                (TransitionTrigger::Automatic, None, true) => true,
                (TransitionTrigger::Default, None, true) => true,
                (TransitionTrigger::Automatic, None, false) => true,
                (TransitionTrigger::Default, None, false) => true,
                _ => false,
            };
            if !trigger_matches {
                continue;
            }
            let traces = if let Some(guard) = &transition.guard {
                let mut traces = Vec::new();
                let ctx = EvalContext {
                    event: self.event_payload,
                    command: self.command_payload,
                    variables: Some(&self.variables),
                    task: self.task,
                    forms: self.forms,
                    forms_history: self.forms_history,
                    actor_subjects: self.actor_subjects,
                    active_states: &active_states,
                    now_ms: self.now_ms,
                };
                let result = evaluate_with_trace(guard, &ctx, &mut traces, 0).map_err(|error| {
                    EngineError::Guard {
                        transition_id: transition.id.clone(),
                        message: error.to_string(),
                    }
                })?;
                if !result.matched {
                    continue;
                }
                traces
            } else {
                vec![]
            };
            result.push(Candidate { transition, traces });
        }
        result.sort_by(|left, right| {
            right
                .transition
                .priority
                .cmp(&left.transition.priority)
                .then_with(|| left.transition.id.cmp(&right.transition.id))
        });
        Ok(result)
    }

    /// 从 `source_id` 退出、进入 `target_id`，把退出/进入产生的动作、任务、
    /// 计时器效果与历史快照写入 `snapshot` / `effects`。
    ///
    /// 返回值是「退出节点、进入节点、变量差异」，由调用方组装成 [`Step`]：
    /// 普通转移带转移上的动作与变量变更，退回指定状态两者都为空。
    #[allow(clippy::too_many_arguments)]
    fn shift(
        &mut self,
        source_id: &str,
        target_id: &str,
        internal: bool,
        actions: &[String],
        variable_changes: &[crate::variables::VariableChange],
        snapshot: &mut MachineSnapshot,
        effects: &mut Vec<EngineEffect>,
    ) -> Result<(Vec<String>, Vec<String>, Value), EngineError> {
        let source = self.state(source_id)?;
        let target = self.state(target_id)?;
        let variable_before = self.variables.clone();
        if !variable_changes.is_empty() {
            self.variables = crate::variables::apply_changes(
                &self.variables,
                variable_changes,
                &self.definition.variables,
            )?;
        }
        let variable_diff =
            crate::variables::changed_paths(&variable_before, &self.variables, variable_changes);
        if internal {
            for action_id in actions {
                effects.push(EngineEffect::Action {
                    action_id: action_id.clone(),
                    phase: ActionPhase::Transition,
                });
            }
            return Ok((vec![], vec![], variable_diff));
        }
        let lca = self.external_lca(source, target);
        let exited = self.exit_below(source, lca.as_deref(), snapshot, effects)?;
        for action_id in actions {
            effects.push(EngineEffect::Action {
                action_id: action_id.clone(),
                phase: ActionPhase::Transition,
            });
        }
        let entered = self.enter(&target.id, lca.as_deref(), snapshot, effects)?;
        Ok((exited, entered, variable_diff))
    }

    fn apply_transition(
        &mut self,
        candidate: Candidate<'a>,
        snapshot: &mut MachineSnapshot,
        steps: &mut Vec<Step>,
        effects: &mut Vec<EngineEffect>,
    ) -> Result<(), EngineError> {
        let transition = candidate.transition;
        let (exited, entered, variable_diff) = self.shift(
            &transition.source,
            &transition.target,
            transition.internal,
            &transition.actions,
            &transition.variable_changes,
            snapshot,
            effects,
        )?;
        steps.push(Step {
            record: TransitionRecord {
                transition_id: transition.id.clone(),
                source: transition.source.clone(),
                target: transition.target.clone(),
                event: transition.trigger.event_name().map(str::to_string),
                priority: transition.priority,
                guard_traces: candidate.traces,
            },
            entered,
            exited,
            variable_diff,
        });
        Ok(())
    }

    fn run_automatic(
        &mut self,
        snapshot: &mut MachineSnapshot,
        steps: &mut Vec<Step>,
        effects: &mut Vec<EngineEffect>,
    ) -> Result<(), EngineError> {
        for _ in 0..self.definition.max_steps_per_command {
            let candidates = self.candidates(snapshot, None, true)?;
            let Some(candidate) = candidates.first().cloned() else {
                break;
            };
            self.apply_transition(candidate, snapshot, steps, effects)?;
        }
        if steps.len() as u32 > self.definition.max_steps_per_command {
            return Err(EngineError::StepLimitExceeded(
                self.definition.max_steps_per_command,
            ));
        }
        Ok(())
    }

    fn state(&self, id: &str) -> Result<&'a StateNode, EngineError> {
        self.definition
            .state(id)
            .ok_or_else(|| EngineError::UnknownState(id.into()))
    }

    fn exit_below(
        &self,
        source: &StateNode,
        lca: Option<&str>,
        snapshot: &mut MachineSnapshot,
        effects: &mut Vec<EngineEffect>,
    ) -> Result<Vec<String>, EngineError> {
        // 自转移只退出 source 子树；其他跨层/跨区域转移退出 LCA 下全部活动分支。
        let root = if lca.as_deref() == source.parent_id.as_deref() {
            Some(source.id.as_str())
        } else {
            lca.as_deref()
        };
        let mut to_exit: Vec<String> = snapshot
            .active
            .iter()
            .filter(|id| match root {
                None => true,
                Some(root) => id.as_str() != root && self.is_descendant_of(id, root),
            })
            .cloned()
            .collect();
        if root == Some(source.id.as_str()) {
            to_exit.push(source.id.clone());
        }
        to_exit.sort_by(|left, right| {
            let depth = |id: &str| self.path_from_root(id).len();
            depth(right).cmp(&depth(left)).then_with(|| right.cmp(left))
        });
        to_exit.dedup();

        // 先在完整活动快照上记录历史，再统一移除，避免深历史只能看到已退出的部分。
        for id in &to_exit {
            if let Ok(state) = self.state(id) {
                self.capture_history(state, snapshot);
            }
        }
        let mut exited = Vec::new();
        for id in to_exit {
            if !snapshot.active.remove(&id) {
                continue;
            }
            let state = self.state(&id)?;
            for action_id in &state.exit_actions {
                effects.push(EngineEffect::Action {
                    action_id: action_id.clone(),
                    phase: ActionPhase::Exit,
                });
            }
            effects.push(EngineEffect::CancelTasks {
                state_id: id.clone(),
            });
            effects.push(EngineEffect::CancelTimers {
                state_id: Some(id.clone()),
            });
            snapshot.completed_regions.remove(&id);
            exited.push(id);
        }
        Ok(exited)
    }

    fn capture_history(&self, state: &StateNode, snapshot: &mut MachineSnapshot) {
        if !matches!(
            state.kind,
            StateKind::Compound | StateKind::Parallel | StateKind::Region
        ) {
            return;
        }
        for history in self.definition.states.iter().filter(|candidate| {
            candidate.kind == StateKind::History
                && candidate.parent_id.as_deref() == Some(state.id.as_str())
        }) {
            // 每次离开都整体替换该 history 的最新配置。不能按子节点重复 clear，
            // 也不能 extend 历史轮次，否则最后一个兄弟节点或上一轮配置会污染恢复结果。
            let stored = snapshot.history.entry(history.id.clone()).or_default();
            stored.clear();
            if matches!(history.history_kind.unwrap_or_default(), HistoryKind::Deep) {
                let active: BTreeSet<String> = snapshot
                    .active
                    .iter()
                    .filter(|id| self.is_descendant_of(id, &state.id))
                    .filter(|id| {
                        self.definition.state(id).is_some_and(|state| {
                            state.kind != StateKind::History && state.kind != StateKind::Initial
                        })
                    })
                    .cloned()
                    .collect();
                stored.extend(active);
            } else {
                let active_children = snapshot.active.iter().filter(|id| {
                    self.definition.state(id).is_some_and(|child| {
                        child.parent_id.as_deref() == Some(state.id.as_str())
                            && !matches!(child.kind, StateKind::History | StateKind::Initial)
                    })
                });
                stored.extend(active_children.cloned());
            }
        }
    }

    fn enter(
        &mut self,
        target_id: &str,
        lca: Option<&str>,
        snapshot: &mut MachineSnapshot,
        effects: &mut Vec<EngineEffect>,
    ) -> Result<Vec<String>, EngineError> {
        let target = self.state(target_id)?;
        let mut chain = self.path_from_root(target_id);
        if let Some(lca) = lca
            && let Some(index) = chain.iter().position(|id| id == lca)
        {
            chain = chain.split_off(index + 1);
        }
        let mut entered = Vec::new();
        for id in chain {
            let state = self.state(&id)?;
            self.activate_state(&id, snapshot, effects, &mut entered)?;
            if state.kind == StateKind::History {
                // history 只是恢复选择器，不是可停留的真实活动状态。
                snapshot.active.remove(&state.id);
                entered.retain(|id| id != &state.id);
                self.restore_history(state, snapshot, effects, &mut entered)?;
                return Ok(entered);
            }
        }
        self.enter_descendants(target, snapshot, effects, &mut entered)?;
        Ok(entered)
    }

    fn activate_state(
        &self,
        id: &str,
        snapshot: &mut MachineSnapshot,
        effects: &mut Vec<EngineEffect>,
        entered: &mut Vec<String>,
    ) -> Result<(), EngineError> {
        let state = self.state(id)?;
        if snapshot.active.insert(id.to_string()) {
            for action_id in &state.entry_actions {
                effects.push(EngineEffect::Action {
                    action_id: action_id.clone(),
                    phase: ActionPhase::Entry,
                });
            }
            for task in self
                .definition
                .tasks
                .iter()
                .filter(|task| task.state_id == id)
            {
                effects.push(EngineEffect::CreateTask {
                    task_id: task.id.clone(),
                });
            }
            for timer in self
                .definition
                .timers
                .iter()
                .filter(|timer| timer.state_id.as_deref() == Some(id))
            {
                effects.push(EngineEffect::RegisterTimer {
                    timer_id: timer.id.clone(),
                    state_id: Some(id.to_string()),
                });
            }
            if state.kind == StateKind::Subprocess
                && let Some(subprocess) = self
                    .definition
                    .subprocesses
                    .iter()
                    .find(|child| child.state_id == id)
            {
                effects.push(EngineEffect::StartSubprocess {
                    subprocess_id: subprocess.id.clone(),
                    state_id: id.to_string(),
                });
            }
            entered.push(id.to_string());
            if state.kind == StateKind::Final {
                effects.push(EngineEffect::Complete {
                    state_id: id.to_string(),
                });
                if let Some(parent_id) = &state.parent_id
                    && let Some(parent) = self.definition.state(parent_id)
                    && parent.kind == StateKind::Region
                {
                    snapshot.completed_regions.insert(parent.id.clone());
                }
            }
        }
        Ok(())
    }

    fn enter_descendants(
        &mut self,
        state: &StateNode,
        snapshot: &mut MachineSnapshot,
        effects: &mut Vec<EngineEffect>,
        entered: &mut Vec<String>,
    ) -> Result<(), EngineError> {
        match state.kind {
            StateKind::Compound => {
                if let Some(initial) = state
                    .children_of(self.definition)
                    .into_iter()
                    .find(|child| child.kind == StateKind::Initial)
                {
                    let target = self.initial_target(initial)?;
                    let entered_more = self.enter(&target, Some(&state.id), snapshot, effects)?;
                    entered.extend(entered_more);
                }
            }
            StateKind::Parallel => {
                for region in state
                    .children_of(self.definition)
                    .into_iter()
                    .filter(|child| child.kind == StateKind::Region)
                {
                    if snapshot.active.contains(&region.id) {
                        continue;
                    }
                    snapshot.active.insert(region.id.clone());
                    entered.push(region.id.clone());
                    for action_id in &region.entry_actions {
                        effects.push(EngineEffect::Action {
                            action_id: action_id.clone(),
                            phase: ActionPhase::Entry,
                        });
                    }
                    self.enter_descendants(region, snapshot, effects, entered)?;
                }
            }
            StateKind::Region => {
                if let Some(initial) = state
                    .children_of(self.definition)
                    .into_iter()
                    .find(|child| child.kind == StateKind::Initial)
                {
                    let target = self.initial_target(initial)?;
                    let entered_more = self.enter(&target, Some(&state.id), snapshot, effects)?;
                    entered.extend(entered_more);
                }
            }
            StateKind::Choice => {
                // choice 的自动转移由后续 automatic 循环按守卫选择；没有命中时暂停。
            }
            _ => {}
        }
        Ok(())
    }

    fn initial_target(&self, initial: &StateNode) -> Result<String, EngineError> {
        self.definition
            .transitions
            .iter()
            .find(|transition| transition.source == initial.id)
            .map(|transition| transition.target.clone())
            .or_else(|| {
                self.definition
                    .children_of(initial.parent_id.as_deref())
                    .into_iter()
                    .find(|child| {
                        child.kind != StateKind::Initial && child.kind != StateKind::History
                    })
                    .map(|child| child.id.clone())
            })
            .ok_or_else(|| {
                EngineError::InvalidDefinition(format!("初始节点 {} 没有目标", initial.id))
            })
    }

    fn restore_history(
        &mut self,
        history: &StateNode,
        snapshot: &mut MachineSnapshot,
        effects: &mut Vec<EngineEffect>,
        entered: &mut Vec<String>,
    ) -> Result<(), EngineError> {
        let stored = snapshot
            .history
            .get(&history.id)
            .cloned()
            .unwrap_or_default();
        let parent_id = history
            .parent_id
            .clone()
            .ok_or_else(|| EngineError::InvalidDefinition("history 无父状态".into()))?;
        if stored.is_empty() {
            if let Some(target) = &history.default_history_target {
                let more = self.enter(target, Some(&parent_id), snapshot, effects)?;
                entered.extend(more);
            }
            return Ok(());
        }
        let kind = history.history_kind.unwrap_or_default();
        if matches!(kind, HistoryKind::Deep) {
            // 深历史保存的是完整活动配置。逐节点恢复该配置及其祖先链，
            // 不能先执行 compound/region 的默认 initial，否则会额外激活上一轮分支。
            let mut restore = BTreeSet::new();
            for id in &stored {
                let state = self.state(id)?;
                if matches!(state.kind, StateKind::Initial | StateKind::History) {
                    continue;
                }
                if !self.is_descendant_of(id, &parent_id) {
                    return Err(EngineError::InvalidDefinition(format!(
                        "history {} 保存的状态 {} 不属于 {}",
                        history.id, id, parent_id
                    )));
                }
                let path = self.path_from_root(id);
                let start = path
                    .iter()
                    .position(|ancestor| ancestor == &parent_id)
                    .unwrap_or(0)
                    + 1;
                restore.extend(path[start..].iter().cloned());
            }
            let mut ordered: Vec<String> = restore.into_iter().collect();
            ordered.sort_by_key(|id| self.path_from_root(id).len());
            for id in ordered {
                self.activate_state(&id, snapshot, effects, entered)?;
            }
            return Ok(());
        }
        let targets: Vec<String> = stored
            .into_iter()
            .filter(|id| {
                self.definition.state(id).is_some_and(|state| {
                    state.parent_id.as_deref() == Some(parent_id.as_str())
                        && !matches!(state.kind, StateKind::Initial | StateKind::History)
                })
            })
            .collect();
        for target in targets {
            if snapshot.active.contains(&target) {
                continue;
            }
            let more = self.enter(&target, Some(&parent_id), snapshot, effects)?;
            entered.extend(more);
        }
        Ok(())
    }

    fn collect_completion_events(&self, snapshot: &mut MachineSnapshot, events: &mut Vec<String>) {
        for parallel in self
            .definition
            .states
            .iter()
            .filter(|state| state.kind == StateKind::Parallel)
        {
            let regions: Vec<_> = parallel
                .children_of(self.definition)
                .into_iter()
                .filter(|child| child.kind == StateKind::Region)
                .collect();
            if regions.len() >= 2
                && regions
                    .iter()
                    .all(|region| snapshot.completed_regions.contains(&region.id))
            {
                let event = format!("done.{}", parallel.id);
                if !snapshot.completed_regions.contains(&parallel.id) {
                    events.push(event);
                    snapshot.completed_regions.insert(parallel.id.clone());
                }
            }
        }
    }

    fn drain_internal_events(&mut self, _snapshot: &mut MachineSnapshot) -> Vec<String> {
        std::mem::take(&mut self.pending_internal)
    }

    fn path_from_root(&self, id: &str) -> Vec<String> {
        let mut path = Vec::new();
        let mut current = Some(id);
        let mut visited = BTreeSet::new();
        while let Some(id) = current {
            if !visited.insert(id) {
                break;
            }
            path.push(id.to_string());
            current = self
                .definition
                .state(id)
                .and_then(|state| state.parent_id.as_deref());
        }
        path.reverse();
        path
    }

    fn is_descendant_of(&self, id: &str, ancestor: &str) -> bool {
        let mut current = self
            .definition
            .state(id)
            .and_then(|state| state.parent_id.as_deref());
        while let Some(parent) = current {
            if parent == ancestor {
                return true;
            }
            current = self
                .definition
                .state(parent)
                .and_then(|state| state.parent_id.as_deref());
        }
        false
    }
}

impl<'a> Engine<'a> {
    fn external_lca(&self, source: &StateNode, target: &StateNode) -> Option<String> {
        let left_path = self.path_from_root(&source.id);
        let right_path = self.path_from_root(&target.id);
        let mut common = None;
        for (a, b) in left_path.iter().zip(right_path.iter()) {
            if a != b {
                break;
            }
            common = Some(a.clone());
        }
        // target 是 source 的后代时，LCA 取 source 的父级，确保 source 自身退出。
        if common.as_deref() == Some(source.id.as_str()) {
            return source.parent_id.clone();
        }
        common
    }
}
