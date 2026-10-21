import fs from "fs";
import path from "path";
import { getDb, getSettings, listChannels, kvSet, ChannelRow, getChannel } from "./db";
import { getCloud, getTg, TMP_DIR } from "./ctx";
import { TgClientApi, TgMessage } from "./tg/types";
import { containsBlockedTerm, isChannelBlocked, BLOCK_REASON } from "./safety";
import { ChannelTracker, Deduper, runPool, withFlood } from "./state";
import { info, warn, error, bus } from "./log";
import { sanitize, sleep } from "./util";
import { notify } from "./notify";

export interface FileProgress { key: string; channel: string; msgId: number; name: string; size: number; state: "排队" | "下载中" | "上传中" | "重命名重试上传"; pct: number }
export interface RunStatus {
  running: boolean; trigger: string; phase: string; startedAt: string | null; finishedAt: string | null;
  files: FileProgress[]; queued: number; total: number;
  stats: { found: number; uploaded: number; skippedSafety: number; tooBig: number; failed: number; bytes: number };
}
const emptyStats = () => ({ found: 0, uploaded: 0, skippedSafety: 0, tooBig: 0, failed: 0, bytes: 0 });
export const status: RunStatus = { running: false, trigger: "", phase: "空闲", startedAt: null, finishedAt: null, files: [], queued: 0, total: 0, stats: emptyStats() };
let stopReq = false;
const files = new Map<string, FileProgress>();
let emitT: NodeJS.Timeout | null = null;
export function emitStatus() {
  if (emitT) return;
  emitT = setTimeout(() => { emitT = null; status.files = [...files.values()]; bus.emit("status", status); }, 300);
}
export const requestStop = () => { if (status.running) { stopReq = true; status.phase = "正在停止…"; emitStatus(); } };

function freeBytes(dir: string): number {
  try { const s = fs.statfsSync(dir); return Number(s.bavail) * Number(s.bsize); } catch { return Infinity; }
}
const q = {
  isUploaded: (d: string) => !!getDb().prepare("SELECT 1 FROM docs WHERE doc_id=?").get(d),
  setLastId: (id: string, v: number) => getDb().prepare("UPDATE channels SET last_id=? WHERE id=? AND last_id<?").run(v, id, v),
  pending: (id: string) => (getDb().prepare("SELECT msg_id FROM pending WHERE channel_id=?").all(id) as { msg_id: number }[]).map((r) => r.msg_id),
  clearPending: (id: string, mid: number) => getDb().prepare("DELETE FROM pending WHERE channel_id=? AND msg_id=?").run(id, mid),
  addPending: (id: string, mid: number) => getDb().prepare("INSERT OR IGNORE INTO pending VALUES(?,?)").run(id, mid),
  skip: (id: string, mid: number, reason: string) => getDb().prepare("INSERT OR REPLACE INTO skipped VALUES(?,?,?,?)").run(id, mid, reason, new Date().toISOString()),
  fail: (id: string, mid: number, doc: string, kind: string, reason: string) =>
    getDb().prepare("INSERT INTO failures(channel_id,msg_id,doc_id,kind,reason,at) VALUES(?,?,?,?,?,?) ON CONFLICT(channel_id,msg_id) DO UPDATE SET kind=excluded.kind,reason=excluded.reason,at=excluded.at,doc_id=excluded.doc_id").run(id, mid, doc, kind, reason.slice(0, 500), new Date().toISOString()),
  unfail: (id: string, mid: number) => getDb().prepare("DELETE FROM failures WHERE channel_id=? AND msg_id=?").run(id, mid),
  done: (doc: string, id: string, mid: number, name: string, size: number, cp: string) =>
    getDb().prepare("INSERT OR REPLACE INTO docs VALUES(?,?,?,?,?,?,?)").run(doc, id, mid, name, size, cp, new Date().toISOString()),
};

interface Job { ch: ChannelRow; tr: ChannelTracker; m: TgMessage; cloudDir: string }

