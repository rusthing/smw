//! 动态主体 `org_leader`：把"申请人所在组织的部门主管"解析成具体的人。
//!
//! OA 口径里审批人不是写死的账号，而是岗位：谁在那个部门当主管，谁就审。
//!
//! 事实源是 ADM 的 `adm_org_user_role`（组织 × 人 × 岗位 = 组织岗位任职）。
//! 早先用 `adm_role_user`（谁持有角色）× `adm_role_org_scope`（角色在哪些组织
//! 范围内生效）拼过一版，但那张模型里「人」与「组织」没有绑定关系，join 出来是
//! 「任何持有该角色的人 × 范围内任何组织」，一旦两个部门各配一个主管，两个人都会
//! 成为对方的候选人。组织岗位三元组才能表达「财务部主管只审财务部」。
//!
//! 这里只做三件事：
//!
//! 1. 取发起人所在的全部组织；
//! 2. 按 `adm_org.tree_code` 每 3 位一层向上逐级查找，取**最近**一个配了主管的组织，
//!    部门主管没配时自动落到上级组织的主管，符合组织审批的实际习惯；
//! 3. 剔除申请人本人——不允许自审自批；若该级只有本人，继续往上找。
//!
//! 找不到人不是"空候选"，而是配置缺失：直接报错，让发起动作失败并给出可读原因，
//! 比生成一张没人能办的单据要好。

use std::sync::Arc;

use async_trait::async_trait;
use sea_orm::{ConnectionTrait, DbBackend, DbConn, Statement, Value};
use smw_runtime::actor::{SubjectResolveRequest, TaskSubjectResolver};

/// 表达式：`org_leader`（部门主管角色取自配置）或 `org_leader:<角色ID>`（显式指定）。
pub const EXPRESSION: &str = "org_leader";

/// 组织行：只要层级编码与主键。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrgRow {
    pub id: i64,
    pub tree_code: String,
}

/// 组织目录：把 ADM 查询抽出来，解析算法本身可以在单测里用假实现跑。
#[async_trait]
pub trait OrgDirectory: Send + Sync {
    async fn orgs_of_user(&self, user_id: i64) -> anyhow::Result<Vec<OrgRow>>;
    /// 在 `own_tree` 自身或任一上级组织范围内、担任该岗位的人，返回（组织层级编码, 用户ID）。
    async fn leaders_in_scope(
        &self,
        role_id: i64,
        own_tree: &str,
    ) -> anyhow::Result<Vec<(String, i64)>>;
}

/// ADM 只读目录实现。
pub struct AdmDirectory {
    pool: Arc<DbConn>,
}

impl AdmDirectory {
    pub fn new(pool: Arc<DbConn>) -> Self {
        Self { pool }
    }
}

#[async_trait]
impl OrgDirectory for AdmDirectory {
    async fn orgs_of_user(&self, user_id: i64) -> anyhow::Result<Vec<OrgRow>> {
        let rows = self
            .pool
            .query_all_raw(Statement::from_sql_and_values(
                DbBackend::Postgres,
                "select o.id as id, o.tree_code as tree_code \
                   from adm_org_user ou \
                   join adm_org o on o.id = ou.org_id \
                  where ou.user_id = $1 and o.enabled = true \
                  order by o.tree_code",
                vec![Value::from(user_id)],
            ))
            .await?;
        rows.into_iter()
            .map(|row| {
                Ok(OrgRow {
                    id: row.try_get::<i64>("", "id")?,
                    tree_code: row.try_get::<String>("", "tree_code")?,
                })
            })
            .collect()
    }

    async fn leaders_in_scope(
        &self,
        role_id: i64,
        own_tree: &str,
    ) -> anyhow::Result<Vec<(String, i64)>> {
        // 只按 tree_code 前缀命中自身与上级组织，不把下级组织的负责人算进来：
        // 「上级审批」是本组织的负责人或更上级，下级没有审上级单据的口径。
        //
        // 岗位在岗关系直接读 `adm_org_user_role`，一个 (org, user, role) 三元组
        // 只对那一个组织生效；上面的前缀条件决定「本组织没人就找上级组织」。
        let rows = self
            .pool
            .query_all_raw(Statement::from_sql_and_values(
                DbBackend::Postgres,
                "select distinct o.tree_code as tree_code, ur.user_id as user_id \
                   from adm_org_user_role ur \
                   join adm_org o on o.id = ur.org_id and o.enabled = true \
                   join adm_user u on u.id = ur.user_id and u.enabled = true \
                  where ur.role_id = $1 and $2 like o.tree_code || '%' \
                  order by o.tree_code desc, ur.user_id",
                vec![Value::from(role_id), Value::from(own_tree)],
            ))
            .await?;
        rows.into_iter()
            .map(|row| Ok((row.try_get::<String>("", "tree_code")?, row.try_get::<i64>("", "user_id")?)))
            .collect()
    }
}

