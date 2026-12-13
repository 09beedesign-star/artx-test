import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const currentDir = dirname(fileURLToPath(import.meta.url));
const appShellSource = readFileSync(resolve(currentDir, "AppShell.tsx"), "utf8");

function renderedLabels(source: string, fileName = "view.tsx") {
  const ast = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const labels: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) || ts.isJsxText(node)) labels.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return labels;
}
const legacyCommunityName = /画布社区|创意社区|设计社区|创作社区/;
function legacyLabels(source: string) {
  return renderedLabels(source).filter(label => legacyCommunityName.test(label));
}

describe("作品社区命名", () => {
  it("侧栏两个入口保留 community 路由且名称统一", () => {
    const labels: string[] = [];
    const ast = ts.createSourceFile("AppShell.tsx", appShellSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node: ts.Node) => {
      if (ts.isJsxSelfClosingElement(node)) {
        const attributes = node.attributes.properties.filter(ts.isJsxAttribute);
        const value = (name: string) => {
          const init = attributes.find(attribute => attribute.name.getText(ast) === name)?.initializer;
          return init && ts.isStringLiteral(init) ? init.text : undefined;
        };
        if (value("path") === "/community") labels.push(value("label") || "");
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
    expect(labels).toEqual(["作品社区", "作品社区"]);
  });

  it("全部运行时源码不再使用旧社区显示名称，忽略注释和历史产物", () => {
    const root = resolve(currentDir, "../../../..");
    const failures: string[] = [];
    const walk = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const file = resolve(directory, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (/\.(?:tsx?|jsx?)$/.test(entry.name) && !/\.(?:test|spec)\./.test(entry.name)) {
          for (const label of legacyLabels(readFileSync(file, "utf8"))) failures.push(`${file}: ${label}`);
        }
      }
    };
    for (const directory of ["client/src", "shared", "server"]) walk(resolve(root, directory));
    expect(failures).toEqual([]);
    expect(renderedLabels(readFileSync(resolve(currentDir, "../../pages/CommunityPage.tsx"), "utf8"))).toContain("作品社区");
    expect(renderedLabels(readFileSync(resolve(currentDir, "../../pages/AdminCommunityPage.tsx"), "utf8"))).toContain("作品社区管理");
    expect(renderedLabels(readFileSync(resolve(currentDir, "../../pages/MindMapPage.tsx"), "utf8"))).toContain("作品社区");
  });

  it("旧名称检测器对每种字面量变异均报错，注释不污染结果", () => {
    for (const name of ["画布社区", "创意社区", "设计社区", "创作社区"]) {
      expect(legacyLabels(`<nav label="${name}">${name}</nav>`)).toEqual([name, name]);
      expect(legacyLabels(`const tip = \`邀请你开通${name}的权限\`;`)).toHaveLength(1);
    }
    expect(legacyLabels('/* 画布社区 */ const label = "作品社区";')).toEqual([]);
  });
});

describe("AppShell community entry", () => {
  it("places the join-community button above help and opens the QR dialog copy", () => {
    // 三段式布局后底部工具区在 icon 栏里，锚点随之改名。
    const start = appShellSource.indexOf("Bottom utility icons");
    // 2026-11-13 收起按钮挪到面板右上角，icon 栏底部不再有「Panel toggle」，终点改为第二列起点。
    const end = appShellSource.indexOf("Column 2: Middle Nav Panel");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const bottomSection = appShellSource.slice(start, end);
    const communityIndex = bottomSection.indexOf("加入社群");
    const helpIndex = bottomSection.indexOf("帮助");

    expect(communityIndex).toBeGreaterThan(-1);
    expect(helpIndex).toBeGreaterThan(-1);
    expect(communityIndex).toBeLessThan(helpIndex);
    expect(appShellSource).toContain("用户可扫码加入微信群");
    expect(appShellSource).toContain("wechatGroupQrUrl");
    expect(appShellSource).toContain("/api/community/wechat-group-qr/image");
    expect(appShellSource).toContain("defaultWechatGroupQr");
  });

  it("highlights help while on the help page and gives an in-page submission toast", () => {
    const source = appShellSource;

    expect(source).toContain('const helpActive = isActive("/help");');
    // 高亮改为把 active 传给 icon 按钮（原来是内联 background 三元），意图不变。
    expect(source).toContain("active={helpActive}");
    expect(source).toContain("您当前已在帮助与反馈页面中，请提交你的建议吧。");
  });
});
