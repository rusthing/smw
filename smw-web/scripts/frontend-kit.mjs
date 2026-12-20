#!/usr/bin/env node
/**
 * frontend-kit 同源同步与漂移检查。
 *
 * 母版仓：普通受管文件必须与当前 adm-web 一致。
 * 独立仓：没有 adm 源码时，以自己的 frontend-kit.lock.json 校验本地漂移；
 *         母版升级由 adm-web 的 check --all 或显式 --from 复核。
 * localOverrides：允许保留人工合并的端差异，但必须有 owner/原因/复核条件，
 *         并在 lock 中记录目标文件哈希与已复核的母版哈希。sync 不覆盖这些文件。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const master = resolve(here, "..");
const workspace = resolve(master, "../..");
const manifestPath = resolve(master, "frontend-kit.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const lockPath = resolve(master, "frontend-kit.lock.json");

/** 任何 profile 都必须具备的构建底座（共享元件本身离不开 React/Tailwind/TS）。 */
const CORE_DEPS = new Set([
  "react", "react-dom", "typescript", "vite", "vitest",
  "tailwindcss", "@tailwindcss/vite", "@vitejs/plugin-react", "@types/react", "@types/react-dom",
]);

const args = process.argv.slice(2);
const command = args[0] ?? "check";
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const flag = (name) => args.includes(name);

