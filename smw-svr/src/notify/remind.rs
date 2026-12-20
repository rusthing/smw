//! 催办：把 runtime 组装的催办载荷发到消息中心（`msg-pub`）。
//!
//! 时机固定在任务命令事务**提交之后**：投递失败不能让已经落库的催办记录回滚，
//! 也不该在事务里等一次 NATS 往返。所以职责切成两半——
//! runtime 只产出 `detail.reminder.notification.notice` 这个结构化载荷，
//! 由这里投递并把结果写回响应的同一字段。

use std::collections::HashMap;

use msg_pub::PublishMode;
use msg_pub::msg::message_msg::MessageMsg;
use serde::Deserialize;
use serde_json::Value;

use crate::config::NotifyConfig;

/// runtime 产出的催办载荷。字段与 `smw_task` 上的列一一对应，
/// 不再从库里回查——命令提交后这条任务可能立刻被别人推进，回查会取到下一轮的数据。
#[derive(Debug, Clone, Deserialize, serde::Serialize)]
pub struct RemindNotice {
    pub app_code: String,
    pub instance_id: String,
    pub task_id: String,
    pub task_definition_id: String,
    pub task_name: String,
    pub state_id: String,
    pub process_key: String,
    #[serde(default)]
    pub business_key: Option<String>,
    pub round_no: i32,
    #[serde(default)]
    pub due_ms: Option<i64>,
    pub reminded_ms: i64,
    #[serde(default)]
    pub operator_id: String,
    #[serde(default)]
    pub subjects: Vec<String>,
    /// 实际收件人（`user:1`/`role:2`/`org:3`）：本轮**还没给出结论**的主体，
    /// 签收人与加签人都在内，已办理的人被排除。老载荷没有这个字段时退回
    /// `subjects`，行为与改动前一致。
    #[serde(default)]
    pub targets: Vec<String>,
    /// 收件人口径：`pending_assignees`（本轮未办的人，含签收人）、`candidates`
    /// （还没人签收，广播候选池）、`assignee`（没有待办主体时退回签收人）、
    /// `none`（一个可催的人都没有）。
    #[serde(default)]
    pub target_source: Option<String>,
    /// 管理员代催：频控窗口被放宽，审计里留痕，模板也可据此区分文案。
    #[serde(default)]
    pub operator_is_admin: bool,
}

/// 投递结果，原样写回响应的 `detail.reminder.notification`。
#[derive(Debug, Clone)]
pub struct DispatchOutcome {
    pub dispatched: bool,
    pub reason: Option<String>,
    pub subject: String,
}

impl DispatchOutcome {
    fn skipped(config: &NotifyConfig, reason: &str) -> Self {
        Self {
            dispatched: false,
            reason: Some(reason.to_string()),
            subject: config.subject.clone(),
        }
    }
}

