use arc_swap::ArcSwapOption;
use idworker::IdWorkerConfig;
use robotech::api_client::ApiClientConfig;
use robotech::db::DbConnConfig;
use robotech::mq::nats::NatsConfig;
use robotech::redis::RedisConfig;
use robotech::web::WebServerConfig;
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Arc;

pub const DEFAULT_PROFILE: &str = "prod";
pub const ALLOWED_PROFILES: [&str; 3] = ["dev", "test", "prod"];

static APP_PROFILE: ArcSwapOption<String> = ArcSwapOption::const_empty();

pub fn set_app_profile(profile: Option<&str>) {
    APP_PROFILE.store(Some(Arc::new(
        profile.unwrap_or(DEFAULT_PROFILE).trim().to_string(),
    )));
}

pub fn profile_name() -> String {
    APP_PROFILE
        .load_full()
        .map(|profile| (*profile).clone())
        .unwrap_or_else(|| DEFAULT_PROFILE.to_string())
}

pub fn is_dev_profile() -> bool {
    profile_name() == "dev"
}

/// SMW 服务配置。执行器、计时器和保留策略在后续任务中按段增加，
/// 每段均提供默认值，保证最小本地配置可启动。
#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "kebab-case")]
pub struct AppConfig {
    #[serde(default)]
    pub profile: Option<String>,
    pub db: DbConnConfig,
    #[serde(default = "WebServerConfig::default")]
    pub web: WebServerConfig,
    #[serde(default = "IdWorkerConfig::default")]
    pub id_worker: IdWorkerConfig,
    #[serde(default)]
    pub redis: Option<RedisConfig>,
    /// 仅在 worker.nats-publisher-enabled=true 时初始化，避免纯 HTTP/Rust
    /// 动作部署被迫依赖 NATS。
    #[serde(default)]
    pub nats: Option<NatsConfig>,
    #[serde(default)]
    pub worker: WorkerConfig,
    #[serde(default)]
    pub auth: AuthConfig,
    #[serde(default)]
    pub subject: SubjectConfig,
    /// API 客户端设置（键名即客户端编码）。催办登记模板要用 `msg`。
    #[serde(default)]
    pub api: HashMap<String, ApiClientConfig>,
    /// 催办通知（发到消息中心）。默认关闭：不开时 remind 只记录不投递。
    #[serde(default)]
    pub notify: NotifyConfig,
    /// 表单附件（存 OSS）。只有配置了 `[api.oss]` 时上传/下载接口才可用。
    #[serde(default)]
    pub file: FileConfig,
}

/// 表单附件配置。
///
/// 附件本体存 `oss-rs`，smw 表单里只落对象引用；bucket 与大小上限在这里定。
#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "kebab-case")]
pub struct FileConfig {
    /// OSS bucket，缺省 `smw`。
    #[serde(default = "default_file_bucket")]
    pub bucket: String,
    /// 单个附件上限（字节），缺省 20MB。
    #[serde(default = "default_file_max_bytes")]
    pub max_bytes: u64,
}

fn default_file_bucket() -> String {
    "smw".into()
}

fn default_file_max_bytes() -> u64 {
    20 * 1024 * 1024
}

impl Default for FileConfig {
    fn default() -> Self {
        Self {
            bucket: default_file_bucket(),
            max_bytes: default_file_max_bytes(),
        }
    }
}

/// 催办通知配置：smw 只负责把「催办」这个业务事件发到消息中心，
/// 文案模板、投递目标与渠道都在消息中心侧配置。
///
/// 打开后必须同时给出 `[nats]`：msg-pub 走 robotech 的全局 NATS 客户端发布。
#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "kebab-case")]
pub struct NotifyConfig {
    #[serde(default)]
    pub enabled: bool,
    /// 目标消息队列 subject，必须是消息中心登记过的队列。
    /// 缺省 `msg.message.normal`——消息中心启动时保底建好的那个。
    #[serde(default = "default_notify_subject")]
    pub subject: String,
    /// 催办事件编码，消息中心按它查模板。
    #[serde(default = "default_notify_event_code")]
    pub event_code: String,
    /// 模板编码：只有「事件编码」和「模板编码」不一致时才需要给。
    #[serde(default)]
    pub template_code: Option<String>,
    /// 是否把队列/来源/类别/模板登记到消息中心。
    ///
    /// 不给时跟随 `enabled`。拆开是为了分批上线：先 `register = true` 把模板
    /// 登记上去、让运营配好投递目标，再开 `enabled` 真正发通知。
    #[serde(default)]
    pub register: Option<bool>,
    /// 事件来源编码（`msg_event_source.code`），缺省 `smw`。
    #[serde(default)]
    pub source_code: Option<String>,
    /// 消息分类编码（`msg_message_category.code`），缺省 `normal`（普通消息）。
    #[serde(default)]
    pub category_code: Option<String>,
}