function digest(text) {
  return createHash("sha256").update(text).digest("hex");
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function targetDir() {
  const app = option("--app");
  const to = option("--to");
  if (app && manifest.apps?.[app]) return resolve(workspace, manifest.apps[app].root);
  if (to) return resolve(process.cwd(), to);
  return master;
}

function checkDependencies(target, profile = "full") {
  const pkgPath = resolve(target, "package.json");
  if (!existsSync(pkgPath)) return [`缺少 package.json：${pkgPath}`];
  const pkg = readJson(pkgPath);
  const problems = [];
  // components profile 只承载共享元件：不要求路由、数据请求这类业务依赖，
  // 但共享元件自身用到的库（见 manifest.profileDependencies）必须齐。
  const profileDeps = new Set(manifest.profileDependencies?.[profile] ?? []);
  const allowed = (name) =>
    profile === "full" || profileDeps.has(name) || CORE_DEPS.has(name);
  if (!manifest.packageManager) {
    problems.push("frontend-kit.json 缺少 packageManager 基线");
  } else if (pkg.packageManager !== manifest.packageManager) {
    problems.push(`packageManager=${pkg.packageManager ?? "缺失"}（应为 ${manifest.packageManager}）`);
  }
  for (const [section, required] of [
    ["dependencies", manifest.dependencies],
    ["devDependencies", manifest.devDependencies],
  ]) {
    for (const [name, range] of Object.entries(required)) {
      if (!allowed(name)) continue;
      const actual = pkg[section]?.[name];
      if (!actual) {
        problems.push(`${section}.${name} 缺失（基线 ${range}）`);
      } else {
        const requiredMajor = Number((range.match(/(\d+)/) ?? [])[1]);
        const actualMajor = Number((actual.match(/(\d+)/) ?? [])[1]);
        if (Number.isFinite(requiredMajor) && Number.isFinite(actualMajor) && actualMajor < requiredMajor) {
          problems.push(`${section}.${name}=${actual} 低于基线主版本 ${range}`);
        }
      }
    }
  }
  for (const [name, script] of Object.entries(manifest.requiredScripts)) {
    if (!pkg.scripts?.[name]) problems.push(`scripts.${name} 缺失（应为 ${script}）`);
  }
  if (pkg.scripts?.build && !pkg.scripts.build.includes("tsc") && !pkg.scripts.build.includes("typecheck")) {
    problems.push("build 未包含 TypeScript 检查");
  }
  return problems;
}

function sourceHashes() {
  const hashes = {};
  for (const file of [...manifest.files, ...Object.keys(manifest.optionalFiles ?? {})]) {
    const path = resolve(master, file);
    if (!existsSync(path)) throw new Error(`kit 清单文件不存在：${file}`);
    hashes[file] = digest(readFileSync(path, "utf8"));
  }
  return hashes;
}

/** 各 profile 同步哪些文件：full 全量、contracts 只同步契约、components 只同步共享元件。 */
function filesFor(profile) {
  if (profile === "contracts") return manifest.contractFiles;
  if (profile === "components") return manifest.componentFiles ?? [];
  return manifest.files;
}

/** 受管文件必须来自对应清单，写错要报出来，避免「同步了不该同步的文件」。 */
function allowedFor(profile) {
  return new Set([...filesFor(profile), ...Object.keys(manifest.optionalFiles ?? {})]);
}

function appCodeFor(target) {
  return option("--app") ?? manifest.app ?? (manifest.apps &&
    Object.keys(manifest.apps).find((key) => resolve(workspace, manifest.apps[key].root) === target));
}

function readTargetManifest(target) {
  const path = resolve(target, "frontend-kit.json");
  return existsSync(path) ? readJson(path) : null;
}

function overrideMap(targetManifest, appCode) {
  const result = new Map();
  const configured = manifest.apps?.[appCode]?.localOverrides ?? [];
  const local = targetManifest?.localOverrides ?? [];
  for (const item of [...configured, ...local]) {
    if (item?.file) result.set(item.file, item);
  }
  return result;
}

function validateOverride(file, spec) {
  const missing = ["owner", "reason", "review"].filter((key) => typeof spec[key] !== "string" || !spec[key].trim());
  return missing.length ? [`覆盖 ${file} 缺少 ${missing.join("/")}，必须说明 owner、原因和复核条件`] : [];
}

function writeTargetManifest(target, appCode, profile, files, overrides) {
  const targetManifest = {
    ...manifest,
    ...(appCode ? { app: appCode } : {}),
    standalone: true,
    profile,
    files,
    apps: {},
    localOverrides: [...overrides.values()],
  };
  writeFileSync(resolve(target, "frontend-kit.json"), `${JSON.stringify(targetManifest, null, 2)}\n`);
}

function writeTargetLock(target, profile, files, optionalFiles, overrides, previous, approveOverrides) {
  const fileHashes = {};
  for (const file of [...files, ...optionalFiles]) {
    const path = resolve(target, file);
    if (!existsSync(path)) continue;
    // 普通 sync 只初始化/更新普通文件哈希；localOverrides 的目标哈希是人工批准记录。
    // 必须同时存在覆盖批准记录与旧目标哈希才能沿用；新覆盖/首次接入不得被 sync 隐式批准。
    const approvedBefore = previous?.localOverrides?.[file]?.target &&
      previous.localOverrides[file].target === previous?.files?.[file];
    if (overrides.has(file) && !approveOverrides) {
      if (approvedBefore) fileHashes[file] = previous.files[file];
    } else {
      fileHashes[file] = digest(readFileSync(path, "utf8"));
    }
  }
  const reviewed = { ...(previous?.localOverrides ?? {}) };
  if (approveOverrides) {
    for (const file of overrides.keys()) {
      reviewed[file] = {
        source: digest(readFileSync(resolve(master, file), "utf8")),
        target: digest(readFileSync(resolve(target, file), "utf8")),
      };
    }
  }
  const data = {
    version: manifest.version,
    profile,
    files: fileHashes,
    localOverrides: Object.fromEntries(
      Object.entries(reviewed).filter(([file]) => overrides.has(file)),
    ),
  };
  writeFileSync(resolve(target, "frontend-kit.lock.json"), `${JSON.stringify(data, null, 2)}\n`);
}

function checkTarget(target, { write = false } = {}) {
  const relative = target.startsWith(workspace) ? target.slice(workspace.length + 1) : target;
  const problems = [];
  const changed = [];
  const isMaster = target === master && manifest.standalone !== true;
  const standalone = manifest.standalone === true;
  const targetManifest = readTargetManifest(target);
  const targetLock = existsSync(resolve(target, "frontend-kit.lock.json"))
    ? readJson(resolve(target, "frontend-kit.lock.json"))
    : null;
  if (targetLock?.profile && !["contracts", "full", "components"].includes(targetLock.profile)) {
    problems.push(`frontend-kit.lock.json 的 profile 无效：${targetLock.profile}`);
  }
  const appCode = appCodeFor(target);
  const overrides = overrideMap(targetManifest, appCode);
  const profile = manifest.apps?.[appCode]?.profile ?? targetManifest?.profile ?? targetLock?.profile ?? "full";
  // dropFiles：某个端不引入某个受管文件（例如 dtw 不用 adm 的 CrudPage 通用页框架）。
  // 必须是 manifest.files 里的条目，写错了要报出来，否则「排除」会变成静默失效。
  const dropped = new Set(manifest.apps?.[appCode]?.dropFiles ?? []);
  for (const file of dropped) {
    if (!manifest.files.includes(file)) problems.push(`dropFiles 列了不在受管清单里的文件：${file}`);
  }
  const files = filesFor(profile).filter((file) => !dropped.has(file));
  const optionalEntries = profile === "full" ? Object.entries(manifest.optionalFiles ?? {}) : [];
  const appConfigPath = resolve(target, "src/app.config.ts");
  const customShell = existsSync(appConfigPath) &&
    /customShell\s*:\s*true/.test(readFileSync(appConfigPath, "utf8"));
  if (profile === "full" && !isMaster && !existsSync(appConfigPath)) {
    problems.push("尚未接入：缺少受保护的 src/app.config.ts（先按 adm 模板创建端差异配置）");
  }
  if (write && standalone) {
    throw new Error("独立仓不能从自身同步；请在 adm-rs/adm-web 执行 kit:sync --app <app>");
  }

  const verify = (file, optionalReason) => {
    const from = resolve(master, file);
    const to = resolve(target, file);
    const spec = overrides.get(file);
    if (spec) problems.push(...validateOverride(file, spec));
    if (!existsSync(from)) {
      problems.push(`母版缺少 ${file}`);
      return;
    }
    if (!existsSync(to)) {
      if (write && !spec) {
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, readFileSync(from));
        changed.push(`+ ${file}`);
      } else {
        problems.push(spec ? `缺少人工合并文件 ${file}` : `缺失 ${file}${optionalReason ? `（${optionalReason}）` : ""}`);
      }
      return;
    }

    const sourceText = readFileSync(from, "utf8");
    const actualHash = digest(readFileSync(to, "utf8"));
    const sourceHash = digest(sourceText);
    const approvedTarget = targetLock?.files?.[file];

    if (spec) {
      const approval = targetLock?.localOverrides?.[file];
      if (!approval?.target || !approvedTarget) {
        problems.push(`覆盖 ${file} 尚未批准：人工复核后执行 kit:approve --app ${appCode}`);
      } else if (approval.target !== approvedTarget || actualHash !== approvedTarget) {
        problems.push(`覆盖 ${file} 相对已批准版本有本地改动，需重新复核并 kit:approve`);
      }
      if (!standalone && approval?.source !== sourceHash) {
        problems.push(`覆盖 ${file} 的母版已升级，需人工复核合并后 kit:approve`);
      }
      return;
    }

    if (isMaster) {
      const approvedSource = targetLock?.files?.[file];
      if (!approvedSource) problems.push(`母版 lock 缺少 ${file}，请执行 kit:lock`);
      else if (actualHash !== approvedSource) problems.push(`母版文件已变更，复核后请执行 kit:lock：${file}`);
      return;
    }
    if (standalone) {
      if (!approvedTarget) problems.push(`lock 缺少 ${file} 的哈希，请在母版仓重新 sync`);
      else if (actualHash !== approvedTarget) problems.push(`漂移 ${file}`);
      return;
    }
    if (actualHash !== sourceHash) {
      if (write) {
        writeFileSync(to, sourceText);
        changed.push(`~ ${file}`);
      } else {
        problems.push(`漂移 ${file}`);
      }
    }
  };

  for (const file of files) verify(file);
  for (const [file, reason] of optionalEntries) {
    if (file.endsWith("AppShell.tsx") && customShell) continue;
    verify(file, reason);
  }

  if (write && !isMaster) {
    for (const file of ["scripts/frontend-kit.mjs"]) {
      const to = resolve(target, file);
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, readFileSync(resolve(master, file)));
    }
    writeTargetManifest(target, appCode, profile, files, overrides);
    writeTargetLock(
      target,
      profile,
      files,
      optionalEntries.filter(([file]) => !(file.endsWith("AppShell.tsx") && customShell)).map(([file]) => file),
      overrides,
      targetLock,
      flag("--approve-overrides"),
    );
  }
  if (profile === "full" || profile === "components") {
    problems.push(...checkDependencies(target, profile).map((item) => `依赖/脚本 ${item}`));
  }
  return { relative, problems, changed };
}

