// 广告识别：仅用于「查看消息」时给视频打标记，自动勾除可疑广告项，不影响自动同步。
// 规则命中其一即视为广告；返回可读原因，便于界面提示。

const AD_KEYWORDS = [
  // 引流/加群
  "加群", "进群", "入群", "拉群", "群聊", "福利群", "资源群", "粉丝群", "交流群", "电报群", "tg群", "telegram群",
  "关注", "订阅", "转发", "分享", "点赞", "评论",
  // 联系方式
  "加微信", "加v", "微信", "vx", "薇信", "扣扣", "qq群", "私聊", "私信", "联系", "客服", "联系方式", "飞机号", "纸飞机",
  // 推广话术
  "广告", "推广", "代发", "合作", "商务", "接单", "出售", "全网最低", "限时", "特价", "优惠", "折扣", "免费领取",
  "vip", "会员", "付费", "充值", "赞助", "打赏", "福利", "资源", "全套", "完整版", "无码", "国产",
  // 网址/平台
  "http", "www.", ".com", ".net", ".cn", "t.me", "telegram.me", "link", "短链",
];
// 链接、@用户名、以及形如 t.me/... 的裸域名
const URL_RE = /https?:\/\/|t\.me\/|telegram\.me\/|www\.[a-z0-9-]+\.|\.(com|net|cn|org|xyz|top|vip|cc|me)\b/i;
const MENTION_RE = /@[A-Za-z][A-Za-z0-9_]{3,}/;

export interface AdVerdict { ad: boolean; reason: string }

/** 判断一条消息的文字/文件名是否像广告 */
export function detectAd(...texts: (string | null | undefined)[]): AdVerdict {
  const raw = texts.filter(Boolean).join("\n");
  const s = raw.normalize("NFKC").toLowerCase();
  if (!s.trim()) return { ad: false, reason: "" };
  if (URL_RE.test(s)) return { ad: true, reason: "含链接" };
  if (MENTION_RE.test(raw)) return { ad: true, reason: "含 @用户名" };
  const kw = AD_KEYWORDS.find((k) => s.includes(k.toLowerCase()));
  if (kw) return { ad: true, reason: `含关键词「${kw}」` };
  return { ad: false, reason: "" };
}
