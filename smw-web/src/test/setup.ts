import { afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';

afterEach(() => {
  if (typeof document !== 'undefined') cleanup();
  vi.clearAllMocks();
});

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  // AntD Table / Drawer 的响应式与滚动测量依赖这些浏览器 API；jsdom 不实现。
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });

  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);

  if (!window.crypto.randomUUID) {
    Object.defineProperty(window.crypto, 'randomUUID', {
      configurable: true,
      value: () => '00000000-0000-4000-8000-000000000001',
    });
  }

  // jsdom 对 AntD 动态插入的整张样式表做 computed style 计算非常慢。
  // 高频的 display/visibility 查询走内联显隐语义，其余属性仍惰性使用原生实现。
  const nativeGetComputedStyle = window.getComputedStyle.bind(window);
  const emptyPseudoStyle = {
    content: '',
    width: '0px',
    height: '0px',
    getPropertyValue: () => '',
  } as unknown as CSSStyleDeclaration;

  vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudoElement) => {
    if (pseudoElement) return emptyPseudoStyle;
    if (!(element instanceof HTMLElement)) return nativeGetComputedStyle(element);

    let display = element.style.display;
    let visibility = element.style.visibility || 'visible';
    let current: HTMLElement | null = element;
    while (current && current !== document.documentElement) {
      if (current.hidden || current.style.display === 'none') display = 'none';
      if (current.style.visibility === 'hidden') visibility = 'hidden';
      current = current.parentElement;
    }

    let nativeStyle: CSSStyleDeclaration | undefined;
    const getNativeStyle = () => {
      nativeStyle ??= nativeGetComputedStyle(element);
      return nativeStyle;
    };
    const fastProperties: Record<string, string> = { display, visibility };
    return new Proxy({} as CSSStyleDeclaration, {
      get(_target, property) {
        if (property === 'getPropertyValue') {
          return (name: string) => {
            if (name === 'display') return display;
            if (name === 'visibility') return visibility;
            return getNativeStyle().getPropertyValue(name);
          };
        }
        if (typeof property === 'string' && Object.hasOwn(fastProperties, property)) {
          return fastProperties[property];
        }
        const style = getNativeStyle();
        const value = Reflect.get(style, property, style);
        return typeof value === 'function' ? value.bind(style) : value;
      },
    });
  });

  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => undefined;
  }
}
