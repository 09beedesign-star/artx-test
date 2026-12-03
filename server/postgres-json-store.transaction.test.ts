import { beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({
  documents: new Map<string, unknown>(),
  locks: new Map<string, Promise<void>>(),
  events: [] as { client: number; sql: string; key?: string }[],
  connections: 0,
  releases: 0,
  failSave: "",
  failCommit: false,
  failLock: false,
  failRollback: false,
}));

// 执行真实存储类，仅在 pg 边界模拟连接、事务草稿和数据库级锁。
vi.mock("pg", () => ({
  Pool: class {
    async query(sql: string) {
      database.events.push({ client: 0, sql });
      return { rows: [] };
    }
    async connect() {
      const client = ++database.connections;
      const drafts = new Map<string, unknown>();
      const unlocks: (() => void)[] = [];
      const unlock = () => { for (const release of unlocks.splice(0).reverse()) release(); };
      return {
        query: async (sql: string, values: string[] = []) => {
          const key = values[0];
          database.events.push({ client, sql, key });
          if (sql.includes("pg_advisory_xact_lock")) {
            if (database.failLock) {
              database.failLock = false;
              throw new Error("模拟锁超时");
            }
            const previous = database.locks.get(key) ?? Promise.resolve();
            let release!: () => void;
            database.locks.set(key, new Promise<void>(resolve => { release = resolve; }));
            await previous;
            unlocks.push(release);
          } else if (sql.startsWith("SELECT data")) {
            const data = drafts.has(key) ? drafts.get(key) : database.documents.get(key);
            return { rows: data === undefined ? [] : [{ data: structuredClone(data) }] };
          } else if (sql.includes("INSERT INTO")) {
            if (database.failSave === key) {
              database.failSave = "";
              throw new Error("模拟保存失败");
            }
            drafts.set(key, JSON.parse(values[1]));
          } else if (sql === "COMMIT") {
            if (database.failCommit) {
              database.failCommit = false;
              throw new Error("模拟提交失败");
            }
            for (const [key, data] of drafts) database.documents.set(key, structuredClone(data));
            unlock();
          } else if (sql === "ROLLBACK") {
            drafts.clear();
            unlock();
            if (database.failRollback) throw new Error("模拟回滚失败");
          }
          return { rows: [] };
        },
        release: () => { database.releases++; },
      };
    }
  },
}));

import { PostgresJsonDocumentStore } from "./postgres-json-store";

beforeEach(() => {
  database.documents.clear();
  database.locks.clear();
  database.events = [];
  database.connections = database.releases = 0;
  database.failSave = "";
  database.failCommit = database.failLock = database.failRollback = false;
});
const store = (key = "posts") => new PostgresJsonDocumentStore<{ count: number }>("postgres://transaction-test", key);
const sqlEvents = () => database.events.filter(event => event.client !== 0);

