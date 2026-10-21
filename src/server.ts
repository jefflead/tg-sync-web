import express, { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import path from "path";
import fs from "fs";
import { openDb, getDb, kvGet, kvSet, getSettings, saveSettings, listChannels, getChannel, Settings } from "./db";
import { DATA_DIR, MOCK, apiCreds, newTg, getTg, resetTg, saveSession, getSession, getCloud, resetCloud, ensureDirs } from "./ctx";
import { TgClientApi } from "./tg/types";
import { isChannelBlocked, containsBlockedTerm, BLOCK_REASON } from "./safety";
import { detectAd } from "./ads";
import { runSync, status, requestStop, retryFailure, startScheduler, queueSave } from "./engine";
import { info, warn, error, bus, recentLogs, initLogFile } from "./log";
import { sanitize, todayMidnight, localToUnix, unixToLocal, isValidTz } from "./util";
import { thumbCache } from "./thumbcache";

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const PORT = +(process.env.PORT || 8080);
if (!ADMIN_PASSWORD) { console.error("必须设置环境变量 ADMIN_PASSWORD"); process.exit(1); }

ensureDirs();
initLogFile(path.join(DATA_DIR, "logs"));
openDb(path.join(DATA_DIR, "app.db"));
// 清理上次遗留的临时文件
fs.rmSync(path.join(DATA_DIR, "tmp"), { recursive: true, force: true }); ensureDirs();

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false }));

// ---- 认证：随机会话令牌，HttpOnly Cookie ----
const sessions = new Map<string, number>();
const SESSION_TTL = 30 * 24 * 3600e3;
const fails = new Map<string, { n: number; until: number }>();
function cookie(req: Request, name: string) {
  const m = (req.headers.cookie || "").split(/;\s*/).find((c) => c.startsWith(name + "="));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : "";
}
function authed(req: Request) { const t = cookie(req, "tgsw"); const e = t && sessions.get(t); return !!e && e > Date.now(); }
const eq = (a: string, b: string) => { const x = crypto.createHash("sha256").update(a).digest(), y = crypto.createHash("sha256").update(b).digest(); return crypto.timingSafeEqual(x, y); };

app.get("/healthz", (_req, res) => res.json({ ok: true }));
app.get("/login", (_req, res) => res.sendFile(path.join(__dirname, "..", "public", "login.html")));
app.post("/login", (req, res) => {
  const ip = req.ip || "";
  const f = fails.get(ip);
  if (f && f.until > Date.now()) return res.redirect("/login?e=locked");
  if (!eq(String(req.body.password || ""), ADMIN_PASSWORD)) {
    const n = (f?.n || 0) + 1; fails.set(ip, { n, until: n >= 5 ? Date.now() + 5 * 60e3 : 0 });
    warn("后台登录失败", ip); return res.redirect("/login?e=1");
  }
  fails.delete(ip);
  const t = crypto.randomBytes(32).toString("hex");
  sessions.set(t, Date.now() + SESSION_TTL);
  const secure = req.secure || req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  res.setHeader("Set-Cookie", `tgsw=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL / 1000}${secure}`);
  res.redirect("/");
});
app.post("/logout", (req, res) => { sessions.delete(cookie(req, "tgsw")); res.setHeader("Set-Cookie", "tgsw=; Path=/; Max-Age=0"); res.redirect("/login"); });
app.use((req, res, next) => {
  if (authed(req)) return next();
  if (req.path.startsWith("/api/")) return res.status(401).json({ error: "未登录" });
  res.redirect("/login");
});
// 简单 CSRF 防护：修改类请求必须带自定义头（跨站表单无法设置）
app.use("/api", (req, res, next) => {
  if (req.method !== "GET" && req.get("x-requested-with") !== "tgsw") return res.status(403).json({ error: "CSRF 校验失败" });
  next();
});
app.use(express.static(path.join(__dirname, "..", "public"), { index: "index.html" }));

const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).catch((e) => { error(req.method, req.path, e.message || String(e)); res.status(400).json({ error: e.errorMessage || e.message || String(e) }); });

