import { describe, expect, it } from "vitest";
import { isFreshAuthz, matchPermUrn } from "@/auth/perm";

describe("isFreshAuthz", () => {
  it("拒绝 localStorage initialData、未成功响应和无会话", () => {
    expect(isFreshAuthz(true, { isSuccess: true, dataUpdatedAt: 0 })).toBe(false);
    expect(isFreshAuthz(true, { isSuccess: false, dataUpdatedAt: 1797314000000 })).toBe(false);
    expect(isFreshAuthz(false, { isSuccess: true, dataUpdatedAt: 1797314000000 })).toBe(false);
  });

  it("只放行当前 session 已成功返回的 /me", () => {
    expect(isFreshAuthz(true, { isSuccess: true, dataUpdatedAt: 1797314000000 })).toBe(true);
  });
});

describe("matchPermUrn", () => {
  it("按路径段边界匹配，role 不能命中 role-group / role-user / role-perm", () => {
    const perms = [
      "GET:/adm/role-group/page",
      "GET:/adm/role-user/list",
      "POST:/adm/role-perm",
    ];
    expect(matchPermUrn(perms, "GET:/adm/role")).toBe(false);
  });

  it("完全相等或前缀后紧跟 / 时命中", () => {
    const perms = ["GET:/adm/role", "GET:/adm/user/page", "POST:/adm/user"];
    expect(matchPermUrn(perms, "GET:/adm/role")).toBe(true);
    expect(matchPermUrn(perms, "GET:/adm/user")).toBe(true);
    expect(matchPermUrn(perms, "GET:/adm/user/1")).toBe(false);
  });

  it("忽略大小写与末尾斜杠，空前缀直接拒绝", () => {
    const perms = ["get:/ADM/Role/1"];
    expect(matchPermUrn(perms, "GET:/adm/role/")).toBe(true);
    expect(matchPermUrn(perms, "  ")).toBe(false);
    expect(matchPermUrn([], "GET:/adm/role")).toBe(false);
  });
});
