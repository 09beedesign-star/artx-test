/**
 * 作品下架通知闭环 + 作品运营标记：真实 express 路由 + 真实状态迁移。
 * 只替换持久化层（内存 Map），鉴权、事务锁、权限中间件全部照生产执行。
 */
import crypto from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoredUser } from "./auth-store";

const persistence = vi.hoisted(() => ({
  documents: new Map<string, any>(),
  locks: new Map<string, Promise<unknown>>(),
  active: 0,
  peak: 0,
}));

vi.mock("./postgres-json-store", () => ({
  PostgresJsonDocumentStore: class {
    constructor(_url: string, private key: string) {}
    async load() { return structuredClone(persistence.documents.get(this.key) ?? null); }
    async save(data: unknown) { persistence.documents.set(this.key, structuredClone(data)); }
    async transaction(fn: (tx: any) => Promise<unknown>) {
      persistence.active++;
      persistence.peak = Math.max(persistence.peak, persistence.active);
      const previous = persistence.locks.get(this.key) ?? Promise.resolve();
      let unlock!: () => void;
      const held = new Promise<void>(resolve => { unlock = resolve; });
      persistence.locks.set(this.key, held);
      await previous;
      let draft = await this.load();
      let dirty = false;
      try {
        const result = await fn({
          load: async () => {
            await new Promise<void>(resolve => setImmediate(resolve));
            return structuredClone(draft);
          },
          save: async (data: any) => { draft = structuredClone(data); dirty = true; },
        });
        if (dirty) persistence.documents.set(this.key, draft);
        return result;
      } finally {
        persistence.active--;
        unlock();
      }
    }
  },
}));
vi.mock("./model-router", () => ({ listSelectableModelIds: () => [], normalizeAllowedModels: (v: unknown) => v }));
vi.mock("./notifications", () => ({ buildVerificationCodeEmailHtml: vi.fn(), sendUserEmailNotification: vi.fn() }));
vi.mock("./sms-service", () => ({ normalizeMainlandPhone: vi.fn(), sendSmsVerificationCode: vi.fn() }));

let auth: typeof import("./auth-store");
let server: Server;
let origin: string;
let uploadsRoot: string;

const user = (id: string, extra: Partial<StoredUser> = {}): StoredUser => ({
  id, username: `${id}@example.test`, loginKey: `${id}@example.test`,
  passwordHash: "不可登录", salt: "测试盐", createdAt: "2026-01-01T00:00:00.000Z",
  role: "viewer", status: "active", ...extra,
});