fn default_notify_subject() -> String {
    "msg.message.normal".into()
}

fn default_notify_event_code() -> String {
    "smw.task.remind".into()
}

impl Default for NotifyConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            subject: default_notify_subject(),
            event_code: default_notify_event_code(),
            template_code: None,
            register: None,
            source_code: None,
            category_code: None,
        }
    }
}

/// 可信主体配置：决定“角色与组织候选任务”能否落到当前用户。
///
/// 默认 `user-only`，只信任用户本人，此时派给角色/组织的任务不会出现在本人
/// 待办里。接入 ADM 后由只读连接展开角色、组建（含上级组织）。
#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "kebab-case")]
pub struct SubjectConfig {
    /// 主体提供者：`user-only`（默认）或 `adm`。
    #[serde(default = "default_subject_provider")]
    pub provider: String,
    /// ADM 库只读连接串；`provider=adm` 时必填，账号不得有写权限。
    #[serde(default)]
    pub adm_url: Option<String>,
    /// 本地缓存有效期；多副本部署时请控制在可接受的最终一致窗口内。
    #[serde(default = "default_subject_cache_ttl_ms")]
    pub cache_ttl_ms: u64,
    /// 单进程缓存的用户条数上限，超出后先清过期项，仍超出则整体清空。
    #[serde(default = "default_subject_cache_capacity")]
    pub cache_capacity: usize,
    /// ADM 查询失败时允许继续使用过期缓存的最长时间；0 表示失败即报错。
    #[serde(default = "default_subject_stale_on_error_ms")]
    pub stale_on_error_ms: u64,
    /// 是否把本人所在组织的全部上级组织也计入主体（部门负责人看下级提交）。
    #[serde(default = "default_true")]
    pub include_org_ancestors: bool,
    /// 动态主体 `org_leader` 对应的「部门主管」角色 ID（ADM 角色分组「岗位」下的角色）。
    ///
    /// 不配时 `org_leader` 表达式在发起实例那一步报错（明确提示未配置），
    /// 而不是静默生成无人可办的任务。定义里写 `org_leader:<角色ID>` 可绕开本配置。
    #[serde(default)]
    pub org_leader_role_id: Option<i64>,
}

fn default_subject_provider() -> String {
    "user-only".into()
}
fn default_subject_cache_ttl_ms() -> u64 {
    30_000
}
fn default_subject_cache_capacity() -> usize {
    20_000
}
fn default_subject_stale_on_error_ms() -> u64 {
    600_000
}
fn default_true() -> bool {
    true
}

impl Default for SubjectConfig {
    fn default() -> Self {
        Self {
            provider: default_subject_provider(),
            adm_url: None,
            cache_ttl_ms: default_subject_cache_ttl_ms(),
            cache_capacity: default_subject_cache_capacity(),
            stale_on_error_ms: default_subject_stale_on_error_ms(),
            include_org_ancestors: true,
            org_leader_role_id: None,
        }
    }
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "kebab-case")]
pub struct AuthConfig {
    /// 允许的网关服务 code；默认空，即不接受任何 `service:<code>`。
    #[serde(default)]
    pub trusted_services: Vec<String>,
    /// 读取网关共享密钥的环境变量名，避免把密钥写入 TOML。
    #[serde(default = "default_gateway_service_token_env")]
    pub gateway_service_token_env: String,
}

fn default_gateway_service_token_env() -> String {
    crate::web::auth::DEFAULT_GATEWAY_SERVICE_TOKEN_ENV.into()
}

impl Default for AuthConfig {
    fn default() -> Self {
        Self {
            trusted_services: Vec::new(),
            gateway_service_token_env: default_gateway_service_token_env(),
        }
    }
}

