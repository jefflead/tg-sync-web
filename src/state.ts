// 纯逻辑：last_id 推进、去重、并发池。无 I/O，便于单元测试。

/** 单个频道在一次运行中的进度跟踪 */
export class ChannelTracker {
  maxId: number;
  open = new Set<number>();      // 已排队/进行中、尚未完成的消息
  failedDl = new Set<number>();  // 下载失败的消息（下次运行重试）
  constructor(public lastId: number) { this.maxId = lastId; }
  seen(msgId: number) { if (msgId > this.maxId) this.maxId = msgId; }
  enqueue(msgId: number) { this.open.add(msgId); this.seen(msgId); }
  /** 上传成功，或上传失败（已记入失败列表，需手动重试） */
  finish(msgId: number) { this.open.delete(msgId); return this.advance(); }
  downloadFailed(msgId: number) { this.open.delete(msgId); this.failedDl.add(msgId); return this.advance(); }
  /** last_id 只前进到最低未完成/下载失败消息之前 */
  advance(): number {
    const lo = [...this.open, ...this.failedDl];
    const v = lo.length ? Math.min(this.maxId, Math.min(...lo) - 1) : this.maxId;
    if (v > this.lastId) this.lastId = v;
    return this.lastId;
  }
}

/** 去重：已上传文档（持久化）+ 本次运行已见文档 */
export class Deduper {
  private seenRun = new Set<string>();
  constructor(private isUploaded: (docId: string) => boolean) {}
  /** 返回 true 表示首次出现、应处理 */
  claim(docId: string): boolean {
    if (this.seenRun.has(docId) || this.isUploaded(docId)) return false;
    this.seenRun.add(docId);
    return true;
  }
}

/** 并发池：最多 n 个任务同时执行 */
export async function runPool<T>(items: T[], n: number, fn: (item: T) => Promise<void>, shouldStop: () => boolean = () => false) {
  let i = 0;
  const workers = Array.from({ length: Math.max(0, Math.min(Math.max(1, n), items.length)) }, async () => {
    while (i < items.length && !shouldStop()) {
      const it = items[i++];
      try { await fn(it); } catch { /* fn 自行处理错误 */ }
    }
  });
  await Promise.all(workers);
}

/** FloodWait 处理：遇到 FLOOD_WAIT 等待后重试 */
export async function withFlood<T>(fn: () => Promise<T>, onWait: (s: number) => void, sleepFn = (ms: number) => new Promise((r) => setTimeout(r, ms)), maxRetries = 5): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e: any) {
      const s = typeof e?.seconds === "number" ? e.seconds : undefined;
      if (s !== undefined && i < maxRetries) { onWait(s); await sleepFn((s + 3) * 1000); continue; }
      throw e;
    }
  }
}
