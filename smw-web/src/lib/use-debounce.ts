/**
 * # 输入防抖
 *
 * 搜索框这类高频输入不要每敲一个字就打一次接口。返回值是「停下来之后的值」，
 * 首次渲染立刻给出传入值，不会有一段空窗。
 *
 * 名字统一叫 `useDebounced`：它返回的是**防抖后的值**，而不是一个防抖函数
 * （`useDebounce` 这个名字在几个前端里被当成别名用过，容易让人以为返回函数）。
 */
import { useEffect, useState } from "react";

export function useDebounced<T>(value: T, delayMs = 300): T {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    if (delayMs <= 0) {
      setDebounced(value);
      return;
    }
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);

  return debounced;
}