/// 后台执行器配置。默认值保证本地最小配置即可恢复持久化计时器；
/// 多副本部署时各实例使用相同数据库，租约负责互斥。
#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "kebab-case")]
pub struct WorkerConfig {
    #[serde(default = "default_worker_enabled")]
    pub enabled: bool,
    #[serde(default = "default_timer_scan_interval_ms")]
    pub timer_scan_interval_ms: u64,
    #[serde(default = "default_timer_batch_size")]
    pub timer_batch_size: u64,
    #[serde(default = "default_timer_lease_ms")]
    pub timer_lease_ms: u64,
    #[serde(default = "default_timer_recovery_batch_size")]
    pub timer_recovery_batch_size: u64,
    #[serde(default = "default_action_batch_size")]
    pub action_batch_size: u64,
    #[serde(default = "default_action_lease_ms")]
    pub action_lease_ms: u64,
    #[serde(default)]
    pub action_app_code: Option<String>,
    #[serde(default)]
    pub nats_publisher_enabled: bool,
    #[serde(default)]
    pub nats_command_consumer_enabled: bool,
    #[serde(default = "default_nats_command_stream")]
    pub nats_command_stream: String,
    #[serde(default = "default_nats_command_subject")]
    pub nats_command_subject: String,
    #[serde(default = "default_nats_command_durable")]
    pub nats_command_durable: String,
    #[serde(default = "default_nats_command_dlq_stream")]
    pub nats_command_dlq_stream: String,
    #[serde(default = "default_nats_command_dlq_subject")]
    pub nats_command_dlq_subject: String,
    #[serde(default = "default_nats_command_max_deliver")]
    pub nats_command_max_deliver: i64,
    #[serde(default = "default_stuck_instance_ms")]
    pub stuck_instance_ms: i64,
    #[serde(default)]
    pub retention: RetentionConfig,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "kebab-case")]
pub struct RetentionConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_retention_scan_interval_ms")]
    pub scan_interval_ms: u64,
    #[serde(default = "default_retention_batch_size")]
    pub batch_size: u64,
    #[serde(default = "default_retention_max_batches")]
    pub max_batches_per_run: usize,
    #[serde(default = "default_history_retention_ms")]
    pub history_retention_ms: i64,
    #[serde(default = "default_audit_retention_ms")]
    pub audit_retention_ms: i64,
    #[serde(default = "default_job_retention_ms")]
    pub job_retention_ms: i64,
    #[serde(default = "default_command_retention_ms")]
    pub command_retention_ms: i64,
}

impl Default for RetentionConfig {
    fn default() -> Self {
        let policy = smw_runtime::retention::RetentionPolicy::default();
        Self {
            enabled: false,
            scan_interval_ms: default_retention_scan_interval_ms(),
            batch_size: policy.batch_size,
            max_batches_per_run: policy.max_batches_per_run,
            history_retention_ms: policy.history_retention_ms,
            audit_retention_ms: policy.audit_retention_ms,
            job_retention_ms: policy.job_retention_ms,
            command_retention_ms: policy.command_retention_ms,
        }
    }
}

fn default_retention_scan_interval_ms() -> u64 {
    3_600_000
}
fn default_retention_batch_size() -> u64 {
    200
}
fn default_retention_max_batches() -> usize {
    10
}
fn default_history_retention_ms() -> i64 {
    30 * 24 * 60 * 60 * 1_000
}
fn default_audit_retention_ms() -> i64 {
    90 * 24 * 60 * 60 * 1_000
}
fn default_job_retention_ms() -> i64 {
    30 * 24 * 60 * 60 * 1_000
}
fn default_command_retention_ms() -> i64 {
    30 * 24 * 60 * 60 * 1_000
}

impl Default for WorkerConfig {
    fn default() -> Self {
        Self {
            enabled: default_worker_enabled(),
            timer_scan_interval_ms: default_timer_scan_interval_ms(),
            timer_batch_size: default_timer_batch_size(),
            timer_lease_ms: default_timer_lease_ms(),
            timer_recovery_batch_size: default_timer_recovery_batch_size(),
            action_batch_size: default_action_batch_size(),
            action_lease_ms: default_action_lease_ms(),
            action_app_code: None,
            nats_publisher_enabled: false,
            nats_command_consumer_enabled: false,
            nats_command_stream: default_nats_command_stream(),
            nats_command_subject: default_nats_command_subject(),
            nats_command_durable: default_nats_command_durable(),
            nats_command_dlq_stream: default_nats_command_dlq_stream(),
            nats_command_dlq_subject: default_nats_command_dlq_subject(),
            nats_command_max_deliver: default_nats_command_max_deliver(),
            stuck_instance_ms: default_stuck_instance_ms(),
            retention: RetentionConfig::default(),
        }
    }
}

