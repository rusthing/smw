#!/usr/bin/env node
/**
 * 前端规范门禁（spec-lint）。
 *
 * 检查《前端架构与开发规范》《前端列表表格统一规范》里**能机械判定**的条款，
 * 把「靠人记住」的规范变成可执行的门禁，避免改完又漂回去。
 *
 * 用法：
 *   node scripts/spec-lint.mjs                # 检查当前端（在 <web> 目录下）
 *   node scripts/spec-lint.mjs --app dtw      # 检查 adm 母版同级目录里的某端（adm-web 内可用）
 *   node scripts/spec-lint.mjs --all          # adm-web 内检查全部已登记应用（同 frontend-kit.mjs）
 *   node scripts/spec-lint.mjs --json         # 机器可读输出
 *
 * 退出码：0 全绿；1 有违规；2 参数/环境错误。
 *
 * 说明：只做**无争议**的硬规则（安全/契约/禁用依赖），有业务判断的部分留人工复核，
 * 免得门禁天天误报最后没人看。每条规则都在 `RULES` 里带违反条款与修法。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, "..");

/** 母版登记的 13 个前端：app → 相对 `rusthing/` 的目录。 */
const APP_DIRS = {
  adm: "adm-rs/adm-web",
  jobx: "jobx/jobx-web",
  dtw: "dtw-rs/dtw-web",
  smw: "smw/smw-web",
  oss: "oss-rs/oss-web",
  msg: "msg/msg-web",
  alarm: "alarm/alarm-web",
  dbz: "dbz/dbz-web",
  dcc: "dcc/dcc-web",
  pong: "pong/pong-web",
  ieh: "ieh/ieh-web",
  syn: "syn/syn-web",
  uiam: "uiam/uiam-web",
};

/** uiam 是联邦宿主：独立工具链，不要求 kit 脚本与 manifest（见架构规范 §8）。 */
const HOST_APPS = new Set(["uiam"]);

/**
 * 规则表：`code` 直接出现在输出里，方便和规范条款对照。
 * `glob` 限定文件类型，`exempt` 是明确豁免（例如 uiam 宿主）。
 */
