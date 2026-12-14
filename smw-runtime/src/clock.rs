//! 可注入时钟与 ID 生成器。
//!
//! 测试使用固定时钟和顺序 ID；生产使用统一毫秒时间和 idworker。

use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};

pub trait Clock: Send + Sync {
    fn now_ms(&self) -> i64;
}

impl<T: Clock + ?Sized> Clock for &T {
    fn now_ms(&self) -> i64 {
        (**self).now_ms()
    }
}

impl<T: Clock + ?Sized> Clock for Arc<T> {
    fn now_ms(&self) -> i64 {
        (**self).now_ms()
    }
}

#[derive(Debug, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> i64 {
        wheel_rs::time_utils::now_ms() as i64
    }
}

#[derive(Debug, Default)]
pub struct FixedClock {
    now: AtomicI64,
}

impl FixedClock {
    pub fn new(now_ms: i64) -> Self {
        Self {
            now: AtomicI64::new(now_ms),
        }
    }

    pub fn set(&self, now_ms: i64) {
        self.now.store(now_ms, Ordering::SeqCst);
    }

    pub fn advance(&self, delta_ms: i64) {
        self.now.fetch_add(delta_ms, Ordering::SeqCst);
    }
}

impl Clock for FixedClock {
    fn now_ms(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
    }
}

pub trait IdGenerator: Send + Sync {
    fn next_id(&self) -> Result<u64, crate::error::WorkflowError>;
}

impl<T: IdGenerator + ?Sized> IdGenerator for &T {
    fn next_id(&self) -> Result<u64, crate::error::WorkflowError> {
        (**self).next_id()
    }
}

impl<T: IdGenerator + ?Sized> IdGenerator for Arc<T> {
    fn next_id(&self) -> Result<u64, crate::error::WorkflowError> {
        (**self).next_id()
    }
}

#[derive(Debug, Default)]
pub struct IdWorkerGenerator;

impl IdGenerator for IdWorkerGenerator {
    fn next_id(&self) -> Result<u64, crate::error::WorkflowError> {
        idworker::next_id()
            .map_err(|error| crate::error::WorkflowError::Other(anyhow::anyhow!(error)))
    }
}

#[derive(Debug, Default)]
pub struct SequentialIdGenerator {
    next: AtomicU64,
}

impl SequentialIdGenerator {
    pub fn new(start: u64) -> Self {
        Self {
            next: AtomicU64::new(start),
        }
    }
}

impl IdGenerator for SequentialIdGenerator {
    fn next_id(&self) -> Result<u64, crate::error::WorkflowError> {
        Ok(self.next.fetch_add(1, Ordering::SeqCst))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixed_clock_and_sequence_are_controllable() {
        let clock = FixedClock::new(100);
        clock.advance(50);
        assert_eq!(clock.now_ms(), 150);
        let ids = SequentialIdGenerator::new(9);
        assert_eq!(ids.next_id().unwrap(), 9);
        assert_eq!(ids.next_id().unwrap(), 10);
    }
}
