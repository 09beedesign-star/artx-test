import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stripSourceComments } from "../../../shared/strip-source-comments";

const raw = readFileSync(resolve(__dirname, "ProfilePage.tsx"), "utf8");
const src = stripSourceComments(raw);
const historySrc = stripSourceComments(readFileSync(resolve(__dirname, "CreationHistoryPage.tsx"), "utf8"));
const uploadDialogSrc = stripSourceComments(
  readFileSync(resolve(__dirname, "../components/community/UploadDialog.tsx"), "utf8")
);

function profileComponent() {
  const start = src.indexOf("export default function ProfilePage()");
  const end = src.indexOf("function ProfileInput(");
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe("个人中心「我的作品」多图上传与创作历史同源", () => {
  it("注释剥离生效且没有误删实现代码", () => {
    expect(raw.length).toBeGreaterThan(src.length);
    expect(src).toContain("export default function ProfilePage()");
    expect(src).toContain("<UploadDialog");
  });

  it("就地挂载与创作历史 / 创意社区完全同一个 UploadDialog", () => {
    const component = profileComponent();
    expect(src).toContain('import UploadDialog from "@/components/community/UploadDialog"');
    expect(component).toContain("<UploadDialog");
    expect(component).toContain("open={uploadDialogOpen}");
    expect(historySrc).toContain('import UploadDialog from "@/components/community/UploadDialog"');
    expect(historySrc).toContain("<UploadDialog");
    // 同一份组件就是多图能力（一次最多 6 张）的事实源，不在个人中心另写一份 UI。
    expect(uploadDialogSrc).toContain("const MAX_IMAGES = 6");
    expect(uploadDialogSrc).toContain("已选 {imageCount} / {MAX_IMAGES} 张");
  });

  it("上传按钮在本页打开面板，不再跳到社区页", () => {
    const component = profileComponent();
    const goStart = component.indexOf("const goToUploadInCommunity = () => {");
    const goEnd = component.indexOf("};", goStart);
    expect(goStart).toBeGreaterThan(0);
    const go = component.slice(goStart, goEnd);
    expect(go).toContain("setUploadDialogOpen(true)");
    expect(go).not.toContain("navigate(");
    expect(src).not.toContain('navigate("/community?upload=true")');
  });

  it("关闭面板后刷新「我的作品」，与上传结果保持一致", () => {
    const component = profileComponent();
    const onChangeStart = component.indexOf("onOpenChange={open => {");
    const onChangeEnd = component.indexOf("}}", onChangeStart);
    expect(onChangeStart).toBeGreaterThan(0);
    const onChange = component.slice(onChangeStart, onChangeEnd);
    expect(onChange).toContain("setUploadDialogOpen(open)");
    expect(onChange).toContain("void loadMyPosts()");
  });
});
