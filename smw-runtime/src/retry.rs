//! 确定性退避与动作结果分类。随机抖动由 worker 注入，便于测试。

use smw_core::model::RetryPolicy;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttemptDisposition {
    Success,
    Retryable,
    PermanentFailure,
}

pub fn http_disposition(status: u16) -> AttemptDisposition {
    match status {
        200..=299 => AttemptDisposition::Success,
        408 | 425 | 429 | 500..=599 => AttemptDisposition::Retryable,
        _ => AttemptDisposition::PermanentFailure,
    }
}

pub fn retry_delay_ms(policy: &RetryPolicy, attempt: u32, jitter_factor: f64) -> u64 {
    // attempt 从 1 开始；首次失败后等待 initial backoff。
    let exponent = attempt.saturating_sub(1).min(20);
    let base = policy.initial_backoff_ms as f64 * policy.multiplier.powi(exponent as i32);
    let capped = base.min(policy.max_backoff_ms as f64);
    let factor = if policy.jitter {
        jitter_factor.clamp(0.5, 1.5)
    } else {
        1.0
    };
    (capped * factor).round().min(u64::MAX as f64) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_http_errors() {
        assert_eq!(http_disposition(201), AttemptDisposition::Success);
        assert_eq!(http_disposition(400), AttemptDisposition::PermanentFailure);
        assert_eq!(http_disposition(408), AttemptDisposition::Retryable);
        assert_eq!(http_disposition(429), AttemptDisposition::Retryable);
        assert_eq!(http_disposition(503), AttemptDisposition::Retryable);
    }

    #[test]
    fn backs_off_exponentially_and_caps() {
        let policy = RetryPolicy {
            initial_backoff_ms: 100,
            max_backoff_ms: 1_000,
            multiplier: 2.0,
            jitter: false,
            ..Default::default()
        };
        assert_eq!(retry_delay_ms(&policy, 1, 1.0), 100);
        assert_eq!(retry_delay_ms(&policy, 3, 1.0), 400);
        assert_eq!(retry_delay_ms(&policy, 10, 1.0), 1_000);
    }
}
