//! 补偿计划：只根据已完成的正向动作生成确定的逆序作业描述。

use serde::{Deserialize, Serialize};

use crate::model::ProcessDefinition;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CompletedAction {
    pub action_id: String,
    /// 同一个动作节点多次进入时的实例序号；补偿按完成顺序逆序。
    pub sequence: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CompensationStep {
    pub source_action_id: String,
    pub compensation_action_id: Option<String>,
    pub sequence: u64,
    /// 无补偿映射时为 true，运行时记录“显式跳过”而不是静默丢失。
    pub skipped: bool,
}

pub fn build_plan(
    definition: &ProcessDefinition,
    mut completed: Vec<CompletedAction>,
) -> Vec<CompensationStep> {
    completed.sort_by_key(|action| action.sequence);
    completed
        .into_iter()
        .rev()
        .map(|action| {
            let mapping = definition
                .compensations
                .iter()
                .find(|item| item.action_id == action.action_id);
            CompensationStep {
                source_action_id: action.action_id,
                compensation_action_id: mapping.map(|item| item.compensation_action_id.clone()),
                sequence: action.sequence,
                skipped: mapping.is_none(),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_compensated_actions_run_in_reverse() {
        let definition: ProcessDefinition = serde_json::from_value(json!({
            "schema_version": 1, "app_code": "a", "process_key": "p", "name": "p",
            "states": [{"id":"s","name":"s","kind":"simple"}],
            "actions": [
                {"id":"a1","name":"a1","kind":"event","event_subject":"x"},
                {"id":"a2","name":"a2","kind":"event","event_subject":"x"},
                {"id":"c1","name":"c1","kind":"event","event_subject":"x"},
                {"id":"c2","name":"c2","kind":"event","event_subject":"x"}
            ],
            "compensations": [
                {"id":"k1","action_id":"a1","compensation_action_id":"c1"},
                {"id":"k2","action_id":"a2","compensation_action_id":"c2"}
            ]
        }))
        .unwrap();
        let plan = build_plan(
            &definition,
            vec![
                CompletedAction {
                    action_id: "a1".into(),
                    sequence: 1,
                },
                CompletedAction {
                    action_id: "a2".into(),
                    sequence: 2,
                },
            ],
        );
        assert_eq!(plan[0].compensation_action_id.as_deref(), Some("c2"));
        assert_eq!(plan[1].compensation_action_id.as_deref(), Some("c1"));
        let with_unmapped = build_plan(
            &definition,
            vec![CompletedAction {
                action_id: "missing".into(),
                sequence: 3,
            }],
        );
        assert!(with_unmapped[0].skipped);
        assert!(with_unmapped[0].compensation_action_id.is_none());
    }
}