/// 从候选范围里挑出这一级的主管：取最近的范围，剔除申请人本人；
/// 该范围只有申请人本人时，退到再上一级。
pub fn pick_leaders(scopes: &[(String, i64)], initiator: i64) -> Vec<i64> {
    let mut sorted: Vec<&(String, i64)> = scopes.iter().collect();
    sorted.sort_by(|left, right| {
        right
            .0
            .len()
            .cmp(&left.0.len())
            .then_with(|| left.1.cmp(&right.1))
    });
    let mut cursor = 0;
    while cursor < sorted.len() {
        let len = sorted[cursor].0.len();
        let mut group: Vec<i64> = Vec::new();
        while cursor < sorted.len() && sorted[cursor].0.len() == len {
            if sorted[cursor].1 != initiator {
                group.push(sorted[cursor].1);
            }
            cursor += 1;
        }
        if !group.is_empty() {
            group.sort_unstable();
            group.dedup();
            return group;
        }
    }
    Vec::new()
}

/// `org_leader` 解析器。
pub struct OrgLeaderResolver {
    dir: Arc<dyn OrgDirectory>,
    role_id: i64,
}

impl OrgLeaderResolver {
    pub fn new(dir: Arc<dyn OrgDirectory>, role_id: i64) -> Self {
        Self { dir, role_id }
    }

    /// 解析表达式里的角色 ID：`org_leader` 用配置值，`org_leader:6` 用显式值。
    fn role_of(&self, expression: &str) -> anyhow::Result<i64> {
        let expression = expression.trim();
        if expression.eq_ignore_ascii_case(EXPRESSION) {
            return Ok(self.role_id);
        }
        let Some((name, arg)) = expression.split_once(':') else {
            anyhow::bail!(
                "不支持的动态主体表达式：{expression}（只支持 org_leader / org_leader:<角色ID>）"
            );
        };
        if !name.trim().eq_ignore_ascii_case(EXPRESSION) {
            anyhow::bail!("不支持的动态主体表达式：{expression}");
        }
        let role_id = arg
            .trim()
            .parse::<i64>()
            .map_err(|_| anyhow::anyhow!("org_leader 的角色 ID 不是数字：{expression}"))?;
        if role_id <= 0 {
            anyhow::bail!("org_leader 的角色 ID 必须为正数：{expression}");
        }
        Ok(role_id)
    }
}

