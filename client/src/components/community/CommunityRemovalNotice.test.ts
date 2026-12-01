import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stripSourceComments } from "../../../../shared/strip-source-comments";

const raw = readFileSync(resolve(__dirname, "CommunityRemovalNotice.tsx"), "utf8");
const src = stripSourceComments(raw);
const appSrc = stripSourceComments(readFileSync(resolve(__dirname, "../../App.tsx"), "utf8"));

const dialogBlock = () => src.slice(src.indexOf("data-artx-removal-notice"));

/** onOpenChange 区块：中途关闭面板绝不能终止下架通知流程。 */
function onOpenChangeBlock() {
  const start = src.indexOf("onOpenChange={open => {");
  const end = src.indexOf("prefilledData={prefilledData}", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

function finishRepublishFn() {
  const start = src.indexOf("async function finishRepublish()");
  const end = src.indexOf("const prefilledData", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe("艺术家端下架通知弹窗", () => {
  it("注释剥离生效且没有误删实现代码", () => {
    expect(raw.length).toBeGreaterThan(src.length);
    expect(src).toContain("export default function CommunityRemovalNotice()");
    expect(src).toContain("data-artx-removal-notice");
  });

  it("全局挂载在 App 上，登录后轮询本人未读通知", () => {
    expect(appSrc).toContain('import CommunityRemovalNotice from "./components/community/CommunityRemovalNotice"');
    expect(appSrc).toContain("<CommunityRemovalNotice />");
    expect(src).toContain('"/api/community/removal-notices"');
    expect(src).toContain('cache: "no-store"');
    expect(src).toContain("window.setInterval(refresh, 15000)");
  });

  it("弹窗告知作品因违反社区公约下架，只有「我知道了」「重新发布」两个出口", () => {
    const block = dialogBlock();
    expect(block).toContain('aria-label="作品下架通知"');
    expect(block).toContain("因违反社区公约已被下架");
    expect(block).toContain("下架原因：");
    expect(block).toContain('data-artx-removal-ack=""');
    expect(block).toContain('data-artx-removal-republish=""');
    expect(block).toContain("我知道了");
    expect(block).toContain("重新发布");
    expect(block).toContain("document.body");
    // 不提供第三个「关闭 X」出口，否则能绕过确认直接终止流程。
    expect(block).not.toContain('aria-label="关闭"');
    expect(block).not.toContain("<X size=");
  });

  it("「我知道了」一次性确认全部未读通知，终止整个流程", () => {
    const ackStart = src.indexOf("async function acknowledgeAll()");
    const ackEnd = src.indexOf("function startRepublish()", ackStart);
    expect(ackStart).toBeGreaterThan(0);
    const ack = src.slice(ackStart, ackEnd);
    expect(ack).toContain("Promise.all(notices.map(");
    expect(ack).toContain("/removal-notices/${item.id}/ack");
    expect(ack).toContain("setNotices([])");
  });

  it("「重新发布」复用同一个 UploadDialog，且只有发布成功才终止通知", () => {
    expect(src).toContain('import UploadDialog from "@/components/community/UploadDialog"');
    expect(src).toContain("<UploadDialog");
    expect(src).toContain("prefilledData={prefilledData}");
    expect(src).toContain("onPublished={() => { void finishRepublish(); }}");
    expect(src).toContain("function startRepublish()");
    expect(src).toContain("republishIdRef.current = current.id");

    const finish = finishRepublishFn();
    expect(finish).toContain("/removal-notices/${id}/republished");
    expect(finish).toContain('method: "POST"');
    expect(finish).toContain("setNotices(previous => previous.filter");

    // 中途关掉上传面板 = 发布未完成，通知必须保持未终止。
    const onChange = onOpenChangeBlock();
    expect(onChange).toContain('if (!open) republishIdRef.current = "";');
    expect(onChange).not.toContain("finishRepublish");
    expect(onChange).not.toContain("/ack");
    expect(onChange).not.toContain("/republished");
  });
});