function approveTarget(target) {
  if (manifest.standalone === true) {
    throw new Error("请在 adm-rs/adm-web 执行 kit:approve --app <app>");
  }
  const targetManifest = readTargetManifest(target);
  const appCode = appCodeFor(target);
  const overrides = overrideMap(targetManifest, appCode);
  if (overrides.size === 0) throw new Error(`${appCode} 没有 localOverrides，无需 approve`);
  const lockPath = resolve(target, "frontend-kit.lock.json");
  const lock = existsSync(lockPath) ? readJson(lockPath) : { files: {} };
  lock.files ??= {};
  lock.localOverrides ??= {};
  for (const [file, spec] of overrides) {
    const problems = validateOverride(file, spec);
    if (problems.length) throw new Error(problems.join("；"));
    const to = resolve(target, file);
    if (!existsSync(to)) throw new Error(`人工合并文件不存在：${file}`);
    const targetHash = digest(readFileSync(to, "utf8"));
    lock.files[file] = targetHash;
    lock.localOverrides[file] = {
      source: digest(readFileSync(resolve(master, file), "utf8")),
      target: targetHash,
    };
    console.log(`已复核 ${appCode}: ${file}`);
  }
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  const profile = manifest.apps?.[appCode]?.profile ?? targetManifest?.profile ?? lock.profile ?? "full";
  const dropped = new Set(manifest.apps?.[appCode]?.dropFiles ?? []);
  writeTargetManifest(
    target,
    appCode,
    profile,
    filesFor(profile).filter((file) => !dropped.has(file)),
    overrides,
  );
}

