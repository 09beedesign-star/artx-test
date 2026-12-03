/**
 * 作品下架通知闭环 + 作品运营标记：真实 express 路由 + 真实状态迁移。
 * 只替换持久化层（内存 Map + 文档级事务锁模拟），鉴权、权限中间件执行生产代码。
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
  postCommits: [] as { posts: Record<string, any>[] }[],
  postOverlap: undefined as { ready: Promise<void>; release: () => void; entered: number } | undefined,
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
      if (this.key === "community-posts" && persistence.postOverlap) {
        const overlap = persistence.postOverlap;
        if (++overlap.entered === 2) overlap.release();
        await overlap.ready;
      }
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
        if (dirty) {
          persistence.documents.set(this.key, draft);
          if (this.key === "community-posts") persistence.postCommits.push(structuredClone(draft));
        }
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
  persistence.postCommits.length = 0;
  persistence.postOverlap = undefined;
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
  const flags = {
    site: ["siteRecommended", "siteRecommendedAt", "siteRecommendedBy"],
    hot: ["hot", "hotAt", "hotBy"],
  } as const;
  const oldAt = "2026-01-01T00:00:00.000Z";
  const flag = (kind: "site" | "hot", enabled: boolean) =>
    request("POST", "/admin/posts/p1/flag", "admin", { kind, enabled });

  function expectExclusive(post: Record<string, any>, selected: "site" | "hot") {
    const [value, at, by] = flags[selected];
    const [other, otherAt, otherBy] = flags[selected === "site" ? "hot" : "site"];
    expect(post[value]).toBe(true);
    expect(post[at]).toBe(post.updatedAt);
    expect(new Date(post[at]).toISOString()).toBe(post[at]);
    expect(post[by]).toBe("admin");
    expect(post[other]).toBe(false);
    expect(post[otherAt]).toBeUndefined();
    expect(post[otherBy]).toBeUndefined();
  }

  it.each(["site", "hot"] as const)("从 %s 切到另一标记，同一提交互斥并清理旧时间与操作人", async first => {
    seedPost("p1");
    const initial = await flag(first, true);
    expect(initial.status).toBe(200);
    expectExclusive(initial.body.post, first);
    expectExclusive(postById("p1"), first);

    const next = first === "site" ? "hot" : "site";
    const switched = await flag(next, true);
    expect(switched.status).toBe(200);
    expectExclusive(switched.body.post, next);
    expectExclusive(postById("p1"), next);
    expect(persistence.postCommits).toHaveLength(2);
    expectExclusive(persistence.postCommits[0].posts[0], first);
    expectExclusive(persistence.postCommits[1].posts[0], next);
    expect((await request("GET", "/posts")).body).toEqual([switched.body.post]);
    expect(JSON.parse(JSON.stringify(postById("p1")))).toEqual(switched.body.post);
  });

  it.each([
    ["site", false], ["site", true], ["hot", false], ["hot", true],
  ] as const)("取消 %s 时保留另一项状态（%s）及其原始时间和操作人", async (kind, otherEnabled) => {
    const [value, at, by] = flags[kind];
    const [other, otherAt, otherBy] = flags[kind === "site" ? "hot" : "site"];
    seedPost("p1", {
      [value]: !otherEnabled, [at]: oldAt, [by]: "旧操作人",
      [other]: otherEnabled,
      ...(otherEnabled ? { [otherAt]: oldAt, [otherBy]: "另一操作人" } : {}),
    });
    const off = await flag(kind, false);
    expect(off.status).toBe(200);
    for (const post of [off.body.post, postById("p1")]) {
      expect(post[value]).toBe(false);
      expect(post[at]).toBeUndefined();
      expect(post[by]).toBeUndefined();
      expect(post[other]).toBe(otherEnabled);
      expect(post[otherAt]).toBe(otherEnabled ? oldAt : undefined);
      expect(post[otherBy]).toBe(otherEnabled ? "另一操作人" : undefined);
    }
    expect(persistence.postCommits).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(postById("p1")))).toEqual(off.body.post);
    expect((await request("GET", "/posts")).body).toEqual([off.body.post]);
  });

  it.each([
    ["site", true], ["hot", true], ["site", false], ["hot", false],
  ] as const)("历史双 true 通过 %s=%s 操作收敛并持久化", async (kind, enabled) => {
    seedPost("p1", {
      siteRecommended: true, siteRecommendedAt: oldAt, siteRecommendedBy: "旧推荐人",
      hot: true, hotAt: oldAt, hotBy: "旧热门人",
    });
    const result = await flag(kind, enabled);
    expect(result.status).toBe(200);
    const selected = enabled ? kind : kind === "site" ? "hot" : "site";
    const [value, at, by] = flags[selected];
    const [other, otherAt, otherBy] = flags[selected === "site" ? "hot" : "site"];
    for (const post of [result.body.post, postById("p1"), persistence.postCommits[0].posts[0]]) {
      expect(post[value]).toBe(true);
      expect(post[at]).toBe(enabled ? post.updatedAt : oldAt);
      expect(post[by]).toBe(enabled ? "admin" : selected === "site" ? "旧推荐人" : "旧热门人");
      expect(post[other]).toBe(false);
      expect(post[otherAt]).toBeUndefined();
      expect(post[otherBy]).toBeUndefined();
    }
    expect(persistence.postCommits).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(postById("p1")))).toEqual(result.body.post);
    expect((await request("GET", "/posts")).body).toEqual([result.body.post]);
  });

  it.each(["site", "hot"] as const)("多请求并发从 %s 开始交替开启，每个提交和最终持久化状态都不能双 true", async first => {
    seedPost("p1", {
      siteRecommended: true, siteRecommendedAt: oldAt, siteRecommendedBy: "旧推荐人",
      hot: true, hotAt: oldAt, hotBy: "旧热门人",
    });
    const untouched = seedPost("p2", { title: "不应被覆盖的作品" });
    // 门闩保证至少两个 HTTP 请求同时抵达事务入口，不靠网络调度碰巧重叠。
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    persistence.postOverlap = { ready, release, entered: 0 };
    const kinds = Array.from({ length: 32 }, (_, i) => i % 2 === 0 ? first : first === "site" ? "hot" : "site");
    const results = await Promise.all(kinds.map(kind => flag(kind, true)));
    results.forEach((result, i) => {
      expect(result.status).toBe(200);
      expectExclusive(result.body.post, kinds[i]);
    });
    expect(persistence.peak).toBeGreaterThan(1);
    expect(persistence.postCommits).toHaveLength(kinds.length);
    for (const commit of persistence.postCommits) {
      const post = commit.posts.find(item => item.id === "p1")!;
      expectExclusive(post, post.siteRecommended ? "site" : "hot");
      expect(commit.posts.find(item => item.id === "p2")).toEqual(untouched);
    }
    const final = postById("p1");
    expectExclusive(final, final.siteRecommended ? "site" : "hot");
    expect(final).toEqual(persistence.postCommits.at(-1)!.posts.find(item => item.id === "p1"));
    expect(postById("p2")).toEqual(untouched);
    expect((await request("GET", "/posts")).body.find((item: { id: string }) => item.id === "p1"))
      .toEqual(JSON.parse(JSON.stringify(final)));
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

    const all = await request("GET", "/posts?includeRemoved=true", "admin");
    expect(all.status).toBe(200);
    expect(all.body).toHaveLength(24);
    expect(all.body.some((item: Record<string, unknown>) => item.id === "b" && item.status === "removed")).toBe(true);

    const active = await request("GET", "/posts");
    expect(active.status).toBe(200);
    expect(active.body).toHaveLength(20);
    expect(active.body.every((item: Record<string, unknown>) => item.status === "active")).toBe(true);
  });
});
