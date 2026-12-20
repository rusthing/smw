import { describe, expect, it } from "vitest";
import { commitLoginReturn, resolveLoginReturn } from "@/lib/login-return";

describe("resolveLoginReturn", () => {
  it("保留 adm 站内 returnUrl 的原有 Router 导航", () => {
    expect(resolveLoginReturn("/users?page=2")).toEqual({ path: "/users?page=2", crossApp: false });
    expect(resolveLoginReturn("/")).toEqual({ path: "/", crossApp: false });
    expect(resolveLoginReturn("/adm-rs-web/users?page=2")).toEqual({ path: "/users?page=2", crossApp: false });
  });

  it("仅允许登记的 smw 同源应用 base 做整页回跳", () => {
    expect(resolveLoginReturn("/smw-web/instances?app_code=smw_test")).toEqual({
      path: "/smw-web/instances?app_code=smw_test",
      crossApp: true,
    });
    expect(resolveLoginReturn("/smw-web")).toEqual({ path: "/smw-web", crossApp: true });
    expect(resolveLoginReturn("/smw-web?app_code=demo")).toEqual({
      path: "/smw-web?app_code=demo", crossApp: true,
    });
    expect(resolveLoginReturn("/adm-rs-web?from=login")).toEqual({
      path: "/?from=login", crossApp: false,
    });
  });

  it("拒绝开放重定向、未登记应用、login 自跳转和畸形路径", () => {
    for (const raw of [
      "//evil.example/smw-web/instances",
      "https://evil.example/smw-web/instances",
      "/pong-web/targets",
      "/smw-web-evil.example/path",
      "/login?returnUrl=%2Fsmw-web",
      "/\\evil.example/smw-web",
      "/smw-web/\njavascript:alert(1)",
      "/smw-web/../pong-web/targets",
      "/smw-web/%2e%2e/pong-web/targets",
      "/smw-web/%252e%252e/pong-web/targets",
      "/smw-web/..;/pong-web/targets",
      "/smw-web/instances;jsessionid=abc",
      "/smw-web/instances/./targets",
      "/smw-web//instances",
      "/smw-web/%2F..%2Fpong-web/targets",
      "/adm-rs-web/../pong-web/targets",
      "/adm-rs-web/login?returnUrl=%2Fsmw-web",
      "smw-web/instances",
    ]) {
      expect(resolveLoginReturn(raw), raw).toEqual({ path: "/", crossApp: false });
    }
  });
});

describe("commitLoginReturn", () => {
  it("跨应用整页 assign，adm 内使用 replace 路由导航", () => {
    const navigated: Array<{ path: string; replace: boolean }> = [];
    const assigned: string[] = [];
    const navigate = (path: string, options: { replace: true }) => navigated.push({ path, replace: options.replace });
    const assign = (path: string) => assigned.push(path);

    commitLoginReturn({ path: "/smw-web/instances?x=1", crossApp: true }, navigate, assign);
    commitLoginReturn({ path: "/users", crossApp: false }, navigate, assign);

    expect(assigned).toEqual(["/smw-web/instances?x=1"]);
    expect(navigated).toEqual([{ path: "/users", replace: true }]);
  });
});