#[async_trait]
impl TaskSubjectResolver for OrgLeaderResolver {
    async fn resolve(&self, request: &SubjectResolveRequest<'_>) -> anyhow::Result<Vec<String>> {
        let role_id = self.role_of(request.expression)?;
        let mut orgs = self.dir.orgs_of_user(request.initiator_id).await?;
        if orgs.is_empty() {
            anyhow::bail!(
                "发起人 user:{} 未归属任何组织，无法解析 {}：请先在 ADM 配置组织归属",
                request.initiator_id,
                request.expression
            );
        }
        // 兼岗时先看离自己最近的部门。
        orgs.sort_by(|left, right| {
            right
                .tree_code
                .len()
                .cmp(&left.tree_code.len())
                .then_with(|| left.tree_code.cmp(&right.tree_code))
        });
        for org in &orgs {
            let scopes = self.dir.leaders_in_scope(role_id, &org.tree_code).await?;
            let leaders = pick_leaders(&scopes, request.initiator_id);
            if !leaders.is_empty() {
                return Ok(leaders.into_iter().map(|id| format!("user:{id}")).collect());
            }
        }
        anyhow::bail!(
            "发起人所在组织链上没有可用的 {} 在岗人（岗位 {role_id}）：请检查 ADM 组织岗位任职",
            request.expression
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn org(id: i64, tree_code: &str) -> OrgRow {
        OrgRow {
            id,
            tree_code: tree_code.into(),
        }
    }

    /// 假目录：只按前缀过滤，不做库查询。
    struct FakeDir {
        orgs: Vec<OrgRow>,
        scopes: Vec<(String, i64)>,
    }

    #[async_trait]
    impl OrgDirectory for FakeDir {
        async fn orgs_of_user(&self, _user_id: i64) -> anyhow::Result<Vec<OrgRow>> {
            Ok(self.orgs.clone())
        }

        async fn leaders_in_scope(
            &self,
            _role_id: i64,
            own_tree: &str,
        ) -> anyhow::Result<Vec<(String, i64)>> {
            Ok(self
                .scopes
                .iter()
                .filter(|(scope, _)| own_tree.starts_with(scope.as_str()))
                .cloned()
                .collect())
        }
    }

    fn resolver(orgs: Vec<OrgRow>, scopes: Vec<(&'static str, i64)>) -> OrgLeaderResolver {
        OrgLeaderResolver::new(
            Arc::new(FakeDir {
                orgs,
                scopes: scopes.into_iter().map(|(t, id)| (t.to_string(), id)).collect(),
            }),
            6,
        )
    }

    fn request<'a>(expression: &'a str, initiator: i64) -> SubjectResolveRequest<'a> {
        SubjectResolveRequest {
            app_code: "smw_test",
            process_key: "leave-request",
            task_definition_id: "lead-approve",
            expression,
            instance_id: 1,
            initiator_id: initiator,
            business_key: Some("LEAVE-1"),
        }
    }

    #[test]
    fn expression_defaults_to_configured_role() {
        let resolver = resolver(vec![], vec![]);
        assert_eq!(resolver.role_of("org_leader").unwrap(), 6);
        assert_eq!(resolver.role_of(" org_leader:9 ").unwrap(), 9);
        assert!(resolver.role_of("org_leader:x").is_err());
        assert!(resolver.role_of("dept_manager").is_err());
    }

    #[tokio::test]
    async fn nearest_org_with_leader_wins() {
        // 本人挂在三级部门 001002003，只有二级组织配了主管。
        let resolver = resolver(vec![org(1, "001002003")], vec![("001002", 11)]);
        let subjects = resolver.resolve(&request("org_leader", 2)).await.unwrap();
        assert_eq!(subjects, vec!["user:11"]);
    }

    #[tokio::test]
    async fn own_org_beats_ancestor() {
        let resolver = resolver(
            vec![org(1, "001002003")],
            vec![("001002003", 12), ("001002", 11)],
        );
        let subjects = resolver.resolve(&request("org_leader", 2)).await.unwrap();
        assert_eq!(subjects, vec!["user:12"]);
    }

    #[tokio::test]
    async fn initiator_is_never_self_approved() {
        let resolver = resolver(
            vec![org(1, "001002003")],
            vec![("001002003", 2), ("001002", 11)],
        );
        // 本人是部门主管时不能自审，继续向上找到上级主管。
        let subjects = resolver.resolve(&request("org_leader", 2)).await.unwrap();
        assert_eq!(subjects, vec!["user:11"]);
    }

    #[tokio::test]
    async fn co_leaders_are_all_candidates() {
        let resolver = resolver(
            vec![org(1, "001002003")],
            vec![("001002003", 12), ("001002003", 13)],
        );
        let subjects = resolver.resolve(&request("org_leader", 2)).await.unwrap();
        assert_eq!(subjects, vec!["user:12", "user:13"]);
    }

    #[tokio::test]
    async fn missing_org_is_reported_not_silent() {
        let resolver = resolver(vec![], vec![]);
        let error = resolver
            .resolve(&request("org_leader", 2))
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("未归属任何组织"), "{error}");
    }

    #[tokio::test]
    async fn missing_leader_is_reported_not_silent() {
        let resolver = resolver(vec![org(1, "001002003")], vec![]);
        let error = resolver
            .resolve(&request("org_leader", 2))
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("没有可用的 org_leader 在岗人"), "{error}");
    }

    #[test]
    fn pick_prefers_deepest_scope() {
        let scopes = vec![
            ("001".to_string(), 21),
            ("001002".to_string(), 22),
        ];
        assert_eq!(pick_leaders(&scopes, 2), vec![22]);
    }
}
