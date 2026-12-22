//! ADM 主体提供者：把 ADM 中的用户关系展开为 smw 认可的主体令牌。
//!
//! 令牌格式与 [`smw_runtime::actor::candidate_subject`] 完全一致：
//! `user:<用户ID>`、`role:<角色ID>`、`org:<组织编码>`。其中
//!
//! * 角色按 `adm_role_user` 展开，只取 `enabled = true` 的角色；ADM 角色没有
//!   业务编码，因此使用稳定不变的角色 ID 作为主体标识。
//! * 组织按 `adm_org_user` 展开，取组织编码；默认连同全部上级组织一起计入，
//!   这样“派给某部门”的任务对其下级成员可见。
//! * 组织层级由 `adm_org.tree_code` 表达，每 3 位一层，与 ADM 数据范围口径一致。
//!
//! 本模块只读 ADM 库，`subject.adm-url` 应使用只读账号。查询结果按用户缓存
//! `cache-ttl-ms`；查询失败时允许继续使用过期不超过 `stale-on-error-ms` 的缓存，
//! 超过则报错而不是退回“只看得到自己”，避免待办静默变少。

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use sea_orm::{
    ConnectOptions, ConnectionTrait, Database, DbBackend, DbConn, QueryResult, Statement, Value,
};
use smw_runtime::actor::{ActorSubjectProvider, set_subject_provider, set_task_subject_resolver};
use tracing::{info, warn};

use crate::config::SubjectConfig;

/// 组织行：只保留层级与编码，编码允许为空时退回层级编码。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OrgRow {
    pub code: Option<String>,
    pub tree_code: String,
}

struct CacheEntry {
    loaded_at: Instant,
    subjects: Arc<BTreeSet<String>>,
}

/// ADM 主体提供者。
pub struct AdmSubjectProvider {
    pool: Arc<DbConn>,
    ttl: Duration,
    stale: Duration,
    capacity: usize,
    include_org_ancestors: bool,
    cache: RwLock<HashMap<u64, CacheEntry>>,
}

impl AdmSubjectProvider {
    pub fn new(
        pool: Arc<DbConn>,
        cache_ttl_ms: u64,
        cache_capacity: usize,
        stale_on_error_ms: u64,
        include_org_ancestors: bool,
    ) -> Self {
        Self {
            pool,
            ttl: Duration::from_millis(cache_ttl_ms),
            stale: Duration::from_millis(stale_on_error_ms),
            capacity: cache_capacity,
            include_org_ancestors,
            cache: RwLock::new(HashMap::new()),
        }
    }

    fn fresh(&self, user_id: u64) -> Option<Arc<BTreeSet<String>>> {
        let cache = self.cache.read().expect("主体缓存锁中毒");
        cache
            .get(&user_id)
            .filter(|entry| entry.loaded_at.elapsed() < self.ttl)
            .map(|entry| entry.subjects.clone())
    }

    fn stale(&self, user_id: u64) -> Option<Arc<BTreeSet<String>>> {
        let cache = self.cache.read().expect("主体缓存锁中毒");
        cache
            .get(&user_id)
            .filter(|entry| entry.loaded_at.elapsed() < self.ttl + self.stale)
            .map(|entry| entry.subjects.clone())
    }

    fn store(&self, user_id: u64, subjects: &BTreeSet<String>) {
        let mut cache = self.cache.write().expect("主体缓存锁中毒");
        if cache.len() >= self.capacity && !cache.contains_key(&user_id) {
            // 先淘汰过期项；仍满则整体清空，宁可多查一次 ADM 也不做复杂 LRU。
            cache.retain(|_, entry| entry.loaded_at.elapsed() < self.ttl);
            if cache.len() >= self.capacity {
                warn!(capacity = self.capacity, "主体缓存已满，整体清空后重建");
                cache.clear();
            }
        }
        cache.insert(
            user_id,
            CacheEntry {
                loaded_at: Instant::now(),
                subjects: Arc::new(subjects.clone()),
            },
        );
    }

