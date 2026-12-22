/** 电商记忆开关独立，智能背景、图片编辑均不另收记忆费。 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { quoteEcommerceImages } from "@/components/ecommerce/shared";
import { assertStripKeptSource, stripSourceComments } from "@shared/strip-source-comments";

const source = readFileSync(new URL("./EcommerceCanvasPage.tsx", import.meta.url), "utf8");

describe("电商画布记忆与报价", () => {
  it("主报价随上传图、模型、张数和记忆上下文更新", () => {
    const blocks = source.match(/const quote = useMemo\([\s\S]*?\n  \);/g);
    expect(blocks).toHaveLength(1);
    const quoteBlock = stripSourceComments(blocks![0]);
    assertStripKeptSource(blocks![0], quoteBlock);
    expect(quoteBlock).toContain("quoteEcommerceImages({");
    expect(quoteBlock).toContain("model: draft.model,");
    expect(quoteBlock).toMatch(/\n\s+count,/);
    expect(quoteBlock).toContain("uploads: draft.uploads");
    expect(quoteBlock).toContain("[billingCapability, draft.model, draft.uploads, count, memoryContext]");
    expect(quoteBlock).toContain("userMemoryContext: memoryContext");
    expect(quoteBlock).toContain("capability: billingCapability");
  });

  it("memoryContext 与服务端同一函数、同一开关口径（电商专属作用域 + 电商开关）", () => {
    expect(source).toContain("buildUserMemoryContext({");
    // 2026-10-17 起开关按对话/电商绑定，不再读账号全局 contextEnabled。
    expect(source).toContain("conversationId: ECOMMERCE_MEMORY_SCOPE");
    expect(source).toContain("includeRecentPrompts: ecommerceMemoryEnabled");
    expect(source).not.toContain("includeRecentPrompts: memoryDoc.contextEnabled");
  });

  it("监听全站记忆变更事件，在画布/个人中心切换后同步刷新", () => {
    expect(source).toContain("USER_MEMORY_CHANGED_EVENT");
    expect(source).toMatch(/removeEventListener\(USER_MEMORY_CHANGED_EVENT/);
  });

  it("把 memoryActive / memorySurcharge 传给工作台", () => {
    expect(source).toContain("memoryActive={memoryActive}");
    expect(source).toContain("memorySurcharge={");
  });

  it.each(["image_edit", "smart_background"] as const)("%s 即使有长期记忆也不加收", capability => {
    const input = { capability, model: "auto", uploads: ["商品图"], count: 3 };
    expect(quoteEcommerceImages({ ...input, userMemoryContext: "我习惯暖色调" })).toEqual(quoteEcommerceImages(input));
  });
});
