import crypto from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtistInvitation } from "./community-store";
import type { StoredUser } from "./auth-store";

const persistence = vi.hoisted(() => ({
  documents: new Map<string, any>(),
  locks: new Map<string, Promise<unknown>>(),
  failSave: "",
  failCommit: "",
  active: 0,
  peak: 0,
  events: [] as string[],
  pausePostRead: undefined as { entered: () => void; waiting: Promise<void> } | undefined,
  postTransactions: 0,
  unlockedPostWrites: 0,
}));

// 仅替换持久化：真实路由、状态机、auth 写锁和会话验证均执行。
vi.mock("./postgres-json-store", () => ({
  PostgresJsonDocumentStore: class {
    constructor(_url: string, private key: string) {}
    async load() {
      const snapshot = structuredClone(persistence.documents.get(this.key) ?? null);
      if (this.key === "community-posts" && persistence.pausePostRead) {
        const gate = persistence.pausePostRead;
        persistence.pausePostRead = undefined;
        gate.entered();
        await gate.waiting;
      }
      return snapshot;
    }
    async save(data: unknown) {
      if (this.key === "community-posts") persistence.unlockedPostWrites++;
      persistence.events.push(`save:${this.key}`);
      if (persistence.failSave === this.key) {
        persistence.failSave = "";
        throw new Error("模拟数据库写入失败");
      }
      persistence.documents.set(this.key, structuredClone(data));
    }
    async transaction(fn: (tx: any) => Promise<unknown>) {
      return this.transactionDocuments([this.key], tx => fn({
        load: () => tx.load(this.key), save: (data: unknown) => tx.save(this.key, data),
      }));
    }
    async transactionDocuments(keys: readonly string[], fn: (tx: any) => Promise<unknown>) {
      persistence.active++;
      persistence.peak = Math.max(persistence.peak, persistence.active);
      const allowed = [...new Set(keys)].sort();
      const unlocks: (() => void)[] = [];
      const drafts = new Map<string, unknown>();
      const assertAllowed = (key: string) => {
        if (!allowed.includes(key)) throw new Error(`事务未锁定文档：${key}`);
      };
      try {
        for (const key of allowed) {
          const previous = persistence.locks.get(key) ?? Promise.resolve();
          let unlock!: () => void;
          persistence.locks.set(key, new Promise<void>(resolve => { unlock = resolve; }));
          await previous;
          unlocks.push(unlock);
          persistence.events.push(`begin:${key}`);
          if (key === "community-posts") persistence.postTransactions++;
        }
        const result = await fn({
          load: async (key: string) => {
            assertAllowed(key);
            await new Promise<void>(resolve => setImmediate(resolve));
            const snapshot = structuredClone(drafts.has(key) ? drafts.get(key) : persistence.documents.get(key) ?? null);
            if (key === "community-posts" && persistence.pausePostRead) {
              const gate = persistence.pausePostRead;
              persistence.pausePostRead = undefined;
              gate.entered();
              await gate.waiting;
            }
            return snapshot;
          },
          save: async (key: string, data: unknown) => {
            assertAllowed(key);
            persistence.events.push(`save:${key}`);
            if (persistence.failSave === key) {
              persistence.failSave = "";
              throw new Error("模拟数据库写入失败");
            }
            drafts.set(key, structuredClone(data));
          },
        });
        if (allowed.includes(persistence.failCommit)) {
          persistence.failCommit = "";
          throw new Error("模拟数据库提交失败");
        }
        for (const [key, data] of drafts) persistence.documents.set(key, data);
        for (const key of allowed) persistence.events.push(`commit:${key}`);
        return result;
      } finally {
        persistence.active--;
        for (const unlock of unlocks.reverse()) unlock();
      }
    }
  },
}));
vi.mock("./model-router", () => ({ listSelectableModelIds: () => [], normalizeAllowedModels: (v: unknown) => v }));
vi.mock("./notifications", () => ({ buildVerificationCodeEmailHtml: vi.fn(), sendUserEmailNotification: vi.fn() }));
vi.mock("./sms-service", () => ({ normalizeMainlandPhone: vi.fn(), sendSmsVerificationCode: vi.fn() }));

const INVITATIONS = "community-artist-invitations";
let auth: typeof import("./auth-store");
let store: typeof import("./community-store");
let server: Server;
let origin: string;
let uploadsRoot: string;
const imageBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2uoAAAAASUVORK5CYII=", "base64");
const user = (id: string, extra: Partial<StoredUser> = {}): StoredUser => ({
  id, username: `${id}@example.test`, loginKey: `${id}@example.test`,
  passwordHash: "不可登录", salt: "测试盐", createdAt: "2026-01-01T00:00:00.000Z",
  role: "viewer", status: "active", ...extra,
});
const users = () => persistence.documents.get("auth-users").users as StoredUser[];
const target = () => users().find(u => u.id === "artist")!;
const invitations = () => (persistence.documents.get(INVITATIONS)?.invitations ?? []) as ArtistInvitation[];
const input = () => ({ userId: "artist", username: target().username, invitedBy: "admin", invitedByUsername: "admin@example.test" });
const seedInvitation = (status: ArtistInvitation["status"], id = crypto.randomUUID()) => {
  const item: ArtistInvitation = { ...input(), id, status, createdAt: new Date().toISOString() };
  persistence.documents.set(INVITATIONS, { invitations: [...invitations(), item] });
  return item;
};
async function request(method: string, route: string, token?: string, body?: unknown) {
  const response = await fetch(`${origin}/api/community${route}`, {
    method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined || method === "GET" ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}
const confirm = (id: string) => request("POST", `/admin/artist-invitations/${id}/confirm`, "admin");
const uploadFields = () => ({
  title: "艺术家上传测试", prompt: "测试提示词", description: "测试作品",
  isAiGenerated: "true", isOriginal: "true", isOpenSource: "true", allowCommercialUse: "true",
  disclaimerAccepted: "true", tags: JSON.stringify(["平面设计"]),
});
async function uploadPost(token = "artist", fields: Record<string, string | boolean> = uploadFields(), includeImage = true) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, String(value));
  if (includeImage) form.set("image", new Blob([imageBytes], { type: "image/png" }), "artwork.png");
  const response = await fetch(`${origin}/api/community/posts`, {
    method: "POST", headers: { authorization: `Bearer ${token}` }, body: form,
  });
  return { status: response.status, body: await response.json() };
}
async function uploadedFiles() {
  // 目录从空的 mkdtemp 开始，递归快照也能发现落在 community 之外的意外文件。
  return (await readdir(uploadsRoot, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name)).sort();
}
async function grantArtistViaHttp(userId = "artist") {
  const account = users().find(u => u.id === userId)!.username;
  const sent = await request("POST", "/admin/invite-artist", "admin", { account });
  expect(sent.status).toBe(200);
  expect(sent.body.invitation.status).toBe("pending");
  const id = sent.body.invitation.id;
  const accepted = await request("POST", `/artist-invitations/${id}/accept`, userId);
  expect(accepted.status).toBe(200);
  expect(accepted.body.invitation.status).toBe("accepted");
  const granted = await confirm(id);
  expect(granted.status).toBe(200);
  expect(granted.body.invitation.status).toBe("granted");
  return id;
}