async function request(method: string, route: string, token?: string, body?: unknown) {
  const response = await fetch(`${origin}/api/community${route}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined || method === "GET" ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

const posts = () => (persistence.documents.get("community-posts")?.posts ?? []) as Record<string, any>[];
const postById = (id: string) => posts().find(item => item.id === id)!;

function seedPost(id: string, overrides: Record<string, unknown> = {}) {
  const now = "2026-12-01T10:00:00.000Z";
  const post: Record<string, unknown> = {
    id, userId: "artist", username: "artist@example.test",
    imageUrl: `/uploads/community/${id}.png`, title: `作品 ${id}`,
    description: "测试作品", prompt: "", tags: [],
    isAiGenerated: false, isOriginal: false, isOpenSource: false, allowCommercialUse: false,
    disclaimerAccepted: true, disclaimerAcceptedAt: now,
    status: "active", createdAt: now, updatedAt: now,
    likes: 0, commentsCount: 0, favoritesCount: 0, viewsCount: 0,
    ...overrides,
  };
  persistence.documents.set("community-posts", { posts: [...posts(), post] });
  return post;
}

const remove = (postId: string, reason = "含违规水印") =>
  request("POST", "/admin/remove-post", "admin", { postId, reason });

beforeAll(async () => {
  uploadsRoot = await mkdtemp(path.join(os.tmpdir(), "artx-removal-notice-test-"));
  vi.stubEnv("ARTX_UPLOADS_DIR", uploadsRoot);
  vi.stubEnv("ARTX_AUTH_DATA_BACKEND", "postgres");
  vi.stubEnv("DATABASE_URL", "postgres://community-test");
  vi.stubEnv("ARTX_BOOTSTRAP_ADMIN_USERNAME", "");
  vi.stubEnv("ARTX_BOOTSTRAP_ADMIN_PASSWORD", "");
  vi.stubEnv("ARTX_DEV_AUTO_LOGIN", "false");
  vi.stubEnv("ADMIN_SESSION_SECRET", "");
  auth = await import("./auth-store");
  const { default: router } = await import("./community-routes");
  const app = express();
  app.use(express.json());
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
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

beforeEach(() => {
  persistence.documents.clear();
  persistence.locks.clear();
  persistence.active = persistence.peak = 0;
  const seeded = [user("admin", { role: "super_admin" }), user("artist"), user("other")];
  persistence.documents.set("auth-users", {
    users: seeded,
    sessions: seeded.map(item => ({
      userId: item.id,
      tokenHash: crypto.createHash("sha256").update(item.id).digest("hex"),
      createdAt: new Date().toISOString(),
      expiresAt: "2099-01-01T00:00:00.000Z",
    })),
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

describe("艺术家端下架通知闭环", () => {
  it("下架写入原因，只有作者本人能看到未读通知，匿名与无关账号看不到", async () => {
    seedPost("p1");
    expect((await remove("p1", "含违规水印")).status).toBe(200);
    expect(postById("p1").removedReason).toBe("含违规水印");
    expect(postById("p1").removalNoticeAcknowledgedAt).toBeUndefined();

    const own = await request("GET", "/removal-notices", "artist");
    expect(own.status).toBe(200);
    expect(own.body.notices).toHaveLength(1);
    expect(own.body.notices[0]).toMatchObject({ id: "p1", title: "作品 p1", removedReason: "含违规水印" });

    expect((await request("GET", "/removal-notices", "other")).body.notices).toEqual([]);
    expect((await request("GET", "/removal-notices")).status).toBe(401);
  });

  it("「我知道了」终止流程：非本人 404，确认后通知消失，重复确认幂等", async () => {
    seedPost("p1");
    await remove("p1", "含违规水印");

    expect((await request("POST", "/removal-notices/p1/ack", "other")).status).toBe(404);
    expect((await request("GET", "/removal-notices", "artist")).body.notices).toHaveLength(1);

    const ack = await request("POST", "/removal-notices/p1/ack", "artist");
    expect(ack.status).toBe(200);
    const acknowledgedAt = postById("p1").removalNoticeAcknowledgedAt;
    expect(typeof acknowledgedAt).toBe("string");
    expect(postById("p1").removalNoticeRepublishedAt).toBeUndefined();
    expect((await request("GET", "/removal-notices", "artist")).body.notices).toEqual([]);

    // 响应丢失后的重试必须仍然成功，且不能改写首次确认时间。
    expect((await request("POST", "/removal-notices/p1/ack", "artist")).status).toBe(200);
    expect(postById("p1").removalNoticeAcknowledgedAt).toBe(acknowledgedAt);
    expect((await request("POST", "/removal-notices/missing/ack", "artist")).status).toBe(404);
  });

  it("「重新发布」发布成功后终止流程并记录 republished 时间", async () => {
    seedPost("p1");
    await remove("p1", "含违规水印");
    expect((await request("GET", "/removal-notices", "artist")).body.notices).toHaveLength(1);

    const done = await request("POST", "/removal-notices/p1/republished", "artist");
    expect(done.status).toBe(200);
    expect(typeof postById("p1").removalNoticeRepublishedAt).toBe("string");
    expect(typeof postById("p1").removalNoticeAcknowledgedAt).toBe("string");
    expect((await request("GET", "/removal-notices", "artist")).body.notices).toEqual([]);
  });

  it("同一作品再次下架会重置已读状态，通知不会因旧的「我知道了」被静默吞掉", async () => {
    seedPost("p1");
    await remove("p1", "第一次违规");
    await request("POST", "/removal-notices/p1/ack", "artist");
    expect((await request("GET", "/removal-notices", "artist")).body.notices).toEqual([]);

    await remove("p1", "第二次违规");
    const notices = (await request("GET", "/removal-notices", "artist")).body.notices;
    expect(notices).toHaveLength(1);
    expect(notices[0].removedReason).toBe("第二次违规");
    expect(postById("p1").removalNoticeAcknowledgedAt).toBeUndefined();
  });

  it("所有通知接口拒绝匿名与伪造会话", async () => {
    seedPost("p1");
    await remove("p1");
    expect((await request("POST", "/removal-notices/p1/ack")).status).toBe(401);
    expect((await request("POST", "/removal-notices/p1/republished")).status).toBe(401);
    expect((await request("POST", "/removal-notices/p1/ack", "invalid-session")).status).toBe(401);
    expect((await request("GET", "/removal-notices", "artist")).body.notices).toHaveLength(1);
  });
});

describe("作品运营标记（站点推荐 / 上热门）", () => {
  it("两个标记独立切换，写入操作人与时间，取消一个不影响另一个", async () => {
    seedPost("p1");
    const site = await request("POST", "/admin/posts/p1/flag", "admin", { kind: "site", enabled: true });
    expect(site.status).toBe(200);
    expect(site.body.post.siteRecommended).toBe(true);
    expect(site.body.post.siteRecommendedBy).toBe("admin");
    expect(typeof site.body.post.siteRecommendedAt).toBe("string");

    const hot = await request("POST", "/admin/posts/p1/flag", "admin", { kind: "hot", enabled: true });
    expect(hot.status).toBe(200);
    expect(hot.body.post.hot).toBe(true);
    expect(hot.body.post.siteRecommended).toBe(true);

    const off = await request("POST", "/admin/posts/p1/flag", "admin", { kind: "site", enabled: false });
    expect(off.status).toBe(200);
    expect(off.body.post.siteRecommended).toBe(false);
    expect(off.body.post.hot).toBe(true);
    expect(postById("p1").hot).toBe(true);
  });

  it("匿名 / 非超管 / 非法参数 / 不存在作品一律拒绝且不写库", async () => {
    seedPost("p1");
    expect((await request("POST", "/admin/posts/p1/flag", undefined, { kind: "site", enabled: true })).status).toBe(401);
    expect((await request("POST", "/admin/posts/p1/flag", "artist", { kind: "site", enabled: true })).status).toBe(403);
    expect((await request("POST", "/admin/posts/p1/flag", "admin", { kind: "unknown", enabled: true })).status).toBe(400);
    expect((await request("POST", "/admin/posts/p1/flag", "admin", { kind: "site", enabled: "true" })).status).toBe(400);
    expect((await request("POST", "/admin/posts/missing/flag", "admin", { kind: "site", enabled: true })).status).toBe(404);
    expect(postById("p1").siteRecommended).toBeUndefined();
    expect(postById("p1").hot).toBeUndefined();
  });
});

describe("作品管理列表可读到全量作品", () => {
  it("includeRemoved=true 返回含已下架的全量；默认只返回 active 且最多 20 条", async () => {
    seedPost("a");
    seedPost("b", { status: "removed", removedAt: "2026-12-01T11:00:00.000Z", removedReason: "违规" });
    seedPost("c");
    for (let i = 0; i < 21; i++) seedPost(`extra-${i}`);

    const all = await request("GET", "/posts?includeRemoved=true");
    expect(all.status).toBe(200);
    expect(all.body).toHaveLength(24);
    expect(all.body.some((item: Record<string, unknown>) => item.id === "b" && item.status === "removed")).toBe(true);

    const active = await request("GET", "/posts");
    expect(active.status).toBe(200);
    expect(active.body).toHaveLength(20);
    expect(active.body.every((item: Record<string, unknown>) => item.status === "active")).toBe(true);
  });
});
