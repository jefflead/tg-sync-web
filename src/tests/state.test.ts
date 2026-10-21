import { test } from "node:test";
import assert from "node:assert/strict";
import { ChannelTracker, Deduper, runPool, withFlood } from "../state";

test("last_id：无待处理时推进到最大 id", () => {
  const t = new ChannelTracker(5);
  t.seen(8); t.seen(12);
  assert.equal(t.advance(), 12);
});
test("last_id：停在最低未完成消息之前", () => {
  const t = new ChannelTracker(0);
  t.enqueue(10); t.enqueue(20); t.enqueue(30); t.seen(40);
  assert.equal(t.advance(), 9);
  assert.equal(t.finish(20), 9);   // 中间的先完成，不推进
  assert.equal(t.finish(10), 29);  // 最低完成 -> 推进到 30 之前
  assert.equal(t.finish(30), 40);
});
test("last_id：下载失败阻止推进，上传失败不阻止", () => {
  const t = new ChannelTracker(0);
  t.enqueue(10); t.enqueue(20); t.seen(25);
  assert.equal(t.downloadFailed(10), 9);
  assert.equal(t.finish(20), 9);
  const u = new ChannelTracker(0);
  u.enqueue(10); u.seen(25);
  assert.equal(u.finish(10), 25); // 上传失败也调用 finish（记录到失败列表手动重试）
});
test("last_id：永不倒退", () => {
  const t = new ChannelTracker(50);
  t.enqueue(30); // 重试的旧消息
  assert.equal(t.advance(), 50);
  t.downloadFailed(30);
  assert.equal(t.advance(), 50);
});
test("去重：已上传与本次运行重复的文档都被跳过", () => {
  const uploaded = new Set(["a"]);
  const d = new Deduper((x) => uploaded.has(x));
  assert.equal(d.claim("a"), false);
  assert.equal(d.claim("b"), true);
  assert.equal(d.claim("b"), false);
});
test("并发池：不超过上限且全部处理", async () => {
  let cur = 0, max = 0; const done: number[] = [];
  await runPool([...Array(20).keys()], 3, async (i) => { cur++; max = Math.max(max, cur); await new Promise((r) => setTimeout(r, 5 + (i % 3) * 5)); done.push(i); cur--; });
  assert.equal(max, 3); assert.equal(done.length, 20);
});
test("并发池：单项抛错不影响其他项；可停止", async () => {
  const done: number[] = [];
  await runPool([1, 2, 3, 4], 2, async (i) => { if (i === 2) throw new Error("x"); done.push(i); });
  assert.deepEqual(done.sort(), [1, 3, 4]);
  let n = 0; await runPool([1, 2, 3, 4, 5], 1, async () => { n++; }, () => n >= 2);
  assert.equal(n, 2);
});
test("FloodWait：等待后重试，超过次数抛出", async () => {
  let calls = 0; const waits: number[] = [];
  const r = await withFlood(async () => { if (++calls < 3) throw Object.assign(new Error("FLOOD"), { seconds: 7 }); return "ok"; }, (s) => waits.push(s), async () => {});
  assert.equal(r, "ok"); assert.deepEqual(waits, [7, 7]);
  await assert.rejects(withFlood(async () => { throw Object.assign(new Error("FLOOD"), { seconds: 1 }); }, () => {}, async () => {}, 2));
  await assert.rejects(withFlood(async () => { throw new Error("other"); }, () => {}, async () => {}));
});
