import { afterEach, describe, expect, it, vi } from "vitest";
import { communityAuthHeaders, readCommunityToken, toggleCommunityReaction } from "./community-client";

afterEach(() => vi.unstubAllGlobals());
describe("社区登录态唯一事实源", () => {
  it("读取真实会话，不读取旧的 authToken", () => {
    const getItem = vi.fn((key: string) => key === "artx-auth-session" ? JSON.stringify({ token: "valid-session" }) : "wrong-token");
    vi.stubGlobal("localStorage", { getItem });
    expect(communityAuthHeaders({ "Content-Type": "application/json" })).toEqual({ "Content-Type": "application/json", Authorization: "Bearer valid-session" });
    expect(getItem).toHaveBeenCalledWith("artx-auth-session");
    expect(getItem).not.toHaveBeenCalledWith("authToken");
  });
  it.each([null, "{", "{}", '{"token":null}', '{"token":123}'])("无效会话 %s 不发送伪造凭据", value => {
    vi.stubGlobal("localStorage", { getItem: () => value });
    expect(readCommunityToken()).toBe("");
    expect(communityAuthHeaders()).toEqual({});
  });
  it("存储不可读时不崩溃", () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("blocked"); } });
    expect(communityAuthHeaders()).toEqual({});
  });
});

describe("社区作品互动共用命令", () => {
  it.each([
    ["like", { liked: true, count: 8 }, { likes: 8, hasLiked: true }],
    ["favorite", { favorited: false, count: 0 }, { favoritesCount: 0, hasFavorited: false }],
  ] as const)("%s 只发送一次带实际会话的请求，返回对应状态", async (kind, data, expected) => {
    const request = vi.fn(async () => new Response(JSON.stringify(data), { status: 200 }));
    vi.stubGlobal("fetch", request);
    await expect(toggleCommunityReaction("post/a", kind, "real-session")).resolves.toEqual(expected);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(`/api/community/posts/post%2Fa/${kind}`, {
      method: "POST", headers: { Authorization: "Bearer real-session" },
    });
  });

  it("没有会话时拒绝，不发送请求", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    await expect(toggleCommunityReaction("post", "like", "")).rejects.toThrow("请先登录");
    expect(request).not.toHaveBeenCalled();
  });

  it.each([401, 403, 500])("HTTP %s 不回传虚假成功", async status => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status })));
    await expect(toggleCommunityReaction("post", "favorite", "token")).rejects.toThrow(status === 401 ? "请先登录" : "收藏失败");
  });

  it.each([
    {}, { liked: "yes", count: 2 }, { liked: true, count: -1 },
    { liked: true, count: "2" }, { favorited: true, count: 2 },
  ])("无效响应 %j 不覆盖当前计数", async data => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(data), { status: 200 })));
    await expect(toggleCommunityReaction("post", "like", "token")).rejects.toThrow("点赞失败");
  });
});