export async function runSync(trigger: string, onlyChannel?: string): Promise<boolean> {
  if (status.running) { warn("已有同步在运行，忽略本次触发:", trigger); return false; }
  stopReq = false; files.clear();
  Object.assign(status, { running: true, trigger, phase: "连接 Telegram", startedAt: new Date().toISOString(), finishedAt: null, queued: 0, total: 0, stats: emptyStats() });
  emitStatus();
  const runId = Number(getDb().prepare("INSERT INTO runs(started,trigger) VALUES(?,?)").run(status.startedAt, trigger).lastInsertRowid);
  kvSet("last_run_at", String(Date.now()));
  info(`开始同步（${trigger}）`);
  const S = status.stats;
  try {
    const tg = await getTg();
    const cloud = getCloud();
    const cl = await cloud.isLoggedIn();
    if (!cl.loggedIn) throw new Error("天翼云盘未登录");
    const st = getSettings();
    const maxBytes = st.maxFileSizeMB * 1024 * 1024;

    // 刷新频道名称并在同步时复查安全规则（防止改名）
    status.phase = "检查频道"; emitStatus();
    const live = new Map((await withFlood(() => tg.listChannels(), (s) => warn("FloodWait", s, "秒"))).map((c) => [c.id, c]));
    let chans = listChannels().filter((c) => c.enabled && (!onlyChannel || c.id === onlyChannel));
    for (const c of chans) {
      const l = live.get(c.id);
      if (l) getDb().prepare("UPDATE channels SET title=?,username=?,noforwards=? WHERE id=?").run(l.title, l.username, l.noforwards ? 1 : 0, c.id), Object.assign(c, { title: l.title, username: l.username });
    }
    chans = chans.filter((c) => {
      if (isChannelBlocked(c.title, c.username)) {
        getDb().prepare("UPDATE channels SET enabled=0 WHERE id=?").run(c.id);
        warn(`频道 ${c.id} 涉及未成年人，不支持同步，已自动停用`);
        return false;
      }
      if (!live.has(c.id)) { warn(`频道 ${c.id}（${c.title}）不在对话列表中，跳过`); return false; }
      return true;
    });

    // 阶段一：收集
    const jobs: Job[] = [];
    const trackers: { ch: ChannelRow; tr: ChannelTracker }[] = [];
    const dd = new Deduper(q.isUploaded);
    for (const ch of chans) {
      if (stopReq) break;
      status.phase = `扫描：${ch.title}`; emitStatus();
      const tr = new ChannelTracker(ch.last_id);
      trackers.push({ ch, tr });
      const cloudDir = ch.cloud_dir || `${st.cloudRoot}/${sanitize(ch.title)}`;
      const msgs: TgMessage[] = [];
      await withFlood(async () => {
        msgs.length = 0;
        for await (const m of tg.iterMessages(ch.id, ch.last_id, ch.start_ts || 0)) msgs.push(m);
      }, (s) => warn("FloodWait", s, "秒"));
      const pend = q.pending(ch.id).filter((id) => !msgs.some((m) => m.id === id));
      if (pend.length) for (const m of await withFlood(() => tg.getMessages(ch.id, pend), (s) => warn("FloodWait", s, "秒"))) msgs.push(m);
      for (const id of q.pending(ch.id)) q.clearPending(ch.id, id);
      msgs.sort((a, b) => a.id - b.id);
      // 相册：说明文字通常只在其中一条消息上，按 groupedId 合并后做安全检查
      const groupText = new Map<string, string>();
      for (const m of msgs) if (m.groupedId) groupText.set(m.groupedId, (groupText.get(m.groupedId) || "") + " " + m.text);
      let n = 0;
      for (const m of msgs) {
        tr.seen(m.id);
        const v = m.video;
        if (!v) continue;
        if (!dd.claim(v.docId)) continue;
        S.found++;
        const gtext = m.groupedId ? groupText.get(m.groupedId) : "";
        if (containsBlockedTerm(m.text, gtext, v.fileName)) { S.skippedSafety++; q.skip(ch.id, m.id, "safety"); info(`跳过消息 ${m.id}（安全过滤）`); continue; }
        if (v.size > maxBytes) { S.tooBig++; q.skip(ch.id, m.id, "too_big"); info(`跳过消息 ${m.id}（超过大小上限）`); continue; }
        tr.enqueue(m.id); jobs.push({ ch, tr, m, cloudDir }); n++;
      }
      q.setLastId(ch.id, tr.advance());
      if (n) await cloud.mkdir(cloudDir);
      info(`频道「${ch.title}」新视频 ${n} 个`);
    }
    for (const j of jobs) files.set(`${j.ch.id}:${j.m.id}`, { key: `${j.ch.id}:${j.m.id}`, channel: j.ch.title, msgId: j.m.id, name: j.m.video!.fileName || `${j.m.id}`, size: j.m.video!.size, state: "排队", pct: 0 });
    status.total = jobs.length; status.queued = jobs.length; status.phase = `处理中（并发 ${st.concurrency}）`; emitStatus();

    // 阶段二：工作池
    await runPool(jobs, st.concurrency, async (j) => { status.queued--; await processJob(tg, j); }, () => stopReq);
    for (const { ch, tr } of trackers) q.setLastId(ch.id, tr.advance());
    status.phase = stopReq ? "已停止" : "完成";
  } catch (e: any) {
    error("同步失败:", e.message || String(e));
    status.phase = "失败：" + (e.message || String(e));
    notify("failure", "同步运行失败：" + (e.message || e));
  } finally {
    const sum = `新视频 ${S.found}，上传 ${S.uploaded}，安全过滤 ${S.skippedSafety}，超大 ${S.tooBig}，失败 ${S.failed}，${(S.bytes / 1048576).toFixed(1)} MB`;
    info("同步结束：" + sum);
    status.running = false; status.finishedAt = new Date().toISOString(); files.clear();
    getDb().prepare("UPDATE runs SET finished=?,summary=? WHERE id=?").run(status.finishedAt, `${status.phase}｜${sum}`, runId);
    emitStatus();
    setImmediate(pumpSaveQueue); // 自动同步结束后继续执行排队的手动保存
  }
  return true;
}

