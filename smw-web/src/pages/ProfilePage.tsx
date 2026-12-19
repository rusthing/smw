import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/auth/AuthContext";
import { admAuthApi, currentUserApi } from "@/lib/adm-api";
import { cn, formatMs } from "@/lib/utils";
import type { AdmAccountUser, AdmAccountPerm } from "@/lib/adm-contract";
import { sm3 } from "@/lib/sm3";
import { appConfig } from "@/app.config";
import { Badge, Button, Field, Hint, Input, PageHeader, Panel, Spinner, Textarea } from "@/components/ui/primitives";
import { useToast, useConfirm } from "@/components/ui/overlay";
import { AvatarPicker } from "@/components/ui/user-avatar";
import { ChevronDown, ChevronsDownUp, ChevronsUpDown, Eraser, KeyRound, LoaderCircle, RefreshCw, ShieldCheck, UserCircle } from "lucide-react";

interface ProfileForm {
  nickName: string;
  accountAvatar: string;
  mobile: string;
  email: string;
  remark: string;
}

const EMPTY_FORM: ProfileForm = { nickName: "", accountAvatar: "", mobile: "", email: "", remark: "" };

function optionalText(value: string): string | undefined {
  const text = value.trim();
  return text ? text : undefined;
}

/**
 * 个人页权限展示：按主体折叠，展开后先看到权限名，再看到这条权限下面的 URN。
 */
