//! 消息中心登记：让催办事件在消息中心有一份能渲染、能投递的模板。
//!
//! ## 为什么要在 smw 侧登记
//!
//! msg-svr 收到报文后按 `event_code`（或 `template_code`）去 `msg_message`
//! 里查模板，**查不到不会兜底**：消息被当作处理失败重投，最终堆进死信。
//! 所以「smw 打开催办通知」和「消息中心有这条模板」必须同时成立，缺一半就是
//! 一条永远投不出去的消息加一份越积越多的死信。
//!
//! 登记动作放在发布方，是这套体系既有的分工（报警中心同样在启动时把自己
//! 的三张表登记过去）：队列、来源、类别、模板都是「发布方知道自己要发什么」，
//! 而**投给谁**（`msg_message_target`）属于运营数据，留在消息中心配。
//!
//! ## 模板留空
//!
//! `title_template` / `content_template` / `ext_template` 一律登记为 NULL：
//! 催办的文案在 smw 侧就按 `labels` 组装好了（任务名、流程、到期时间都在），
//! 消息中心走「模板为 NULL 时用发布方给的标题与内容」这条分支即可。
//! 运营后续想在消息中心改文案，属于合法配置，这里不覆盖——只在首次登记时
//! 决定初始形态。
//!
//! ## 幂等
//!
//! 全部按编码判重：add 成功即新建；撞唯一键或返回其它失败形态时按编码回查，
//! 查到就复用（不覆盖运营改过的东西），查不到才算失败。进程每次重启都跑一遍，
//! 所以「曾经的登记失败」会在下一次重启自愈。

use msg_pub::dto::{
    MsgEventSourceAddDto, MsgEventSourceQueryDto, MsgMessageAddDto, MsgMessageCategoryAddDto,
    MsgMessageQueueAddDto, MsgMessageQueueQueryDto, MsgMessageQueryDto,
};
use msg_pub::{
    get_msg_api_client, MsgEventSourceApiClient, MsgMessageApiClient, MsgMessageCategoryApiClient,
    MsgMessageQueueApiClient,
};
use robotech::api::{U64, RO_CODE_WARNING_DUPLICATE_KEY};
use robotech::cst::user_id_cst::SYS_OPERATOR_USER_ID;
use robotech::dao::{FieldOp, SearchParams};
use tracing::{info, warn};

use crate::config::NotifyConfig;

/// 事件来源编码：消息中心按它把 smw 的事件归到一起。
pub const DEFAULT_SOURCE_CODE: &str = "smw";
/// 事件来源名称。
pub const SOURCE_NAME: &str = "工作流";
/// 消息类别编码：消息中心侧筛选「所有工作流消息」用。
pub const DEFAULT_CATEGORY_CODE: &str = "smw";
/// 消息类别名称。
pub const CATEGORY_NAME: &str = "工作流";
/// 消息类别备注。
pub const CATEGORY_REMARK: &str = "工作流引擎发出的业务事件（催办、超时升级等）";
/// 催办消息名称（`msg_message.name` 唯一）。
pub const REMIND_NAME: &str = "任务催办";
/// 催办消息备注。
/// 撤回通知名称（`msg_message.name` 唯一）。
pub const WITHDRAW_NAME: &str = "流程撤回通知";
/// 撤回通知备注。
pub const WITHDRAW_REMARK: &str = "发起人撤单后通知在途办理人；文案由工作流侧给出，模板留空";
/// 催办消息备注。
pub const REMIND_REMARK: &str = "待办任务被催办时通知承办人；文案由工作流侧给出，模板留空";

/// 是否需要登记：`notify.register` 显式给了就用它，否则跟随 `notify.enabled`。
///
/// 拆成两个开关是为了分批上线：先把模板登记上去（`register = true, enabled = false`），
/// 确认消息中心侧看得到、目标配得动，再打开 `enabled` 真正投递。
pub fn should_register(config: &NotifyConfig) -> bool {
    config.register.unwrap_or(config.enabled)
}