    async fn query_subjects(&self, user_id: u64) -> anyhow::Result<BTreeSet<String>> {
        let user_value = Value::from(user_id as i64);
        let mut subjects = BTreeSet::from([format!("user:{user_id}")]);

        let roles = self
            .pool
            .query_all_raw(Statement::from_sql_and_values(
                DbBackend::Postgres,
                "select r.id as role_id \
                   from adm_role_user ru \
                   join adm_role r on r.id = ru.role_id \
                  where ru.user_id = $1 and r.enabled = true",
                vec![user_value.clone()],
            ))
            .await?;
        for role in roles {
            let role_id = role.try_get::<i64>("", "role_id")?;
            subjects.insert(format!("role:{role_id}"));
        }

        let owned = self
            .pool
            .query_all_raw(Statement::from_sql_and_values(
                DbBackend::Postgres,
                "select o.code as code, o.tree_code as tree_code \
                   from adm_org_user ou \
                   join adm_org o on o.id = ou.org_id \
                  where ou.user_id = $1 and o.enabled = true",
                vec![user_value],
            ))
            .await?;
        let owned = parse_org_rows(owned)?;
        if owned.is_empty() {
            return Ok(subjects);
        }

        let all = if self.include_org_ancestors {
            let rows = self
                .pool
                .query_all_raw(Statement::from_sql_and_values(
                    DbBackend::Postgres,
                    "select code as code, tree_code as tree_code from adm_org where enabled = true",
                    vec![],
                ))
                .await?;
            parse_org_rows(rows)?
        } else {
            Vec::new()
        };
        subjects.extend(org_tokens(&owned, &all, self.include_org_ancestors));
        Ok(subjects)
    }
}

#[async_trait]
impl ActorSubjectProvider for AdmSubjectProvider {
    async fn load_subjects(&self, user_id: u64) -> anyhow::Result<BTreeSet<String>> {
        if let Some(subjects) = self.fresh(user_id) {
            return Ok((*subjects).clone());
        }
        match self.query_subjects(user_id).await {
            Ok(subjects) => {
                self.store(user_id, &subjects);
                Ok(subjects)
            }
            Err(error) => {
                if let Some(stale) = self.stale(user_id) {
                    warn!(user_id, %error, "查询 ADM 主体失败，沿用过期缓存");
                    return Ok((*stale).clone());
                }
                Err(error)
            }
        }
    }
}

/// 解析组织行；`code` 为空时退回层级编码，避免主体令牌丢失。
fn parse_org_rows(rows: Vec<QueryResult>) -> anyhow::Result<Vec<OrgRow>> {
    rows.into_iter()
        .map(|row| {
            Ok(OrgRow {
                code: row.try_get::<Option<String>>("", "code")?,
                tree_code: row.try_get::<String>("", "tree_code")?,
            })
        })
        .collect()
}

/// 把本人所在组织展开成 `org:<编码>` 令牌。
///
/// `include_ancestors` 为真时，按 `tree_code` 每 3 位一层的口径补齐全部上级组织。
pub(crate) fn org_tokens(
    owned: &[OrgRow],
    all: &[OrgRow],
    include_ancestors: bool,
) -> BTreeSet<String> {
    let by_tree: HashMap<&str, &OrgRow> = all
        .iter()
        .map(|row| (row.tree_code.as_str(), row))
        .collect();
    let mut tokens = BTreeSet::new();
    for row in owned {
        tokens.insert(org_token(row));
        if !include_ancestors {
            continue;
        }
        let len = row.tree_code.len();
        for end in (3..len).step_by(3) {
            let prefix = &row.tree_code[..end];
            if let Some(ancestor) = by_tree.get(prefix) {
                tokens.insert(org_token(ancestor));
            }
        }
    }
    tokens
}

fn org_token(row: &OrgRow) -> String {
    match row.code.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
        Some(code) => format!("org:{code}"),
        None => format!("org:{}", row.tree_code.trim()),
    }
}

