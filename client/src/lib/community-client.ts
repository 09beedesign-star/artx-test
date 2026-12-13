/** 社区所有出口共用真实会话，禁止另建 authToken 登录态。 */
export function readCommunityToken(): string {
  try {
    const raw = localStorage.getItem("artx-auth-session");
    const session = raw ? JSON.parse(raw) : null;
    return typeof session?.token === "string" ? session.token : "";
  } catch {
    return "";
  }
}

export function communityAuthHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const token = readCommunityToken();
  return { ...extra, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
}

/** 仅用于社区作品；调用方负责防重入和会话过期后的状态隔离。 */
export async function toggleCommunityReaction(
  postId: string,
  kind: "like" | "favorite",
  token: string,
): Promise<{ likes: number; hasLiked: boolean } | { favoritesCount: number; hasFavorited: boolean }> {
  if (!token) throw new Error("请先登录");
  const label = kind === "like" ? "点赞" : "收藏";
  const response = await fetch(`/api/community/posts/${encodeURIComponent(postId)}/${kind}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    throw new Error(response.status === 401 ? "请先登录" : `${label}失败，请重试`);
  }
  const data = await response.json();
  const active = kind === "like" ? data.liked : data.favorited;
  if (typeof active !== "boolean" || !Number.isFinite(data.count) || data.count < 0) {
    throw new Error(`${label}失败，请重试`);
  }
  return kind === "like"
    ? { likes: data.count as number, hasLiked: active }
    : { favoritesCount: data.count as number, hasFavorited: active };
}
