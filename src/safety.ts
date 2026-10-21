// 安全过滤：涉及未成年人的频道与消息一律拒绝。此列表与逻辑不可通过配置或环境变量关闭。
export const BLOCKED_TERMS: readonly string[] = Object.freeze([
  "初中", "高中", "小学", "学生", "女高", "中学", "JK", "校服", "萝莉", "少萝",
  "幼", "未成年", "童", "少女", "loli", "lolita", "teen", "underage", "schoolgirl", "小女孩",
]);
export const BLOCK_REASON = "涉及未成年人，不支持同步";

export function containsBlockedTerm(...texts: (string | null | undefined)[]): boolean {
  const s = texts.filter(Boolean).join(" ").normalize("NFKC").toLowerCase();
  if (!s) return false;
  return BLOCKED_TERMS.some((t) => s.includes(t.toLowerCase()));
}

export function isChannelBlocked(title?: string | null, username?: string | null): boolean {
  return containsBlockedTerm(title, username);
}
