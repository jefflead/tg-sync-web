import fs from "fs";
import { Readable } from "stream";
import { TgClientApi, TgMessage, TgChannel, SignInResult, TgVideoStream } from "./types";
import { sleep } from "../util";

// MOCK 模式：模拟 Telegram，用于本地测试界面与同步流程。
// 登录码 12345；手机号以 2 结尾时需要二步验证，密码 mockpass。
const CHANNELS: TgChannel[] = [
  { id: "1001", title: "电影精选", username: "movies_cn", type: "频道", noforwards: false },
  { id: "1002", title: "Nature Clips", username: "natureclips", type: "频道", noforwards: false },
  { id: "1003", title: "技术交流群", username: "", type: "群组", noforwards: true },
  { id: "1004", title: "校服 写真", username: "blocked_demo", type: "频道", noforwards: false },
  { id: "1005", title: "Demo", username: "teen_demo", type: "频道", noforwards: false },
];
function genMsgs(ch: string): TgMessage[] {
  const now = Math.floor(Date.now() / 1000);
  const base = +ch % 100;
  const out: TgMessage[] = [];
  for (let i = 1; i <= 8; i++) {
    const id = i * 10;
    const isVid = i % 4 !== 0;
    const text = i === 5 ? "学生 内容" : i === 2 ? "视频 2 加群领取福利 t.me/example" : `视频 ${i}`; // i=5 触发安全过滤，i=2 含广告
    const size = i === 7 ? 9e12 : (2 + i) * 1024 * 1024; // i=7 超过大小上限
    out.push({ id, date: now - (9 - i) * 600, text, groupedId: i === 2 || i === 3 ? "g1" : null,
      video: isVid ? { docId: `${base}-${i}`, fileName: i === 6 ? "敏感词 片段.mp4" : `clip_${i}.mp4`, size, mime: "video/mp4", thumb: null } : null, raw: null });
  }
  return out;
}
export class MockTg implements TgClientApi {
  constructor(private session: string) {}
  async connect() { await sleep(100); }
  async disconnect() {}
  sessionString() { return this.session || "mock-session"; }
  transportUsed() { return "MOCK"; }
  async sendCode(phone: string) { if (!/^\+?\d{6,}$/.test(phone)) throw new Error("PHONE_NUMBER_INVALID"); return { phoneCodeHash: "mockhash" }; }
  async signIn(phone: string, _h: string, code: string): Promise<SignInResult> {
    if (code !== "12345") throw new Error("PHONE_CODE_INVALID");
    if (phone.endsWith("2")) return { ok: false, needPassword: true, hint: "mock 提示" };
    this.session = "mock-session"; return { ok: true, user: await this.me() };
  }
  async checkPassword(p: string) { if (p !== "mockpass") throw new Error("PASSWORD_HASH_INVALID"); this.session = "mock-session"; return this.me(); }
  async me() { return { id: "42", name: "测试用户", username: "mockuser", phone: "+8613800000000" }; }
  async listChannels() { await sleep(200); return CHANNELS; }
  async *iterMessages(ch: string, minId: number, startTs: number) {
    for (const m of genMsgs(ch)) { if (m.id <= minId) continue; if (!minId && m.date < startTs) continue; yield m; }
  }
  async getMessages(ch: string, ids: number[]) { return genMsgs(ch).filter((m) => ids.includes(m.id)); }
  async listVideos(ch: string, limit: number, beforeId?: number) {
    const vids = genMsgs(ch).filter((m) => m.video && (!beforeId || m.id < beforeId));
    return vids.slice(-limit).sort((a, b) => a.id - b.id);
  }
  async download(msg: TgMessage, out: string, onProgress: (d: number, t: number) => void) {
    const total = Math.min(msg.video!.size, 3 * 1024 * 1024);
    if (process.env.MOCK_FAIL_DOWNLOAD && process.env.MOCK_FAIL_DOWNLOAD === String(msg.id)) { await sleep(300); throw new Error("模拟下载失败"); }
    const fd = fs.openSync(out, "w");
    const chunk = Buffer.alloc(256 * 1024, 7);
    for (let d = 0; d < total; d += chunk.length) { fs.writeSync(fd, chunk); onProgress(Math.min(d + chunk.length, total), total); await sleep(120); }
    fs.closeSync(fd);
  }
  // MOCK 没有真实视频数据：如设置了 MOCK_SAMPLE_VIDEO（本地视频文件路径）则用它模拟在线播放
  async streamVideo(ch: string, msgId: number, range?: string): Promise<TgVideoStream> {
    const msg = genMsgs(ch).find((x) => x.id === msgId);
    if (!msg || !msg.video) throw new Error("该消息不包含可播放的视频");
    const file = process.env.MOCK_SAMPLE_VIDEO || "";
    if (!file || !fs.existsSync(file)) throw new Error("MOCK 模式无法播放 Telegram 视频，可用环境变量 MOCK_SAMPLE_VIDEO 指定一个本地视频文件用于预览");
    await sleep(50);
    const size = fs.statSync(file).size;
    let start = 0, end = size - 1, status = 200;
    const m = /bytes=(\d*)-(\d*)/.exec(range || "");
    if (m) {
      status = 206;
      if (m[1]) { start = +m[1]; end = m[2] ? Math.min(+m[2], size - 1) : size - 1; }
      else if (m[2]) { start = Math.max(0, size - +m[2]); end = size - 1; }
      if (start >= size || start > end) return { status: 416, headers: { "Content-Range": `bytes */${size}` }, stream: Readable.from([]) };
    }
    const headers: Record<string, string> = { "Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Content-Length": String(end - start + 1), "Cache-Control": "no-store" };
    if (status === 206) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    return { status, headers, stream: fs.createReadStream(file, { start, end }) };
  }
  async thumbnail(ch: string, msgId: number): Promise<Buffer> {
    const msg = genMsgs(ch).find((x) => x.id === msgId);
    if (!msg || !msg.video) throw new Error("该消息不包含可用的缩略图");
    throw new Error("MOCK 模式没有真实缩略图");
  }
}
