/* @announcement-imports:begin —— 本区由 scripts/apply-announcement.mjs 生成，换弹窗请用脚本，别手改 */
import slide1Image from "@/assets/announcement/announcement-a3de3311.jpg";
import slide2Image from "@/assets/announcement/home-announcement-002-banner.jpg";
/* @announcement-imports:end */

/**
 * ── 公共弹窗的「可变内容」唯一事实源 ──────────────────────────────
 *
 * 设计约定（产品定稿 2026-09-19）：
 *   弹窗被拆成「常驻骨架」和「可变内容」两部分。
 *     · 常驻骨架 = 排版布局 + 右下角绿色按钮样式 + 右上角圆形关闭按钮
 *       → 在 AnnouncementModal.tsx 里，换弹窗时**不动**
 *     · 可变内容 = 图片 / 标题 / 副标题 / 正文 / 左下角小标签 / 按钮文案
 *       → 全部收在本文件，换弹窗时**只动这里**
 *
 * ⚠️ 换弹窗时必须同时改 `id`。
 *    `id` 是「用户是否已看过这一期」的判断依据（写进 localStorage），
 *    不改 id 的话，看过上一期的老用户永远看不到新内容，而且不会报任何错。
 *    这是换弹窗最容易踩的坑 —— 内容换了、图换了，线上却只有新用户能看到。
 *
 * ⚠️ 图片请放在 `client/src/assets/announcement/` 并用 import 引入，
 *    不要写 `/xxx.png` 这种绝对路径：import 的产物文件名带内容哈希，
 *    换图后 URL 必变、缓存必失效；绝对路径的静态文件换图后同名，
 *    浏览器会继续用旧缓存，出现「图换了但用户看到的还是旧图」。
 */

/**
 * 轮播里的一页 = 图片 + 标题 + 副标题 + 正文 + 左下角小标签。
 * 布局完全复用常规卡片版式，只是这几块内容按页切换。
 */
export interface AnnouncementSlide {
  image: string;
  imageAlt: string;
  title: string;
  subtitle?: string | null;
  body: string;
  tag: { line1: string; line2: string } | null;
}

/**
 * 轮播页数（= 右下角锚点数量）上限。1 页时不显示锚点、不自动轮播。
 * ⚠️ 超过上限的页会被弹窗静默截掉 → 由测试 + 换弹窗脚本双重拦截，别直接放宽。
 */
export const MAX_ANNOUNCEMENT_SLIDES = 5;

/**
 * 已下线的历史期 id。新一期的 id 不得与其中任何一个相同（否则看过的老用户不弹）。
 * 换弹窗脚本会自动把被替换掉的 id 追加进来。
 */
/* @announcement-retired:begin */
export const RETIRED_ANNOUNCEMENT_IDS: readonly string[] = [
  "artxstudio-agent25-2026-09",
  "artxstudio-nanobanana21-2026-10",
  "artxstudio-image26-2026-11",
  "artxstudio-nanobanana30-2026-12",
];
/* @announcement-retired:end */

export interface AnnouncementContent {
  /** 这一期公告的唯一标识；换内容必须换 id，否则老用户看不到 */
  id: string;
  /** 顶部图片（灰色占位区放的就是它） */
  image: string;
  /** 图片的无障碍描述 */
  imageAlt: string;
  /** 图片下方的主标题 */
  title: string;
  /** 主标题右侧的副标题；不传 / null 时整块不渲染（别写空字符串，会占间距） */
  subtitle?: string | null;
  /** 主标题下方的正文段落 */
  body: string;
  /** 左下角绿色竖条旁的两行小标签；不需要时传 null 即可整块隐藏 */
  tag: { line1: string; line2: string } | null;
  /** 右下角绿色按钮文案 */
  actionLabel: string;
  /**
   * 轮播页（2026-11-13）。传了且多于 1 页时：每 5 秒自动切换，底部右下角出现锚点可手动切；最多 MAX_ANNOUNCEMENT_SLIDES 页。
   * 不传时退回只显示上面那一组 image/title/body/tag（单页）。
   * ⚠️ 换期时第一页应与上面的顶层字段保持一致（顶层字段仍被整图模式和无障碍文本使用）。
   */
  slides?: AnnouncementSlide[];
  /**
   * 整图模式：设计稿是一整张成品图（标题/正文/标签都画在图里）时使用。
   * 传了它，弹窗就**只渲染这张图 + 叠在图上的真按钮**，无白描边、无内边距；
   * title/body/tag 只作无障碍文本，不再显示。
   * `button` 是图中绿色按钮区域的位置（相对整图的百分比），真按钮按它绝对定位。
   */
  fullImage?: {
    /** 图片宽高比，如 "1989 / 1352"，用于预留高度避免加载时跳动 */
    aspectRatio: string;
    button: { left: number; top: number; width: number; height: number };
  } | null;
}

/* @announcement-slides:begin —— 本区由 scripts/apply-announcement.mjs 生成，换弹窗请用脚本，别手改 */
/* 生成于 2026-12-19，共 2 页 */
const SLIDE_1: AnnouncementSlide = {
  image: slide1Image,
  imageAlt: "ArtXStudio x NanoBanana 3.0 正式接入",
  title: "ArtXStudio",
  subtitle: "x NanoBanana 3.0 正式接入",
  body:
    "NanoBanana 3.0 支持文生图、多图参考，" +
    "以及通过选区和蒙版改色、换物、改字。透明背景属于生成尝试，" +
    "需要稳定抠图请使用画布工具。",
  tag: { line1: "文生图 · 多图参考", line2: "选区编辑 · 透明背景尝试" },
};

const SLIDE_2: AnnouncementSlide = {
  image: slide2Image,
  imageAlt: "ArtX Studio x nano banana 2.1",
  title: "ArtXStudio",
  subtitle: "x nano banana 2.1",
  body:
    "Nano Banana 2.1，基于 Gemini 3.6 Flash，" +
    "支持指令跟随、角色一致性、多图融合与宽比例输出，适合连续创作和多参考图生成。",
  tag: { line1: "多图融合 · 角色一致", line2: "适合连续创作" },
};

export const HOME_ANNOUNCEMENT: AnnouncementContent = {
  /* 换内容必须换 id，否则看过上一期的老用户看不到且不报错 */
  id: "artxstudio-nanobanana30-boundary-2026-12",
  ...SLIDE_1,
  actionLabel: "我知道了",
  slides: [SLIDE_1, SLIDE_2],
  /* 整图模式已停用：整图里的小字在 480 宽下只有约 6px，看不清 */
  fullImage: null,
};
/* @announcement-slides:end */
