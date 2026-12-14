//! 人工任务完成规则的纯语义计算。
//!
//! 持久化层负责候选主体、签收与每轮投票；这里只根据已确认的投票和顺序
//! 计算任务是否完成、是否驳回以及下一轮应激活哪些主体。

use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

use crate::model::{TaskDefinition, TaskMode};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Vote {
    Approve,
    Reject,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoteRecord {
    pub subject: String,
    pub round: u32,
    pub vote: Vote,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskCompletion {
    pub finished: bool,
    pub rejected: bool,
    /// 顺序模式下一轮的主体；未进入下一轮时为空。
    pub next_subjects: Vec<String>,
}

pub fn evaluate_completion(task: &TaskDefinition, votes: &[VoteRecord]) -> TaskCompletion {
    evaluate_completion_with_voter_count(task, votes, task.subjects.len())
}

/// `expected_voters` 允许持久化层按加签、减签和改派后的当前候选数计算。
/// 初始定义调用 [`evaluate_completion`] 时与 `subjects.len()` 相同。
pub fn evaluate_completion_with_voter_count(
    task: &TaskDefinition,
    votes: &[VoteRecord],
    expected_voters: usize,
) -> TaskCompletion {
    match task.mode {
        TaskMode::Single | TaskMode::Or => {
            if let Some(vote) = votes.first() {
                return TaskCompletion {
                    finished: true,
                    rejected: vote.vote == Vote::Reject,
                    next_subjects: vec![],
                };
            }
        }
        TaskMode::All => {
            let approved: BTreeSet<&str> = votes
                .iter()
                .filter(|vote| vote.vote == Vote::Approve)
                .map(|vote| vote.subject.as_str())
                .collect();
            if votes.iter().any(|vote| vote.vote == Vote::Reject) {
                return TaskCompletion {
                    finished: true,
                    rejected: true,
                    next_subjects: vec![],
                };
            }
            if approved.len() >= expected_voters {
                return TaskCompletion {
                    finished: true,
                    rejected: false,
                    next_subjects: vec![],
                };
            }
        }
        TaskMode::Sequential => {
            let current_round = votes.iter().map(|vote| vote.round).max().unwrap_or(0);
            let round_votes: Vec<_> = votes
                .iter()
                .filter(|vote| vote.round == current_round)
                .collect();
            if let Some(vote) = round_votes.first() {
                if vote.vote == Vote::Reject {
                    return TaskCompletion {
                        finished: true,
                        rejected: true,
                        next_subjects: vec![],
                    };
                }
                let next_round = current_round + 1;
                if next_round as usize >= task.subjects.len() {
                    return TaskCompletion {
                        finished: true,
                        rejected: false,
                        next_subjects: vec![],
                    };
                }
                if current_round < next_round {
                    let subject = subject_id(&task.subjects[next_round as usize]);
                    return TaskCompletion {
                        finished: false,
                        rejected: false,
                        next_subjects: subject.into_iter().collect(),
                    };
                }
            }
        }
    }
    TaskCompletion {
        finished: false,
        rejected: false,
        next_subjects: vec![],
    }
}

fn subject_id(subject: &crate::model::SubjectRef) -> Option<String> {
    match subject {
        crate::model::SubjectRef::User(id)
        | crate::model::SubjectRef::Role(id)
        | crate::model::SubjectRef::Org(id)
        | crate::model::SubjectRef::Provider(id) => Some(id.clone()),
        crate::model::SubjectRef::Expression(_) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn task(mode: TaskMode, subjects: usize) -> TaskDefinition {
        serde_json::from_value(json!({
            "id": "t", "state_id": "s", "name": "审批", "mode": mode,
            "subjects": (0..subjects).map(|i| json!({"kind":"user","value":format!("u{i}")})).collect::<Vec<_>>()
        }))
        .unwrap()
    }

    fn vote(subject: &str, round: u32, vote: Vote) -> VoteRecord {
        VoteRecord {
            subject: subject.into(),
            round,
            vote,
        }
    }

    #[test]
    fn or_finishes_on_first_vote_and_all_requires_everyone() {
        let or = task(TaskMode::Or, 2);
        assert!(evaluate_completion(&or, &[vote("u0", 0, Vote::Approve)]).finished);
        let all = task(TaskMode::All, 2);
        assert!(!evaluate_completion(&all, &[vote("u0", 0, Vote::Approve)]).finished);
        assert!(
            evaluate_completion(
                &all,
                &[vote("u0", 0, Vote::Approve), vote("u1", 0, Vote::Approve)]
            )
            .finished
        );
        assert!(
            evaluate_completion(
                &all,
                &[vote("u0", 0, Vote::Approve), vote("u1", 0, Vote::Reject)]
            )
            .rejected
        );
    }

    #[test]
    fn sequential_advances_one_round_and_finishes_after_last() {
        let task = task(TaskMode::Sequential, 3);
        let first = evaluate_completion(&task, &[vote("u0", 0, Vote::Approve)]);
        assert!(!first.finished);
        assert_eq!(first.next_subjects, vec!["u1"]);
        let second = evaluate_completion(
            &task,
            &[vote("u0", 0, Vote::Approve), vote("u1", 1, Vote::Approve)],
        );
        assert_eq!(second.next_subjects, vec!["u2"]);
        let third = evaluate_completion(
            &task,
            &[
                vote("u0", 0, Vote::Approve),
                vote("u1", 1, Vote::Approve),
                vote("u2", 2, Vote::Approve),
            ],
        );
        assert!(third.finished && !third.rejected);
    }
}