async function processJob(tg: TgClientApi, j: Job, manual = false) {
  const { ch, tr, m, cloudDir } = j;
  const v = m.video!;
  const key = `${ch.id}:${m.id}`;
  const fp = files.get(key)!;
  const extM = /\.([A-Za-z0-9]{1,5})$/.exec(v.fileName);
  const ext = extM ? extM[1].toLowerCase() : (v.mime.split("/")[1] || "mp4").replace("quicktime", "mov").replace("x-matroska", "mkv");
  const base = sanitize(v.fileName.replace(/\.[^.]*$/, ""), 100) === "untitled" ? String(m.id) : sanitize(v.fileName.replace(/\.[^.]*$/, ""), 100);
  const ldir = path.join(TMP_DIR, ch.id);
  fs.mkdirSync(ldir, { recursive: true });
  const name = `${m.id}_${base}.${ext}`;
  const lf = path.join(ldir, name);
  const S = status.stats;
  // 下载
  try {
    const free = freeBytes(ldir);
    if (free < v.size + 200 * 1024 * 1024) throw new Error(`磁盘空间不足（剩余 ${(free / 1073741824).toFixed(2)} GB，需要 ${(v.size / 1073741824).toFixed(2)} GB）`);
    fp.state = "下载中"; emitStatus();
    info(`下载消息 ${m.id}（${(v.size / 1048576).toFixed(1)} MB）`);
    await withFlood(() => tg.download(m, lf, (d, t) => { fp.pct = t ? Math.floor((d / t) * 100) : 0; emitStatus(); }), (s) => warn("FloodWait", s, "秒"));
  } catch (e: any) {
    S.failed++;
    try { fs.unlinkSync(lf); } catch { /* 无残留文件 */ }
    q.fail(ch.id, m.id, v.docId, "download", e.message || String(e));
    if (!manual) { q.addPending(ch.id, m.id); q.setLastId(ch.id, tr.downloadFailed(m.id)); }
    files.delete(key); emitStatus();
    warn(`下载失败 消息 ${m.id}: ${e.message}${manual ? "" : "（下次运行自动重试）"}`);
    notify("failure", `下载失败：频道「${ch.title}」消息 ${m.id}：${e.message}`);
    return;
  }
  // 上传
  fp.state = "上传中"; fp.pct = 100; emitStatus();
  const cloud = getCloud();
  let used = name, file = lf;
  let r = await cloud.upload(file, `${cloudDir}/${used}`);
  if (!r.ok) {
    warn(`上传失败 消息 ${m.id}，改名为 ${m.id}.${ext} 重试: ${r.out.slice(0, 200).replace(/\s+/g, " ")}`);
    fp.state = "重命名重试上传"; emitStatus();
    used = `${m.id}.${ext}`;
    const lf2 = path.join(ldir, used);
    fs.renameSync(lf, lf2); file = lf2;
    r = await cloud.upload(file, `${cloudDir}/${used}`);
  }
  // 注意：Node 23 下 fs.rmSync 删除非 ASCII 文件名会原生崩溃，统一用 unlinkSync
  try { fs.unlinkSync(file); } catch { /* 已不存在 */ }
  if (!r.ok) {
    S.failed++;
    q.fail(ch.id, m.id, v.docId, "upload", r.out || "上传失败");
    if (!manual) q.setLastId(ch.id, tr.finish(m.id));
    files.delete(key); emitStatus();
    warn(`上传失败 消息 ${m.id}（可在失败列表手动重试）`);
    notify("failure", `上传失败：频道「${ch.title}」消息 ${m.id}`);
    return;
  }
  q.done(v.docId, ch.id, m.id, used, v.size, `${cloudDir}/${used}`);
  q.unfail(ch.id, m.id);
  S.uploaded++; S.bytes += v.size;
  if (!manual) q.setLastId(ch.id, tr.finish(m.id));
  files.delete(key); emitStatus();
  info(`已上传 消息 ${m.id} -> ${cloudDir}/${used}`);
  notify("upload", `已上传：${cloudDir}/${used}（${(v.size / 1048576).toFixed(1)} MB）`);
}

