//! 撤回通知：发起人撤单后，告诉还停在待办里的人「不用再审了」。
//!
//! 与催办同一套投递链路（`msg-pub` → 消息中心模板 → 渠道），但事件编码独立
//! （`smw.instance.withdraw`）：文案、渠道、目标配置都不一样，混用一个事件编码
//! 会让运营在消息中心里没法分辨「催我办」和「别办了」。
//!
//! 注册时机与催办一致（启动时登记），投递时机固定在撤回命令事务提交之后：
//! 撤回已经落库，投递失败只记录，不能让调用方以为撤回没成功。

use std::collections::HashMap;

use msg_pub::PublishMode;
use msg_pub::msg::message_msg::MessageMsg;
use serde::Deserialize;
use serde_json::Value;

use crate::notify::remind::{DispatchOutcome, subject_ids};

/// 撤回事件编码：消息中心按它查模板。
pub const WITHDRAW_EVENT_CODE: &str = "smw.instance.withdraw";

/// runtime 产出的撤回载荷。字段与消息中心模板的 labels 一一对应。
#[derive(Debug, Clone, Deserialize, serde::Serialize)]
pub struct WithdrawNotice {
    pub app_code: String,
    pub instance_id: String,
    pub process_key: String,
    #[serde(default)]
    pub business_key: Option<String>,
    pub reason: String,
    pub withdraw_ms: i64,
    #[serde(default)]
    pub operator_id: String,
    /// 在途办理主体（`user:1`/`role:7`/`org:1001`），投递目标由它们展开。
    #[serde(default)]
    pub targets: Vec<String>,
    #[serde(default)]
    pub pending_task_names: Vec<String>,
}

/// 把撤回载荷转成消息中心报文。
pub fn build_message(notice: &WithdrawNotice) -> MessageMsg {
    let mut labels: HashMap<String, String> = HashMap::new();
    labels.insert("app_code".into(), notice.app_code.clone());
    labels.insert("instance_id".into(), notice.instance_id.clone());
    labels.insert("process_key".into(), notice.process_key.clone());
    labels.insert(
        "business_key".into(),
        notice.business_key.clone().unwrap_or_default(),
    );
    labels.insert("reason".into(), notice.reason.clone());
    labels.insert("withdraw_ms".into(), notice.withdraw_ms.to_string());
    labels.insert("operator_id".into(), notice.operator_id.clone());
    labels.insert("targets".into(), notice.targets.join(","));
    labels.insert(
        "pending_tasks".into(),
        notice.pending_task_names.join("、"),
    );
    // 人员目标类别各认一个 labels 键，与催办保持同一口径。
    for (key, kind) in [("userIds", "user"), ("roleIds", "role"), ("orgIds", "org")] {
        labels.insert(key.into(), subject_ids(&notice.targets, kind));
    }

    let task_text = if notice.pending_task_names.is_empty() {
        "在途待办".to_string()
    } else {
        notice.pending_task_names.join("、")
    };
    let title = format!("流程撤回：{}", notice.process_key);
    let mut content = format!(
        "发起人已撤回流程 {}（待办「{}」已取消，无需办理）",
        notice.process_key, task_text
    );
    if let Some(business_key) = notice.business_key.as_deref().filter(|key| !key.is_empty()) {
        content.push_str(&format!("，业务 {}", business_key));
    }
    content.push_str(&format!("。撤回原因：{}", notice.reason));

    MessageMsg::builder()
        .event_code(WITHDRAW_EVENT_CODE.to_string())
        .template_code(None)
        .business_id(notice.instance_id.parse::<u64>().ok())
        .business_trigger_ms(Some(notice.withdraw_ms.max(0) as u64))
        .labels(labels)
        .annotations(HashMap::new())
        .title(Some(title))
        .content(Some(content))
        .ext(None)
        .level_group_code(None)
        .level_code(None)
        .level_value(None)
        .category_code(None)
        .category_tree_code(None)
        .build()
}

/// 投递一次撤回通知。失败只记录：撤回已经落库。
pub async fn dispatch_withdraw(notice_json: &Value) -> DispatchOutcome {
    let Some(config) = crate::notify::current() else {
        let fallback = crate::config::NotifyConfig::default();
        return DispatchOutcome {
            dispatched: false,
            reason: Some("notification_disabled".into()),
            subject: fallback.subject,
        };
    };
    if !config.enabled {
        return DispatchOutcome {
            dispatched: false,
            reason: Some("notification_disabled".into()),
            subject: config.subject.clone(),
        };
    }
    let notice = match serde_json::from_value::<WithdrawNotice>(notice_json.clone()) {
        Ok(notice) => notice,
        Err(error) => {
            return DispatchOutcome {
                dispatched: false,
                reason: Some(format!("notice_invalid: {error}")),
                subject: config.subject.clone(),
            };
        }
    };
    let message = build_message(&notice);
    match msg_pub::publish_message_to(&config.subject, message, PublishMode::Persistent).await {
        Ok(()) => DispatchOutcome {
            dispatched: true,
            reason: None,
            subject: config.subject.clone(),
        },
        Err(error) => {
            tracing::warn!(
                instance_id = %notice.instance_id,
                subject = %config.subject,
                error = %error,
                "撤回通知投递失败：实例已撤回，消息中心未收到"
            );
            DispatchOutcome {
                dispatched: false,
                reason: Some(format!("publish_failed: {error}")),
                subject: config.subject.clone(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notice() -> WithdrawNotice {
        WithdrawNotice {
            app_code: "smw_test".into(),
            instance_id: "920000000000000101".into(),
            process_key: "leave-request".into(),
            business_key: Some("LEAVE-9".into()),
            reason: "填错了".into(),
            withdraw_ms: 1_700_000_000_000,
            operator_id: "50".into(),
            targets: vec!["role:7".into(), "user:1".into()],
            pending_task_names: vec!["总经理审批".into()],
        }
    }

    #[test]
    fn message_uses_withdraw_event_and_split_targets() {
        let message = build_message(&notice());
        assert_eq!(message.event_code, "smw.instance.withdraw");
        assert_eq!(message.template_code, None);
        assert_eq!(message.business_id, Some(920_000_000_000_000_101));
        assert_eq!(message.business_trigger_ms, Some(1_700_000_000_000));
        assert_eq!(
            message.labels.get("roleIds").map(String::as_str),
            Some("7")
        );
        assert_eq!(
            message.labels.get("userIds").map(String::as_str),
            Some("1")
        );
        assert_eq!(message.labels.get("orgIds").map(String::as_str), Some(""));
        let content = message.content.as_deref().unwrap_or_default();
        assert!(content.contains("已撤回"));
        assert!(content.contains("填错了"));
    }
}
