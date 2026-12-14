//! 可信应用域与跨应用子流程授权。
//!
//! 调用方必须提供已经认证的 [`ActorContext`] 或明确的服务主体，不能把请求
//! 体里的角色列表当作授权依据。同一 app_code 内的业务隔离仍由任务候选人、
//! 办理人和具体资源检查负责；本模块只回答主体是否可进入该业务域。

use sea_orm::{ColumnTrait, Condition, ConnectionTrait, EntityTrait, QueryFilter};
use smw_api::mo::{smw_app_grant, smw_subprocess_grant};

use crate::actor::ActorContext;
use crate::error::WorkflowError;

impl ActorContext {
    /// 已由网关、服务认证或嵌入方验证的服务主体。服务身份固定使用
    /// `service:<subject>`，不继承 `user:0`、角色或组织授权；`user_id=0`
    /// 仅表示审计中的系统操作者，不代表开发环境的用户身份。
    pub fn service(subject: impl Into<String>) -> Self {
        let subject = subject.into();
        let qualified = subject.strip_prefix("service:").unwrap_or(&subject);
        Self {
            user_id: 0,
            subjects: std::collections::BTreeSet::from([format!("service:{qualified}")]),
        }
    }
}

fn active_now(now_ms: i64) -> Condition {
    Condition::all()
        .add(smw_app_grant::Column::Enabled.eq(true))
        .add(
            Condition::any()
                .add(smw_app_grant::Column::ExpiresMs.is_null())
                .add(smw_app_grant::Column::ExpiresMs.gt(now_ms)),
        )
}

/// 校验可信主体是否拥有指定业务 app_code。无记录、过期或停用均拒绝；
/// 数据库错误向上返回，调用方不得降级为允许。
pub async fn authorize_app<C: ConnectionTrait>(
    db: &C,
    actor: &ActorContext,
    app_code: &str,
    now_ms: i64,
) -> Result<(), WorkflowError> {
    let subjects: Vec<String> = actor.subjects.iter().cloned().collect();
    if subjects.is_empty() {
        return Err(WorkflowError::AppDomainForbidden(app_code.into()));
    }
    let granted = smw_app_grant::Entity::find()
        .filter(smw_app_grant::Column::AppCode.eq(app_code))
        .filter(smw_app_grant::Column::Subject.is_in(subjects))
        .filter(active_now(now_ms))
        .one(db)
        .await?;
    if granted.is_none() {
        return Err(WorkflowError::AppDomainForbidden(app_code.into()));
    }
    Ok(())
}

/// 跨应用子流程必须命中调用方、源流程和目标流程白名单。同应用调用不需要
/// 此授权；`source_process_key`/`target_process_key` 的 `*` 仅用于明确配置
/// 某应用下全部流程，不做其他模式匹配。
#[allow(clippy::too_many_arguments)]
pub async fn authorize_subprocess<C: ConnectionTrait>(
    db: &C,
    caller_subjects: &[String],
    source_app_code: &str,
    source_process_key: &str,
    target_app_code: &str,
    target_process_key: &str,
    now_ms: i64,
) -> Result<(), WorkflowError> {
    if source_app_code == target_app_code {
        return Ok(());
    }
    if caller_subjects.is_empty() {
        return Err(WorkflowError::AppDomainForbidden("缺少可信调用主体".into()));
    }
    let allowed = smw_subprocess_grant::Entity::find()
        .filter(smw_subprocess_grant::Column::CallerSubject.is_in(caller_subjects.to_vec()))
        .filter(smw_subprocess_grant::Column::SourceAppCode.eq(source_app_code))
        .filter(smw_subprocess_grant::Column::SourceProcessKey.is_in([source_process_key, "*"]))
        .filter(smw_subprocess_grant::Column::TargetAppCode.eq(target_app_code))
        .filter(smw_subprocess_grant::Column::TargetProcessKey.is_in([target_process_key, "*"]))
        .filter(smw_subprocess_grant::Column::Enabled.eq(true))
        .filter(
            Condition::any()
                .add(smw_subprocess_grant::Column::ExpiresMs.is_null())
                .add(smw_subprocess_grant::Column::ExpiresMs.gt(now_ms)),
        )
        .one(db)
        .await?;
    if allowed.is_none() {
        return Err(WorkflowError::AppDomainForbidden(format!(
            "子流程调用 {source_app_code}/{source_process_key} -> {target_app_code}/{target_process_key} 未获授权"
        )));
    }
    Ok(())
}
