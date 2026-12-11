import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { getUploadsRoot } from "./local-image-storage";
import type { TextMessage } from "./text-generation";

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 40_000_000;
const MAX_IMAGE_FRAMES = 12;
const MAX_IMAGE_REFERENCES = 12;
const MAX_EXPANDED_IMAGE_BYTES = 32 * 1024 * 1024;
const TRUSTED_HOSTS = new Set(["www.artxsd.com", "artxsd.com", "backstage.artxsd.com"]);

type VisualInput = {
  images?: Array<{ src: string; title?: string }>;
  messages?: TextMessage[];
};

function localImagePath(src: string): string | null {
  // 保留原始 pathname，不能让 URL 构造器先消掉 .. 或把反斜杠当成斜杠。
  const absolute = /^(https:)?\/\/([^/?#]*)([^?#]*)/i.exec(src);
  let pathname = src.split(/[?#]/, 1)[0];
  if (absolute) {
    if (!absolute[1]) return null;
    let url: URL;
    try { url = new URL(src); } catch { return null; }
    if (!TRUSTED_HOSTS.has(url.hostname.toLowerCase())) return null;
    pathname = absolute[3];
    if (!/^\/(?:api\/)?uploads\/images\//.test(pathname)) return null;
    if (url.username || url.password || url.port || absolute[2].includes("\\")) {
      throw new Error("本地视觉图片地址不合法");
    }
  }
  const prefix = /^\/(?:api\/)?uploads\/images\//.exec(pathname);
  if (!prefix) return null;
  const raw = pathname.slice(prefix[0].length);
  if (/%(?:2f|5c)/i.test(raw)) throw new Error("本地视觉图片路径不合法");
  let relative: string;
  try { relative = decodeURIComponent(raw); } catch { throw new Error("本地视觉图片路径不合法"); }
  const segments = relative.split("/");
  if (/[\\%\u0000-\u001f\u007f]/.test(relative) || segments.some(segment => !segment || segment === "." || segment === "..")) {
    throw new Error("本地视觉图片路径不合法");
  }
  return relative;
}

function isInside(root: string, file: string): boolean {
  return file.startsWith(`${root}${path.sep}`);
}

function imageMime(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (/^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (bytes.toString("ascii", 4, 8) === "ftyp" && /^(avif|avis)$/.test(bytes.toString("ascii", 8, 12))) return "image/avif";
  return null;
}

async function readLocalImage(root: string, relative: string): Promise<string> {
  try {
    const imagesRoot = await fs.realpath(path.join(root, "images"));
    if (!isInside(root, imagesRoot)) throw new Error();
    const file = await fs.realpath(path.join(imagesRoot, relative));
    if (!isInside(imagesRoot, file)) throw new Error();
    const before = await fs.stat(file);
    if (!before.isFile() || before.size <= 0 || before.size > MAX_IMAGE_BYTES) throw new Error();
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes: Buffer;
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || await fs.realpath(file) !== file) throw new Error();
      // 最多多读一个字节，拒绝 stat 后增长的文件，不做无界 readFile。
      const buffer = Buffer.alloc(opened.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const after = await handle.stat();
      if (length !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) throw new Error();
      bytes = buffer.subarray(0, length);
    } finally {
      await handle.close();
    }
    const mime = imageMime(bytes);
    if (!mime) throw new Error();
    if (mime === "image/png") {
      // sharp 对 APNG 只解码首帧，无法验证后续帧或帧数，按 chunk 边界拒绝动画。
      for (let offset = 8; offset + 12 <= bytes.length;) {
        const length = bytes.readUInt32BE(offset);
        if (length > bytes.length - offset - 12) throw new Error();
        const type = bytes.toString("ascii", offset + 4, offset + 8);
        if (type === "acTL") throw new Error();
        if (type === "IEND") break;
        offset += length + 12;
      }
    }
    const sharp = (await import("sharp")).default;
    const decodeOptions = { failOn: "warning" as const, limitInputPixels: MAX_IMAGE_PIXELS };
    const metadata = await sharp(bytes, decodeOptions).metadata();
    const format = metadata.format === "heif" ? "avif" : metadata.format;
    const frames = metadata.pages ?? 1;
    const frameHeight = metadata.pageHeight ?? metadata.height;
    if (!metadata.width || !frameHeight || mime !== `image/${format}` || frames > MAX_IMAGE_FRAMES
      || metadata.width * frameHeight * frames > MAX_IMAGE_PIXELS) throw new Error();
    // stats 完整解码所有帧但不导出巨大 raw buffer；发送的仍是原始文件字节。
    await sharp(bytes, { ...decodeOptions, animated: true }).stats();
    return `data:${mime};base64,${bytes.toString("base64")}`;
  } catch {
    // 不把图片地址、磁盘路径或底层解码信息写进错误/日志。
    throw new Error("本地视觉图片准备失败：图片不可读取、超出20MB/40M总像素/12帧上限或不是支持的有效图片，请重新上传。");
  }
}

/** 在所有候选之前仅准备一次；只读取可信自有上传图，不下载外站，不做转码。 */
export async function prepareTextVisualInput<T extends VisualInput>(input: T): Promise<T> {
  let references = input.images?.length ?? 0;
  if (references > MAX_IMAGE_REFERENCES) throw new Error("视觉附件引用总数超出12次上限。");
  for (const message of input.messages || []) {
    references += message.images?.length ?? 0;
    if (references > MAX_IMAGE_REFERENCES) throw new Error("视觉附件引用总数超出12次上限。");
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type === "image_url" && ++references > MAX_IMAGE_REFERENCES) {
          throw new Error("视觉附件引用总数超出12次上限。");
        }
      }
    }
  }
  let root: Promise<string> | undefined;
  let expandedBytes = 0;
  const prepared = new Map<string, string>();
  const prepareSrc = async (src: string) => {
    const relative = localImagePath(src);
    let result = src;
    if (relative !== null) {
      if (!prepared.has(relative)) {
        root ??= fs.realpath(getUploadsRoot()).catch(() => { throw new Error("本地视觉图片准备失败：上传目录不可读取。"); });
        prepared.set(relative, await readLocalImage(await root, relative));
      }
      result = prepared.get(relative)!;
    }
    // 缓存仅复用磁盘读取，重复引用仍逐次消耗实际发送字符串的体积预算。
    expandedBytes += Buffer.byteLength(result, "utf8");
    if (expandedBytes > MAX_EXPANDED_IMAGE_BYTES) throw new Error("视觉附件展开总体积超出32MiB上限。");
    return result;
  };
  const prepareImages = async (images: NonNullable<VisualInput["images"]>) => {
    const result = [];
    for (const image of images) result.push({ ...image, src: await prepareSrc(image.src) });
    return result;
  };
  const images = input.images ? await prepareImages(input.images) : undefined;
  const messages: TextMessage[] | undefined = input.messages ? [] : undefined;
  for (const message of input.messages || []) {
    const content: TextMessage["content"] = typeof message.content === "string" ? message.content : [];
    if (Array.isArray(content) && Array.isArray(message.content)) {
      for (const part of message.content) {
        content.push(part.type === "image_url"
          ? { ...part, image_url: { ...part.image_url, url: await prepareSrc(part.image_url.url) } }
          : part);
      }
    }
    messages!.push({ ...message, content, ...(message.images ? { images: await prepareImages(message.images) } : {}) });
  }
  return { ...input, ...(images ? { images } : {}), ...(messages ? { messages } : {}) };
}
