import { isIP } from "node:net";
import { prepareTextVisualInput } from "./text-visual-input";
import type { TextMessage } from "./text-generation";

async function validatePreparedReference(src: string): Promise<void> {
  if (typeof src !== "string" || !src.trim()) {
    throw new Error("引用图片不完整，请重新上传，不能忽略引用继续生成。");
  }
  if (src.startsWith("data:")) {
    const match = /^data:image\/(?:png|jpeg|webp|gif|avif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(src);
    if (!match || match[1].length % 4 !== 0) throw new Error("引用图片数据不完整，请重新上传。");
    const bytes = Buffer.from(match[1], "base64");
    if (!bytes.length || bytes.length > 20 * 1024 * 1024 || bytes.toString("base64") !== match[1]) {
      throw new Error("引用图片数据无效或超过20MB，请重新上传。");
    }
    try {
      const sharp = (await import("sharp")).default;
      const options = { failOn: "warning" as const, limitInputPixels: 40_000_000, animated: true };
      const metadata = await sharp(bytes, options).metadata();
      const format = metadata.format === "heif" ? "avif" : metadata.format;
      const mime = /^data:([^;]+)/.exec(src)?.[1];
      const frames = metadata.pages ?? 1;
      if (!metadata.width || !metadata.height || frames > 12 || mime !== `image/${format}`
        || metadata.width * metadata.height > 40_000_000) throw new Error();
      if (format === "png") {
        // sharp 不能完整验证 APNG 的后续帧，与可信本地读取采用相同的拒绝策略。
        for (let offset = 8; offset + 12 <= bytes.length;) {
          const length = bytes.readUInt32BE(offset);
          if (length > bytes.length - offset - 12) throw new Error();
          const type = bytes.toString("ascii", offset + 4, offset + 8);
          if (type === "acTL") throw new Error();
          if (type === "IEND") break;
          offset += length + 12;
        }
      }
      await sharp(bytes, options).stats();
    } catch {
      throw new Error("引用图片无法完整解码或超出图片上限，请重新上传。");
    }
  } else {
    let url: URL;
    try { url = new URL(src); } catch { throw new Error("引用图片不是可传输的图片地址，请重新上传。"); }
    const host = url.hostname.toLowerCase();
    const octets = host.split(".").map(Number);
    const privateIpv4 = isIP(host) === 4 && (octets[0] === 0 || octets[0] === 10 || octets[0] === 127
      || (octets[0] === 169 && octets[1] === 254) || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
      || (octets[0] === 192 && octets[1] === 168) || (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127)
      || octets[0] >= 224);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password
      || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")
      || !host.includes(".") || host.includes(":") || privateIpv4) {
      throw new Error("引用图片地址无法交给图片服务读取，请重新上传，不能无参考生成。");
    }
  }
}

/** 只读取可信上传文件；外站图片保持 URL，绝不在这里联网下载。 */
export async function prepareImageReferences<T extends { src: string }>(images: T[]): Promise<T[]> {
  if (images.some(image => !image || typeof image.src !== "string" || !image.src.trim())) {
    throw new Error("引用图片不完整，请重新上传，不能忽略引用继续生成。");
  }
  const result: T[] = [];
  let totalBytes = 0;
  for (const image of images) {
    const prepared = await prepareTextVisualInput({ images: [image] });
    const src = prepared.images[0].src;
    await validatePreparedReference(src);
    totalBytes += Buffer.byteLength(src, "utf8");
    if (totalBytes > 32 * 1024 * 1024) throw new Error("图片附件总体积超出32MiB上限。");
    result.push({ ...image, src });
  }
  return result;
}

/** 严格视觉规划与图片生成共用验证；先检查全部引用，再允许进入文本供应商。 */
export async function prepareVisualPlanningInput<T extends {
  images?: Array<{ src: string; title?: string }>;
  messages?: TextMessage[];
}>(input: T): Promise<T> {
  const prepared = await prepareTextVisualInput(input);
  const sources = (prepared.images || []).map(image => image.src);
  for (const message of prepared.messages || []) {
    sources.push(...(message.images || []).map(image => image.src));
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type === "image_url") sources.push(part.image_url.url);
      }
    }
  }
  for (const src of sources) await validatePreparedReference(src);
  return prepared;
}