/// 按配置装配主体提供者。`user-only` 保持框架默认实现，不做任何改动。
pub async fn setup(config: &SubjectConfig) -> anyhow::Result<()> {
    let provider = config.provider.trim().to_ascii_lowercase();
    if provider == "user-only" || provider.is_empty() {
        info!("主体提供者=user-only：角色/组织候选任务不会出现在本人待办");
        return Ok(());
    }
    let url = config
        .adm_url
        .as_deref()
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .ok_or_else(|| anyhow::anyhow!("subject.provider=adm 时缺少 subject.adm-url"))?;
    let mut options = ConnectOptions::new(url.to_owned());
    options
        .max_connections(4)
        .min_connections(0)
        .connect_timeout(Duration::from_secs(5))
        .sqlx_logging(false);
    let pool = Database::connect(options)
        .await
        .map_err(|error| anyhow::anyhow!("连接 ADM 库失败：{error}"))?;
    let pool = Arc::new(pool);
    set_subject_provider(Arc::new(AdmSubjectProvider::new(
        pool.clone(),
        config.cache_ttl_ms,
        config.cache_capacity,
        config.stale_on_error_ms,
        config.include_org_ancestors,
    )));
    info!(
        cache_ttl_ms = config.cache_ttl_ms,
        include_org_ancestors = config.include_org_ancestors,
        "主体提供者=adm：角色与组织候选任务按 ADM 关系展开"
    );
    match config.org_leader_role_id {
        Some(role_id) => {
            let directory = Arc::new(crate::subject::org_leader::AdmDirectory::new(pool));
            set_task_subject_resolver(Some(Arc::new(
                crate::subject::org_leader::OrgLeaderResolver::new(directory, role_id),
            )));
            info!(
                role_id,
                "动态主体解析器=org_leader：部门主管按 ADM 组织岗位（组织 × 人 × 岗位）解析"
            );
        }
        None => {
            info!("未配置 subject.org-leader-role-id：org_leader 表达式会在发起实例时报错");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn org(code: &str, tree_code: &str) -> OrgRow {
        OrgRow {
            code: Some(code.to_owned()),
            tree_code: tree_code.to_owned(),
        }
    }

    #[test]
    fn 下级成员继承上级组织令牌() {
        let all = vec![
            org("HQ", "001"),
            org("RD", "001002"),
            org("RD_PLATFORM", "001002003"),
        ];
        let owned = vec![org("RD_PLATFORM", "001002003")];
        let tokens = org_tokens(&owned, &all, true);
        assert_eq!(
            tokens,
            BTreeSet::from([
                "org:HQ".to_owned(),
                "org:RD".to_owned(),
                "org:RD_PLATFORM".to_owned()
            ])
        );
    }

    #[test]
    fn 关闭上级展开时只含本人组织() {
        let all = vec![org("HQ", "001"), org("RD", "001002")];
        let owned = vec![org("RD", "001002")];
        assert_eq!(
            org_tokens(&owned, &all, false),
            BTreeSet::from(["org:RD".to_owned()])
        );
    }

    #[test]
    fn 组织编码为空时退回层级编码() {
        let owned = vec![OrgRow {
            code: None,
            tree_code: "001002".into(),
        }];
        assert_eq!(
            org_tokens(&owned, &[], false),
            BTreeSet::from(["org:001002".to_owned()])
        );
    }

    #[test]
    fn 缺失的上级组织被跳过() {
        let all = vec![org("HQ", "001"), org("RD", "001002")];
        let owned = vec![org("PLATFORM", "001002003")];
        // 上级层级在 ADM 里被删掉时只保留能解析到的祖先，不凭空造令牌
        let tokens = org_tokens(&owned, &[all[0].clone()], true);
        assert_eq!(
            tokens,
            BTreeSet::from(["org:PLATFORM".to_owned(), "org:HQ".to_owned()])
        );
    }
}
