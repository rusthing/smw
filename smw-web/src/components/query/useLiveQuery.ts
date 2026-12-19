import { useCallback, useEffect, useRef } from 'react';

/**
 * 列表条件即时生效。
 *
 * 统一规范：条件改动就查，不再摆「查询」按钮。值变化后等 `delay` 毫秒再提交，
 * 避免每敲一个字符打一次接口；回车仍然立即提交（调用 flush）。
 */
export function useLiveQuery(run: () => void, delay = 350) {
  const timer = useRef<number | null>(null);
  const runRef = useRef(run);
  runRef.current = run;

  const cancel = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  /** 值变了：等输入停顿后再查 */
  const schedule = useCallback(() => {
    cancel();
    timer.current = window.setTimeout(() => {
      timer.current = null;
      runRef.current();
    }, delay);
  }, [cancel, delay]);

  /** 回车 / 显式提交：取消待触发的防抖，立刻查一次 */
  const flush = useCallback(() => {
    cancel();
    runRef.current();
  }, [cancel]);

  useEffect(() => cancel, [cancel]);

  return { schedule, flush, cancel };
}