fn default_worker_enabled() -> bool {
    true
}
fn default_timer_scan_interval_ms() -> u64 {
    1_000
}
fn default_timer_batch_size() -> u64 {
    50
}
fn default_timer_lease_ms() -> u64 {
    30_000
}
fn default_timer_recovery_batch_size() -> u64 {
    100
}
fn default_action_batch_size() -> u64 {
    20
}
fn default_action_lease_ms() -> u64 {
    60_000
}
fn default_stuck_instance_ms() -> i64 {
    10 * 60_000
}
fn default_nats_command_stream() -> String {
    "SMW_COMMANDS".into()
}
fn default_nats_command_subject() -> String {
    "smw.commands.>".into()
}
fn default_nats_command_durable() -> String {
    "smw-commands".into()
}
fn default_nats_command_dlq_stream() -> String {
    "SMW_COMMAND_DLQ".into()
}
fn default_nats_command_dlq_subject() -> String {
    "smw.command-dlq".into()
}
fn default_nats_command_max_deliver() -> i64 {
    20
}

/// 判断具体 DLQ subject 是否可能落入命令订阅。仅用于启动配置防回环；
/// 支持 NATS 的 `*`（单层）和 `>`（剩余层）通配符。
pub fn subject_matches(filter: &str, subject: &str) -> bool {
    let filter_tokens: Vec<&str> = filter.split('.').collect();
    let subject_tokens: Vec<&str> = subject.split('.').collect();
    fn matches(filter: &[&str], subject: &[&str]) -> bool {
        match filter.first() {
            None => subject.is_empty(),
            Some(&">") => filter.len() == 1,
            Some(&"*") => !subject.is_empty() && matches(&filter[1..], &subject[1..]),
            Some(token) => subject.first() == Some(token) && matches(&filter[1..], &subject[1..]),
        }
    }
    matches(&filter_tokens, &subject_tokens)
}

fn subject_may_overlap(command_filter: &str, dlq_subject: &str) -> bool {
    subject_matches(command_filter.trim(), dlq_subject.trim())
}

impl AppConfig {
    pub fn profile_name(&self) -> &str {
        self.profile
            .as_deref()
            .map(str::trim)
            .filter(|profile| !profile.is_empty())
            .unwrap_or(DEFAULT_PROFILE)
    }

    pub fn is_dev(&self) -> bool {
        self.profile_name() == "dev"
    }
}

/// 校验可信主体配置：提供者取值、ADM 连接串与缓存边界。
pub fn validate_subject_config(config: &SubjectConfig) -> Result<(), String> {
    match config.provider.trim().to_ascii_lowercase().as_str() {
        "user-only" => Ok(()),
        "adm" => {
            if config
                .adm_url
                .as_deref()
                .map(str::trim)
                .filter(|url| !url.is_empty())
                .is_none()
            {
                return Err("subject.provider=adm 时必须配置 subject.adm-url".into());
            }
            if config.cache_ttl_ms == 0 {
                return Err("subject.cache-ttl-ms 必须大于 0，否则每次请求都会压到 ADM 库".into());
            }
            if config.cache_capacity == 0 {
                return Err("subject.cache-capacity 必须大于 0".into());
            }
            Ok(())
        }
        other => Err(format!(
            "subject.provider={other} 不受支持：只能是 user-only 或 adm"
        )),
    }
}