describe("Postgres JSON 同连接多文档事务", () => {
  it("先按固定排序去重拿全部锁，所有读写与提交只使用一个连接", async () => {
    const result = await store().transactionDocuments(["posts", "likes", "posts"], async tx => {
      expect(await tx.load("likes")).toBeNull();
      await tx.save("likes", { users: ["user"] });
      expect(await tx.load("likes")).toEqual({ users: ["user"] });
      await tx.save("posts", { count: 1 });
      expect(database.documents.size).toBe(0);
      return "已提交";
    });
    expect(result).toBe("已提交");
    expect(database.documents.get("likes")).toEqual({ users: ["user"] });
    expect(database.documents.get("posts")).toEqual({ count: 1 });
    const events = sqlEvents();
    expect(events.slice(0, 4).map(event => event.sql)).toEqual([
      "BEGIN", "SET LOCAL lock_timeout = '15s'",
      "SELECT pg_advisory_xact_lock(hashtext($1))", "SELECT pg_advisory_xact_lock(hashtext($1))",
    ]);
    expect(events.filter(event => event.sql.includes("pg_advisory_xact_lock")).map(event => event.key))
      .toEqual(["artx_json_documents:likes", "artx_json_documents:posts"]);
    expect(events.at(-1)?.sql).toBe("COMMIT");
    expect(new Set(events.map(event => event.client))).toEqual(new Set([1]));
    expect(database.connections).toBe(1);
    expect(database.releases).toBe(1);
  });

  it.each(["load", "save"] as const)("%s 禁止访问白名单外文档并回滚之前的合法写入", async operation => {
    const action = store().transactionDocuments(["posts"], async tx => {
      await tx.save("posts", { count: 1 });
      if (operation === "load") await tx.load("unlocked");
      else await tx.save("unlocked", { count: 9 });
    });
    await expect(action).rejects.toThrow("Document is not locked by this transaction: unlocked");
    expect(database.documents.size).toBe(0);
    expect(sqlEvents().some(event => event.key === "unlocked")).toBe(false);
    expect(sqlEvents().at(-1)?.sql).toBe("ROLLBACK");
    expect(database.releases).toBe(1);
  });

  it.each(["second-save", "commit", "callback"] as const)("%s 失败两份文档原子回滚，原始错误保留，下一次事务可重试", async phase => {
    database.documents.set("likes", { users: [] });
    database.documents.set("posts", { count: 0 });
    const snapshot = structuredClone(database.documents);
    database.failSave = phase === "second-save" ? "posts" : "";
    database.failCommit = phase === "commit";
    database.failRollback = true;
    const write = () => store().transactionDocuments(["posts", "likes"], async tx => {
      await tx.save("likes", { users: ["user"] });
      await tx.save("posts", { count: 1 });
      if (phase === "callback" && database.failRollback) throw new Error("模拟业务中断");
    });
    await expect(write()).rejects.toThrow(phase === "second-save" ? "模拟保存失败" : phase === "commit" ? "模拟提交失败" : "模拟业务中断");
    expect(database.documents).toEqual(snapshot);
    expect(sqlEvents().at(-1)?.sql).toBe("ROLLBACK");
    expect(database.releases).toBe(1);
    database.failRollback = false;
    await write();
    expect(database.documents.get("likes")).toEqual({ users: ["user"] });
    expect(database.documents.get("posts")).toEqual({ count: 1 });
    expect(database.releases).toBe(2);
  });

  it("拿锁超时不执行回调，并回滚释放唯一连接", async () => {
    database.failLock = true;
    const callback = vi.fn();
    await expect(store().transactionDocuments(["posts", "likes"], callback)).rejects.toThrow("模拟锁超时");
    expect(callback).not.toHaveBeenCalled();
    expect(sqlEvents().at(-1)?.sql).toBe("ROLLBACK");
    expect(database.connections).toBe(1);
    expect(database.releases).toBe(1);
  });

  it.each([false, true])("不同实例以相反键顺序竞争，并与现有单文档事务共享帖子锁（单文档=%s）", async singleDocument => {
    const first = store("likes");
    const second = store("posts");
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const adding = first.transactionDocuments(["posts", "likes"], async tx => {
      await tx.save("likes", { users: ["user"] });
      entered();
      await waiting;
      await tx.save("posts", { count: 1 });
    });
    await started;
    let ran = false;
    const cancelling = singleDocument ? second.transaction(async tx => {
      ran = true;
      expect(await tx.load()).toEqual({ count: 1 });
      await tx.save({ count: 2 });
    }) : second.transactionDocuments(["likes", "posts"], async tx => {
      ran = true;
      expect(await tx.load("likes")).toEqual({ users: ["user"] });
      expect(await tx.load("posts")).toEqual({ count: 1 });
      await tx.save("likes", { users: [] });
      await tx.save("posts", { count: 0 });
    });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(ran).toBe(false);
      expect(database.documents.size).toBe(0);
    } finally {
      release();
    }
    await Promise.all([adding, cancelling]);
    expect(ran).toBe(true);
    expect(database.documents.get("posts")).toEqual({ count: singleDocument ? 2 : 0 });
    expect(database.documents.get("likes")).toEqual({ users: singleDocument ? ["user"] : [] });
    expect(database.connections).toBe(2);
    expect(database.releases).toBe(2);
  });
});