beforeAll(async () => {
  uploadsRoot = await mkdtemp(path.join(os.tmpdir(), "artx-community-upload-test-"));
  vi.stubEnv("ARTX_UPLOADS_DIR", uploadsRoot);
  const { getUploadsRoot } = await import("./local-image-storage");
  expect(getUploadsRoot()).toBe(uploadsRoot);
  vi.stubEnv("ARTX_AUTH_DATA_BACKEND", "postgres");
  vi.stubEnv("DATABASE_URL", "postgres://community-test");
  vi.stubEnv("ARTX_BOOTSTRAP_ADMIN_USERNAME", "");
  vi.stubEnv("ARTX_BOOTSTRAP_ADMIN_PASSWORD", "");
  vi.stubEnv("ARTX_DEV_AUTO_LOGIN", "false");
  vi.stubEnv("ADMIN_SESSION_SECRET", "");
  auth = await import("./auth-store");
  store = await import("./community-store");
  const { default: router } = await import("./community-routes");
  const app = express();
  app.use(express.json());
  app.use("/uploads", express.static(getUploadsRoot(), { fallthrough: false }));
  // 与生产挂载一致：先校验会话，再加载原始 StoredUser，绝不信任请求体角色。
  app.use("/api/community", async (req, _res, next) => {
    const result = await auth.getSessionUserFromAuthorization(req.headers.authorization);
    if (result.status === 200 && "user" in result.body) {
      (req as any).user = await auth.findUserById(result.body.user.id);
    }
    next();
  }, router);
  server = await new Promise<Server>(resolve => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const address = server.address() as { port: number };
  origin = `http://127.0.0.1:${address.port}`;
});
beforeEach(() => {
  persistence.documents.clear();
  persistence.locks.clear();
  persistence.failSave = persistence.failCommit = "";
  persistence.active = persistence.peak = 0;
  persistence.events = [];
  persistence.pausePostRead = undefined;
  persistence.postTransactions = 0;
  persistence.unlockedPostWrites = 0;
  const seeded = [user("admin", { role: "super_admin" }), user("artist"), user("other"),
    user("special", { username: "09beedesign@gmail.com", role: "viewer" }),
    user("disabled-admin", { role: "super_admin", status: "disabled" })];
  persistence.documents.set("auth-users", {
    users: seeded,
    sessions: seeded.map(u => ({ userId: u.id, tokenHash: crypto.createHash("sha256").update(u.id).digest("hex"),
      createdAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z" })),
  });
});
afterAll(async () => {
  try {
    if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  } finally {
    try {
      if (uploadsRoot) await rm(uploadsRoot, { recursive: true, force: true });
    } finally {
      vi.unstubAllEnvs();
    }
  }
});

describe("艺术家异步授权 HTTP 边界", () => {
  it.each([
    ["POST", "/admin/invite-artist"], ["POST", "/admin/grant-artist"],
    ["GET", "/admin/artist-invitations"], ["POST", "/admin/artist-invitations/id/confirm"],
    ["POST", "/admin/artist-invitations/id/revoke"],
  ])("%s %s 拒绝匿名、伪造角色与非超管", async (method, route) => {
    expect((await request(method, route, undefined, { role: "super_admin" })).status).toBe(401);
    expect((await request(method, route, "invalid-session")).status).toBe(401);
    expect((await request(method, route, "artist", { role: "super_admin" })).status).toBe(403);
    expect((await request(method, route, "disabled-admin")).status).toBe(403);
    expect(invitations()).toEqual([]);
  });
  it.each([["GET", "/artist-invitations"], ["POST", "/artist-invitations/id/accept"], ["POST", "/artist-invitations/id/decline"]])(
    "%s %s 必须有真实会话", async (method, route) => {
      expect((await request(method, route)).status).toBe(401);
    });
  it("原始 viewer 的特殊超管与 publicUser 使用相同角色，公开社区字段", async () => {
    target().communityRole = "artist";
    target().communityStatus = "frozen";
    const list = await auth.listAuthUsers();
    expect(list.find(u => u.id === "special")).toMatchObject({ role: "super_admin", isAdmin: true });
    expect(list.find(u => u.id === "artist")).toMatchObject({ communityRole: "artist", communityStatus: "frozen" });
    expect((await request("GET", "/admin/artist-invitations", "special")).status).toBe(200);
  });
  it("注册账号校验与完整三步流程，接受前和确认前都没有权限", async () => {
    expect((await request("POST", "/admin/invite-artist", "admin", { account: "" })).status).toBe(400);
    expect((await request("POST", "/admin/invite-artist", "admin", { account: "不存在" })).status).toBe(404);
    expect((await request("POST", "/admin/invite-artist", "admin", { account: "admin@example.test" })).status).toBe(400);
    const sent = await request("POST", "/admin/invite-artist", "admin", { account: "  ARTIST@EXAMPLE.TEST  " });
    expect(sent.status).toBe(200);
    expect(sent.body.invitation.status).toBe("pending");
    const id = sent.body.invitation.id;
    expect(target().communityRole).toBeUndefined();
    expect((await confirm(id)).status).toBe(400);
    expect((await request("POST", `/artist-invitations/${id}/accept`, "artist")).body.invitation.status).toBe("accepted");
    expect(target().communityRole).toBeUndefined();
    const confirmed = await confirm(id);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.invitation).toMatchObject({ id, status: "granted", grantedAt: expect.any(String) });
    expect(target()).toMatchObject({ communityRole: "artist", communityStatus: "active", artistGrantedBy: "admin", artistGrantInvitationId: id });
    expect((await confirm(id)).body.invitation).toEqual(confirmed.body.invitation);
  });
  it("旧 grant-artist 入口只能邀请，不能直授", async () => {
    const result = await request("POST", "/admin/grant-artist", "admin", { userId: "artist" });
    expect(result.body.invitation.status).toBe("pending");
    expect(target().communityRole).toBeUndefined();
  });
  it("不能查看、接受或拒绝他人的邀请", async () => {
    const invitation = seedInvitation("pending");
    expect((await request("GET", "/artist-invitations", "other")).body.invitations).toEqual([]);
    for (const action of ["accept", "decline"]) {
      expect((await request("POST", `/artist-invitations/${invitation.id}/${action}`, "other")).status).toBe(404);
    }
    expect(invitations()[0].status).toBe("pending");
  });
  it.each(["declined", "revoked"] as const)("%s 邀请不能确认或再接受", async status => {
    const invitation = seedInvitation(status);
    expect((await confirm(invitation.id)).status).toBe(400);
    expect((await request("POST", `/artist-invitations/${invitation.id}/accept`, "artist")).status).toBe(400);
    expect(target().communityRole).toBeUndefined();
  });
  it("本人拒绝、管理员撤回与历史列表均遵守归属和终态", async () => {
    const first = seedInvitation("pending");
    expect((await request("POST", `/artist-invitations/${first.id}/decline`, "artist")).body.invitation.status).toBe("declined");
    const second = await store.createArtistInvitation(input());
    expect((await request("POST", `/admin/artist-invitations/${second.id}/revoke`, "admin")).body.invitation.status).toBe("revoked");
    expect((await request("POST", `/admin/artist-invitations/${second.id}/revoke`, "admin")).status).toBe(400);
    expect((await request("GET", "/artist-invitations", "artist")).body.invitations).toHaveLength(2);
    expect((await request("GET", "/admin/artist-invitations", "admin")).body.invitations).toHaveLength(2);
    expect((await confirm("missing")).status).toBe(404);
  });
  it("撤回与确认并发时不能出现已撤回但新增权限", async () => {
    const invitation = seedInvitation("accepted");
    const results = await Promise.all([confirm(invitation.id), request("POST", `/admin/artist-invitations/${invitation.id}/revoke`, "admin")]);
    expect(results.map(r => r.status).sort()).toEqual([200, 400]);
    expect(invitations()[0].status === "granted").toBe(target().communityRole === "artist");
  });
  it("权限写入失败返回 500，邀请仍 accepted，重试成功", async () => {
    const invitation = seedInvitation("accepted");
    persistence.failSave = "auth-users";
    expect((await confirm(invitation.id)).status).toBe(500);
    expect(invitations()[0]).toMatchObject({ status: "accepted" });
    expect(invitations()[0].grantedAt).toBeUndefined();
    expect(target().communityRole).toBeUndefined();
    expect((await confirm(invitation.id)).body.invitation.status).toBe("granted");
  });
  it.each(["save", "commit"])("邀请 %s 失败时不显示完成，权限已落库也能幂等恢复", async phase => {
    const invitation = seedInvitation("accepted");
    if (phase === "save") persistence.failSave = INVITATIONS;
    else persistence.failCommit = INVITATIONS;
    expect((await confirm(invitation.id)).status).toBe(500);
    expect(invitations()[0].status).toBe("accepted");
    const grantedAt = target().artistGrantedAt;
    expect(target().communityRole).toBe("artist");
    const retry = await confirm(invitation.id);
    expect(retry.status).toBe(200);
    expect(retry.body.invitation).toMatchObject({ status: "granted", grantedAt });
    expect(target().artistGrantedAt).toBe(grantedAt);
    expect(persistence.events.indexOf("commit:auth-users")).toBeLessThan(persistence.events.indexOf(`save:${INVITATIONS}`));
  });
  it("auth 提交失败不能保存已完成邀请", async () => {
    const invitation = seedInvitation("accepted");
    persistence.failCommit = "auth-users";
    expect((await confirm(invitation.id)).status).toBe(500);
    expect(target().communityRole).toBeUndefined();
    expect(invitations()[0].status).toBe("accepted");
    expect((await confirm(invitation.id)).status).toBe(200);
  });
  it.each(["frozen", "disabled"])("邀请发出后被 %s，确认不能解冻或启用", async state => {
    const invitation = seedInvitation("accepted");
    if (state === "frozen") target().communityStatus = "frozen";
    else target().status = "disabled";
    expect((await confirm(invitation.id)).status).toBe(400);
    expect(target().communityRole).toBeUndefined();
    expect(invitations()[0].status).toBe("accepted");
    expect(state === "frozen" ? target().communityStatus : target().status).toBe(state);
  });
  it("撤权保留冻结状态，旧确认不能复活权限", async () => {
    const invitation = seedInvitation("accepted");
    expect((await confirm(invitation.id)).status).toBe(200);
    target().communityStatus = "frozen";
    expect((await request("POST", "/admin/revoke-artist", "admin", { userId: "artist" })).status).toBe(200);
    expect(target().communityStatus).toBe("frozen");
    target().communityStatus = "active";
    expect((await confirm(invitation.id)).status).toBe(400);
    expect(target().communityRole).toBeUndefined();
    expect((await request("POST", "/admin/invite-artist", "admin", { account: target().username })).status).toBe(200);
  });
});

describe("艺术家上传真实 multipart HTTP 边界", () => {
  it.each(["artist", "other"])("%s 从 pending→accepted→granted 后，原 viewer 会话可上传并读取实际文件", async userId => {
    const sessionsBefore = structuredClone(persistence.documents.get("auth-users").sessions);
    await grantArtistViaHttp(userId);
    const artist = users().find(u => u.id === userId)!;
    expect(artist).toMatchObject({ role: "viewer", communityRole: "artist", communityStatus: "active" });
    expect(persistence.documents.get("auth-users").sessions).toEqual(sessionsBefore);
    const settings = await request("GET", "/settings", userId);
    expect(settings.status).toBe(200);
    expect(settings.body).toMatchObject({ isArtist: true, isSuperAdmin: false, emergencySwitch: false });

    const filesBefore = await uploadedFiles();
    const uploaded = await uploadPost(userId, { ...uploadFields(), userId: "admin", username: "伪造账号", role: "super_admin" });
    expect(uploaded.status).toBe(200);
    expect(uploaded.body).toMatchObject({
      id: expect.any(String), userId, username: artist.username, title: "艺术家上传测试",
      prompt: "测试提示词", description: "测试作品", tags: ["平面设计"], status: "active",
      isAiGenerated: true, isOriginal: true, isOpenSource: true, allowCommercialUse: true,
      disclaimerAccepted: true, disclaimerAcceptedAt: expect.any(String),
    });
    expect(uploaded.body.imageUrl).toMatch(/^\/uploads\/community\/[^/]+\.png$/);
    expect(persistence.documents.get("community-posts").posts).toEqual([uploaded.body]);
    expect(await store.getPost(uploaded.body.id)).toEqual(uploaded.body);
    const filePath = path.join(uploadsRoot, "community", path.basename(uploaded.body.imageUrl));
    expect(await uploadedFiles()).toEqual([...filesBefore, filePath].sort());
    expect(await readFile(filePath)).toEqual(imageBytes);
    const image = await fetch(`${origin}${uploaded.body.imageUrl}`);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toContain("image/png");
    expect(Buffer.from(await image.arrayBuffer())).toEqual(imageBytes);
  });

  it.each(["普通用户", "pending", "accepted"])("%s 即使用真实会话与完整图片表单也返回 403，且不落地文件", async state => {
    if (state !== "普通用户") {
      const sent = await request("POST", "/admin/invite-artist", "admin", { account: target().username });
      expect(sent.status).toBe(200);
      expect(sent.body.invitation.status).toBe("pending");
      if (state === "accepted") {
        const accepted = await request("POST", `/artist-invitations/${sent.body.invitation.id}/accept`, "artist");
        expect(accepted.status).toBe(200);
        expect(accepted.body.invitation.status).toBe("accepted");
      }
    }
    expect((await request("GET", "/settings", "artist")).body.isArtist).toBe(false);
    const filesBefore = await uploadedFiles();
    const denied = await uploadPost("artist", { ...uploadFields(), role: "super_admin", communityRole: "artist" });
    expect(denied).toEqual({ status: 403, body: { error: "需要艺术家权限才能发布内容" } });
    expect(await uploadedFiles()).toEqual(filesBefore);
    expect(await store.listPosts({})).toEqual([]);
  });

  it.each(["冻结", "停用", "撤权"])("granted 后%s，原会话立即失去上传权限且不落地文件", async state => {
    await grantArtistViaHttp();
    expect((await request("GET", "/settings", "artist")).body.isArtist).toBe(true);
    if (state === "冻结") {
      expect((await request("POST", "/admin/freeze-account", "admin", { userId: "artist" })).status).toBe(200);
    } else if (state === "停用") {
      await auth.updateUser("artist", { status: "disabled" });
    } else {
      expect((await request("POST", "/admin/revoke-artist", "admin", { userId: "artist" })).status).toBe(200);
    }
    const settings = await request("GET", "/settings", "artist");
    expect(settings.status).toBe(200);
    expect(settings.body.isArtist).toBe(false);
    const filesBefore = await uploadedFiles();
    const denied = await uploadPost();
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe(state === "撤权" ? "需要艺术家权限才能发布内容" : "您的账号已被冻结或停用,无法发布内容");
    expect(await uploadedFiles()).toEqual(filesBefore);
    expect(await store.listPosts({})).toEqual([]);
  });

  it("应急开关启用时拒绝已 granted 艺术家上传，且不落地文件", async () => {
    await grantArtistViaHttp();
    expect((await request("POST", "/admin/emergency-switch", "admin", { enabled: true, reason: "测试应急拒绝" })).status).toBe(200);
    expect((await request("GET", "/settings", "artist")).body.emergencySwitch).toBe(true);
    const filesBefore = await uploadedFiles();
    expect(await uploadPost()).toEqual({ status: 503, body: { error: "社区功能暂时关闭,请稍后再试", emergencyMode: true } });
    expect(await uploadedFiles()).toEqual(filesBefore);
    expect(await store.listPosts({})).toEqual([]);
  });

  it("已授权艺术家缺图片返回 400，不创建文件或帖子", async () => {
    await grantArtistViaHttp();
    const filesBefore = await uploadedFiles();
    expect(await uploadPost("artist", uploadFields(), false)).toEqual({ status: 400, body: { error: "请上传图片" } });
    expect(await uploadedFiles()).toEqual(filesBefore);
    expect(await store.listPosts({})).toEqual([]);
  });

  it.each([false, "false"])("四项作品声明全部为 %s 也可发布，持久化均为 false", async value => {
    await grantArtistViaHttp();
    const uploaded = await uploadPost("artist", {
      ...uploadFields(), isAiGenerated: value, isOriginal: value, isOpenSource: value, allowCommercialUse: value,
    });
    expect(uploaded.status).toBe(200);
    expect(uploaded.body).toMatchObject({
      isAiGenerated: false, isOriginal: false, isOpenSource: false, allowCommercialUse: false,
      disclaimerAccepted: true,
    });
    expect(persistence.documents.get("community-posts").posts).toEqual([uploaded.body]);
    expect(await store.getPost(uploaded.body.id)).toEqual(uploaded.body);
  });

  it.each([
    { isAiGenerated: true, isOriginal: false, isOpenSource: "false", allowCommercialUse: "true" },
    { isAiGenerated: "false", isOriginal: "true", isOpenSource: true, allowCommercialUse: false },
  ])("作品声明混合勾选时按原选择持久化：%j", async declarations => {
    await grantArtistViaHttp();
    const uploaded = await uploadPost("artist", { ...uploadFields(), ...declarations });
    expect(uploaded.status).toBe(200);
    for (const [field, value] of Object.entries(declarations)) {
      expect(uploaded.body[field]).toBe(value === true || value === "true");
    }
    expect(persistence.documents.get("community-posts").posts).toEqual([uploaded.body]);
    expect(await store.getPost(uploaded.body.id)).toEqual(uploaded.body);
  });

  it("四项作品声明全部缺失时可发布并默认保存 false", async () => {
    await grantArtistViaHttp();
    const { title, prompt, description, disclaimerAccepted, tags } = uploadFields();
    const uploaded = await uploadPost("artist", { title, prompt, description, disclaimerAccepted, tags });
    expect(uploaded.status).toBe(200);
    expect(uploaded.body).toMatchObject({
      isAiGenerated: false, isOriginal: false, isOpenSource: false, allowCommercialUse: false,
      disclaimerAccepted: true,
    });
    expect(persistence.documents.get("community-posts").posts).toEqual([uploaded.body]);
    expect(await store.getPost(uploaded.body.id)).toEqual(uploaded.body);
  });

  it.each([undefined, "[]", "无效 JSON", "{}"])("已授权艺术家标签为 %s 返回 400，不创建帖子", async tags => {
    await grantArtistViaHttp();
    const fields: Record<string, string> = uploadFields();
    if (tags === undefined) delete fields.tags;
    else fields.tags = tags;
    const filesBefore = await uploadedFiles();
    expect(await uploadPost("artist", fields)).toEqual({ status: 400, body: { error: "请至少选择一个设计标签" } });
    expect(await uploadedFiles()).toEqual(filesBefore);
    expect(await store.listPosts({})).toEqual([]);
  });

  it.each([
    { label: "缺省", prompt: undefined, expected: "" },
    { label: "空串", prompt: "", expected: "" },
    { label: "空白", prompt: " \t\n ", expected: "" },
    { label: "有效字符串", prompt: "测试提示词", expected: "测试提示词" },
    { label: "带首尾空白", prompt: " \t 测试提示词 \n ", expected: "测试提示词" },
  ])("提示词为$label 时可发布，规范化后持久化并可通过 HTTP 读取", async ({ prompt, expected }) => {
    await grantArtistViaHttp();
    const fields: Record<string, string> = uploadFields();
    if (prompt === undefined) delete fields.prompt;
    else fields.prompt = prompt;
    const filesBefore = await uploadedFiles();
    const uploaded = await uploadPost("artist", fields);
    expect(uploaded.status).toBe(200);
    expect(uploaded.body.prompt).toBe(expected);
    expect(persistence.documents.get("community-posts").posts).toEqual([uploaded.body]);
    expect(await store.getPost(uploaded.body.id)).toEqual(uploaded.body);
    const fetched = await request("GET", `/posts/${uploaded.body.id}`, "artist");
    expect(fetched.status).toBe(200);
    expect(fetched.body.prompt).toBe(expected);
    const filePath = path.join(uploadsRoot, "community", path.basename(uploaded.body.imageUrl));
    expect(await uploadedFiles()).toEqual([...filesBefore, filePath].sort());
    expect(await readFile(filePath)).toEqual(imageBytes);
  });

  it.each(["数组", "对象"] as const)("提示词为%s 时返回明确 400，且不新增帖子或上传文件", async invalid => {
    await grantArtistViaHttp();
    const fields: Record<string, string> = uploadFields();
    delete fields.prompt;
    if (invalid === "数组") fields["prompt[]"] = "不能接受的数组";
    else fields["prompt[value]"] = "不能接受的对象";
    const filesBefore = await uploadedFiles();
    expect(await uploadPost("artist", fields)).toEqual({
      status: 400, body: { error: "提示词必须为字符串" },
    });
    expect(await uploadedFiles()).toEqual(filesBefore);
    expect(await store.listPosts({})).toEqual([]);
  });

  it.each((["title", "description"] as const).flatMap(field =>
    (["缺失", "空串", "空白", "数组", "对象"] as const).map(invalid => ({ field, invalid }))))(
    "$field 为$invalid 时返回明确 400，且不新增帖子或上传文件", async ({ field, invalid }) => {
      await grantArtistViaHttp();
      const fields: Record<string, string> = uploadFields();
      delete fields[field];
      if (invalid === "空串") fields[field] = "";
      if (invalid === "空白") fields[field] = " \t\n ";
      // multipart 的普通值均为字符串，使用 multer 的结构化字段解析构造非 string。
      if (invalid === "数组") fields[`${field}[]`] = "不能接受的数组";
      if (invalid === "对象") fields[`${field}[value]`] = "不能接受的对象";
      const filesBefore = await uploadedFiles();
      const label = { title: "作品标题", description: "作品描述" }[field];
      expect(await uploadPost("artist", fields)).toEqual({
        status: 400, body: { error: `请填写${label}（不能为空）` },
      });
      expect(await uploadedFiles()).toEqual(filesBefore);
      expect(await store.listPosts({})).toEqual([]);
    });

  it.each((["isAiGenerated", "isOriginal", "isOpenSource", "allowCommercialUse"] as const)
    .flatMap(field => [undefined, false, "false", "", "1", "TRUE"].map(value => ({ field, value, type: typeof value }))))(
    "可选声明 $field 为 $value（$type）时可发布且仅保存 false", async ({ field, value }) => {
      await grantArtistViaHttp();
      const fields: Record<string, string | boolean> = uploadFields();
      if (value === undefined) delete fields[field];
      else fields[field] = value;
      const uploaded = await uploadPost("artist", fields);
      expect(uploaded.status).toBe(200);
      expect(uploaded.body).toMatchObject({
        isAiGenerated: true, isOriginal: true, isOpenSource: true, allowCommercialUse: true,
        [field]: false, disclaimerAccepted: true,
      });
      expect(persistence.documents.get("community-posts").posts).toEqual([uploaded.body]);
      expect(await store.getPost(uploaded.body.id)).toEqual(uploaded.body);
    });

  it.each([undefined, false, "false", "", "1", "TRUE"].map(value => ({ value, type: typeof value })))(
    "免责声明为 $value（$type）时拒绝发布，且清理本次上传文件", async ({ value }) => {
      await grantArtistViaHttp();
      const fields: Record<string, string | boolean> = uploadFields();
      if (value === undefined) delete fields.disclaimerAccepted;
      else fields.disclaimerAccepted = value;
      const filesBefore = await uploadedFiles();
      expect(await uploadPost("artist", fields)).toEqual({
        status: 400, body: { error: "请阅读并同意免责声明" },
      });
      expect(await uploadedFiles()).toEqual(filesBefore);
      expect(await store.listPosts({})).toEqual([]);
    });

  it("合法文本 trim 后持久化，校验失败不删除先前成功上传的图片", async () => {
    await grantArtistViaHttp();
    const uploaded = await uploadPost("artist", {
      ...uploadFields(), title: "  作品标题 \n", description: "\t 作品描述  ", prompt: "\n 提示词 \t",
    });
    expect(uploaded.status).toBe(200);
    expect(uploaded.body).toMatchObject({ title: "作品标题", description: "作品描述", prompt: "提示词" });
    expect(persistence.documents.get("community-posts").posts).toEqual([uploaded.body]);
    const filesBefore = await uploadedFiles();
    const filePath = path.join(uploadsRoot, "community", path.basename(uploaded.body.imageUrl));
    expect(filesBefore).toContain(filePath);
    expect((await uploadPost("artist", { ...uploadFields(), title: " " })).status).toBe(400);
    expect(await uploadedFiles()).toEqual(filesBefore);
    expect(await readFile(filePath)).toEqual(imageBytes);
    expect(await store.listPosts({})).toEqual([uploaded.body]);
  });

  it("帖子持久化失败返回 500，仅清理本次图片且不创建帖子", async () => {
    await grantArtistViaHttp();
    const filesBefore = await uploadedFiles();
    persistence.failSave = "community-posts";
    expect(await uploadPost()).toEqual({ status: 500, body: { error: "服务器错误" } });
    expect(await uploadedFiles()).toEqual(filesBefore);
    expect(await store.listPosts({})).toEqual([]);
  });
});

const editFields = () => ({
  title: "  编辑标题  ", description: "  编辑描述  ", prompt: "  编辑提示词  ",
  tags: ["平面设计", " 空间设计 ", "平面设计"], creativeProcess: "  独立创作思路  ",
  isAiGenerated: false, isOriginal: true, isOpenSource: false, allowCommercialUse: true,
});
async function editMultipart(id: string, token = "artist", fields: Record<string, unknown> = editFields(), image: "png" | "txt" | "large" | "extra" | false = "png") {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, Array.isArray(value) ? JSON.stringify(value) : String(value));
  if (image) form.set("image", new Blob([image === "large" ? Buffer.alloc(10 * 1024 * 1024 + 1) : imageBytes], {
    type: image === "txt" ? "text/plain" : "image/png",
  }), image === "txt" ? "invalid.txt" : "edited.png");
  if (image === "extra") form.append("image", new Blob([imageBytes], { type: "image/png" }), "extra.png");
  const response = await fetch(`${origin}/api/community/posts/${id}`, {
    method: "PATCH", headers: token ? { authorization: `Bearer ${token}` } : {}, body: form,
  });
  return { status: response.status, body: await response.json() };
}
async function ownPost(extra: Record<string, unknown> = {}) {
  target().communityRole = "artist";
  return store.createPost({
    userId: "artist", username: target().username, imageUrl: "/uploads/community/old.png",
    title: "旧标题", description: "历史描述不迁移", prompt: "旧提示词", tags: ["平面设计"],
    isAiGenerated: true, isOriginal: false, isOpenSource: true, allowCommercialUse: false,
    disclaimerAccepted: true, disclaimerAcceptedAt: "2026-01-01T00:00:00.000Z", status: "active", ...extra,
  });
}

describe("本人作品编辑删除真实 HTTP", () => {
  it("JSON 全字段编辑仅修改白名单，无图片保持原图，历史描述不复制为创作思路", async () => {
    const post = await ownPost({ siteRecommended: true, siteRecommendedBy: "admin", hot: false });
    const { creativeProcess: _unused, ...fields } = editFields();
    const result = await request("PATCH", `/posts/${post.id}`, "artist", {
      ...fields, userId: "other", username: "伪造", status: "removed", imageUrl: "/forged.png",
      siteRecommended: false, hot: true, likes: 999, ownerDeletedAt: "伪造", disclaimerAccepted: false,
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      ...post, title: "编辑标题", description: "编辑描述", prompt: "编辑提示词", tags: ["平面设计", "空间设计"],
      isAiGenerated: false, isOriginal: true, isOpenSource: false, allowCommercialUse: true, updatedAt: expect.any(String),
    });
    expect(result.body.creativeProcess).toBeUndefined();
    expect(result.body.ownerDeletedAt).toBeUndefined();
    expect(await store.getPost(post.id)).toEqual(result.body);
    const next = await request("PATCH", `/posts/${post.id}`, "artist", editFields());
    expect(next.body.creativeProcess).toBe("独立创作思路");
    const cleared = await request("PATCH", `/posts/${post.id}`, "artist", { ...editFields(), creativeProcess: "", prompt: "" });
    expect(cleared.body).toMatchObject({ creativeProcess: "", prompt: "", description: "编辑描述" });
  });

  it("真实 multipart 换图后新旧文件均保留，创作思路与四声明独立保存", async () => {
    await grantArtistViaHttp();
    const uploaded = await uploadPost("artist", { ...uploadFields(), creativeProcess: "初始思路" });
    expect(uploaded.body.creativeProcess).toBe("初始思路");
    const before = await uploadedFiles();
    const result = await editMultipart(uploaded.body.id);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ creativeProcess: "独立创作思路", description: "编辑描述", isAiGenerated: false, isOriginal: true, isOpenSource: false, allowCommercialUse: true });
    expect(result.body.imageUrl).not.toBe(uploaded.body.imageUrl);
    const newPath = path.join(uploadsRoot, "community", path.basename(result.body.imageUrl));
    expect(await uploadedFiles()).toEqual([...before, newPath].sort());
    expect(await readFile(newPath)).toEqual(imageBytes);
    const noImage = await editMultipart(uploaded.body.id, "artist", editFields(), false);
    expect(noImage.body.imageUrl).toBe(result.body.imageUrl);
  });

  it.each(["", "invalid-session", "other", "admin"])("%s 不可编辑他人作品，上传文件不残留", async token => {
    const post = await ownPost();
    users().find(u => u.id === "other")!.communityRole = "artist";
    const before = await uploadedFiles();
    const result = await editMultipart(post.id, token);
    expect(result.status).toBe(!token || token === "invalid-session" ? 401 : 404);
    expect(await store.getPost(post.id)).toEqual(post);
    expect(await uploadedFiles()).toEqual(before);
  });

  it.each(["撤权", "冻结", "停用", "应急"])("%s 后本人不能编辑，拒绝发生在上传前", async state => {
    const post = await ownPost();
    if (state === "撤权") delete target().communityRole;
    if (state === "冻结") target().communityStatus = "frozen";
    if (state === "停用") target().status = "disabled";
    if (state === "应急") await store.setEmergencySwitch(true, "admin");
    const before = await uploadedFiles();
    expect((await editMultipart(post.id)).status).toBe(state === "应急" ? 503 : 403);
    expect(await uploadedFiles()).toEqual(before);
  });

  it.each([
    { title: " " }, { title: "x".repeat(201) }, { description: {} }, { description: "x".repeat(10001) },
    { creativeProcess: [] }, { creativeProcess: "x".repeat(10001) }, { prompt: {} }, { prompt: "x".repeat(20001) },
    { tags: [] }, { tags: "invalid" }, { tags: [1] }, { tags: [" "] }, { tags: ["x".repeat(51)] },
    { tags: Array(21).fill("设计") }, { isAiGenerated: 1 }, { isOriginal: null }, { isOpenSource: "TRUE" }, { allowCommercialUse: {} },
  ])("非法字段 %j 返回 400，原帖保持不变", async invalid => {
    const post = await ownPost();
    const result = await request("PATCH", `/posts/${post.id}`, "artist", { ...editFields(), ...invalid });
    expect(result.status).toBe(400);
    expect(typeof result.body.error).toBe("string");
    expect(await store.getPost(post.id)).toEqual(post);
  });

  it.each(["title", "description", "tags", "isAiGenerated", "isOriginal", "isOpenSource", "allowCommercialUse"])("完整编辑缺少 %s 拒绝而不部分更新", async field => {
    const post = await ownPost();
    const fields: Record<string, unknown> = editFields();
    delete fields[field];
    expect((await request("PATCH", `/posts/${post.id}`, "artist", fields)).status).toBe(400);
    expect(await store.getPost(post.id)).toEqual(post);
  });

  it.each(["校验", "missing", "removed", "pending", "save", "commit", "txt", "large", "extra"])("%s 失败仅清理本次图片，不删除原有文件或修改原帖", async failure => {
    await grantArtistViaHttp();
    const uploaded = await uploadPost();
    const id = uploaded.body.id;
    if (failure === "removed") await store.removePost(id, "admin", "违规");
    if (failure === "pending") persistence.documents.get("community-posts").posts[0].status = "pending";
    const snapshot = await store.getPost(id);
    const before = await uploadedFiles();
    if (failure === "save") persistence.failSave = "community-posts";
    if (failure === "commit") persistence.failCommit = "community-posts";
    const result = await editMultipart(failure === "missing" ? "missing" : id, "artist",
      failure === "校验" ? { ...editFields(), title: " " } : editFields(),
      failure === "txt" || failure === "large" || failure === "extra" ? failure : "png");
    expect(result.status).toBe(["save", "commit"].includes(failure) ? 500 : ["missing", "removed", "pending"].includes(failure) ? 404 : 400);
    expect(await uploadedFiles()).toEqual(before);
    expect(await store.getPost(id)).toEqual(snapshot);
  });

  it("本人软删除幂等，撤权和应急不阻拦；社区、收藏、管理列表和通知均不可见", async () => {
    const post = await ownPost();
    await store.toggleFavorite(post.id, "artist");
    delete target().communityRole;
    await store.setEmergencySwitch(true, "admin");
    expect(await request("DELETE", `/posts/${post.id}`, "artist", { userId: "other" })).toEqual({ status: 200, body: { success: true, message: "帖子已删除" } });
    const deleted = await store.getPost(post.id);
    expect(deleted).toMatchObject({ status: "removed", ownerDeletedAt: expect.any(String), removalNoticeAcknowledgedAt: expect.any(String) });
    expect(deleted?.removedBy).toBeUndefined();
    expect(deleted?.removedAt).toBeUndefined();
    expect((await request("DELETE", `/posts/${post.id}`, "artist")).status).toBe(200);
    expect(await store.getPost(post.id)).toEqual(deleted);
    for (const route of ["/posts", "/my/posts", "/favorites"]) expect((await request("GET", route, "artist")).body).toEqual([]);
    expect((await request("GET", "/posts?includeRemoved=true", "admin")).body).toEqual([]);
    expect((await request("GET", `/posts/${post.id}`, "admin")).status).toBe(404);
    expect((await request("GET", "/removal-notices", "artist")).body).toEqual({ notices: [] });
    expect((await request("POST", "/admin/remove-post", "admin", { postId: post.id })).status).toBe(404);
    expect((await request("GET", "/removal-notices", "artist")).body.notices).toEqual([]);
  });

  it.each(["", "invalid-session", "other", "admin"])("%s 不能冒充作者删除", async token => {
    const post = await ownPost();
    expect((await request("DELETE", `/posts/${post.id}`, token, { userId: "artist" })).status).toBe(!token || token === "invalid-session" ? 401 : 404);
    expect(await store.getPost(post.id)).toEqual(post);
  });

  it("我的作品不限 20，只认会话本人，包含管理员下架但不可编辑复活；本人删除终止通知", async () => {
    const removed = await ownPost();
    await store.removePost(removed.id, "admin", "违规");
    for (let i = 0; i < 22; i++) await ownPost();
    await ownPost({ userId: "other" });
    expect((await request("GET", "/my/posts")).status).toBe(401);
    const mine = await request("GET", "/my/posts?userId=other&limit=1", "artist");
    expect(mine.status).toBe(200);
    expect(mine.body).toHaveLength(23);
    expect(mine.body.every((p: any) => p.userId === "artist")).toBe(true);
    expect(mine.body.find((p: any) => p.id === removed.id).status).toBe("removed");
    expect((await editMultipart(removed.id)).status).toBe(404);
    expect((await request("GET", "/removal-notices", "artist")).body.notices).toHaveLength(1);
    expect((await request("DELETE", `/posts/${removed.id}`, "artist")).status).toBe(200);
    expect((await request("GET", "/removal-notices", "artist")).body.notices).toEqual([]);
    expect((await request("GET", "/my/posts", "artist")).body).toHaveLength(22);
  });

  it.each([
    { isLiked: false, isFavorited: false },
    { isLiked: true, isFavorited: false },
    { isLiked: false, isFavorited: true },
    { isLiked: true, isFavorited: true },
  ])("我的作品按当前会话附加互动状态 %j，包含下架作品但不泄漏他人列表", async state => {
    const active = await ownPost();
    const removed = await ownPost();
    const other = await ownPost({ userId: "other", username: "other@example.test" });
    await store.toggleLike(active.id, "other");
    await store.toggleFavorite(active.id, "other");
    await store.toggleLike(other.id, "artist");
    await store.toggleFavorite(other.id, "artist");
    if (state.isLiked) await store.toggleLike(active.id, "artist");
    if (state.isFavorited) await store.toggleFavorite(active.id, "artist");
    if (!state.isLiked) await store.toggleLike(removed.id, "artist");
    if (!state.isFavorited) await store.toggleFavorite(removed.id, "artist");
    await store.removePost(removed.id, "admin", "测试下架");
    const snapshot = structuredClone(persistence.documents);

    const mine = await request("GET", "/my/posts?userId=other&status=active&limit=1", "artist");
    expect(mine.status).toBe(200);
    expect(mine.body).toHaveLength(2);
    expect(mine.body.every((post: any) => post.userId === "artist")).toBe(true);
    const activeResult = mine.body.find((post: any) => post.id === active.id);
    expect(activeResult).toMatchObject({
      ...active, ...state, likes: 1 + Number(state.isLiked), favoritesCount: 1 + Number(state.isFavorited),
      updatedAt: expect.any(String),
    });
    expect(mine.body.find((post: any) => post.id === removed.id)).toMatchObject({
      id: removed.id, status: "removed", isLiked: !state.isLiked, isFavorited: !state.isFavorited,
    });
    const publicList = await request("GET", "/posts?userId=artist", "artist");
    expect(publicList).toEqual({ status: 200, body: [activeResult] });
    expect(await request("GET", "/my/posts?userId=artist", "other")).toEqual({
      status: 200, body: [{ ...other, likes: 1, favoritesCount: 1, isLiked: false, isFavorited: false, updatedAt: expect.any(String) }],
    });
    expect(persistence.documents).toEqual(snapshot);
  });

  it.each([undefined, "invalid-session"])("我的作品拒绝无效会话 %s，即使指定作者也返回 401", async token => {
    await ownPost();
    expect(await request("GET", "/my/posts?userId=artist", token)).toEqual({
      status: 401, body: { error: "未登录" },
    });
  });

  it("本人点赞收藏切换后重新读取列表，状态与原计数协议一致", async () => {
    const post = await ownPost();
    for (const enabled of [true, false]) {
      expect(await request("POST", `/posts/${post.id}/like`, "artist")).toEqual({
        status: 200, body: { liked: enabled, count: Number(enabled) },
      });
      expect(await request("POST", `/posts/${post.id}/favorite`, "artist")).toEqual({
        status: 200, body: { favorited: enabled, count: Number(enabled) },
      });
      for (const route of ["/my/posts", "/posts?userId=artist"]) {
        const list = await request("GET", route, "artist");
        expect(list.status).toBe(200);
        expect(list.body).toEqual([{
          ...post, likes: Number(enabled), favoritesCount: Number(enabled), isLiked: enabled, isFavorited: enabled,
          updatedAt: expect.any(String),
        }]);
      }
    }
  });

  it.each(["includeRemoved=true", "status=removed", "status=pending"])("%s 只允许超管读取，匿名和普通用户无法绕过 active", async query => {
    const active = await ownPost();
    await ownPost({ status: "removed" });
    await ownPost({ status: "pending" });
    expect((await request("GET", `/posts?${query}`)).status).toBe(401);
    expect((await request("GET", `/posts?${query}`, "artist")).status).toBe(403);
    expect((await request("GET", `/posts?${query}`, "disabled-admin")).status).toBe(403);
    expect((await request("GET", `/posts?${query}`, "admin")).status).toBe(200);
    expect((await request("GET", "/posts")).body).toEqual([active]);
  });

  it.each(["save", "commit"])("删除事务 %s 失败返回 500，原帖仍可见并可重试", async phase => {
    const post = await ownPost();
    if (phase === "save") persistence.failSave = "community-posts";
    else persistence.failCommit = "community-posts";
    expect((await request("DELETE", `/posts/${post.id}`, "artist")).status).toBe(500);
    expect(await store.getPost(post.id)).toEqual(post);
    expect((await request("DELETE", `/posts/${post.id}`, "artist")).status).toBe(200);
  });

  it.each(["like+", "like-", "favorite+", "favorite-", "comment+", "comment-"])("%s 计数与编辑/删除重叠时，帖子事务不被旧快照覆盖", async kind => {
    const post = await ownPost();
    let commentId = "";
    if (kind === "like-") await store.toggleLike(post.id, "other");
    if (kind === "favorite-") await store.toggleFavorite(post.id, "other");
    if (kind === "comment-") commentId = (await store.createComment({ postId: post.id, userId: "other", username: "other", content: "评论" })).id;
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    persistence.pausePostRead = { entered, waiting };
    const countBefore = persistence.postTransactions;
    const interaction = kind.startsWith("like") ? store.toggleLike(post.id, "other") : kind.startsWith("favorite") ? store.toggleFavorite(post.id, "other") : kind === "comment+" ?
      store.createComment({ postId: post.id, userId: "other", username: "other", content: "新评论" }) : store.removeComment(commentId, "admin");
    await started;
    const edited = store.updateOwnPost(post.id, "artist", { ...editFields(), imageUrl: "/uploads/community/new.png" });
    const deleted = store.deleteOwnPost(post.id, "artist");
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    await Promise.all([interaction, edited, deleted]);
    const final = await store.getPost(post.id);
    expect(final).toMatchObject({ title: editFields().title, imageUrl: "/uploads/community/new.png", status: "removed", ownerDeletedAt: expect.any(String) });
    const field = kind.startsWith("like") ? "likes" : kind.startsWith("favorite") ? "favoritesCount" : "commentsCount";
    expect(final?.[field]).toBe(kind.endsWith("+") ? 1 : 0);
    expect(persistence.postTransactions - countBefore).toBe(3);
    expect(persistence.unlockedPostWrites).toBe(0);
    expect(await store.listPosts({})).toEqual([]);
  });

  it("删除或管理员下架先取得事务锁时，等待中的编辑不可复活", async () => {
    for (const action of ["本人删除", "管理员下架"]) {
      const post = await ownPost();
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const waiting = new Promise<void>(resolve => { release = resolve; });
      persistence.pausePostRead = { entered, waiting };
      const first = action === "本人删除" ? store.deleteOwnPost(post.id, "artist") : store.removePost(post.id, "admin", "违规");
      await started;
      const editing = store.updateOwnPost(post.id, "artist", editFields());
      release();
      await first;
      expect(await editing).toBeNull();
      expect((await store.getPost(post.id))?.title).toBe("旧标题");
    }
  });

  it("ownerDeleted 墓碑优先于脏 active 状态，各列表、详情、通知仍隐藏且不能编辑", async () => {
    const post = await ownPost({ ownerDeletedAt: "2026-01-01T00:00:00.000Z" });
    await store.toggleFavorite(post.id, "artist");
    expect((await request("GET", "/posts")).body).toEqual([]);
    expect((await request("GET", "/posts?includeRemoved=true", "admin")).body).toEqual([]);
    expect((await request("GET", "/my/posts", "artist")).body).toEqual([]);
    expect((await request("GET", "/favorites", "artist")).body).toEqual([]);
    expect((await request("GET", `/posts/${post.id}`)).status).toBe(404);
    expect((await request("PATCH", `/posts/${post.id}`, "artist", editFields())).status).toBe(404);
  });

  it.each(["like", "favorite"] as const)("%s 添加关系后暂停，反向取消不能越过未提交的计数", async kind => {
    const post = await ownPost();
    const toggle = () => kind === "like" ? store.toggleLike(post.id, "other") : store.toggleFavorite(post.id, "other");
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    persistence.pausePostRead = { entered, waiting };
    const adding = toggle();
    await started;
    let cancelled = false;
    const cancelling = toggle().then(result => { cancelled = true; return result; });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(cancelled).toBe(false);
      expect(await store.hasUserLiked(post.id, "other")).toBe(false);
      expect(await store.hasUserFavorited(post.id, "other")).toBe(false);
      expect(await store.getPost(post.id)).toMatchObject({ likes: 0, favoritesCount: 0 });
    } finally {
      release();
    }
    const results = await Promise.all([adding, cancelling]);
    expect(results.map(result => result.count)).toEqual([1, 0]);
    expect(await store.hasUserLiked(post.id, "other")).toBe(false);
    expect(await store.hasUserFavorited(post.id, "other")).toBe(false);
    expect(await store.getPost(post.id)).toMatchObject({ likes: 0, favoritesCount: 0 });
  });

  it("评论删除暂停时新增评论不能越过关系与计数事务", async () => {
    const post = await ownPost();
    const original = await store.createComment({ postId: post.id, userId: "other", username: "other", content: "待删除评论" });
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    persistence.pausePostRead = { entered, waiting };
    const removing = store.removeComment(original.id, "admin");
    await started;
    let created = false;
    const adding = store.createComment({ postId: post.id, userId: "other", username: "other", content: "保留评论" })
      .then(result => { created = true; return result; });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(created).toBe(false);
      expect(await store.listComments(post.id)).toEqual([original]);
      expect((await store.getPost(post.id))?.commentsCount).toBe(1);
    } finally {
      release();
    }
    const [, added] = await Promise.all([removing, adding]);
    expect(await store.listComments(post.id)).toEqual([added]);
    expect((await store.getPost(post.id))?.commentsCount).toBe(1);
    expect(await store.removeComment(original.id, "admin")).toBe(true);
    expect((await store.getPost(post.id))?.commentsCount).toBe(1);
  });

  it.each((["like+", "like-", "favorite+", "favorite-", "comment+", "comment-"] as const)
    .flatMap(kind => (["relation-save", "post-save", "commit"] as const).map(phase => ({ kind, phase }))))(
    "$kind 在 $phase 失败时两份文档全部回滚，重试不反转、不重复、不漏减", async ({ kind, phase }) => {
      const post = await ownPost();
      let commentId = "";
      if (kind === "like-") await store.toggleLike(post.id, "other");
      if (kind === "favorite-") await store.toggleFavorite(post.id, "other");
      if (kind === "comment-") commentId = (await store.createComment({ postId: post.id, userId: "other", username: "other", content: "评论" })).id;
      const relationKey = kind.startsWith("like") ? "community-likes" : kind.startsWith("favorite") ? "community-favorites" : "community-comments";
      const field = kind.startsWith("like") ? "likes" : kind.startsWith("favorite") ? "favoritesCount" : "commentsCount";
      const action = () => kind.startsWith("like") ? store.toggleLike(post.id, "other") : kind.startsWith("favorite") ? store.toggleFavorite(post.id, "other") : kind === "comment+" ?
        store.createComment({ postId: post.id, userId: "other", username: "other", content: "新评论" }) : store.removeComment(commentId, "admin");
      const snapshot = structuredClone(persistence.documents);
      persistence.events = [];
      if (phase === "commit") persistence.failCommit = "community-posts";
      else persistence.failSave = phase === "post-save" ? "community-posts" : relationKey;
      await expect(action()).rejects.toThrow(phase === "commit" ? "模拟数据库提交失败" : "模拟数据库写入失败");
      expect(persistence.documents).toEqual(snapshot);
      if (phase !== "relation-save") {
        expect(persistence.events.indexOf(`save:${relationKey}`)).toBeLessThan(persistence.events.indexOf("save:community-posts"));
      }
      expect(persistence.events.filter(event => event.startsWith("commit:"))).toEqual([]);
      await action();
      const added = kind.endsWith("+");
      expect((await store.getPost(post.id))?.[field]).toBe(added ? 1 : 0);
      if (kind.startsWith("like")) expect(await store.hasUserLiked(post.id, "other")).toBe(added);
      else if (kind.startsWith("favorite")) expect(await store.hasUserFavorited(post.id, "other")).toBe(added);
      else {
        expect(await store.listComments(post.id)).toHaveLength(added ? 1 : 0);
        expect(persistence.documents.get(relationKey).comments).toHaveLength(1);
        if (!added) {
          expect(await store.removeComment(commentId, "admin")).toBe(true);
          expect((await store.getPost(post.id))?.commentsCount).toBe(0);
        }
      }
      expect(persistence.active).toBe(0);
    });

  it("多类互动并发计数完整且关系和帖子共用一次事务提交", async () => {
    const post = await ownPost();
    const start = persistence.postTransactions;
    persistence.events = [];
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => Promise.all([
      store.toggleLike(post.id, `u${i}`), store.toggleFavorite(post.id, `u${i}`),
      store.createComment({ postId: post.id, userId: `u${i}`, username: `u${i}`, content: "评论" }),
    ])));
    expect(results).toHaveLength(20);
    expect(await store.getPost(post.id)).toMatchObject({ likes: 20, favoritesCount: 20, commentsCount: 20 });
    expect(persistence.postTransactions - start).toBe(60);
    expect(persistence.events.filter(event => event === "commit:community-posts")).toHaveLength(60);
    for (let i = 0; i < 20; i++) {
      expect(await store.hasUserLiked(post.id, `u${i}`)).toBe(true);
      expect(await store.hasUserFavorited(post.id, `u${i}`)).toBe(true);
    }
    expect(await store.listComments(post.id)).toHaveLength(20);
    // 每个请求只进入一次持久化事务，不嵌套申请帖子连接。
    expect(persistence.peak).toBe(60);
    expect(persistence.active).toBe(0);
  });
});