// ---- Telegram ----
let login: { c: TgClientApi; phone: string; hash: string; needPw?: boolean; hint?: string } | null = null;
app.get("/api/tg", wrap(async (_req, res) => {
  const c = apiCreds();
  res.json({ mock: MOCK, credsSource: c.source, apiId: c.apiId || null, hasHash: !!c.apiHash, loggedIn: !!getSession(),
    user: JSON.parse(kvGet("tg_user") || "null"), loginStep: login ? (login.needPw ? "password" : "code") : null, phone: login?.phone, hint: login?.hint });
}));
app.post("/api/tg/creds", wrap(async (req, res) => {
  if (apiCreds().source === "env") throw new Error("api_id/api_hash 已由环境变量提供");
  const id = String(req.body.apiId || "").trim(), h = String(req.body.apiHash || "").trim();
  if (!/^\d+$/.test(id) || !/^[0-9a-f]{32}$/i.test(h)) throw new Error("api_id 应为数字，api_hash 应为 32 位十六进制");
  kvSet("tg_api_id", id); kvSet("tg_api_hash", h); res.json({ ok: true });
}));
app.post("/api/tg/send-code", wrap(async (req, res) => {
  const phone = String(req.body.phone || "").replace(/[\s-]/g, "");
  if (login) await login.c.disconnect().catch(() => {});
  login = null;
  const c = newTg("");
  await c.connect();
  try { const r = await c.sendCode(phone); login = { c, phone, hash: r.phoneCodeHash }; }
  catch (e) { await c.disconnect(); throw e; }
  info("已发送 Telegram 登录码");
  res.json({ ok: true });
}));
async function finishLogin(user: any) {
  saveSession(login!.c.sessionString(), user);
  await login!.c.disconnect(); login = null; await resetTg();
  info("Telegram 登录成功：", user.name);
}
app.post("/api/tg/sign-in", wrap(async (req, res) => {
  if (!login) throw new Error("请先发送验证码");
  const r = await login.c.signIn(login.phone, login.hash, String(req.body.code || "").trim());
  if (!r.ok) { login.needPw = true; login.hint = r.hint; return res.json({ ok: false, needPassword: true, hint: r.hint }); }
  await finishLogin(r.user); res.json({ ok: true, user: r.user });
}));
app.post("/api/tg/password", wrap(async (req, res) => {
  if (!login?.needPw) throw new Error("当前不需要二步验证密码");
  const u = await login.c.checkPassword(String(req.body.password || ""));
  await finishLogin(u); res.json({ ok: true, user: u });
}));
app.post("/api/tg/logout", wrap(async (req, res) => {
  if (status.running) throw new Error("同步运行中，请先停止");
  if (login) { await login.c.disconnect(); login = null; }
  await resetTg(); kvSet("tg_session", null); kvSet("tg_user", null);
  if (req.body.resetCreds) { kvSet("tg_api_id", null); kvSet("tg_api_hash", null); }
  info("已退出 Telegram 登录"); res.json({ ok: true });
}));
app.post("/api/tg/test", wrap(async (_req, res) => {
  await resetTg(); const c = await getTg(); const u = await c.me(); res.json({ ok: true, user: u, transport: c.transportUsed() });
}));

// ---- 天翼云盘 ----
app.get("/api/cloud", wrap(async (_req, res) => { const s = await getCloud().isLoggedIn(); res.json({ ...s, qr: getCloud().qrStatus(), mock: MOCK }); }));
app.post("/api/cloud/qr", wrap(async (_req, res) => { getCloud().startQr(); res.json({ ok: true }); }));
app.get("/api/cloud/qr-status", wrap(async (_req, res) => res.json(getCloud().qrStatus())));
app.get("/api/cloud/qr.img", wrap(async (_req, res) => { const r = await getCloud().fetchQrImage(); res.setHeader("Cache-Control", "no-store"); res.type(r.type).send(r.body); }));
app.post("/api/cloud/logout", wrap(async (_req, res) => { await getCloud().logout(); info("已退出天翼云盘"); res.json({ ok: true }); }));