/// 消息中心按哪个编码查模板：配了 `template-code` 就是它，否则与事件编码一致。
pub fn template_code(config: &NotifyConfig) -> String {
    config
        .template_code
        .clone()
        .unwrap_or_else(|| config.event_code.clone())
}

fn source_code(config: &NotifyConfig) -> &str {
    config
        .source_code
        .as_deref()
        .unwrap_or(DEFAULT_SOURCE_CODE)
}

fn category_code(config: &NotifyConfig) -> &str {
    config
        .category_code
        .as_deref()
        .unwrap_or(DEFAULT_CATEGORY_CODE)
}

/// 全量登记：队列 → 来源 → 类别 → 模板，顺序即依赖顺序（模板要两个 ID）。
///
/// 返回 `Err` 时调用方只记录日志、不阻断启动：消息中心暂时不可达不该让工作流
/// 引擎起不来，登记会在下次重启时重试。
pub async fn register(config: &NotifyConfig) -> anyhow::Result<()> {
    let api = get_msg_api_client().map_err(|e| anyhow::anyhow!("消息中心客户端不可用: {e}"))?;

    ensure_queue(&api.message_queue, config).await?;
    let source_id = ensure_event_source(&api.event_source, source_code(config)).await?;
    let category_id = ensure_category(&api.message_category, category_code(config)).await?;
    ensure_message(
        &api.message,
        &template_code(config),
        REMIND_NAME,
        REMIND_REMARK,
        source_id,
        category_id,
    )
    .await?;
    // 撤回通知是独立事件：文案、目标、渠道都不同，模板分开登记。
    // 与催办共用同一个开关：`notify.enabled` 关着就都不投，登记照做。
    ensure_message(
        &api.message,
        crate::notify::withdraw::WITHDRAW_EVENT_CODE,
        WITHDRAW_NAME,
        WITHDRAW_REMARK,
        source_id,
        category_id,
    )
    .await?;

    info!(
        "工作流消息登记完成: remind={}, withdraw={}, queue={}",
        template_code(config),
        crate::notify::withdraw::WITHDRAW_EVENT_CODE,
        config.subject
    );
    Ok(())
}

/// # 登记发布队列
///
/// 默认队列 `msg.message.normal` 由 msg-svr 启动时保底创建，重复登记只会撞键；
/// 自定义 subject 必须登记，否则「发出去的 subject 没人订阅」。
async fn ensure_queue(
    api: &MsgMessageQueueApiClient,
    config: &NotifyConfig,
) -> anyhow::Result<()> {
    if config.subject == msg_pub::cst::MSG_MESSAGE_NORMAL_TOPIC {
        info!("使用消息中心默认队列，无需登记: {}", config.subject);
        return Ok(());
    }

    if !config.subject.starts_with("msg.message.") {
        warn!(
            "消息队列 {} 不符合 msg.message.* 约定，消息中心可能订阅不到",
            config.subject
        );
    }

    let add = MsgMessageQueueAddDto {
        code: Some(config.subject.clone()),
        name: Some("工作流事件队列".to_string()),
        // 与 smw 发布时用的 PublishMode::Persistent 对齐：
        // 发布端等 ACK、消费端也必须按持久化队列消费，否则消息会静默丢。
        persisted: Some(true),
        remark: Some(Some("工作流引擎发布业务事件用".to_string())),
        _current_user_id: U64(SYS_OPERATOR_USER_ID),
        ..Default::default()
    };

    match api.add(&add).await {
        Ok(ro) if ro.is_ok() => {
            info!("登记消息队列成功: {}", config.subject);
            Ok(())
        }
        Ok(ro) if ro.is_warn_code(RO_CODE_WARNING_DUPLICATE_KEY) => {
            info!("消息队列已登记: {}", config.subject);
            Ok(())
        }
        Ok(ro) => {
            // 撞 name 之类的唯一键不一定映射成重复码，按编码回查兜底
            if queue_exists(api, &config.subject).await? {
                info!("消息队列已存在（add 返回 {ro:?}）: {}", config.subject);
                Ok(())
            } else {
                anyhow::bail!("消息队列 {} 登记失败: {ro:?}", config.subject)
            }
        }
        Err(e) => {
            if queue_exists(api, &config.subject).await? {
                warn!("消息队列 {} 登记请求失败但已存在: {e}", config.subject);
                Ok(())
            } else {
                anyhow::bail!("消息队列 {} 登记失败: {e}", config.subject)
            }
        }
    }
}

