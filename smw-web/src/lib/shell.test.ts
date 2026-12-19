import { afterEach, describe, expect, it, vi } from "vitest";
import { appConfig } from "@/app.config";
import {
  crossShellUrlOf,
  APP_CODE,
  isCrossShell,
  markFederated,
  openJump,
  shellKind,
  type RefMenuLike,
} from "@/lib/shell";

const ref = (overrides: Partial<RefMenuLike> = {}): RefMenuLike => ({
  path: "/jobs",
  linkType: 1,
  refAppCode: "jobx",
  refAppHomeUrl: "/jobx-web/",
  ...overrides,
});

describe("APP_CODE", () => {
  it("来自受保护的 app config，而不是各端不可靠的部署路径", () => {
    expect(APP_CODE).toBe(appConfig.code);
  });
});

describe("isCrossShell", () => {
  it("来源应用就是本壳时不算跨壳", () => {
    expect(isCrossShell(ref(), "jobx")).toBe(false);
  });

  it("来源应用与本壳不同才算跨壳", () => {
    expect(isCrossShell(ref(), "adm")).toBe(true);
  });

  it("非引用行（没有 refAppCode）永远不算跨壳", () => {
    expect(isCrossShell(ref({ refAppCode: undefined }), "adm")).toBe(false);
  });

  it("本壳编码没配时，引用行一律按跨壳处理（宁可整页跳，不要 navigate 到 404）", () => {
    expect(isCrossShell(ref(), "")).toBe(true);
  });
});

describe("crossShellUrlOf", () => {
  it("站内前缀直接拼接，斜杠数量不敏感", () => {
    expect(crossShellUrlOf(ref(), "adm")).toBe("/jobx-web/jobs");
    expect(crossShellUrlOf(ref({ refAppHomeUrl: "/jobx-web" }), "adm")).toBe("/jobx-web/jobs");
    expect(crossShellUrlOf(ref({ path: "jobs" }), "adm")).toBe("/jobx-web/jobs");
  });

  it("承载壳配成绝对地址时按 URL 规则拼接", () => {
    expect(crossShellUrlOf(ref({ refAppHomeUrl: "https://example.com/jobx/" }), "adm")).toBe(
      "https://example.com/jobx/jobs",
    );
  });

  it("同壳返回 null，按原类型走本壳路由", () => {
    expect(crossShellUrlOf(ref(), "jobx")).toBeNull();
  });

  it("外链 / iframe 的 path 本身就是地址，不必拼壳前缀", () => {
    expect(crossShellUrlOf(ref({ linkType: 2, path: "https://example.com" }), "adm")).toBeNull();
  });

  it("home_url 没配时拼不出来，返回 null（调用方按不可导航处理）", () => {
    expect(crossShellUrlOf(ref({ refAppHomeUrl: "" }), "adm")).toBeNull();
  });
});

describe("壳身份与跳转", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("默认是独立站，`markFederated()` 之后变联邦窗口", () => {
    expect(shellKind()).toBe("standalone");
    markFederated();
    expect(shellKind()).toBe("federation");
  });

  // 上面的用例已把壳切成联邦；顺序依赖是刻意的：openJump 只测新开标签这一支。
  it("联邦窗口里跨壳跳转开新标签，不动当前窗口", () => {
    // 这些用例跑在 node 环境（没有 DOM），`window.open` 用一个假对象替身即可。
    const open = vi.fn(() => null);
    vi.stubGlobal("window", { open });
    openJump("/jobx-web/jobs");
    expect(open).toHaveBeenCalledWith("/jobx-web/jobs", "_blank", "noopener,noreferrer");
  });
});