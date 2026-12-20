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

    /// 审计用的行为人主体：永远是 `user:<id>` 本人。
    ///
    /// `subjects` 是授权令牌集合（用户、角色、组织、委派），按字典序取第一个
    /// 会取到 `org:`/`role:`，把"谁做的"记成组织或角色；行为主体只能是本人。
    pub fn primary_subject(&self) -> String {
        format!("user:{}", self.user_id)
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

/// 动态主体解析请求。
///
/// 表达式本身不足以算出"申请人的主管"——那需要发起人是谁、属于哪个组织。
/// 因此把流程上下文一并交给业务实现：`initiator_id` 取实例发起人，
/// `business_key` 便于业务侧反查单据（如部门、金额）。所有这些字段都来自
/// 引擎已落库的数据，不来自请求体自报。
#[derive(Debug, Clone)]
pub struct SubjectResolveRequest<'a> {
    pub app_code: &'a str,
    pub process_key: &'a str,
    pub task_definition_id: &'a str,
    pub expression: &'a str,
    pub instance_id: i64,
    pub initiator_id: i64,
    pub business_key: Option<&'a str>,
}

/// 业务方动态任务主体解析器。输入表达式来自已发布且通过结构校验的定义，
/// 实现可调用业务服务，但返回值必须是可持久化的用户/角色/组织/提供方主体。
#[async_trait]
pub trait TaskSubjectResolver: Send + Sync {
    async fn resolve(&self, request: &SubjectResolveRequest<'_>) -> anyhow::Result<Vec<String>>;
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
    request: &SubjectResolveRequest<'_>,
) -> Result<Vec<String>, WorkflowError> {
    let resolver = task_subject_resolver_lock()
        .read()
        .expect("主体解析器锁中毒")
        .clone();
    let Some(resolver) = resolver else {
        return Err(WorkflowError::InvalidDefinition(format!(
            "任务 {} 的动态主体表达式尚未由业务提供者解析: {}",
            request.task_definition_id, request.expression
        )));
    };
    let subjects = resolver
        .resolve(request)
        .await
        .map_err(WorkflowError::Other)?;
    if subjects.is_empty() {
        return Err(WorkflowError::InvalidDefinition(format!(
            "任务 {} 的动态主体表达式未返回任何候选: {}",
            request.task_definition_id, request.expression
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

    /// 解析器必须拿到发起人与实例身份，否则算不出"申请人的主管"。
    struct EchoResolver;

    #[async_trait]
    impl TaskSubjectResolver for EchoResolver {
        async fn resolve(
            &self,
            request: &SubjectResolveRequest<'_>,
        ) -> anyhow::Result<Vec<String>> {
            assert_eq!(request.instance_id, 11);
            assert_eq!(request.initiator_id, 2);
            assert_eq!(request.business_key, Some("LEAVE-1"));
            if request.expression == "empty" {
                return Ok(Vec::new());
            }
            Ok(vec![format!("user:{}", request.initiator_id + 1)])
        }
    }

    fn request<'a>(expression: &'a str) -> SubjectResolveRequest<'a> {
        SubjectResolveRequest {
            app_code: "smw_test",
            process_key: "leave-request",
            task_definition_id: "lead-approve",
            expression,
            instance_id: 11,
            initiator_id: 2,
            business_key: Some("LEAVE-1"),
        }
    }

    /// 解析器是进程级单例，用例之间会相互覆盖，必须串行。
    fn resolver_guard() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    #[tokio::test]
    async fn resolver_sees_initiator_and_instance() {
        let _guard = resolver_guard();
        set_task_subject_resolver(Some(Arc::new(EchoResolver)));
        let subjects = resolve_task_subjects(&request("org_leader")).await.unwrap();
        set_task_subject_resolver(None);
        assert_eq!(subjects, vec!["user:3"]);
    }

    #[tokio::test]
    async fn empty_resolution_is_an_definition_error() {
        let _guard = resolver_guard();
        set_task_subject_resolver(Some(Arc::new(EchoResolver)));
        let error = resolve_task_subjects(&request("empty")).await.unwrap_err();
        set_task_subject_resolver(None);
        assert!(
            matches!(error, WorkflowError::InvalidDefinition(_)),
            "{error:?}"
        );
    }

    #[tokio::test]
    async fn missing_resolver_is_an_definition_error() {
        let _guard = resolver_guard();
        set_task_subject_resolver(None);
        let error = resolve_task_subjects(&request("org_leader"))
            .await
            .unwrap_err();
        assert!(
            matches!(error, WorkflowError::InvalidDefinition(_)),
            "{error:?}"
        );
    }
}