const RULES = [
  {
    code: "FORBIDDEN_DEP",
    ref: "架构规范 §2 技术栈与依赖基线",
    fix: "移除依赖；日期能力用各端 src/lib/dayjs.ts 兼容层，请求走 src/lib/http.ts",
    deps: ["antd", "axios", "@ant-design/icons", "@ant-design/cssinjs", "dayjs", "moment"],
  },
  {
    code: "SCRIPT_MISSING",
    ref: "架构规范 §5.2 菜单与路由 / frontend-kit.json requiredScripts",
    fix: "在 package.json scripts 补齐 dev/build/typecheck/preview/manifest",
    scripts: ["dev", "build", "typecheck", "preview", "manifest"],
    exempt: HOST_APPS,
  },
  {
    code: "BORDER_COLLAPSE",
    ref: "表格规范 §1.2 表格骨架固定 border-separate",
    fix: "改 border-separate border-spacing-0，行线画在 td 上（border-collapse 会让 Safari 忽略 sticky 表头）",
    pattern: /border-collapse:\s*collapse/,
    glob: [".css", ".ts", ".tsx", ".mjs"],
  },
  {
    code: "BORDER_COLLAPSE_CLASS",
    ref: "表格规范 §1.2 表格骨架固定 border-separate",
    fix: '把 Tailwind class `border-collapse` 换成 `border-separate border-spacing-0`',
    pattern: /className="[^"]*\bborder-collapse\b/,
    glob: [".tsx"],
  },
  {
    code: "NATIVE_DIALOG",
    ref: "架构规范 §6.1 危险操作二次确认 / overlay 统一",
    fix: "改用 overlay 的 useConfirm() / useToast()，不要用浏览器原生 confirm/alert/prompt",
    pattern: /window\.(confirm|alert|prompt)\s*\(/,
    glob: [".ts", ".tsx"],
  },
  {
    code: "MODAL_OUTSIDE_CLOSE_PROP",
    ref: "架构规范 §6.1 弹出窗体点外不关闭",
    fix: "移除 dismissable / maskClosable 属性；弹窗只能由关闭/取消按钮、Esc 或提交成功后的显式关闭退出",
    pattern: /\b(dismissable|maskClosable)\b/,
    glob: [".tsx"],
    // compat.tsx 为兼容旧 antd 调用签名仍接收 maskClosable，但不再生效
    skip: /\.test\.tsx$|\/components\/ui\/compat\.tsx$/,
  },
  {
    code: "MODAL_BACKDROP_CLICK",
    ref: "架构规范 §6.1 弹出窗体点外不关闭",
    fix: "删除遮罩上的 onClick 关闭回调（命令面板、移动端侧栏导航等非表单浮层除外）",
    pattern: /(bg-scrim|bg-black\/|bg-\[rgba\()[^>]*onClick\s*=/,
    glob: [".tsx"],
    skip: /\.test\.tsx$|\/components\/layout\/(CommandPalette|AppShell)\.tsx$/,
  },
  {
    code: "NUMBER_ID",
    ref: "架构规范 §3 类型与 ID：u64 保持字符串，禁止 Number(id)",
    fix: "按字符串比较 / 透传；只有确认安全的计数与图表数值才可转 number",
    pattern: /Number\(\s*[A-Za-z_$][\w.$]*[Ii]d\s*\)|parseInt\(\s*[A-Za-z_$][\w.$]*[Ii]d\b/,
    glob: [".ts", ".tsx"],
    skip: /\.test\.(ts|tsx)$/,
  },
  {
    code: "ROOT_COLOR_TOKEN",
    ref: "架构规范 §6.1 不得在全局 :root 写另一套 --color-*",
    fix: "改用 adm @theme 令牌（--color-* 由 @theme 生成），端自有前缀变量不要再进 :root",
    pattern: /^\s*--color-[a-z0-9-]+\s*:/,
    glob: [".css"],
    onlyIn: /^:root\s*\{/,
  },
  {
    code: "QUERY_DEFAULTS",
    ref: "架构规范 §4.2 React Query 默认 retry 1 / staleTime 10s / refetchOnWindowFocus false",
    fix: "把 QueryClient defaultOptions.queries 改成 retry: 1、staleTime: 10_000、refetchOnWindowFocus: false",
    glob: [".ts", ".tsx"],
    skip: /\.test\.(ts|tsx)$/,
  },
  {
    code: "LIST_NO_RELOAD",
    ref: "表格规范 §4 列表页一律接 onReload（无数据源时置灰而不是消失）",
    fix: "给列表 <SpecTable> 传 onReload={reload}；弹窗/抽屉小表请显式写 pagination={false} 或 fill={false}",
    // 按整个 JSX 起始标签判断，见 lintFile 里的专门分支
    jsxTag: true,
    glob: [".tsx"],
    skip: /\.test\.(ts|tsx)$/,
  },
];

/** 逐文件命中的规则。返回 { code, file, line, text }。 */
function lintFile(file, rules) {
  const raw = readFileSync(file, "utf8");
  const ext = extname(file);
  const lines = raw.split("\n");
  const hits = [];

  for (const rule of rules) {
    if (rule.glob && !rule.glob.includes(ext)) continue;
    if (rule.skip && rule.skip.test(file)) continue;
    if (rule.pattern) {
      lines.forEach((text, i) => {
        if (!rule.pattern.test(text)) return;
        if (rule.onlyIn && !hasRootSelectorAbove(lines, i, rule.onlyIn)) return;
        hits.push({ code: rule.code, file, line: i + 1, text: text.trim().slice(0, 160) });
      });
    }
  }

  // LIST_NO_RELOAD：按整个 JSX 起始标签判断，小表（分页/满高/序号关掉或没工具条）豁免
  const listRule = rules.find((r) => r.code === "LIST_NO_RELOAD");
  if (listRule && ext === ".tsx" && !/\.test\.tsx$/.test(file)) {
    const re = /<SpecTable\b/g;
    let m;
    while ((m = re.exec(raw))) {
      const seg = tagSlice(raw, m.index);
      const small =
        /pagination=\{false\}/.test(seg) ||
        /fill=\{false\}/.test(seg) ||
        /seq=\{false\}/.test(seg) ||
        /tools=\{\[\]\}/.test(seg);
      if (small || /onReload/.test(seg)) continue;
      const line = raw.slice(0, m.index).split("\n").length;
      hits.push({ code: "LIST_NO_RELOAD", file, line, text: "<SpecTable 无 onReload" });
    }
  }
  return hits;
}

/** 取一个 JSX 起始标签的完整属性区（跳过泛型 `<T>`，按大括号 / 引号感知扫到收尾 `>`）。 */
function tagSlice(raw, start) {
  let i = raw.indexOf("<SpecTable", start) + "<SpecTable".length;
  // 跳过组件泛型参数：<SpecTable<AdmUserVo> ...>
  if (raw[i] === "<") {
    let depth = 0;
    while (i < raw.length) {
      if (raw[i] === "<") depth += 1;
      else if (raw[i] === ">") {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
      i += 1;
    }
  }
  const from = i;
  let brace = 0;
  let quote = null;
  while (i < raw.length) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote && raw[i - 1] !== "\\") quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "{") {
      brace += 1;
    } else if (ch === "}") {
      brace = Math.max(0, brace - 1);
    } else if (ch === ">" && brace === 0) {
      return raw.slice(start, i + 1);
    }
    i += 1;
  }
  return raw.slice(start, Math.max(from, raw.length));
}

/** :root { ... } 块内判断（只看最近一个未闭合的 :root）。 */
function hasRootSelectorAbove(lines, index, onlyIn) {
  for (let i = index; i >= 0 && index - i < 60; i -= 1) {
    const text = lines[i];
    if (onlyIn.test(text)) return true;
    if (/^\}/.test(text)) return false;
  }
  return false;
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/** 检查一个端，返回 { app, findings } 。 */
function lintApp(app, dir) {
  const findings = [];
  const srcDir = join(dir, "src");
  const rules = RULES.filter((r) => !r.exempt || !r.exempt.has(app));

  const pkg = readJson(join(dir, "package.json"), {});
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  for (const rule of rules) {
    if (!rule.deps) continue;
    for (const dep of rule.deps) {
      if (deps[dep]) {
        findings.push({ code: rule.code, file: "package.json", line: 0, text: `依赖 ${dep} 仍声明` });
      }
    }
    for (const script of rule.scripts || []) {
      if (!pkg.scripts?.[script]) {
        findings.push({ code: rule.code, file: "package.json", line: 0, text: `缺少 script ${script}` });
      }
    }
  }

  for (const file of walk(srcDir)) {
    for (const hit of lintFile(file, rules)) {
      findings.push({ ...hit, file: relative(dir, hit.file) });
    }
  }

  // QUERY_DEFAULTS：在含 new QueryClient 的文件里核三个默认值
  const qcRule = rules.find((r) => r.code === "QUERY_DEFAULTS");
  if (qcRule) {
    const qcFiles = walk(srcDir).filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\.\w+$/.test(f) && readFileSync(f, "utf8").includes("new QueryClient({"));
    for (const file of qcFiles) {
      const text = readFileSync(file, "utf8");
      const rel = relative(dir, file);
      // 允许通过 createQueryClient() 之类封装间接给默认值：只看确实写了 defaultOptions 的地方
      const blocks = [...text.matchAll(/new QueryClient\(\{([\s\S]*?)\n\s*\}\)/g)].map((m) => m[1]);
      for (const block of blocks) {
        if (!/defaultOptions/.test(block)) continue;
        const missing = [];
        // retry 允许写成函数（401/403/404 不重试、其余 1 次），语义与 retry: 1 等价即可
        const retryOk = /retry:\s*1\b/.test(block) || (/retry:\s*\(/.test(block) && /count\s*<\s*1/.test(block));
        if (!retryOk) missing.push("retry: 1");
        if (!/staleTime:\s*(10_000|10000)\b/.test(block)) missing.push("staleTime: 10_000");
        if (!/refetchOnWindowFocus:\s*false/.test(block)) missing.push("refetchOnWindowFocus: false");
        for (const item of missing) {
          findings.push({ code: "QUERY_DEFAULTS", file: rel, line: 0, text: `QueryClient 默认值与规范不一致：缺 ${item}` });
        }
      }
    }
  }

  // 去重：同一 code + file + line 只留一条（QUERY_DEFAULTS 的 pattern 命中与语义检查会重复）
  const seen = new Set();
  return {
    app,
    findings: findings.filter((f) => {
      const key = `${f.code}|${f.file}|${f.line}|${f.text}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  };
}

function resolveApps(argv) {
  const all = argv.includes("--all");
  const appArg = argv.includes("--app") ? argv[argv.indexOf("--app") + 1] : undefined;
  const rusthingRoot = resolve(webRoot, "..", "..");

  if (all || appArg) {
    if (appArg && !APP_DIRS[appArg]) {
      console.error(`未知应用 ${appArg}，可选：${Object.keys(APP_DIRS).join(" / ")}`);
      process.exit(2);
    }
    const targets = appArg ? { [appArg]: APP_DIRS[appArg] } : APP_DIRS;
    const out = [];
    for (const [app, rel] of Object.entries(targets)) {
      const dir = join(rusthingRoot, rel);
      if (!existsSync(join(dir, "src"))) {
        out.push({ app, findings: [], skipped: `未找到 ${rel}` });
        continue;
      }
      out.push(lintApp(app, dir));
    }
    return out;
  }

  // 当前端模式：只检查当前目录，不依赖 rusthing 的聚合布局（构建机、各仓独立 clone 都能跑）
  const app = webRoot.split("/").pop()?.replace(/-web$/, "") || "current";
  return [lintApp(app, webRoot)];
}

const argv = process.argv.slice(2);
const results = resolveApps(argv);

const RULE_INDEX = new Map(RULES.map((r) => [r.code, r]));
if (argv.includes("--json")) {
  console.log(JSON.stringify(results, null, 2));
} else {
  let total = 0;
  for (const { app, findings, skipped } of results) {
    if (skipped) {
      console.log(`[${app}] 跳过：${skipped}`);
      continue;
    }
    if (findings.length === 0) {
      console.log(`[${app}] OK`);
      continue;
    }
    console.log(`[${app}] ${findings.length} 项`);
    const byCode = new Map();
    for (const f of findings) byCode.set(f.code, [...(byCode.get(f.code) || []), f]);
    for (const [code, list] of byCode) {
      const rule = RULE_INDEX.get(code);
      console.log(`  ${code}（${list.length}）— 依据 ${rule?.ref || "-"}`);
      if (rule?.fix) console.log(`    修法：${rule.fix}`);
      for (const f of list.slice(0, 10)) {
        console.log(`    ${f.file}${f.line ? `:${f.line}` : ""}  ${f.text}`);
      }
      if (list.length > 10) console.log(`    … 另有 ${list.length - 10} 处`);
    }
    total += findings.length;
  }
  console.log(total === 0 ? "\nSPEC_OK" : `\nSPEC_FAIL ${total}`);
}
process.exitCode = results.some((r) => r.findings.length > 0) ? 1 : 0;