/** 手动重试失败项：加入待处理并触发该频道同步 */
export function retryFailure(id: number): string | null {
  const f = getDb().prepare("SELECT * FROM failures WHERE id=?").get(id) as any;
  if (!f) return null;
  q.addPending(f.channel_id, f.msg_id);
  getDb().prepare("DELETE FROM failures WHERE id=?").run(id);
  return f.channel_id;
}

// ---- 手动保存队列：忙碌时不报错，排队等当前任务结束后自动执行 ----
interface SaveTask { channelId: string; msgIds: number[] }
const saveQueue: SaveTask[] = [];
let queueBusy = false;
let currentSave: SaveTask | null = null;

function pumpSaveQueue() {
  if (queueBusy || status.running || !saveQueue.length) return;
  const t = saveQueue[0];
  queueBusy = true; currentSave = t;
  void (async () => {
    try {
      const ok = await saveSelected(t.channelId, t.msgIds);
      if (ok && saveQueue[0] === t) saveQueue.shift();
    } catch (e: any) {
      warn("排队保存失败:", e.message || String(e));
      if (saveQueue[0] === t) saveQueue.shift();
    } finally {
      queueBusy = false; currentSave = null;
      emitStatus();
      setImmediate(pumpSaveQueue);
    }
  })();
}

/** 加入保存队列：空闲则立刻开始，否则排队等待（返回前面还有几个任务） */
export function queueSave(channelId: string, msgIds: number[]): { queued: boolean; position: number; count: number } {
  const ch = getChannel(channelId);
  if (!ch) throw new Error("频道不存在");
  if (isChannelBlocked(ch.title, ch.username)) throw new Error(BLOCK_REASON);
  const ids = [...new Set(msgIds.map(Number).filter((n) => Number.isFinite(n) && n > 0))];
  if (!ids.length) throw new Error("未选择任何文件");
  const taken = new Set<number>();
  if (currentSave && currentSave.channelId === ch.id) for (const id of currentSave.msgIds) taken.add(id);
  for (const t of saveQueue) if (t.channelId === ch.id) for (const id of t.msgIds) taken.add(id);
  const fresh = ids.filter((id) => !taken.has(id));
  if (!fresh.length) return { queued: true, position: 0, count: 0 };
  const task: SaveTask = { channelId: ch.id, msgIds: fresh };
  saveQueue.push(task);
  pumpSaveQueue();
  const started = currentSave === task;
  let ahead = saveQueue.indexOf(task);
  if (status.running && !currentSave) ahead += 1; // 自动同步正在跑；排队中的保存任务已计入 indexOf
  return { queued: !started, position: started ? 0 : ahead, count: fresh.length };
}