async fn queue_exists(api: &MsgMessageQueueApiClient, code: &str) -> anyhow::Result<bool> {
    let query = MsgMessageQueueQueryDto {
        code: Some(code.to_string()),
        ..Default::default()
    };
    let ro = api
        .get_by_query_dto(&query, SYS_OPERATOR_USER_ID)
        .await
        .map_err(|e| anyhow::anyhow!("查询消息队列 {code} 失败: {e}"))?;
    if !ro.is_ok() {
        anyhow::bail!("查询消息队列 {code} 失败: {ro:?}");
    }
    Ok(ro.extra.is_some())
}

/// # 登记事件来源，返回消息中心的记录 ID
///
/// 模板必须挂在这个 ID 上（非空外键），所以「已登记」也要回查拿到 ID，
/// 不能因为撞键就整段跳过。
async fn ensure_event_source(
    api: &MsgEventSourceApiClient,
    code: &str,
) -> anyhow::Result<u64> {
    let add = MsgEventSourceAddDto {
        code: Some(code.to_string()),
        name: Some(SOURCE_NAME.to_string()),
        remark: Some(Some("工作流引擎".to_string())),
        _current_user_id: U64(SYS_OPERATOR_USER_ID),
        ..Default::default()
    };

    match api.add(&add).await {
        Ok(ro) if ro.is_ok() => ro
            .extra
            .map(|vo| vo.id.0)
            .ok_or_else(|| anyhow::anyhow!("事件来源 {code} 登记后未返回记录")),
        other => {
            let query = MsgEventSourceQueryDto {
                code: Some(code.to_string()),
                ..Default::default()
            };
            let ro = api
                .get_by_query_dto(&query, SYS_OPERATOR_USER_ID)
                .await
                .map_err(|e| anyhow::anyhow!("查询事件来源 {code} 失败: {e}"))?;
            match ro.extra {
                Some(vo) if ro.is_ok() => Ok(vo.id.0),
                _ => anyhow::bail!("事件来源 {code} 登记失败且回查不到: {other:?}"),
            }
        }
    }
}

/// # 登记消息类别，返回记录 ID
///
/// 类别是全局字典（`event_source_id` 为空），查询 DTO 无法表达 IS NULL，
/// 所以按 Bean Searcher 的 `Nl` 条件回查。
async fn ensure_category(api: &MsgMessageCategoryApiClient, code: &str) -> anyhow::Result<u64> {
    let add = MsgMessageCategoryAddDto {
        code: Some(code.to_string()),
        name: Some(CATEGORY_NAME.to_string()),
        remark: Some(Some(CATEGORY_REMARK.to_string())),
        _current_user_id: U64(SYS_OPERATOR_USER_ID),
        ..Default::default()
    };

    match api.add(&add).await {
        Ok(ro) if ro.is_ok() => ro
            .extra
            .map(|vo| vo.id.0)
            .ok_or_else(|| anyhow::anyhow!("消息类别 {code} 登记后未返回记录")),
        other => {
            let params = SearchParams::new()
                .with_cond("eventSourceId", FieldOp::Nl, vec![])
                .with_cond("code", FieldOp::Eq, vec![code.to_string()]);
            let ro = api
                .search_list(&params, SYS_OPERATOR_USER_ID)
                .await
                .map_err(|e| anyhow::anyhow!("查询消息类别 {code} 失败: {e}"))?;
            if !ro.is_ok() {
                anyhow::bail!("查询消息类别 {code} 失败: {ro:?}");
            }
            ro.extra
                .and_then(|rows| rows.into_iter().next())
                .map(|vo| vo.id.0)
                .ok_or_else(|| anyhow::anyhow!("消息类别 {code} 登记失败且回查不到: {other:?}"))
        }
    }
}

