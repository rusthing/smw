#!/usr/bin/env node
/**
 * 导出本壳的页面组件清单 → `../data/page-components.json`。
 *
 * 为什么要这个文件：`perm-sync` 是 Rust 写的，读不到前端的 `PAGE_COMPONENTS`。
 * 菜单行填了一个没登记的 `component`，侧栏里就是一条点进去 404 的死链，
 * 而这件事只有前端知道。所以把清单dump 成数据文件，让 `perm-sync` 校验时
 * 能说「这个 component 不在承载壳的清单里」。
 *
 * 直接正则扒 `src/pages/registry.ts` 而不是 import 它：脚本要能在没有 vite /
 * tsx 的环境里跑（CI、纯 node）。扒错的话 `registry.manifest.test.ts` 会红，
 * 因为它拿真 `PAGE_COMPONENTS` 和这份文件对。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const registry = readFileSync(resolve(here, "../src/pages/registry.ts"), "utf8");

const start = registry.indexOf("PAGE_COMPONENTS: Record<string, ComponentType> = {");
if (start < 0) {
  console.error("没在 registry.ts 里找到 PAGE_COMPONENTS 声明，若改了写法请同步更新本脚本");
  process.exit(1);
}
const open = registry.indexOf("{", start);
const close = registry.indexOf("\n};", open);
if (close < 0) {
  console.error("PAGE_COMPONENTS 对象没有正常闭合");
  process.exit(1);
}

const body = registry.slice(open + 1, close);
const keys = [];
for (const line of body.split("\n")) {
  // 只认对象顶层条目（两个空格缩进）；注释行、嵌套行一律跳过。
  // 值可以是裸标识符，也可以是 `lazy(() => import(...))` 这类表达式，
  // 所以只校验「键 + 冒号」：值写错了由 tsc 兜着，不该让清单脚本先炸。
  const match = /^ {2}"?([A-Za-z0-9_-]+)"?\s*:/.exec(line);
  if (match) keys.push(match[1]);
}

if (keys.length === 0) {
  console.error("一个组件都没解析出来，registry.ts 的排版可能变了");
  process.exit(1);
}

// 应用编码：命令行第一参 > 环境变量 > adm（本仓默认）。写进文件让 perm-sync 认门
const manifest = {
  app: process.argv[2] ?? process.env.APP_CODE ?? "adm",
  components: [...new Set(keys)].sort(),
};
const out = resolve(here, "../../data/page-components.json");
writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(`已写入 ${out}（${manifest.app} · ${manifest.components.length} 个组件）`);
