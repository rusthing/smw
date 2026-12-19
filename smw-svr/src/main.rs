use anyhow::anyhow;
use config::Value;
use smw_svr::config::{AppConfig, set_app_profile, validate_app_config};
use std::collections::HashMap;
use std::sync::Arc;

use robotech::app::setup_id_worker;
use robotech::db::setup_db_conn;
use robotech::macros::{bootstrap, db_migrate, log_call};
use robotech::web::setup_web_server;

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
    if app_config.worker.nats_publisher_enabled || app_config.worker.nats_command_consumer_enabled {
        let nats = app_config
            .nats
            .clone()
            .ok_or_else(|| anyhow!("启用 NATS 动作发布或命令消费时缺少 [nats] 配置"))?;
        robotech::mq::nats::setup_nats_client(nats, changed)
            .await
            .map_err(|error| anyhow!("初始化 NATS 失败：{error}"))?;
    }
    smw_svr::worker::start_workers(&app_config.worker);
    setup_web_server(app_config.web.clone(), port, old_pid, changed).await?;
    Ok(())
}