export function ProfilePage() {
  const { session, authz, authzError, authzLoading, refreshAuthz, updateSession } = useAuth();
  const toast = useToast();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<ProfileForm>(EMPTY_FORM);
  const [savingProfile, setSavingProfile] = useState(false);
  const [clearingField, setClearingField] = useState<"mobile" | "email" | null>(null);
  const [oldPassword, setOldPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  const userQuery = useQuery({
    queryKey: ["user", "profile", session?.userId],
    queryFn: () => currentUserApi.get(session!.userId),
    enabled: Boolean(session),
  });

  useEffect(() => {
    const user = userQuery.data;
    if (!user) return;
    setForm({
      nickName: user.nickName ?? "",
      accountAvatar: user.accountAvatar ?? "",
      mobile: user.mobile ?? "",
      email: user.email ?? "",
      remark: user.remark ?? "",
    });
  }, [userQuery.data]);

  const roleNames = authz?.roles ?? [];
  const mobileSet = Boolean(userQuery.data?.mobile);
  const emailSet = Boolean(userQuery.data?.email);

  /**
   * 新结构：一条权限可以挂多条 URN。个人页按 `subject`（主体中文名）折叠，
   * 展开后先列权限名，再列这条权限下的 URN，避免几百条 URN 平铺成一整块。
   */
  const permGroups = useMemo(() => {
    const bySubject = new Map<string, AdmAccountPerm[]>();
    for (const perm of authz?.perms ?? []) {
      const subject = perm.subject || "未分类";
      const list = bySubject.get(subject) ?? [];
      list.push(perm);
      bySubject.set(subject, list);
    }
    return [...bySubject.entries()].sort(
      (a, b) =>
        b[1].reduce((sum, perm) => sum + perm.urns.length, 0) -
          a[1].reduce((sum, perm) => sum + perm.urns.length, 0) ||
        a[0].localeCompare(b[0]),
    );
  }, [authz?.perms]);

  const permUrnCount = useMemo(
    () => (authz?.perms ?? []).reduce((sum, perm) => sum + perm.urns.length, 0),
    [authz?.perms],
  );

  const [openResources, setOpenResources] = useState<Set<string>>(new Set());

  const allResourcesOpen = permGroups.length > 0 && permGroups.every(([resource]) => openResources.has(resource));
  const allResourcesCollapsed =
    permGroups.length > 0 && permGroups.every(([resource]) => !openResources.has(resource));
  const expandAllResources = () => setOpenResources(new Set(permGroups.map(([resource]) => resource)));
  const collapseAllResources = () => setOpenResources(new Set());

  const toggleResource = (resource: string) => {
    setOpenResources((current) => {
      const next = new Set(current);
      if (next.has(resource)) next.delete(resource);
      else next.add(resource);
      return next;
    });
  };

  const saveProfile = async () => {
    if (!session) return;
    setSavingProfile(true);
    try {
      await currentUserApi.modifyProfile(session.userId, {
        nickName: optionalText(form.nickName),
        // 空串折成 null：ModifyDto 的 Some(None) 表示清空，不传等于「不修改」
        accountAvatar: optionalText(form.accountAvatar),
        mobile: optionalText(form.mobile),
        email: optionalText(form.email),
        remark: optionalText(form.remark),
      });
      // 顶栏头像读的是会话，保存后同步一份，省得刷新才变
      updateSession({ accountAvatar: form.accountAvatar.trim() || undefined });
      toast.success("个人资料已保存");
      await queryClient.invalidateQueries({ queryKey: ["user", "profile"] });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存失败");
    } finally {
      setSavingProfile(false);
    }
  };

  /**
   * 显式清除手机号/邮箱：留空仍然表示「不修改」，只有点清除并确认后才提交 null。
   * ModifyDto 对 Option<String> 用 `Some(None)` 表达清空，其他字段不传即保持原值。
   */
  const clearContact = async (field: "mobile" | "email") => {
    if (!session) return;
    const label = field === "mobile" ? "手机号" : "邮箱";
    const confirmed = await confirm({
      title: `清除${label}`,
      description: `将清除该登录方式（${label}），清除后不能再使用它登录。此操作立即提交。`,
      confirmText: "清除",
      tone: "danger",
    });
    if (!confirmed) return;
    setClearingField(field);
    try {
      await currentUserApi.modifyProfile(session.userId, { [field]: null });
      setForm((current) => ({ ...current, [field]: "" }));
      // 只更新缓存里的该字段，避免整份 refetch 把其他未保存的草稿冲掉。
      queryClient.setQueryData<AdmAccountUser | undefined>(["user", "profile", session.userId], (current) =>
        current ? { ...current, [field]: undefined } : current,
      );
      toast.success(`${label}已清除`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `${label}清除失败`);
    } finally {
      setClearingField(null);
    }
  };

  const changePassword = async () => {
    if (!session) return;
    setPasswordError(null);
    if (!oldPassword) {
      setPasswordError("请输入当前口令");
      return;
    }
    if (newPassword.length < 6) {
      setPasswordError("新口令至少 6 位");
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError("两次输入的口令不一致");
      return;
    }
    setSavingPassword(true);
    try {
      await admAuthApi.changePassword({
        oldPswd: sm3(oldPassword),
        newPswd: sm3(newPassword),
      });
      updateSession({ loginPswdDefault: false });
      setOldPassword("");
      setNewPassword("");
      setConfirmPassword("");
      toast.success("口令已更新。旧令牌仍然有效，直到过期或登出。");
    } catch (error) {
      const message = error instanceof Error ? error.message : "修改口令失败";
      setPasswordError(message);
      toast.error(message);
    } finally {
      setSavingPassword(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="个人中心"
        subtitle="查看账号信息与权限，修改资料和登录口令。"
        actions={<Badge tone={roleNames.length > 0 ? "info" : "neutral"}>{roleNames.length > 0 ? `${roleNames.length} 个角色` : "未分配角色"}</Badge>}
      />

      {userQuery.isLoading ? (
        <Spinner />
      ) : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1fr_1fr]">
          <Panel title="账号信息" description="这些信息来自你的账号档案。" actions={<UserCircle size={15} className="text-muted" />}>
            <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-[12.5px] sm:grid-cols-2">
              <div>
                <dt className="text-muted">登录名</dt>
                <dd className="mt-0.5 font-medium text-ink">{userQuery.data?.name ?? session?.name}</dd>
              </div>
              <div>
                <dt className="text-muted">用户 ID</dt>
                <dd className="tnum mt-0.5 font-mono text-ink-soft">{session?.userId}</dd>
              </div>
              <div>
                <dt className="text-muted">账号状态</dt>
                <dd className="mt-0.5 inline-flex items-center gap-2">
                  <Badge tone={userQuery.data?.enabled ? "success" : "warn"}>
                    {userQuery.data?.enabled ? "启用" : "停用"}
                  </Badge>
                  {userQuery.data?.locked && <Badge tone="danger">已锁定</Badge>}
                </dd>
              </div>
              <div>
                <dt className="text-muted">最近登录</dt>
                <dd className="mt-0.5 font-mono text-[11.5px] text-ink-soft">{formatMs(userQuery.data?.lastLoginMs)}</dd>
              </div>
              <div>
                <dt className="text-muted">初始口令</dt>
                <dd className="mt-0.5">
                  <Badge tone={session?.loginPswdDefault ? "warn" : "success"}>
                    {session?.loginPswdDefault ? "仍为初始口令" : "已修改"}
                  </Badge>
                </dd>
              </div>
              <div>
                <dt className="text-muted">令牌到期</dt>
                <dd className="mt-0.5 font-mono text-[11.5px] text-ink-soft">{formatMs(session?.expireMs)}</dd>
              </div>
              <div>
                <dt className="text-muted">认证通道</dt>
                <dd className="mt-0.5 font-mono text-[11.5px] text-ink-soft">HttpOnly Cookie</dd>
              </div>
              <div>
                <dt className="text-muted">登录日志</dt>
                <dd className="mt-0.5 font-mono text-[11.5px] text-ink-soft">{session?.loginLogId || "--"}</dd>
              </div>
            </dl>
            {(appConfig.profileHints?.length ?? 0) > 0 && (
              <div className="mt-3 flex flex-col gap-2">
                {appConfig.profileHints?.map((hint) => (
                  <Hint key={hint}>{hint}</Hint>
                ))}
              </div>
            )}
          </Panel>

          <Panel
            title="角色与权限"
            description="这里汇总你当前拥有的角色、权限和菜单。"
            actions={<ShieldCheck size={15} className="text-muted" />}
          >
            {authzLoading ? (
              <Spinner label="加载中…" />
            ) : (
              <div className="flex flex-col gap-3 text-[12.5px]">
                <div>
                  <div className="text-muted">角色</div>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {roleNames.length === 0 ? (
                      <span className="text-[11.5px] text-muted">没有分配角色。</span>
                    ) : (
                      roleNames.map((role) => (
                        <Badge key={role.id} tone="info">
                          {role.name}
                        </Badge>
                      ))
                    )}
                  </div>
                </div>
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted">
                      权限（{permUrnCount} 条 URN / {permGroups.length} 个主体）
                    </span>
                    {permGroups.length > 0 && (
                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          onClick={expandAllResources}
                          disabled={allResourcesOpen}
                          aria-label="展开全部权限分组"
                          title="展开全部权限分组"
                          className="inline-flex h-6 w-6 items-center justify-center rounded text-accent transition-colors hover:bg-accent-soft disabled:cursor-default disabled:text-accent/35 disabled:hover:bg-transparent"
                        >
                          <ChevronsUpDown size={13} />
                        </button>
                        <button
                          type="button"
                          onClick={collapseAllResources}
                          disabled={allResourcesCollapsed}
                          aria-label="收起全部权限分组"
                          title="收起全部权限分组"
                          className="inline-flex h-6 w-6 items-center justify-center rounded text-accent transition-colors hover:bg-accent-soft disabled:cursor-default disabled:text-accent/35 disabled:hover:bg-transparent"
                        >
                          <ChevronsDownUp size={13} />
                        </button>
                      </div>
                    )}
                  </div>
                  {permGroups.length === 0 ? (
                    <p className="mt-1.5 text-[11.5px] text-muted">没有权限行。</p>
                  ) : (
                    <div className="mt-1.5 flex max-h-56 flex-col gap-1 overflow-y-auto">
                      {permGroups.map(([subject, perms]) => {
                        const open = openResources.has(subject);
                        const urnCount = perms.reduce((sum, perm) => sum + perm.urns.length, 0);
                        return (
                          <div key={subject} className="rounded-lg border border-line">
                            <button
                              type="button"
                              onClick={() => toggleResource(subject)}
                              className="flex w-full items-center gap-2 px-2 py-1.5 text-left hover:bg-sunken"
                            >
                              <span className="text-[11.5px] font-medium text-ink-soft">{subject}</span>
                              <span className="tnum text-[10.5px] text-muted">
                                {perms.length} 权限 / {urnCount} URN
                              </span>
                              <span className="flex-1" />
                              <ChevronDown
                                size={12}
                                className={cn("shrink-0 text-muted transition-transform", open && "rotate-180")}
                              />
                            </button>
                            {open && (
                              <div className="flex flex-col gap-1.5 border-t border-line px-2 py-1.5">
                                {perms.map((perm) => (
                                  <div key={perm.id} className="flex flex-col gap-1">
                                    <span className="text-[11px] font-medium text-ink-soft">
                                      {perm.name}
                                    </span>
                                    <div className="flex flex-wrap gap-1">
                                      {perm.urns.map((urn) => (
                                        <code
                                          key={urn}
                                          className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[10.5px] text-ink-soft"
                                        >
                                          {urn}
                                        </code>
                                      ))}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
                {authzError && <p className="text-[11.5px] text-danger">权限加载失败：{authzError}</p>}
                <Button size="sm" variant="secondary" onClick={() => void refreshAuthz()} disabled={authzLoading}>
                  <RefreshCw size={13} className={authzLoading ? "animate-spin" : ""} /> 刷新权限
                </Button>
              </div>
            )}
          </Panel>

          <Panel title="修改资料" description="只保存你改动过的内容。">
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <Field label="登录名" hint="登录名用于识别账号，不能修改。">
                <Input value={userQuery.data?.name ?? ""} disabled />
              </Field>
              <Field label="昵称">
                <Input value={form.nickName} onChange={(event) => setForm({ ...form, nickName: event.target.value })} />
              </Field>
              <div className="sm:col-span-2">
                <Field label="头像" hint="换完点「保存资料」才生效；不设头像时界面回落到昵称首字。">
                  <AvatarPicker
                    value={form.accountAvatar}
                    name={form.nickName || userQuery.data?.name}
                    onChange={(next) => setForm((current) => ({ ...current, accountAvatar: next }))}
                  />
                </Field>
              </div>
              <Field
                label="手机号"
                hint={mobileSet ? "留空表示不修改；如需清空请点「清除」。" : "当前未设置。填写并保存后可绑定手机号登录。"}
              >
                <div className="flex items-center gap-2">
                  <Input
                    className="min-w-0 flex-1"
                    value={form.mobile}
                    placeholder={mobileSet ? "请输入手机号" : "未设置"}
                    onChange={(event) => setForm({ ...form, mobile: event.target.value })}
                  />
                  {mobileSet && (
                    <Button
                      size="sm"
                      variant="ghost"
                      title="清除手机号"
                      disabled={clearingField !== null || savingProfile}
                      onClick={() => void clearContact("mobile")}
                    >
                      <Eraser size={13} /> 清除
                    </Button>
                  )}
                </div>
              </Field>
              <Field
                label="邮箱"
                hint={emailSet ? "留空表示不修改；如需清空请点「清除」。" : "当前未设置。填写并保存后可绑定邮箱登录。"}
              >
                <div className="flex items-center gap-2">
                  <Input
                    className="min-w-0 flex-1"
                    value={form.email}
                    placeholder={emailSet ? "请输入邮箱" : "未设置"}
                    onChange={(event) => setForm({ ...form, email: event.target.value })}
                  />
                  {emailSet && (
                    <Button
                      size="sm"
                      variant="ghost"
                      title="清除邮箱"
                      disabled={clearingField !== null || savingProfile}
                      onClick={() => void clearContact("email")}
                    >
                      <Eraser size={13} /> 清除
                    </Button>
                  )}
                </div>
              </Field>
              <div className="sm:col-span-2">
                <Field label="备注">
                  <Textarea value={form.remark} onChange={(event) => setForm({ ...form, remark: event.target.value })} />
                </Field>
              </div>
            </div>
            <div className="mt-3 flex justify-end">
              <Button
                variant="primary"
                onClick={() => void saveProfile()}
                disabled={savingProfile || clearingField !== null}
              >
                {savingProfile ? "保存中…" : "保存资料"}
              </Button>
            </div>
          </Panel>

          <Panel
            title="修改登录口令"
            description="修改口令需先验证旧口令，保存后生成新的口令。"
            actions={<KeyRound size={15} className="text-muted" />}
          >
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <Field label="当前口令" required hint="用于确认是你本人操作。">
                  <Input
                    type="password"
                    value={oldPassword}
                    autoComplete="current-password"
                    onChange={(event) => setOldPassword(event.target.value)}
                  />
                </Field>
              </div>
              <Field label="新口令" required hint="至少 6 位。">
                <Input
                  type="password"
                  value={newPassword}
                  autoComplete="new-password"
                  onChange={(event) => setNewPassword(event.target.value)}
                />
              </Field>
              <Field label="确认新口令" required>
                <Input
                  type="password"
                  value={confirmPassword}
                  autoComplete="new-password"
                  onChange={(event) => setConfirmPassword(event.target.value)}
                />
              </Field>
            </div>
            {passwordError && <p className="mt-2 text-[11.5px] text-danger">{passwordError}</p>}
            <div className="mt-3 flex items-center justify-between gap-2">
              <p className="text-[11.5px] leading-relaxed text-muted">
                只改当前账号的登录口令，不再复用 PUT /adm/user。
              </p>
              <Button variant="primary" onClick={() => void changePassword()} disabled={savingPassword}>
                {savingPassword ? (
                  <>
                    <LoaderCircle size={14} className="animate-spin" /> 提交中…
                  </>
                ) : (
                  "修改口令"
                )}
              </Button>
            </div>
          </Panel>
        </div>
      )}
    </div>
  );
}
