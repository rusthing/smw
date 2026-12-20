//! 待办触达：把 smw 的业务事件发到消息中心。
//!
//! smw 只发事件，不决定文案与渠道——模板、投递目标、渠道全在消息中心侧配置。
//! 这样「同一个催办事件，短信发给本人、大屏推给车间」这类差异不需要 smw 参与。

pub mod register;
pub mod remind;
pub mod withdraw;

pub use register::should_register;
pub use remind::*;
pub use withdraw::{dispatch_withdraw, WITHDRAW_EVENT_CODE};

use std::sync::Arc;

use arc_swap::ArcSwapOption;

use crate::config::NotifyConfig;

static NOTIFY_CONFIG: ArcSwapOption<NotifyConfig> = ArcSwapOption::const_empty();

/// 启动时登记配置。未登记等价于关闭：remind 照常记录，不投递。
pub fn configure(config: &NotifyConfig) {
    NOTIFY_CONFIG.store(Some(Arc::new(config.clone())));
}

pub fn current() -> Option<Arc<NotifyConfig>> {
    NOTIFY_CONFIG.load_full()
}
