export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 清理用作文件/目录名的字符串 */
export function sanitize(s: string, max = 120): string {
  return (s || "").replace(/[\/\\:*?"<>|\x00-\x1f]/g, "_").replace(/\s+/g, " ").trim().slice(0, max).trim() || "untitled";
}

function tzOffsetMs(tz: string, utcMs: number): number {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const p: Record<string, number> = {};
  for (const x of f.formatToParts(new Date(utcMs))) if (x.type !== "literal") p[x.type] = +x.value;
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(utcMs / 1000) * 1000;
}
/** "YYYY-MM-DDTHH:mm" in tz -> unix seconds */
export function localToUnix(local: string, tz: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(local);
  if (!m) throw new Error("日期格式错误");
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0));
  let ts = guess - tzOffsetMs(tz, guess);
  ts = guess - tzOffsetMs(tz, ts);
  return Math.floor(ts / 1000);
}
export function unixToLocal(sec: number, tz: string): string {
  const f = new Intl.DateTimeFormat("sv-SE", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return f.format(new Date(sec * 1000)).replace(" ", "T");
}
export function todayMidnight(tz: string): number {
  const d = unixToLocal(Math.floor(Date.now() / 1000), tz).slice(0, 10);
  return localToUnix(d + "T00:00", tz);
}
export function isValidTz(tz: string): boolean {
  try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; }
}