/// 把催办载荷转成消息中心报文。
///
/// 模板变量一律走 `labels`：文案模板里 `{{task_name}}`、`{{_create_ms:time(%F %T)}}`
/// 这样取值。`business_id` / `business_trigger_ms` 取「任务 + 本次催办时刻」，
/// 同一次催办重试或重放会被消息中心按幂等键判重，不会重复通知。
pub fn build_message(notice: &RemindNotice, config: &NotifyConfig) -> MessageMsg {
    let mut labels: HashMap<String, String> = HashMap::new();
    labels.insert("app_code".into(), notice.app_code.clone());
    labels.insert("instance_id".into(), notice.instance_id.clone());
    labels.insert("task_id".into(), notice.task_id.clone());
    labels.insert(
        "task_definition_id".into(),
        notice.task_definition_id.clone(),
    );
    labels.insert("task_name".into(), notice.task_name.clone());
    labels.insert("state_id".into(), notice.state_id.clone());
    labels.insert("process_key".into(), notice.process_key.clone());
    labels.insert(
        "business_key".into(),
        notice.business_key.clone().unwrap_or_default(),
    );
    labels.insert("round_no".into(), notice.round_no.to_string());
    labels.insert(
        "due_ms".into(),
        notice.due_ms.map(|ms| ms.to_string()).unwrap_or_default(),
    );
    labels.insert("reminded_ms".into(), notice.reminded_ms.to_string());
    labels.insert("operator_id".into(), notice.operator_id.clone());
    labels.insert("subjects".into(), notice.subjects.join(","));
    // 收件人另按主体前缀拆一份：消息中心的人员目标类别（用户 / 角色 / 组织）各自
    // 认一个 labels 键（`userIds` / `roleIds` / `orgIds`），模板上把目标行留空并
    // 在类别上配好键，就能把催办投到「这一轮的办理人」而不用在模板里写死人。
    // 不拆就没有可投的标识——`subjects` 带前缀，只能给文案展示用。
    //
    // 投递用 `targets` 而不是 `subjects`：只催本轮还没办的人（含加签人），
    // 已办的人不再重复打扰；没人签收时 `targets` 就是候选池（角色/组织展开）。
    // 老载荷缺 `targets` 时退回 `subjects`。
    let recipients = if notice.targets.is_empty() {
        &notice.subjects
    } else {
        &notice.targets
    };
    labels.insert("targets".into(), recipients.join(","));
    labels.insert(
        "target_source".into(),
        notice.target_source.clone().unwrap_or_default(),
    );
    for (key, kind) in [("userIds", "user"), ("roleIds", "role"), ("orgIds", "org")] {
        labels.insert(key.into(), subject_ids(recipients, kind));
    }

    // 兜底文案：消息中心还没配 `smw.task.remind` 模板时也能发出去（模板有值时以模板为准）。
    let title = format!("待办催办：{}", notice.task_name);
    let mut content = format!(
        "你有一条待办「{}」尚未处理（流程 {}",
        notice.task_name, notice.process_key
    );
    if let Some(business_key) = notice.business_key.as_deref().filter(|key| !key.is_empty()) {
        content.push_str(&format!("，业务 {}", business_key));
    }
    content.push_str("），请及时办理。");

    MessageMsg::builder()
        .event_code(config.event_code.clone())
        .template_code(config.template_code.clone())
        .business_id(notice.task_id.parse::<u64>().ok())
        .business_trigger_ms(Some(notice.reminded_ms.max(0) as u64))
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

/// 从主体清单里挑出某一类，去掉前缀后拼成消息中心要的标识串。
///
/// 主体令牌形如 `user:50` / `role:7` / `org:1001`；消息中心的人员目标只认裸标识，
/// 前缀留着会被判成非法ID。顺序沿用任务上的主体顺序，重复的去掉。
pub(crate) fn subject_ids(subjects: &[String], kind: &str) -> String {
    let prefix = format!("{kind}:");
    let mut seen = std::collections::HashSet::new();
    subjects
        .iter()
        .filter_map(|subject| subject.strip_prefix(&prefix))
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .filter(|id| seen.insert(*id))
        .collect::<Vec<_>>()
        .join(",")
}

/// 投递一次催办。失败只记录，不向上抛——催办已经落库，报错只会让调用方以为整条命令失败。
pub async fn dispatch(notice_json: &Value) -> DispatchOutcome {
    let Some(config) = crate::notify::current() else {
        let fallback = NotifyConfig::default();
        return DispatchOutcome::skipped(&fallback, "notification_disabled");
    };
    if !config.enabled {
        return DispatchOutcome::skipped(&config, "notification_disabled");
    }
    let notice = match serde_json::from_value::<RemindNotice>(notice_json.clone()) {
        Ok(notice) => notice,
        Err(error) => {
            return DispatchOutcome {
                dispatched: false,
                reason: Some(format!("notice_invalid: {error}")),
                subject: config.subject.clone(),
            };
        }
    };
    let message = build_message(&notice, &config);
    match msg_pub::publish_message_to(&config.subject, message, PublishMode::Persistent).await {
        Ok(()) => DispatchOutcome {
            dispatched: true,
            reason: None,
            subject: config.subject.clone(),
        },
        Err(error) => {
            tracing::warn!(
                task_id = %notice.task_id,
                subject = %config.subject,
                error = %error,
                "催办通知投递失败：任务已记录催办，消息中心未收到"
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

    fn notice() -> RemindNotice {
        RemindNotice {
            app_code: "smw".into(),
            instance_id: "920000000000000001".into(),
            task_id: "910000000000000001".into(),
            task_definition_id: "manager_approval_task".into(),
            task_name: "经理审批".into(),
            state_id: "manager_approval".into(),
            process_key: "leave-request".into(),
            business_key: Some("LEAVE-1".into()),
            round_no: 2,
            due_ms: Some(1_700_000_000_000),
            reminded_ms: 1_700_000_600_000,
            operator_id: "50".into(),
            subjects: vec!["user:50".into(), "role:7".into()],
            targets: Vec::new(),
            target_source: None,
            operator_is_admin: false,
        }
    }

    #[test]
    fn message_carries_idempotency_key_and_template_labels() {
        let config = NotifyConfig::default();
        let message = build_message(&notice(), &config);
        assert_eq!(message.event_code, "smw.task.remind");
        assert_eq!(message.template_code, None);
        assert_eq!(message.business_id, Some(910_000_000_000_000_001));
        assert_eq!(message.business_trigger_ms, Some(1_700_000_600_000));
        assert_eq!(
            message.labels.get("task_name").map(String::as_str),
            Some("经理审批")
        );
        assert_eq!(
            message.labels.get("subjects").map(String::as_str),
            Some("user:50,role:7")
        );
        // 消息中心的人员目标只认裸标识，前缀必须去掉，否则被判成非法ID、投不到人。
        assert_eq!(
            message.labels.get("userIds").map(String::as_str),
            Some("50")
        );
        assert_eq!(message.labels.get("roleIds").map(String::as_str), Some("7"));
        assert_eq!(message.labels.get("orgIds").map(String::as_str), Some(""));
        assert_eq!(
            message.labels.get("round_no").map(String::as_str),
            Some("2")
        );
        // 兜底文案让消息在没有 msg 侧模板时也能发出去。
        assert!(
            message
                .title
                .as_deref()
                .unwrap_or_default()
                .contains("经理审批")
        );
        assert!(
            message
                .content
                .as_deref()
                .unwrap_or_default()
                .contains("LEAVE-1")
        );
    }

    #[test]
    fn template_code_overrides_event_code_for_rendering() {
        let config = NotifyConfig {
            template_code: Some("smw.remind.v2".into()),
            ..NotifyConfig::default()
        };
        let message = build_message(&notice(), &config);
        assert_eq!(message.event_code, "smw.task.remind");
        assert_eq!(message.template_code.as_deref(), Some("smw.remind.v2"));
    }

    #[tokio::test]
    async fn dispatch_is_skipped_when_notify_disabled() {
        let outcome = dispatch(&serde_json::to_value(notice()).unwrap()).await;
        assert!(!outcome.dispatched);
        assert_eq!(outcome.reason.as_deref(), Some("notification_disabled"));
    }

    /// 签收后只催签收人：`targets` 覆盖 `subjects`，角色候选不再被广播。
    #[test]
    fn targets_override_subjects_for_recipients() {
        let config = NotifyConfig::default();
        let mut n = notice();
        n.targets = vec!["user:88".into()];
        n.target_source = Some("assignee".into());
        let message = build_message(&n, &config);
        assert_eq!(
            message.labels.get("userIds").map(String::as_str),
            Some("88")
        );
        assert_eq!(message.labels.get("roleIds").map(String::as_str), Some(""));
        assert_eq!(
            message.labels.get("target_source").map(String::as_str),
            Some("assignee")
        );
        // 文案展示仍用全量主体，收件人与展示分开。
        assert_eq!(
            message.labels.get("subjects").map(String::as_str),
            Some("user:50,role:7")
        );
    }

    #[test]
    fn subject_ids_split_by_kind_and_dedupe() {
        let subjects = vec![
            "user:50".to_string(),
            "org:1001".to_string(),
            "user:51".to_string(),
            "user:50".to_string(),
            "role:7".to_string(),
        ];
        assert_eq!(subject_ids(&subjects, "user"), "50,51");
        assert_eq!(subject_ids(&subjects, "role"), "7");
        assert_eq!(subject_ids(&subjects, "org"), "1001");
        assert_eq!(subject_ids(&subjects, "service"), "");
        // 只有前缀没有标识的空令牌要丢掉，不能拼出空项
        assert_eq!(subject_ids(&["user:".to_string()], "user"), "");
    }
}