// 云盘目录浏览：路径规范化，禁止越权
function cloudPath(v: unknown) {
  const raw = String(v ?? "/").trim() || "/";
  const parts = raw.split("/").filter((s) => s && s !== ".");
  if (parts.some((s) => s === "..")) throw new Error("非法路径");
  return "/" + parts.join("/");
}
app.get("/api/cloud/list", wrap(async (req, res) => res.json(await getCloud().list(cloudPath(req.query.path)))));
const thumbStore = thumbCache(path.join(DATA_DIR, "thumbs"));
const sendThumb = (req: Request, res: Response, key: string, make: () => Promise<Buffer>) => (async () => {
  const hit = thumbStore.get(key);
  if (hit) { res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": String(hit.length), "Cache-Control": "public, max-age=604800" }); res.end(hit); return; }
  const buf = await make();
  thumbStore.set(key, buf);
  res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": String(buf.length), "Cache-Control": "public, max-age=604800" });
  res.end(buf);
})().catch((e: any) => {
  const msg = e?.errorMessage || e?.message || String(e);
  error("GET", req.path, msg);
  if (!res.headersSent) res.status(400).json({ error: msg }); else res.destroy();
});
// 云盘视频缩略图：浏览器截帧后回传保存，下次直接读取，省去重新抽帧
app.get("/api/cloud/thumb", (req, res) => {
  const p = cloudPath(req.query.path);
  if (!p) return res.status(400).json({ error: "缺少 path 参数" });
  const hit = thumbStore.get("cloud:" + p);
  if (!hit) return res.status(404).json({ error: "暂无缩略图" });
  res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": String(hit.length), "Cache-Control": "public, max-age=604800" });
  res.end(hit);
});
app.post("/api/cloud/thumb", express.raw({ type: "image/jpeg", limit: "1mb" }), (req, res) => {
  const p = cloudPath(req.query.path), body = req.body as Buffer;
  if (!p) return res.status(400).json({ error: "缺少 path 参数" });
  if (!Buffer.isBuffer(body) || !body.length) return res.status(400).json({ error: "缺少图片数据" });
  thumbStore.set("cloud:" + p, body);
  res.json({ ok: true });
});
app.get("/api/cloud/stream", async (req, res) => {
  let out: any = null;
  try {
    out = await getCloud().stream(cloudPath(req.query.path), req.headers.range);
    res.writeHead(out.status, out.headers);
    out.stream.on("error", () => res.destroy());
    req.on("close", () => out.stream.destroy());
    out.stream.pipe(res);
  } catch (e: any) {
    const msg = e.errorMessage || e.message || String(e);
    error("GET", req.path, msg);
    if (out?.stream) out.stream.destroy();
    if (!res.headersSent) res.status(400).json({ error: msg }); else res.destroy();
  }
});

// ---- 频道 ----
function channelView(c: any) {
  const tz = getSettings().timezone;
  const blocked = isChannelBlocked(c.title, c.username);
  return { ...c, enabled: !!c.enabled && !blocked, fav: !!c.fav, noforwards: !!c.noforwards, present: !!c.present, blocked, blockReason: blocked ? BLOCK_REASON : "",
    start: c.start_ts ? unixToLocal(c.start_ts, tz) : unixToLocal(todayMidnight(tz), tz),
    cloud_dir: c.cloud_dir || `${getSettings().cloudRoot}/${sanitize(c.title)}`,
    failures: (getDb().prepare("SELECT COUNT(*) n FROM failures WHERE channel_id=?").get(c.id) as any).n,
    uploaded: (getDb().prepare("SELECT COUNT(*) n FROM docs WHERE channel_id=?").get(c.id) as any).n };
}
app.get("/api/channels", wrap(async (_req, res) => res.json({ channels: listChannels().map(channelView), refreshedAt: kvGet("channels_refreshed") })));
app.post("/api/channels/refresh", wrap(async (_req, res) => {
  const tg = await getTg();
  const list = await tg.listChannels();
  const db = getDb();
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare("UPDATE channels SET present=0").run();
    for (const c of list) {
      db.prepare(`INSERT INTO channels(id,title,username,type,noforwards,present,updated_at) VALUES(?,?,?,?,?,1,?)
        ON CONFLICT(id) DO UPDATE SET title=excluded.title,username=excluded.username,type=excluded.type,noforwards=excluded.noforwards,present=1,updated_at=excluded.updated_at`)
        .run(c.id, c.title, c.username, c.type, c.noforwards ? 1 : 0, now);
      if (isChannelBlocked(c.title, c.username)) db.prepare("UPDATE channels SET enabled=0 WHERE id=?").run(c.id);
    }
  })();
  kvSet("channels_refreshed", now);
  info(`已刷新频道列表：${list.length} 个`);
  res.json({ ok: true, count: list.length });
}));
app.put("/api/channels/:id", wrap(async (req, res) => {
  const c = getChannel(req.params.id);
  if (!c) throw new Error("频道不存在");
  const tz = getSettings().timezone;
  const enabled = !!req.body.enabled;
  if (enabled && isChannelBlocked(c.title, c.username)) return res.status(403).json({ error: BLOCK_REASON });
  let start = c.start_ts;
  if (req.body.start) start = localToUnix(String(req.body.start), tz);
  if (enabled && !start) start = todayMidnight(tz);
  let dir = req.body.cloud_dir !== undefined ? String(req.body.cloud_dir).trim() : c.cloud_dir;
  if (dir) { dir = "/" + dir.split("/").filter(Boolean).map((p) => sanitize(p)).join("/"); if (dir === "/") dir = null; }
  // 修改开始时间且尚未处理过消息时生效；如需从新时间重新开始可勾选 resetProgress
  const reset = !!req.body.resetProgress;
  const fav = req.body.fav !== undefined ? (req.body.fav ? 1 : 0) : c.fav;
  getDb().prepare("UPDATE channels SET enabled=?, start_ts=?, cloud_dir=?, fav=?, last_id=CASE WHEN ? THEN 0 ELSE last_id END WHERE id=?").run(enabled ? 1 : 0, start, dir || null, fav, reset ? 1 : 0, c.id);
  if (enabled !== !!c.enabled) info(`频道「${c.title}」${enabled ? "已启用" : "已停用"}同步`);
  res.json({ ok: true, channel: channelView(getChannel(c.id)) });
}));
app.post("/api/channels/:id/sync", wrap(async (req, res) => {
  const c = getChannel(req.params.id);
  if (!c) throw new Error("频道不存在");
  if (isChannelBlocked(c.title, c.username)) return res.status(403).json({ error: BLOCK_REASON });
  if (!c.enabled) throw new Error("请先启用该频道");
  if (status.running) throw new Error("已有同步在运行");
  runSync("手动：" + c.title, c.id); res.json({ ok: true });
}));
// 列出该频道最近的视频消息，供人工挑选保存
app.get("/api/channels/:id/messages", wrap(async (req, res) => {
  const c = getChannel(req.params.id);
  if (!c) throw new Error("频道不存在");
  if (isChannelBlocked(c.title, c.username)) return res.status(403).json({ error: BLOCK_REASON });
  // 分页：beforeId 为已加载的最小消息 id，只取比它更早的消息
  const limit = Math.min(Math.max(+(req.query.limit || 50), 1), 100);
  const beforeId = Math.floor(+String(req.query.beforeId ?? "")) || undefined;
  const tg = await getTg();
  // 多取一条用于判断是否还有下一页
  const got = await tg.listVideos(c.id, limit + 1, beforeId);
  const hasMore = got.length > limit;
  const msgs = hasMore ? got.slice(got.length - limit) : got;
  const uploaded = new Set((getDb().prepare("SELECT doc_id FROM docs WHERE channel_id=?").all(c.id) as { doc_id: string }[]).map((r) => r.doc_id));
  const items = msgs.map((m) => {
    const v = m.video!;
    const ad = detectAd(m.text, v.fileName);
    return {
      id: m.id, date: m.date, text: m.text.slice(0, 500), fileName: v.fileName, size: v.size,
      docId: v.docId, uploaded: uploaded.has(v.docId), ad: ad.ad, adReason: ad.reason,
      safety: containsBlockedTerm(m.text, v.fileName), thumb: v.thumb ? v.thumb.type : null,
    };
  }).sort((a, b) => b.date - a.date || b.id - a.id);
  res.json({ channel: { id: c.id, title: c.title }, count: items.length, hasMore, items });
}));
// 在线播放该频道某条消息中的视频（支持 Range 分片）
app.get("/api/channels/:id/video", async (req, res) => {
  let out: any = null;
  try {
    const c = getChannel(req.params.id);
    if (!c) throw new Error("频道不存在");
    if (isChannelBlocked(c.title, c.username)) throw new Error(BLOCK_REASON);
    const msgId = +String(req.query.msg ?? "");
    if (!Number.isFinite(msgId) || msgId <= 0) throw new Error("缺少 msg 参数");
    const tg = await getTg();
    out = await tg.streamVideo(c.id, msgId, req.headers.range);
    res.status(out.status);
    for (const [k, v] of Object.entries(out.headers as Record<string, string>)) res.setHeader(k, v);
    out.stream.on("error", (e: any) => {
      const em = e?.errorMessage || e?.message || String(e);
      error("GET", req.path, em);
      // 首个分片就失败（尚未发出任何数据）时，把真实原因以 JSON 返回给前端
      if (res.headersSent) return res.destroy();
      for (const k of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Cache-Control"]) res.removeHeader(k);
      res.status(400).json({ error: em });
    });
    req.on("close", () => out.stream.destroy());
    out.stream.pipe(res);
  } catch (e: any) {
    const msg = e.errorMessage || e.message || String(e);
    error("GET", req.path, msg);
    if (out?.stream) out.stream.destroy();
    if (!res.headersSent) res.status(400).json({ error: msg }); else res.destroy();
  }
});
// 视频缩略图预览
app.get("/api/channels/:id/thumb", async (req, res) => {
  const c = getChannel(req.params.id);
  if (!c) return res.status(404).json({ error: "频道不存在" });
  if (isChannelBlocked(c.title, c.username)) return res.status(404).json({ error: BLOCK_REASON });
  const msgId = +String(req.query.msg ?? "");
  if (!Number.isFinite(msgId) || msgId <= 0) return res.status(404).json({ error: "缺少 msg 参数" });
  sendThumb(req, res, `ch:${c.id}:${msgId}`, async () => (await getTg()).thumbnail(c.id, msgId));
});
// 手动保存选中文件：立即下载并上传到该频道云盘目录；有任务在跑则排队等待
app.post("/api/channels/:id/save", wrap(async (req, res) => {
  const c = getChannel(req.params.id);
  if (!c) throw new Error("频道不存在");
  const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map((x: any) => +x).filter((n: number) => Number.isFinite(n) && n > 0);
  if (!ids.length) throw new Error("未选择任何文件");
  const r = queueSave(c.id, ids); // 空闲立即执行，否则入队；进度通过 SSE 推送
  res.json({ ok: true, count: r.count, queued: r.queued, position: r.position });
}));

// ---- 同步 / 设置 ----
app.post("/api/sync", wrap(async (_req, res) => { if (status.running) throw new Error("已有同步在运行"); runSync("手动"); res.json({ ok: true }); }));
app.post("/api/stop", wrap(async (_req, res) => { requestStop(); res.json({ ok: true }); }));
app.get("/api/status", wrap(async (_req, res) => res.json({ status, lastRunAt: +(kvGet("last_run_at") || 0), intervalMinutes: getSettings().intervalMinutes })));
app.get("/api/settings", wrap(async (_req, res) => res.json(getSettings())));
app.put("/api/settings", wrap(async (req, res) => {
  const b = req.body || {}; const s: Partial<Settings> = {};
  const num = (k: keyof Settings, min: number, max: number) => { if (b[k] !== undefined) { const v = Number(b[k]); if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${k} 超出范围 ${min}-${max}`); (s as any)[k] = Math.floor(v); } };
  num("intervalMinutes", 0, 10080); num("concurrency", 1, 10); num("maxFileSizeMB", 1, 4 * 1024 * 1024); num("proxyPort", 0, 65535); num("cloudProxyPort", 0, 65535);
  if (b.cloudRoot !== undefined) s.cloudRoot = "/" + String(b.cloudRoot).split("/").filter(Boolean).map((p: string) => sanitize(p)).join("/");
  if (b.timezone !== undefined) { if (!isValidTz(b.timezone)) throw new Error("无效时区"); s.timezone = b.timezone; }
  if (b.transport !== undefined) { if (!["tcp", "wss"].includes(b.transport)) throw new Error("无效传输方式"); s.transport = b.transport; }
  if (b.proxyType !== undefined) { if (!["", "socks5", "mtproxy"].includes(b.proxyType)) throw new Error("无效代理类型"); s.proxyType = b.proxyType; }
  if (b.cloudProxyType !== undefined) { if (!["", "http", "socks5"].includes(b.cloudProxyType)) throw new Error("无效云盘代理类型"); s.cloudProxyType = b.cloudProxyType; }
  for (const k of ["proxyHost", "proxyUser", "proxyPass", "proxySecret", "cloudProxyHost", "cloudProxyUser", "cloudProxyPass", "webhookUrl", "tgBotToken", "tgBotChatId"] as const) if (b[k] !== undefined) (s as any)[k] = String(b[k]).trim();
  for (const k of ["autoFallbackWss", "notifyOnUpload", "notifyOnFailure"] as const) if (b[k] !== undefined) (s as any)[k] = !!b[k];
  if (s.webhookUrl && !/^https?:\/\//.test(s.webhookUrl)) throw new Error("Webhook 地址需以 http(s):// 开头");
  saveSettings(s);
  if (["transport", "proxyType", "proxyHost", "proxyPort", "proxyUser", "proxyPass", "proxySecret", "autoFallbackWss"].some((k) => k in s) && !status.running) await resetTg();
  // 云盘代理变更：重建 RealCloud，让常驻 share 进程与新 env 生效（正在播放的视频会中断，刷新页面即可）
  if (["cloudProxyType", "cloudProxyHost", "cloudProxyPort", "cloudProxyUser", "cloudProxyPass"].some((k) => k in s)) resetCloud();
  info("设置已保存"); res.json(getSettings());
}));
app.post("/api/notify/test", wrap(async (_req, res) => {
  const { notify } = await import("./notify"); const s = getSettings();
  const prev = s.notifyOnUpload; saveSettings({ notifyOnUpload: true }); await notify("upload", "这是一条测试通知"); saveSettings({ notifyOnUpload: prev }); res.json({ ok: true });
}));

// ---- 历史 / 失败 / 日志 ----
app.get("/api/history", wrap(async (req, res) => res.json(getDb().prepare(`SELECT d.*, c.title channel FROM docs d LEFT JOIN channels c ON c.id=d.channel_id ORDER BY d.at DESC LIMIT ?`).all(Math.min(+(req.query.limit || 100), 1000)))));
app.get("/api/failures", wrap(async (_req, res) => res.json(getDb().prepare(`SELECT f.*, c.title channel FROM failures f LEFT JOIN channels c ON c.id=f.channel_id ORDER BY f.at DESC`).all())));
app.post("/api/failures/:id/retry", wrap(async (req, res) => {
  const ch = retryFailure(+req.params.id); if (!ch) throw new Error("记录不存在");
  if (!status.running) runSync("失败重试", ch);
  res.json({ ok: true, queued: status.running ? "当前有同步在运行，将在下次运行时重试" : "已开始重试" });
}));
app.delete("/api/failures/:id", wrap(async (req, res) => { getDb().prepare("DELETE FROM failures WHERE id=?").run(+req.params.id); res.json({ ok: true }); }));
app.get("/api/runs", wrap(async (_req, res) => res.json(getDb().prepare("SELECT * FROM runs ORDER BY id DESC LIMIT 30").all())));
app.get("/api/logs", wrap(async (req, res) => res.json(recentLogs(Math.min(+(req.query.n || 500), 2000)))));

// ---- SSE 实时推送 ----
app.get("/api/events", (req, res) => {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  const send = (ev: string, d: unknown) => res.write(`event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`);
  send("status", status);
  const onS = (s: unknown) => send("status", s), onL = (l: unknown) => send("log", l);
  bus.on("status", onS); bus.on("log", onL);
  const ka = setInterval(() => res.write(": ka\n\n"), 25000);
  req.on("close", () => { clearInterval(ka); bus.off("status", onS); bus.off("log", onL); });
});

startScheduler(() => {
  // 未就绪时不触发定时同步（视为刚运行过）
  if (!getSession() || !listChannels().some((c) => c.enabled)) return Date.now();
  return +(kvGet("last_run_at") || 0);
});
app.listen(PORT, () => info(`tg-sync-web 已启动，端口 ${PORT}${MOCK ? "（MOCK 模式）" : ""}，数据目录 ${DATA_DIR}`));
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, async () => { info("收到退出信号"); requestStop(); getCloud().shutdown?.(); await resetTg().catch(() => {}); getDb().close(); process.exit(0); });
