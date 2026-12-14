//! 可信主体上下文。
//!
//! HTTP 请求只能提供用户 ID；角色、组织与委派关系必须由网关注入的可信
//! 服务或嵌入方的 `ActorSubjectProvider` 计算，不能信任请求体自报角色。

use async_trait::async_trait;
use std::collections::BTreeSet;
use std::sync::{Arc, OnceLock, RwLock};

use crate::error::WorkflowError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActorContext {
    pub user_id: u64,
    /// 规范化主体，如 `user:1`、`role:2`、`org:3`、`delegation:4`。
    pub subjects: BTreeSet<String>,
}

impl ActorContext {
    pub fn user(user_id: u64) -> Self {
        Self {
            user_id,
            subjects: BTreeSet::from([format!("user:{user_id}")]),
        }
    }

    pub fn has_any(&self, candidates: &[String]) -> bool {
        candidates
            .iter()
            .any(|candidate| self.subjects.contains(candidate))
    }
}

#[async_trait]
pub trait ActorSubjectProvider: Send + Sync {
    async fn load_subjects(&self, user_id: u64) -> anyhow::Result<BTreeSet<String>>;
}

/// 独立服务未接入 ADM/组织实现时的最小提供者：只信任用户本人。
pub struct UserOnlySubjectProvider;

#[async_trait]
impl ActorSubjectProvider for UserOnlySubjectProvider {
    async fn load_subjects(&self, user_id: u64) -> anyhow::Result<BTreeSet<String>> {
        Ok(ActorContext::user(user_id).subjects)
    }
}

static SUBJECT_PROVIDER: OnceLock<RwLock<Arc<dyn ActorSubjectProvider>>> = OnceLock::new();

fn provider_lock() -> &'static RwLock<Arc<dyn ActorSubjectProvider>> {
    SUBJECT_PROVIDER.get_or_init(|| RwLock::new(Arc::new(UserOnlySubjectProvider)))
}

/// 注册进程级可信主体提供者。角色/组织实现必须来自网关、ADM 或组织服务，
/// 不得读取 HTTP 请求体自报的角色。测试或租户隔离服务可在装配时替换。
pub fn set_subject_provider(provider: Arc<dyn ActorSubjectProvider>) {
    *provider_lock().write().expect("主体提供者锁中毒") = provider;
}

pub async fn load_actor_context(user_id: u64) -> Result<ActorContext, WorkflowError> {
    let provider = provider_lock().read().expect("主体提供者锁中毒").clone();
    let subjects = provider
        .load_subjects(user_id)
        .await
        .map_err(WorkflowError::Other)?;
    Ok(ActorContext { user_id, subjects })
}

/// 业务方动态任务主体解析器。输入表达式来自已发布且通过结构校验的定义，
/// 实现可调用业务服务，但返回值必须是可持久化的用户/角色/组织/提供方主体。
#[async_trait]
pub trait TaskSubjectResolver: Send + Sync {
    async fn resolve(
        &self,
        app_code: &str,
        process_key: &str,
        task_definition_id: &str,
        expression: &str,
    ) -> anyhow::Result<Vec<String>>;
}

static TASK_SUBJECT_RESOLVER: OnceLock<RwLock<Option<Arc<dyn TaskSubjectResolver>>>> =
    OnceLock::new();

fn task_subject_resolver_lock() -> &'static RwLock<Option<Arc<dyn TaskSubjectResolver>>> {
    TASK_SUBJECT_RESOLVER.get_or_init(|| RwLock::new(None))
}

pub fn set_task_subject_resolver(resolver: Option<Arc<dyn TaskSubjectResolver>>) {
    *task_subject_resolver_lock()
        .write()
        .expect("主体解析器锁中毒") = resolver;
}

pub async fn resolve_task_subjects(
    app_code: &str,
    process_key: &str,
    task_definition_id: &str,
    expression: &str,
) -> Result<Vec<String>, WorkflowError> {
    let resolver = task_subject_resolver_lock()
        .read()
        .expect("主体解析器锁中毒")
        .clone();
    let Some(resolver) = resolver else {
        return Err(WorkflowError::InvalidDefinition(format!(
            "任务 {task_definition_id} 的动态主体表达式尚未由业务提供者解析: {expression}"
        )));
    };
    let subjects = resolver
        .resolve(app_code, process_key, task_definition_id, expression)
        .await
        .map_err(WorkflowError::Other)?;
    if subjects.is_empty() {
        return Err(WorkflowError::InvalidDefinition(format!(
            "任务 {task_definition_id} 的动态主体表达式未返回任何候选: {expression}"
        )));
    }
    Ok(subjects)
}

pub fn candidate_subject(kind: &str, id: &str) -> String {
    format!("{}:{}", kind.trim().to_ascii_lowercase(), id.trim())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_context_contains_only_verified_user() {
        let actor = ActorContext::user(7);
        assert!(actor.has_any(&["user:7".into(), "role:1".into()]));
        assert!(!actor.has_any(&["user:8".into()]));
    }
}
