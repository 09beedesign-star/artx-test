import { describe, expect, it } from "vitest";
import { getReferenceSearchLimit, buildReferenceSearchState, getNextReferenceSearchRequest, isReferenceSearchMessage } from "./reference-search-state";

describe("参考图搜索分页状态", () => {
  it.each([
    ["找3张天空参考图", 3], ["找十一张天空参考图", 11],
    ["搜索二十张天空图片", 20], ["找三十张天空参考图", 30],
    ["找99张天空图片", 30], ["给我100张天空图片", 30],
    ["给我二十九张天空图片", 29], ["发我十一张天空参考图", 11],
    ["找一些天空图片", 10],
    ["参考这两张图找天空素材", 10],
  ])("从原始请求解析独立数量：%s", (prompt, expected) => {
    expect(getReferenceSearchLimit(prompt)).toBe(expected);
  });

  it("旧消息没有分页字段时以现有图片数继续，原始源与代理源都排除", () => {
    const message = { referenceSearchQuery: "天空", referenceOptions: [
      { src: "/proxy?a", originalSrc: "https://example.test/a" },
      { src: "/proxy?b", sourceUrl: "https://example.test/b" },
    ] };
    expect(getNextReferenceSearchRequest(message)).toEqual({ query: "天空", limit: 2, offset: 2,
      excludeSrcs: ["/proxy?a", "https://example.test/a", "/proxy?b", "https://example.test/b"] });
  });

  it("累计已见源与偏移，返回不足时仍保留用户数量", () => {
    const first = buildReferenceSearchState(20, [{ src: "a" }, { src: "b" }]);
    expect(first.referenceSearchLimit).toBe(20);
    expect(first.referenceSearchOffset).toBe(20);
    const next = getNextReferenceSearchRequest({ referenceSearchQuery: "天空", ...first, referenceOptions: [] });
    expect(next).toEqual({ query: "天空", limit: 20, offset: 20, excludeSrcs: ["a", "b"] });
    expect(buildReferenceSearchState(20, [{ src: "c" }], next.offset, next.excludeSrcs))
      .toEqual({ referenceSearchLimit: 20, referenceSearchOffset: 40, referenceSearchSeenSrcs: ["a", "b", "c"] });
  });

  it.each([100, 101, 1200])("采用不小于当前偏移的服务端整数游标：%s", nextOffset => {
    const state = buildReferenceSearchState(3, [{ src: "new", originalSrc: "original" }], 100, ["old"], nextOffset);
    expect(state).toEqual({ referenceSearchLimit: 3, referenceSearchOffset: nextOffset,
      referenceSearchSeenSrcs: ["old", "new", "original"] });
    expect(getNextReferenceSearchRequest({ referenceSearchQuery: "天空", ...state }))
      .toEqual({ query: "天空", limit: 3, offset: nextOffset, excludeSrcs: ["old", "new", "original"] });
  });

  it("首次响应的零游标也是有效整数", () => {
    expect(buildReferenceSearchState(3, [], 0, [], 0).referenceSearchOffset).toBe(0);
  });

  it.each([undefined, NaN, Infinity, -Infinity, -1, 99, 100.5, "1200", null])
    ("缺失或非法服务端游标回退到 offset + limit：%s", nextOffset => {
      expect(buildReferenceSearchState(3, [{ src: "new" }], 100, ["old"], nextOffset as number | undefined))
        .toEqual({ referenceSearchLimit: 3, referenceSearchOffset: 103, referenceSearchSeenSrcs: ["old", "new"] });
    });

  it("全部图片失效或旧空数组仍是搜索消息，不可进入生图", () => {
    expect(isReferenceSearchMessage({ referenceSearchQuery: "天空", referenceOptions: [] })).toBe(true);
    expect(isReferenceSearchMessage({ referenceOptions: [] })).toBe(true);
    expect(isReferenceSearchMessage({ content: "普通聊天" })).toBe(false);
    expect(getNextReferenceSearchRequest({ referenceSearchQuery: "天空", referenceOptions: [] }).limit).toBe(10);
  });
});