pub fn validate_app_config(config: &AppConfig) -> Result<(), String> {
    let profile = config.profile_name();
    if !ALLOWED_PROFILES.contains(&profile) {
        return Err(format!(
            "profile={profile} 不是受支持的运行环境（{}）：应通过 APP_PROFILE 指定",
            ALLOWED_PROFILES.join(" / ")
        ));
    }
    for service in &config.auth.trusted_services {
        if crate::web::auth::normalize_service_code(service).is_none() {
            return Err(format!(
                "auth.trusted-services 中的服务 code 不合法: {service:?}"
            ));
        }
    }
    let token_env = config.auth.gateway_service_token_env.trim();
    if token_env.is_empty()
        || !token_env
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
    {
        return Err("auth.gateway-service-token-env 必须是合法环境变量名".into());
    }
    if !config.auth.trusted_services.is_empty()
        && profile != "dev"
        && std::env::var(token_env)
            .map(|token| token.len() < 32)
            .unwrap_or(true)
    {
        return Err(format!(
            "已配置可信服务身份，但 {token_env} 缺失或短于 32 字节；拒绝以未认证服务模式启动"
        ));
    }
    validate_subject_config(&config.subject)?;
    if config.notify.enabled {
        if config.nats.is_none() {
            return Err("notify.enabled=true 时必须配置 [nats]：催办经消息中心发布".into());
        }
        if config.notify.subject.trim().is_empty() || config.notify.event_code.trim().is_empty() {
            return Err("notify.subject 与 notify.event-code 不能为空".into());
        }
    }
    // 登记模板同样要走消息中心的 HTTP 接口（[api.msg] + 服务发现），
    // 所以只要登记就要有客户端配置；否则启动时才发现「没配 api」，
    // 模板永远登记不上，催办消息进死信。
    if config.notify.register.unwrap_or(config.notify.enabled) && !config.api.contains_key("msg") {
        return Err("notify 登记消息中心模板时必须配置 [api.msg]（消息中心 API 客户端）".into());
    }
    if config.worker.timer_scan_interval_ms == 0 || config.worker.timer_batch_size == 0 {
        return Err("worker.timer-scan-interval-ms 和 timer-batch-size 必须大于 0".into());
    }
    if config.worker.timer_lease_ms == 0 || config.worker.timer_recovery_batch_size == 0 {
        return Err("worker.timer-lease-ms 和 timer-recovery-batch-size 必须大于 0".into());
    }
    if config.worker.action_batch_size == 0 || config.worker.action_lease_ms == 0 {
        return Err("worker.action-batch-size 和 action-lease-ms 必须大于 0".into());
    }
    if (config.worker.nats_publisher_enabled || config.worker.nats_command_consumer_enabled)
        && config.nats.is_none()
    {
        return Err("启用 NATS 动作发布或命令消费时必须提供 [nats] 配置".into());
    }
    if config.worker.nats_command_consumer_enabled {
        let worker = &config.worker;
        if worker.nats_command_stream.trim().is_empty()
            || worker.nats_command_subject.trim().is_empty()
            || worker.nats_command_durable.trim().is_empty()
            || worker.nats_command_dlq_stream.trim().is_empty()
            || worker.nats_command_dlq_subject.trim().is_empty()
        {
            return Err("NATS 命令 stream/subject/durable 及 DLQ stream/subject 不能为空".into());
        }
        if worker.nats_command_max_deliver <= 0 {
            return Err("nats-command-max-deliver 必须大于 0".into());
        }
        if subject_may_overlap(
            &worker.nats_command_subject,
            &worker.nats_command_dlq_subject,
        ) {
            return Err(
                "nats-command-dlq-subject 不能被 nats-command-subject 匹配，避免死信回环".into(),
            );
        }
    }
    let retention = &config.worker.retention;
    if retention.enabled
        && (retention.scan_interval_ms == 0
            || retention.batch_size == 0
            || retention.max_batches_per_run == 0
            || retention.history_retention_ms < 0
            || retention.audit_retention_ms < 0
            || retention.job_retention_ms < 0
            || retention.command_retention_ms < 0)
    {
        return Err("worker.retention 的扫描间隔、批次和保留天数配置不合法".into());
    }
    if config.is_dev() {
        tracing::warn!(
            "profile=dev：smw 不做登录校验，所有请求的操作人固定为 user_id=0，禁止用于生产"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::subject_matches;

    #[test]
    fn nats_subject_matching_handles_wildcards() {
        assert!(subject_matches("smw.commands.>", "smw.commands.app.start"));
        assert!(subject_matches("smw.commands.*", "smw.commands.app"));
        assert!(!subject_matches("smw.commands.*", "smw.commands.app.start"));
        assert!(!subject_matches("smw.commands.>", "smw.command-dlq"));
        assert!(subject_matches("smw.>", "smw.command-dlq"));
        assert!(!subject_matches("smw.commands.app", "smw.commands.other"));
    }
}
