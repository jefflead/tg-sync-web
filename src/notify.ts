import { getSettings } from "./db";
import { warn } from "./log";

export async function notify(kind: "upload" | "failure", text: string) {
  const s = getSettings();
  if (kind === "upload" && !s.notifyOnUpload) return;
  if (kind === "failure" && !s.notifyOnFailure) return;
  const jobs: Promise<unknown>[] = [];
  if (s.webhookUrl) jobs.push(fetch(s.webhookUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind, text, at: new Date().toISOString() }), signal: AbortSignal.timeout(15000) }));
  if (s.tgBotToken && s.tgBotChatId) jobs.push(fetch(`https://api.telegram.org/bot${s.tgBotToken}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: s.tgBotChatId, text: `[TG同步] ${text}` }), signal: AbortSignal.timeout(15000) }));
  for (const r of await Promise.allSettled(jobs)) if (r.status === "rejected") warn("通知发送失败:", String(r.reason?.message || r.reason));
}
