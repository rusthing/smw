//! 长期委托规则：代理人在生效区间内可看到并办理被代理人的候选任务。
//!
//! 委托不改写任务主体、不写 `delegation:` 主体令牌，也不落任务快照：
//! 匹配按请求时刻与任务作用域（`app_code`、`process_key`）实时判定，
//! 因此到期或停用后立即失效，且不需要回滚任何任务行。谁实际办理由
//! `smw_task_subject.responded_by` 与 `smw_task.handled_by` 记录。

use sea_orm::sea_query::{Alias, Condition, Expr, Query, SelectStatement, SimpleExpr};
use sea_orm::{ColumnTrait, ConnectionTrait, EntityTrait, ExprTrait, QueryFilter};
use smw_api::mo::{smw_delegate_rule, smw_task, smw_task_subject};

use crate::error::WorkflowError;
use crate::task_ops::subject_kind_name;

/// 规则作用域是否覆盖任务：空或未设置表示不限应用/流程。
fn scope_matches(scope: Option<&str>, actual: &str) -> bool {
    match scope.map(str::trim) {
        None | Some("") => true,
        Some(scope) => scope == actual,
    }
}

/// 规则在 `now_ms` 是否覆盖该任务：启用、区间左闭右开、应用与流程都放行。
///
/// 区间右开是刻意的：委托到期时刻本身不再生效，避免与“回到自己办理”的
/// 时间点重叠而出现两个人都能签的窗口。
pub fn rule_applies(
    rule: &smw_delegate_rule::Model,
    app_code: &str,
    process_key: &str,
    now_ms: i64,
) -> bool {
    rule.enabled
        && now_ms >= rule.start_ms
        && now_ms < rule.end_ms
        && scope_matches(rule.app_code.as_deref(), app_code)
        && scope_matches(rule.process_key.as_deref(), process_key)
}

/// 读取代理人在 `now_ms` 生效的全部规则；过期与停用规则不返回。
pub async fn active_rules_for_delegatee<C: ConnectionTrait>(
    db: &C,
    delegatee_id: i64,
    now_ms: i64,
) -> Result<Vec<smw_delegate_rule::Model>, WorkflowError> {
    Ok(smw_delegate_rule::Entity::find()
        .filter(smw_delegate_rule::Column::DelegateeId.eq(delegatee_id))
        .filter(smw_delegate_rule::Column::Enabled.eq(true))
        .filter(smw_delegate_rule::Column::StartMs.lte(now_ms))
        .filter(smw_delegate_rule::Column::EndMs.gt(now_ms))
        .all(db)
        .await?)
}

/// 从任务当前候选主体里找出可作为被代理人的用户：只认 `user:` 类候选，
/// 且该任务确实落在某个生效规则的范围内。
pub fn matching_delegator(
    rules: &[smw_delegate_rule::Model],
    subjects: &[smw_task_subject::Model],
    app_code: &str,
    process_key: &str,
    now_ms: i64,
) -> Option<i64> {
    subjects
        .iter()
        .filter(|subject| subject.is_current && matches!(subject.subject_status, 1 | 2))
        .filter(|subject| subject_kind_name(subject.subject_kind) == "user")
        .filter_map(|subject| subject.subject_id.trim().parse::<i64>().ok())
        .find(|delegator_id| {
            rules.iter().any(|rule| {
                rule.delegator_id == *delegator_id
                    && rule_applies(rule, app_code, process_key, now_ms)
            })
        })
}

/// 代理人能否凭长期委托办理该任务；返回命中的被代理人 ID 供审计说明。
pub async fn can_act_for_task<C: ConnectionTrait>(
    db: &C,
    user_id: i64,
    app_code: &str,
    process_key: &str,
    subjects: &[smw_task_subject::Model],
    now_ms: i64,
) -> Result<Option<i64>, WorkflowError> {
    if user_id <= 0 {
        return Ok(None);
    }
    let rules = active_rules_for_delegatee(db, user_id, now_ms).await?;
    if rules.is_empty() {
        return Ok(None);
    }
    Ok(matching_delegator(
        &rules,
        subjects,
        app_code,
        process_key,
        now_ms,
    ))
}