/// # 登记催办消息模板
///
/// `persisted = true`：催办要留投递记录，排查「这次催办到底发出去没有」靠它。
/// 三个模板字段留空：文案由 smw 侧组装，见模块注释。
async fn ensure_message(
    api: &MsgMessageApiClient,
    event_code: &str,
    name: &str,
    remark: &str,
    event_source_id: u64,
    category_id: u64,
) -> anyhow::Result<()> {
    let add = MsgMessageAddDto {
        event_source_id: Some(U64(event_source_id)),
        category_id: Some(U64(category_id)),
        event_code: Some(event_code.to_string()),
        name: Some(name.to_string()),
        persisted: Some(true),
        // 真实催办才允许投递：模拟(演练)数据不该出现在生产屏上
        sim_enabled: Some(false),
        title_template: Some(None),
        content_template: Some(None),
        ext_template: Some(None),
        remark: Some(Some(remark.to_string())),
        _current_user_id: U64(SYS_OPERATOR_USER_ID),
        ..Default::default()
    };

    match api.add(&add).await {
        Ok(ro) if ro.is_ok() => {
            info!("登记消息模板成功: {event_code}");
            Ok(())
        }
        Ok(ro) => {
            if message_exists(api, event_code).await? {
                info!("消息模板已登记，保持运营现状: {event_code}（add 返回 {ro:?}）");
                Ok(())
            } else {
                anyhow::bail!("消息模板 {event_code} 登记失败: {ro:?}")
            }
        }
        Err(e) => {
            if message_exists(api, event_code).await? {
                warn!("消息模板 {event_code} 登记请求失败但已存在: {e}");
                Ok(())
            } else {
                anyhow::bail!("消息模板 {event_code} 登记失败: {e}")
            }
        }
    }
}

async fn message_exists(api: &MsgMessageApiClient, event_code: &str) -> anyhow::Result<bool> {
    let query = MsgMessageQueryDto {
        event_code: Some(event_code.to_string()),
        ..Default::default()
    };
    let ro = api
        .get_by_query_dto(&query, SYS_OPERATOR_USER_ID)
        .await
        .map_err(|e| anyhow::anyhow!("查询催办消息 {event_code} 失败: {e}"))?;
    if !ro.is_ok() {
        anyhow::bail!("查询催办消息 {event_code} 失败: {ro:?}");
    }
    Ok(ro.extra.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> NotifyConfig {
        NotifyConfig::default()
    }

    #[test]
    fn register_follows_enabled_by_default() {
        let mut cfg = config();
        assert!(!should_register(&cfg));
        cfg.enabled = true;
        assert!(should_register(&cfg));
    }

    #[test]
    fn register_can_stand_alone() {
        // 先登记、后投递：enabled=false 时也能登记模板
        let mut cfg = config();
        cfg.register = Some(true);
        assert!(should_register(&cfg));
        cfg.enabled = true;
        cfg.register = Some(false);
        assert!(!should_register(&cfg));
    }

    #[test]
    fn template_code_defaults_to_event_code() {
        let cfg = config();
        assert_eq!(template_code(&cfg), "smw.task.remind");

        let mut cfg = config();
        cfg.template_code = Some("smw.remind.alt".to_string());
        assert_eq!(template_code(&cfg), "smw.remind.alt");
    }

    #[test]
    fn source_and_category_default_to_smw() {
        let mut cfg = config();
        assert_eq!(source_code(&cfg), "smw");
        assert_eq!(category_code(&cfg), "smw");

        cfg.source_code = Some("smw-prod".to_string());
        cfg.category_code = Some("workflow".to_string());
        assert_eq!(source_code(&cfg), "smw-prod");
        assert_eq!(category_code(&cfg), "workflow");
    }
}