describe("邀请 store 状态与并发", () => {
  it("空文档与 Partial 文档均可读取和创建", async () => {
    expect(await store.listAllArtistInvitations()).toEqual([]);
    persistence.documents.set(INVITATIONS, {});
    expect(await store.listArtistInvitationsForUser("artist")).toEqual([]);
    expect((await store.createArtistInvitation(input())).status).toBe("pending");
  });
  it.each(["pending", "accepted"] as const)("查全历史：首条 declined 不掩盖后面的 %s", async status => {
    seedInvitation("declined");
    seedInvitation(status);
    await expect(store.createArtistInvitation(input())).rejects.toThrow("已有待处理");
    expect(invitations()).toHaveLength(2);
  });
  it("granted 历史不永久阻挡撤权重邀，真实 artist 必须阻挡", async () => {
    seedInvitation("granted");
    const sent = await store.createArtistInvitation(input());
    await store.advanceArtistInvitation(sent.id, "pending", "revoked");
    target().communityRole = "artist";
    await expect(store.createArtistInvitation(input())).rejects.toThrow("已经是艺术家");
  });
  it.each(["frozen", "disabled"])("%s 用户不能发起新邀请", async state => {
    if (state === "frozen") target().communityStatus = "frozen";
    else target().status = "disabled";
    await expect(store.createArtistInvitation(input())).rejects.toThrow("已冻结或停用");
  });
  it("store 拒绝直接 granted、反向补偿及跨用户接受", async () => {
    const item = seedInvitation("pending");
    await expect(store.advanceArtistInvitation(item.id, "pending", "granted")).rejects.toThrow("不允许");
    await expect(store.advanceArtistInvitation(item.id, "pending", "accepted", {}, "other")).rejects.toThrow("邀请不存在");
    await store.advanceArtistInvitation(item.id, "pending", "accepted", {}, "artist");
    await expect(store.advanceArtistInvitation(item.id, "accepted", "pending")).rejects.toThrow("不允许");
    expect(invitations()[0].status).toBe("accepted");
  });
  it("20 个并发 HTTP 邀请只落一条，等待者不占满 pool", async () => {
    seedInvitation("declined");
    const results = await Promise.all(Array.from({ length: 20 }, () =>
      request("POST", "/admin/invite-artist", "admin", { account: "artist@example.test" })));
    expect(results.filter(r => r.status === 200)).toHaveLength(1);
    expect(results.filter(r => r.status === 400)).toHaveLength(19);
    expect(invitations().filter(i => i.status === "pending")).toHaveLength(1);
    expect(persistence.peak).toBeLessThan(5);
  });
  it("不同账号并发邀请都保留，事务保存失败后队列仍能继续", async () => {
    persistence.failSave = INVITATIONS;
    await expect(store.createArtistInvitation(input())).rejects.toThrow("模拟数据库写入失败");
    const results = await Promise.all([store.createArtistInvitation(input()), store.createArtistInvitation({ ...input(), userId: "other", username: "other@example.test" })]);
    expect(results).toHaveLength(2);
    expect(invitations().map(i => i.userId).sort()).toEqual(["artist", "other"]);
  });
  it("接受后目标账号被删除，不能假完成", async () => {
    const item = seedInvitation("accepted");
    persistence.documents.get("auth-users").users = users().filter(u => u.id !== "artist");
    expect((await confirm(item.id)).status).toBe(404);
    expect(invitations()[0].status).toBe("accepted");
  });
  it("并发确认幂等且保持邀请锁到 grant 完成，只写一次权限", async () => {
    const item = seedInvitation("accepted");
    const results = await Promise.all(Array.from({ length: 20 }, () => confirm(item.id)));
    expect(results.every(r => r.status === 200 && r.body.invitation.status === "granted")).toBe(true);
    expect(persistence.events.filter(e => e === "save:auth-users")).toHaveLength(1);
    expect(persistence.events.filter(e => e === `save:${INVITATIONS}`)).toHaveLength(1);
    expect(persistence.peak).toBeLessThan(5);
  });
  it("模块重载后仅依赖持久化标记恢复，不依赖内存补偿", async () => {
    const item = seedInvitation("accepted");
    persistence.failSave = INVITATIONS;
    expect((await confirm(item.id)).status).toBe(500);
    const grantedAt = target().artistGrantedAt;
    vi.resetModules();
    const restartedStore = await import("./community-store");
    const restartedAuth = await import("./auth-store");
    const recovered = await restartedStore.confirmArtistInvitation(item.id, i => restartedAuth.grantArtistFromInvitation(i, "admin"));
    expect(recovered).toMatchObject({ status: "granted", grantedAt });
    expect(persistence.events.filter(e => e === "save:auth-users")).toHaveLength(1);
  });
  it("撤权重邀后新邀请能完整生效，不被旧授权来源挡住", async () => {
    const old = seedInvitation("accepted");
    expect((await confirm(old.id)).status).toBe(200);
    await auth.updateUser("artist", { communityRole: undefined });
    const sent = await store.createArtistInvitation(input());
    await store.advanceArtistInvitation(sent.id, "pending", "accepted", {}, "artist");
    expect((await confirm(sent.id)).status).toBe(200);
    expect(target()).toMatchObject({ communityRole: "artist", artistGrantInvitationId: sent.id });
  });
  it("撤权重邀成功后，旧 granted 确认不能冒用新授权返回成功", async () => {
    const old = seedInvitation("accepted");
    expect((await confirm(old.id)).status).toBe(200);
    await auth.updateUser("artist", { communityRole: undefined });
    const sent = await store.createArtistInvitation(input());
    await store.advanceArtistInvitation(sent.id, "pending", "accepted", {}, "artist");
    expect((await confirm(sent.id)).status).toBe(200);
    const snapshot = structuredClone(target());
    const writes = persistence.events.filter(e => e === "save:auth-users").length;
    const stale = await confirm(old.id);
    expect(stale.status).toBe(400);
    expect(stale.body.error).toContain("权限已撤销");
    expect(target()).toEqual(snapshot);
    expect(persistence.events.filter(e => e === "save:auth-users")).toHaveLength(writes);
  });
  it.each(["frozen", "disabled"])("权限已落库而邀请保存失败后被 %s，重试也不得恢复账号状态", async state => {
    const item = seedInvitation("accepted");
    persistence.failSave = INVITATIONS;
    expect((await confirm(item.id)).status).toBe(500);
    if (state === "frozen") target().communityStatus = "frozen";
    else target().status = "disabled";
    const snapshot = structuredClone(target());
    expect((await confirm(item.id)).status).toBe(400);
    expect(target()).toEqual(snapshot);
    expect(invitations()[0].status).toBe("accepted");
  });
  it("授权事务保留已有会话、API key 和其他用户，不写 admin-data", async () => {
    const db = persistence.documents.get("auth-users");
    db.apiKeys = [{ id: "key", userId: "other", keyHash: "hash", prefix: "artx_sk_test", name: "测试", createdAt: "2026-01-01T00:00:00.000Z", status: "active" }];
    const sessions = structuredClone(db.sessions);
    const apiKeys = structuredClone(db.apiKeys);
    const other = structuredClone(await auth.findUserById("other"));
    const item = seedInvitation("accepted");
    expect((await confirm(item.id)).status).toBe(200);
    expect(persistence.documents.get("auth-users").sessions).toEqual(sessions);
    expect(persistence.documents.get("auth-users").apiKeys).toEqual(apiKeys);
    expect(await auth.findUserById("other")).toEqual(other);
    expect([...persistence.documents.keys()].sort()).toEqual(["auth-users", INVITATIONS].sort());
    expect(persistence.events.every(event => /:(auth-users|community-artist-invitations)$/.test(event))).toBe(true);
  });
  it("grant 抛错或中断不会预写 granted，事务回滚后仍能恢复", async () => {
    const item = seedInvitation("accepted");
    await expect(store.confirmArtistInvitation(item.id, async () => {
      expect(invitations()[0].status).toBe("accepted");
      throw new Error("模拟中断");
    })).rejects.toThrow("模拟中断");
    expect(invitations()[0].status).toBe("accepted");
    expect(persistence.events).not.toContain(`save:${INVITATIONS}`);
    expect((await store.confirmArtistInvitation(item.id, i => auth.grantArtistFromInvitation(i, "admin"))).status).toBe("granted");
  });
  it("权限落库但邀请保存失败后，不能仅撤回邀请留下孤立权限", async () => {
    const item = seedInvitation("accepted");
    persistence.failSave = INVITATIONS;
    expect((await confirm(item.id)).status).toBe(500);
    expect((await request("POST", `/admin/artist-invitations/${item.id}/revoke`, "admin")).status).toBe(400);
    expect(invitations()[0].status).toBe("accepted");
    expect((await confirm(item.id)).body.invitation.status).toBe("granted");
  });
  it("失败窗口撤权后可以撤回旧 accepted 并重新走完整授权", async () => {
    const item = seedInvitation("accepted");
    persistence.failSave = INVITATIONS;
    expect((await confirm(item.id)).status).toBe(500);
    await auth.updateUser("artist", { communityRole: undefined });
    expect((await request("POST", `/admin/artist-invitations/${item.id}/revoke`, "admin")).status).toBe(200);
    const sent = await request("POST", "/admin/invite-artist", "admin", { account: target().username });
    expect(sent.status).toBe(200);
    const id = sent.body.invitation.id;
    expect((await request("POST", `/artist-invitations/${id}/accept`, "artist")).status).toBe(200);
    expect((await confirm(id)).body.invitation.status).toBe("granted");
    expect(target().artistGrantInvitationId).toBe(id);
  });
  it("grant 等待期间撤回和新邀请不能越过邀请事务锁", async () => {
    const item = seedInvitation("accepted");
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const confirming = store.confirmArtistInvitation(item.id, async invitation => {
      entered();
      await waiting;
      return auth.grantArtistFromInvitation(invitation, "admin");
    });
    await started;
    const revoking = store.advanceArtistInvitation(item.id, "accepted", "revoked");
    const creating = store.createArtistInvitation(input());
    expect(invitations()[0].status).toBe("accepted");
    expect(persistence.active).toBe(1);
    release();
    const results = await Promise.allSettled([confirming, revoking, creating]);
    expect(results.map(r => r.status)).toEqual(["fulfilled", "rejected", "rejected"]);
    expect(invitations()).toHaveLength(1);
    expect(invitations()[0].status).toBe("granted");
  });
  it("权限写入后邀请未保存又遭撤权，旧 accepted 确认也不能复活", async () => {
    const item = seedInvitation("accepted");
    persistence.failSave = INVITATIONS;
    expect((await confirm(item.id)).status).toBe(500);
    await auth.updateUser("artist", { communityRole: undefined });
    expect((await confirm(item.id)).status).toBe(400);
    expect(target().communityRole).toBeUndefined();
    expect(invitations()[0].status).toBe("accepted");
    // 已真正撤权后可结束残留邀请，再开始一轮新的授权。
    expect((await request("POST", `/admin/artist-invitations/${item.id}/revoke`, "admin")).status).toBe(200);
    expect((await store.createArtistInvitation(input())).status).toBe("pending");
  });
});