/** 手动保存选中消息：立即下载并上传，不推进 last_id（不影响自动同步进度） */
export async function saveSelected(channelId: string, msgIds: number[]): Promise<boolean> {
  if (status.running) { warn("已有同步在运行，本次手动保存等待中"); return false; }
  const ch = getChannel(channelId);
  if (!ch) throw new Error("频道不存在");
  if (isChannelBlocked(ch.title, ch.username)) throw new Error(BLOCK_REASON);
  if (!msgIds.length) throw new Error("未选择任何文件");
  const cloud = getCloud();
  const cl = await cloud.isLoggedIn();
  if (!cl.loggedIn) throw new Error("天翼云盘未登录");

  stopReq = false; files.clear();
  Object.assign(status, { running: true, trigger: `手动保存：${ch.title}`, phase: "读取消息", startedAt: new Date().toISOString(), finishedAt: null, queued: 0, total: 0, stats: emptyStats() });
  emitStatus();
  const runId = Number(getDb().prepare("INSERT INTO runs(started,trigger) VALUES(?,?)").run(status.startedAt, status.trigger).lastInsertRowid);
  info(`开始手动保存（${ch.title}，${msgIds.length} 个文件）`);
  const S = status.stats;
  try {
    const tg = await getTg();
    const st = getSettings();
    const cloudDir = ch.cloud_dir || `${st.cloudRoot}/${sanitize(ch.title)}`;
    const dd = new Deduper(q.isUploaded);
    const gtext = new Map<string, string>();
    const msgs = (await withFlood(() => tg.getMessages(ch.id, msgIds), (s) => warn("FloodWait", s, "秒"))).sort((a, b) => a.id - b.id);
    for (const m of msgs) if (m.groupedId) gtext.set(m.groupedId, (gtext.get(m.groupedId) || "") + " " + m.text);
    const jobs: Job[] = [];
    for (const m of msgs) {
      const v = m.video;
      if (!v) continue;
      if (dd.claim(v.docId)) S.found++;
      const tr = new ChannelTracker(0); // 独立 tracker，手动保存不写回 last_id
      const gt = m.groupedId ? gtext.get(m.groupedId) : "";
      if (containsBlockedTerm(m.text, gt, v.fileName)) { S.skippedSafety++; warn(`跳过消息 ${m.id}（安全过滤）`); continue; }
      if (v.size > st.maxFileSizeMB * 1024 * 1024) { S.tooBig++; warn(`跳过消息 ${m.id}（超过大小上限）`); continue; }
      jobs.push({ ch, tr, m, cloudDir });
    }
    for (const j of jobs) files.set(`${j.ch.id}:${j.m.id}`, { key: `${j.ch.id}:${j.m.id}`, channel: j.ch.title, msgId: j.m.id, name: j.m.video!.fileName || `${j.m.id}`, size: j.m.video!.size, state: "排队", pct: 0 });
    status.total = jobs.length; status.queued = jobs.length; status.phase = `处理中（并发 ${st.concurrency}）`; emitStatus();
    if (jobs.length) await cloud.mkdir(cloudDir);
    await runPool(jobs, st.concurrency, async (j) => { status.queued--; await processJob(tg, j, true); }, () => stopReq);
    status.phase = stopReq ? "已停止" : "完成";
  } catch (e: any) {
    error("手动保存失败:", e.message || String(e));
    status.phase = "失败：" + (e.message || String(e));
  } finally {
    const sum = `选中 ${msgIds.length}，新视频 ${S.found}，上传 ${S.uploaded}，安全过滤 ${S.skippedSafety}，超大 ${S.tooBig}，失败 ${S.failed}，${(S.bytes / 1048576).toFixed(1)} MB`;
    info("手动保存结束：" + sum);
    status.running = false; status.finishedAt = new Date().toISOString(); files.clear();
    getDb().prepare("UPDATE runs SET finished=?,summary=? WHERE id=?").run(status.finishedAt, `${status.phase}｜${sum}`, runId);
    emitStatus();
  }
  return true;
}

let schedT: NodeJS.Timeout | null = null;
export function startScheduler(getLast: () => number) {
  if (schedT) clearInterval(schedT);
  schedT = setInterval(() => {
    const s = getSettings();
    if (status.running || !s.intervalMinutes) return;
    if (Date.now() - getLast() >= s.intervalMinutes * 60000) runSync("定时").catch(() => {});
  }, 30000);
}
export { sleep };
