use anyhow::anyhow;
use config::Value;
use smw_svr::config::{AppConfig, set_app_profile, validate_app_config};
use std::collections::HashMap;
use std::sync::Arc;

use robotech::app::setup_id_worker;
use robotech::db::setup_db_conn;
use robotech::macros::{bootstrap, db_migrate, log_call};
use robotech::web::setup_web_server;
use tracing::error;

bootstrap!(AppConfig);

#[log_call]
async fn setup(
    app_config: &Arc<AppConfig>,
    changed: &Option<HashMap<String, Value>>,
    port: Option<u16>,
    old_pid: Option<u32>,
) -> Result<(), anyhow::Error> {
    validate_app_config(app_config.as_ref()).map_err(|error| anyhow!(error))?;
    set_app_profile(app_config.profile.as_deref());
    smw_svr::web::auth::configure_trusted_services(&app_config.auth.trusted_services);
    let token_env = app_config.auth.gateway_service_token_env.trim();
    smw_svr::web::auth::configure_gateway_service_token(std::env::var(token_env).ok());

    let db_url = app_config.db.get_url();
    db_migrate!(db_url);

    setup_id_worker(app_config.id_worker.clone(), changed).await?;
    setup_db_conn(app_config.db.clone(), changed).await?;
    smw_svr::subject::adm::setup(&app_config.subject).await?;
    // 表单附件走 oss-rs：只有配置了 [api.oss] 才初始化，未配置时附件接口返回
    // SMW_FILE_DISABLED，其余能力不受影响。
    smw_svr::file::setup(&app_config.api, changed, &app_config.file).await?;
    // 催办要发到消息中心（msg-pub 走 robotech 的全局 NATS 客户端），
    // 所以 NATS 的初始化条件是「动作发布 / 命令消费 / 催办通知」三者之一。
    // 催办不依赖 worker 的其余部分，运维可以只开 notify 不开 worker。
    smw_svr::notify::configure(&app_config.notify);
    // 模板登记走消息中心 HTTP 接口（consul 服务发现），与 NATS 无关：
    // 先登记模板、后开投递，可以不打开 NATS 就把消息中心侧配好。
    if smw_svr::notify::should_register(&app_config.notify) {
        msg_pub::setup_msg_api_client(app_config.api.clone(), changed).await?;
        // 登记失败不阻断启动：消息中心暂时不可达不该让工作流引擎起不来，
        // 缺的登记会在下次重启时补；核心办理链路完全不依赖这条通知。
        if let Err(error) = smw_svr::notify::register::register(&app_config.notify).await {
            error!("催办消息登记到消息中心失败，催办投递将不可用（重启会重试）: {error}");
        }
    }
    if app_config.worker.nats_publisher_enabled
        || app_config.worker.nats_command_consumer_enabled
        || app_config.notify.enabled
    {
        let nats = app_config.nats.clone().ok_or_else(|| {
            anyhow!("启用 NATS 动作发布、命令消费或催办通知时缺少 [nats] 配置")
        })?;
        robotech::mq::nats::setup_nats_client(nats, changed)
            .await
            .map_err(|error| anyhow!("初始化 NATS 失败：{error}"))?;
    }
    smw_svr::worker::start_workers(&app_config.worker);
    setup_web_server(app_config.web.clone(), port, old_pid, changed).await?;
    Ok(())
}