/// 待办查询用的被代理人 ID 子查询：与 `smw_task` 行按作用域相关。
///
/// `smw_task_subject.subject_id` 是字符串，这里把 `delegator_id` 转成 varchar
/// 再参与 `IN`，避免在 SQL 里对候选主体做隐式数字转换。
pub fn delegator_ids_subquery(user_id: i64, now_ms: i64) -> SelectStatement {
    let delegator: SimpleExpr = Expr::col((
        smw_delegate_rule::Entity,
        smw_delegate_rule::Column::DelegatorId,
    ))
    .cast_as(Alias::new("varchar"));
    let mut query = Query::select();
    query.expr_as(delegator, Alias::new("delegator_id"));
    query.from(smw_delegate_rule::Entity);
    query.and_where(smw_delegate_rule::Column::DelegateeId.eq(user_id));
    query.and_where(smw_delegate_rule::Column::Enabled.eq(true));
    query.and_where(smw_delegate_rule::Column::StartMs.lte(now_ms));
    query.and_where(smw_delegate_rule::Column::EndMs.gt(now_ms));
    for (scope, actual) in [
        (
            smw_delegate_rule::Column::AppCode,
            smw_task::Column::AppCode,
        ),
        (
            smw_delegate_rule::Column::ProcessKey,
            smw_task::Column::ProcessKey,
        ),
    ] {
        // 空串与 NULL 一样表示不限；否则必须与任务行的同名字段一致。
        query.cond_where(
            Condition::any()
                .add(
                    Condition::any()
                        .add(Expr::col((smw_delegate_rule::Entity, scope)).is_null())
                        .add(Expr::col((smw_delegate_rule::Entity, scope)).eq("")),
                )
                .add(
                    Expr::col((smw_delegate_rule::Entity, scope))
                        .equals((smw_task::Entity, actual)),
                ),
        );
    }
    query
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(
        delegator_id: i64,
        app_code: Option<&str>,
        process_key: Option<&str>,
        start_ms: i64,
        end_ms: i64,
    ) -> smw_delegate_rule::Model {
        smw_delegate_rule::Model {
            id: 1,
            delegator_id,
            delegatee_id: 9,
            app_code: app_code.map(str::to_owned),
            process_key: process_key.map(str::to_owned),
            start_ms,
            end_ms,
            enabled: true,
            reason: "年假".into(),
            ..Default::default()
        }
    }

    fn subject(kind: i16, id: &str) -> smw_task_subject::Model {
        smw_task_subject::Model {
            id: 1,
            task_id: 1,
            subject_kind: kind,
            subject_id: id.to_owned(),
            round_no: 1,
            subject_status: 1,
            is_current: true,
            resolution_source: 1,
            ..Default::default()
        }
    }

    #[test]
    fn window_is_left_closed_and_right_open() {
        let rule = rule(7, None, None, 1_000, 2_000);
        assert!(rule_applies(&rule, "oa", "leave", 1_000));
        assert!(rule_applies(&rule, "oa", "leave", 1_999));
        assert!(!rule_applies(&rule, "oa", "leave", 2_000));
        assert!(!rule_applies(&rule, "oa", "leave", 999));
    }

    #[test]
    fn disabled_rule_never_applies() {
        let mut rule = rule(7, None, None, 1_000, 2_000);
        rule.enabled = false;
        assert!(!rule_applies(&rule, "oa", "leave", 1_500));
    }

    #[test]
    fn empty_scope_means_every_app_and_process() {
        let wide = rule(7, None, None, 0, 10);
        let blank = rule(7, Some(""), Some("  "), 0, 10);
        for rule in [&wide, &blank] {
            assert!(rule_applies(rule, "oa", "leave", 5));
            assert!(rule_applies(rule, "dtw", "alarm", 5));
        }
    }

    #[test]
    fn scoped_rule_must_match_both_app_and_process() {
        let rule = rule(7, Some("oa"), Some("leave"), 0, 10);
        assert!(rule_applies(&rule, "oa", "leave", 5));
        assert!(!rule_applies(&rule, "oa", "expense", 5));
        assert!(!rule_applies(&rule, "dtw", "leave", 5));
    }

    #[test]
    fn only_current_user_candidates_can_be_delegated() {
        let rules = vec![rule(7, None, None, 0, 10)];
        let matched = matching_delegator(
            &rules,
            &[subject(2, "role-1"), subject(1, "7")],
            "oa",
            "leave",
            5,
        );
        assert_eq!(matched, Some(7));

        // 角色候选即使 ID 相同也不能当作被代理人。
        assert_eq!(
            matching_delegator(&rules, &[subject(2, "7")], "oa", "leave", 5),
            None
        );
    }

    #[test]
    fn non_current_or_finished_subject_is_ignored() {
        let rules = vec![rule(7, None, None, 0, 10)];
        let mut gone = subject(1, "7");
        gone.is_current = false;
        assert!(matching_delegator(&rules, &[gone], "oa", "leave", 5).is_none());

        let mut handled = subject(1, "7");
        handled.subject_status = 3;
        assert!(matching_delegator(&rules, &[handled], "oa", "leave", 5).is_none());
    }

    #[test]
    fn expired_rule_does_not_match() {
        let rules = vec![rule(7, None, None, 0, 10)];
        assert!(matching_delegator(&rules, &[subject(1, "7")], "oa", "leave", 10).is_none());
    }
}
