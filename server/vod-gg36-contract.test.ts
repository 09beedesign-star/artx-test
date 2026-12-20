import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import axios from "axios";
import { createVodImageTask, pollVodTask } from "./tencent-vod-aigc";

vi.mock("axios", () => ({ default: { post: vi.fn() } }));

const post = vi.mocked(axios.post);

beforeEach(() => {
  vi.stubEnv("TENCENT_VOD_SID", "test-id");
  vi.stubEnv("TENCENT_VOD_SKEY", "test-key");
  vi.stubEnv("TENCENT_VOD_SUB_APP_ID", "123");
  post.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("VOD GG36 契约", () => {
  it("创建参考图任务不发送已废弃的 Usage 字段", async () => {
    post.mockResolvedValue({
      data: { Response: { TaskId: "gg36-task", RequestId: "gg36-request" } },
      headers: {},
    });

    await createVodImageTask({
      prompt: "a test image",
      model: "vod-gg36",
      imageUrl: "https://example.com/reference.png",
    });

    const payload = JSON.parse(post.mock.calls[0][1] as string) as {
      FileInfos?: Array<Record<string, unknown>>;
    };
    expect(payload.FileInfos).toHaveLength(1);
    expect(payload.FileInfos?.[0]).not.toHaveProperty("Usage");
  });

  it("Temporary 结果缺少 FileId 但有有效 FileUrl 时仍可交付，不伪造 FileId", async () => {
    post.mockResolvedValue({
      data: {
        Response: {
          TaskId: "temporary-url-task",
          Status: "FINISH",
          AigcImageTask: {
            Status: "FINISH",
            ErrCode: 0,
            Message: "",
            Progress: 100,
            Input: {},
            Output: {
              FileInfos: [{
                FileUrl: "https://vod.example/temporary-result.png",
                FileType: "Image",
                StorageMode: "Temporary",
                ExpireTime: "2099-01-01T00:00:00Z",
                MetaData: { Width: 768, Height: 512, Size: 2048, Container: "png" },
              }],
            },
          },
          RequestId: "temporary-url-request",
        },
      },
      headers: {},
    });

    await expect(pollVodTask("temporary-url-task", 1, 0)).resolves.toEqual({
      status: "success",
      progress: 100,
      images: [{ src: "https://vod.example/temporary-result.png", width: 768, height: 512 }],
      files: [{
        fileType: "Image",
        storageMode: "Temporary",
        expireTime: "2099-01-01T00:00:00Z",
        width: 768,
        height: 512,
        size: 2048,
        container: "png",
      }],
    });
  });

  it("完成结果缺少 FileUrl 时明确失败，不构造未经验证的地址", async () => {
    post.mockResolvedValue({
      data: {
        Response: {
          TaskId: "gg36-task",
          Status: "FINISH",
          AigcImageTask: {
            Status: "FINISH",
            ErrCode: 0,
            Message: "",
            Progress: 100,
            Input: {},
            Output: {
              FileInfos: [{
                FileId: "file-without-url",
                FileType: "Image",
                StorageMode: "Temporary",
                ExpireTime: "2099-01-01T00:00:00Z",
                MetaData: { Width: 1024, Height: 1024, Size: 10, Container: "png" },
              }],
            },
          },
          RequestId: "gg36-request",
        },
      },
      headers: {},
    });

    await expect(pollVodTask("gg36-task", 1, 0)).resolves.toEqual({
      status: "failed",
      error: "VOD 返回结果缺少有效 FileUrl，未使用未经验证的 fallback 地址",
    });
  });

  it("拒绝非 HTTPS 的 FileUrl，避免把未经验证的地址交给前端", async () => {
    post.mockResolvedValue({
      data: {
        Response: {
          TaskId: "bad-url-task",
          Status: "FINISH",
          AigcImageTask: {
            Status: "FINISH",
            ErrCode: 0,
            Message: "",
            Progress: 100,
            Input: {},
            Output: { FileInfos: [{ FileUrl: "javascript:alert(1)", FileType: "Image", StorageMode: "Temporary", ExpireTime: "2099-01-01T00:00:00Z" }] },
          },
          RequestId: "bad-url-request",
        },
      },
      headers: {},
    });

    await expect(pollVodTask("bad-url-task", 1, 0)).resolves.toEqual({
      status: "failed",
      error: "VOD 返回结果缺少有效 FileUrl，未使用未经验证的 fallback 地址",
    });
  });

  it("完成结果返回 files 元数据并与 images 对齐", async () => {
    post.mockResolvedValue({
      data: {
        Response: {
          TaskId: "gg36-task",
          Status: "FINISH",
          AigcImageTask: {
            Status: "FINISH",
            ErrCode: 0,
            Message: "",
            Progress: 100,
            Input: {},
            Output: {
              FileInfos: [{
                FileId: "file-1",
                FileUrl: "https://vod.example/result.png",
                FileType: "Image",
                StorageMode: "Temporary",
                ExpireTime: "2099-01-01T00:00:00Z",
                MetaData: { Width: 768, Height: 512, Size: 2048, Container: "png" },
              }],
            },
          },
          RequestId: "gg36-request",
        },
      },
      headers: {},
    });

    await expect(pollVodTask("gg36-task", 1, 0)).resolves.toEqual({
      status: "success",
      progress: 100,
      images: [{ src: "https://vod.example/result.png", width: 768, height: 512 }],
      files: [{
        fileId: "file-1",
        fileType: "Image",
        storageMode: "Temporary",
        expireTime: "2099-01-01T00:00:00Z",
        width: 768,
        height: 512,
        size: 2048,
        container: "png",
      }],
    });
  });
});
