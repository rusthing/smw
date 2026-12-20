/**
 * # 端作用域类名的登记处
 *
 * 通用元件要把弹层挂到 `body` 上（`ui/overlay`），而 Tailwind 工具类被
 * `vite-plugin-scope-utilities` 收在 `@scope (.xxx-federated)` 里，挂出去的容器必须
 * 带上端自己的作用域类，否则弹层掉出作用域、样式全丢。
 *
 * 元件层不能直接 `import "@/app.config"`：那是 **full profile** 端的受保护文件，
 * `components` profile 的端（uiam 这类只取通用元件的桌面宿主）根本没有它。所以由
 * 壳层在加载时登记一次（`lib/shell.ts`），元件层只读登记值；没登记就按"无作用域"
 * 降级——宿主端的 Tailwind 本来就是全局的。
 *
 * 这个文件必须同时在 manifest 的 `files` 与 `componentFiles` 里：两个 profile 都用到。
 */
let registeredScopeClass = "";

/** 由 `lib/shell.ts` 在模块加载时调用；重复调用以最后一次为准。 */
export function registerAppScopeClass(value: string) {
  registeredScopeClass = value;
}

/** 未登记时返回空串，调用方按"没有作用域"处理。 */
export function appScopeClass(): string {
  return registeredScopeClass;
}