function writeLock() {
  const lock = {
    version: manifest.version,
    generatedAt: new Date().toISOString(),
    files: sourceHashes(),
  };
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  console.log(`已写入 ${lockPath}（${Object.keys(lock.files).length} 个文件）`);
}

if (command === "lock") {
  writeLock();
} else if (command === "approve") {
  approveTarget(targetDir());
} else if (command === "check" && flag("--all")) {
  let failed = 0;
  for (const [app, config] of Object.entries(manifest.apps)) {
    const result = checkTarget(resolve(workspace, config.root));
    if (result.problems.length) {
      failed++;
      console.log(`\n[${app}] ${result.relative}`);
      for (const problem of result.problems) console.log(`  - ${problem}`);
    } else {
      console.log(`[${app}] OK`);
    }
  }
  process.exitCode = failed ? 1 : 0;
} else if (command === "sync" || command === "check") {
  const target = targetDir();
  const result = checkTarget(target, { write: command === "sync" || flag("--write") });
  for (const line of result.changed) console.log(line);
  if (result.problems.length) {
    console.error(`\n${result.relative} 存在 ${result.problems.length} 个问题：`);
    for (const problem of result.problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
  } else {
    console.log(`${result.relative}: frontend-kit ${manifest.version} OK（${manifest.files.length} 个受管文件）`);
  }
} else {
  console.error("用法：frontend-kit.mjs <check|sync|lock|approve> [--app <code>|--to <dir>|--all|--write]");
  process.exitCode = 2;
}
