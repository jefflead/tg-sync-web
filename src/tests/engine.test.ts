// 使用 MOCK Telegram 与 MOCK 云盘的端到端同步测试
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tgsw-test-"));
process.env.MOCK = "1"; process.env.DATA_DIR = dir; process.env.MOCK_FAIL_DOWNLOAD = "20";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const db = require("../db"); const ctx = require("../ctx"); const engine = require("../engine");

before(async () => {
  ctx.ensureDirs(); db.openDb(path.join(dir, "app.db"));
  db.kvSet("tg_session", "mock-session");
  db.saveSettings({ concurrency: 2, maxFileSizeMB: 1024 });
  await ctx.getCloud().startQr();
  fs.writeFileSync(path.join(dir, "mockcloud", ".logged"), "1");
  const d = db.getDb();
  for (const [id, title, en] of [["1001", "电影精选", 1], ["1004", "校服 写真", 1]] as const)
    d.prepare("INSERT INTO channels(id,title,username,type,enabled,start_ts,last_id) VALUES(?,?,?,?,?,?,0)").run(id, title, "", "频道", en, 1);
});

test("同步：上传、安全过滤、超大跳过、改名重试、下载失败阻止 last_id 推进", async () => {
  assert.equal(await engine.runSync("test"), true);
  const d = db.getDb();
  const docs = d.prepare("SELECT * FROM docs ORDER BY msg_id").all();
  // 视频消息：10,20,30,50,60,70；50 安全过滤；70 超大；20 下载失败
  assert.deepEqual(docs.map((x: any) => x.msg_id), [10, 30, 60]);
  assert.equal(docs.find((x: any) => x.msg_id === 60).name, "60.mp4"); // 敏感文件名 -> 改名重试
  const ch = d.prepare("SELECT * FROM channels WHERE id='1001'").get();
  assert.equal(ch.last_id, 19);
  assert.equal(d.prepare("SELECT enabled FROM channels WHERE id='1004'").get().enabled, 0); // 同步时复查安全规则
  const sk = d.prepare("SELECT msg_id,reason FROM skipped ORDER BY msg_id").all();
  assert.deepEqual(sk.map((x: any) => `${x.msg_id}:${x.reason}`), ["50:safety", "70:too_big"]);
  assert.equal(d.prepare("SELECT kind FROM failures WHERE msg_id=20").get().kind, "download");
  assert.equal(fs.readdirSync(path.join(dir, "tmp", "1001")).length, 0); // 本地文件已删除
});

test("重试：下载恢复后 last_id 推进到最新，且不重复上传", async () => {
  process.env.MOCK_FAIL_DOWNLOAD = "";
  await engine.runSync("test2");
  const d = db.getDb();
  assert.deepEqual(d.prepare("SELECT msg_id FROM docs ORDER BY msg_id").all().map((x: any) => x.msg_id), [10, 20, 30, 60]);
  assert.equal(d.prepare("SELECT last_id FROM channels WHERE id='1001'").get().last_id, 80);
  assert.equal(d.prepare("SELECT COUNT(*) n FROM failures").get().n, 0);
  await engine.runSync("test3");
  assert.equal(d.prepare("SELECT COUNT(*) n FROM docs").get().n, 4);
});

test("不允许同时运行两次", async () => {
  const p1 = engine.runSync("a"); const r2 = await engine.runSync("b");
  assert.equal(r2, false); assert.equal(await p1, true);
});
