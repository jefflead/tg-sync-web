import { spawn, ChildProcess } from "child_process";
import fs from "fs";
import path from "path";
import net from "net";
import { Readable } from "stream";
import { info, warn } from "../log";
import { sleep } from "../util";

export type QrState = "idle" | "starting" | "waiting" | "scanned" | "logged" | "failed";
export interface QrStatus { state: QrState; url: string | null; message: string }
export interface UploadResult { ok: boolean; out: string }

export interface CloudFile { name: string; path: string; size: number; isDir: boolean; modifiedAt: string; isVideo: boolean }
export interface CloudListing { path: string; parent: string | null; files: CloudFile[] }
export interface OpenStream { status: number; headers: Record<string, string>; stream: Readable }

export interface CloudApi {
  isLoggedIn(): Promise<{ loggedIn: boolean; detail: string }>;
  startQr(): void;
  qrStatus(): QrStatus;
  fetchQrImage(): Promise<{ type: string; body: Buffer }>;
  logout(): Promise<void>;
  mkdir(p: string): Promise<void>;
  upload(file: string, destPath: string): Promise<UploadResult>;
  list(p: string): Promise<CloudListing>;
  stream(p: string, range?: string): Promise<OpenStream>;
  shutdown?(): void;
}

const VIDEO_MIME: Record<string, string> = {
  mp4: "video/mp4", m4v: "video/x-m4v", webm: "video/webm", mov: "video/quicktime",
  mkv: "video/x-matroska", avi: "video/x-msvideo", flv: "video/x-flv", ts: "video/mp2t",
  wmv: "video/x-ms-wmv", mpg: "video/mpeg", mpeg: "video/mpeg", "3gp": "video/3gpp", m2ts: "video/mp2t",
};
const extOf = (p: string) => path.extname(p).replace(/^\.,?/, ".").replace(/^\./, "").toLowerCase();
export const isVideoPath = (p: string) => extOf(p) in VIDEO_MIME;
const mimeOf = (p: string) => VIDEO_MIME[extOf(p)] || "application/octet-stream";

function run(bin: string, args: string[], timeoutMs: number): Promise<{ code: number; out: string }> {
  return new Promise((res) => {
    const p = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("error", (e) => { clearTimeout(t); res({ code: -1, out: out + e.message }); });
    p.on("close", (c) => { clearTimeout(t); res({ code: c ?? -1, out }); });
  });
}

/** 从混有日志的输出中提取 JSON 数组 */
function parseJsonArray(out: string): any[] {
  const s = out.indexOf("["), e = out.lastIndexOf("]");
  if (s < 0 || e <= s) throw new Error("无法解析文件列表：" + out.trim().slice(-300));
  try { return JSON.parse(out.slice(s, e + 1)); } catch { throw new Error("文件列表格式错误：" + out.trim().slice(-300)); }
}

function sortFiles(files: CloudFile[]): CloudFile[] {
  return files.sort((a, b) => (a.isDir !== b.isDir) ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
}

/** 请求本地空闲端口 */
function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => { const port = (s.address() as net.AddressInfo).port; s.close(() => res(port)); });
  });
}
/** 等待端口开始监听 */
function waitPort(port: number, timeoutMs: number): Promise<void> {
  return new Promise((res, rej) => {
    const deadline = Date.now() + timeoutMs;
    const tryOnce = () => {
      const sock = net.connect(port, "127.0.0.1");
      sock.once("connect", () => { sock.destroy(); res(); });
      sock.once("error", () => { sock.destroy(); Date.now() > deadline ? rej(new Error("分享服务启动超时（端口 " + port + "）")) : setTimeout(tryOnce, 300); });
    };
    tryOnce();
  });
}
const encodePath = (p: string) => p.split("/").map((s) => encodeURIComponent(s)).join("/");

export class RealCloud implements CloudApi {
  private qr: QrStatus = { state: "idle", url: null, message: "" };
  private proc: ChildProcess | null = null;
  private shareProc: ChildProcess | null = null;
  private sharePort = 0;
  private shareP: Promise<number> | null = null;
  constructor(private bin: string, private configPath: string) { fs.mkdirSync(path.dirname(configPath), { recursive: true }); }
  private a(args: string[]) { return [...args, "--config", this.configPath]; }

  async isLoggedIn() {
    if (!fs.existsSync(this.configPath) || fs.statSync(this.configPath).size === 0) return { loggedIn: false, detail: "未登录" };
    const r = await run(this.bin, this.a(["df"]), 30000);
    return { loggedIn: r.code === 0, detail: r.out.trim().slice(0, 500) };
  }
  startQr() {
    if (this.proc) { this.proc.kill("SIGKILL"); this.proc = null; }
    this.qr = { state: "starting", url: null, message: "正在获取二维码…" };
    const p = spawn(this.bin, this.a(["qrlogin"]), { stdio: ["ignore", "pipe", "pipe"] });
    this.proc = p;
    let buf = "";
    const onData = (d: Buffer) => {
      buf += d.toString();
      const m = buf.match(/https?:\/\/open\.e\.189\.cn\/api\/logbox\/oauth2\/image\.do\?\S+/);
      if (m && !this.qr.url) this.qr = { state: "waiting", url: m[0], message: "请使用天翼云盘 App 扫码" };
      const tail = buf.slice(-300);
      if (/登录成功|logged/i.test(tail)) this.qr = { ...this.qr, state: "logged", message: "登录成功" };
      else if (/unconfirmed/i.test(tail)) this.qr = { ...this.qr, state: "scanned", message: "已扫码，请在手机上确认" };
      else if (/not scanned/i.test(tail) && this.qr.url) this.qr = { ...this.qr, state: "waiting", message: "等待扫码" };
    };
    p.stdout.on("data", onData);
    p.stderr.on("data", onData);
    p.on("error", (e) => { this.qr = { state: "failed", url: null, message: "无法启动 cloud189: " + e.message }; });
    p.on("close", (code) => {
      if (this.proc === p) this.proc = null;
      if (this.qr.state === "logged" || code === 0) { this.qr = { ...this.qr, state: "logged", message: "登录成功" }; info("天翼云盘扫码登录成功"); }
      else if (this.qr.state !== "failed") { this.qr = { ...this.qr, state: "failed", message: "登录未完成：" + buf.trim().split("\n").slice(-2).join(" ").slice(0, 300) }; warn("天翼云盘扫码登录未完成"); }
    });
    setTimeout(() => { if (this.proc === p) { p.kill("SIGKILL"); } }, 5 * 60 * 1000).unref();
  }
  qrStatus() { return this.qr; }
  async fetchQrImage() {
    if (!this.qr.url) throw new Error("没有二维码");
    const r = await fetch(this.qr.url, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (!r.ok) throw new Error("获取二维码失败 HTTP " + r.status);
    return { type: r.headers.get("content-type") || "image/jpeg", body: Buffer.from(await r.arrayBuffer()) };
  }
  async logout() {
    if (this.proc) this.proc.kill("SIGKILL");
    this.stopShare();
    fs.rmSync(this.configPath, { force: true });
    this.qr = { state: "idle", url: null, message: "" };
  }
  async mkdir(p: string) {
    // 逐级创建（已存在会报错，忽略）
    const parts = p.split("/").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) await run(this.bin, this.a(["mkdir", "/" + parts.slice(0, i).join("/")]), 60000);
  }
  async upload(file: string, destPath: string): Promise<UploadResult> {
    const r = await run(this.bin, this.a(["up", "-j", "--policy", "skip", "--path", destPath, "--input", file]), 6 * 3600e3);
    const ok = r.code === 0 && !/"ok":\s*false/.test(r.out);
    return { ok, out: r.out.trim().slice(0, 1000) };
  }
  async list(p: string): Promise<CloudListing> {
    const r = await run(this.bin, this.a(["-j", "ls", p]), 120000);
    const arr = parseJsonArray(r.out);
    const files = sortFiles(arr.filter((x) => x && x.path).map((x) => ({
      name: String(x.name ?? ""), path: String(x.path), size: +x.size || 0,
      isDir: !!x.is_dir, modifiedAt: String(x.modified_at || ""), isVideo: isVideoPath(String(x.path)),
    })));
    return { path: p, parent: p === "/" ? null : p.replace(/\/[^/]+$/, "") || "/", files };
  }
  async stream(p: string, range?: string): Promise<OpenStream> {
    const port = await this.ensureShare();
    const url = `http://127.0.0.1:${port}/${encodePath(p)}`;
    const r = await fetch(url, { headers: range ? { Range: range } : {}, redirect: "follow" });
    const headers: Record<string, string> = { "Content-Type": mimeOf(p), "Accept-Ranges": "bytes", "Cache-Control": "no-store" };
    for (const [k, out] of [["content-range", "Content-Range"], ["content-length", "Content-Length"]] as const) {
      const v = r.headers.get(k); if (v) headers[out] = v;
    }
    if (r.status === 206 && !headers["Content-Range"]) throw new Error("分享服务未返回分片信息");
    return { status: r.status, headers, stream: Readable.fromWeb(r.body as any) };
  }
  /** 常驻文件分享服务（仅监听本机回环），返回端口 */
  private ensureShare(): Promise<number> {
    if (this.sharePort && this.shareProc && !this.shareProc.killed) return Promise.resolve(this.sharePort);
    if (this.shareP) return this.shareP;
    this.shareP = (async () => {
      const port = await freePort();
      const p = spawn(this.bin, this.a(["share", `127.0.0.1:${port}`, "/"]), { stdio: ["ignore", "pipe", "pipe"] });
      this.shareProc = p; this.sharePort = port;
      p.on("close", () => { if (this.shareProc === p) { this.shareProc = null; this.sharePort = 0; } });
      p.on("error", () => { if (this.shareProc === p) { this.shareProc = null; this.sharePort = 0; } });
      if (p.exitCode !== null) throw new Error("无法启动文件分享服务");
      await waitPort(port, 15000);
      info(`天翼云盘文件分享服务已启动（127.0.0.1:${port}）`);
      return port;
    })().finally(() => { this.shareP = null; });
    return this.shareP;
  }
  private stopShare() {
    if (this.shareProc) { this.shareProc.kill("SIGKILL"); }
    this.shareProc = null; this.sharePort = 0;
  }
  shutdown() { if (this.proc) this.proc.kill("SIGKILL"); this.stopShare(); }
}

// MOCK：扫码后约 6 秒自动登录；上传复制到 data/mockcloud；文件名含“敏感词”时拒绝。
export class MockCloud implements CloudApi {
  private qr: QrStatus = { state: "idle", url: null, message: "" };
  private loggedFile: string;
  constructor(private root: string) { fs.mkdirSync(root, { recursive: true }); this.loggedFile = path.join(root, ".logged"); }
  async isLoggedIn() { const l = fs.existsSync(this.loggedFile); return { loggedIn: l, detail: l ? "MOCK 云盘：已用 1.2 GB / 2 TB" : "请先登录" }; }
  startQr() {
    this.qr = { state: "waiting", url: "https://open.e.189.cn/api/logbox/oauth2/image.do?mock=1", message: "请使用天翼云盘 App 扫码" };
    (async () => {
      await sleep(3000); this.qr = { ...this.qr, state: "scanned", message: "已扫码，请在手机上确认" };
      await sleep(3000); fs.writeFileSync(this.loggedFile, "1"); this.qr = { ...this.qr, state: "logged", message: "登录成功" };
    })();
  }
  qrStatus() { return this.qr; }
  async fetchQrImage() {
    let rects = "";
    for (let y = 0; y < 21; y++) for (let x = 0; x < 21; x++) if ((x * 7 + y * 13 + x * y) % 3 === 0 || ((x < 7 || x > 13) && (y < 7 || y > 13) && (x % 6 === 0 || y % 6 === 0 || (x % 6 > 1 && x % 6 < 5 && y % 6 > 1 && y % 6 < 5))))
      rects += `<rect x="${x * 10}" y="${y * 10}" width="10" height="10"/>`;
    return { type: "image/svg+xml", body: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="210" height="210"><rect width="210" height="210" fill="#fff"/>${rects}</svg>`) };
  }
  async logout() { fs.rmSync(this.loggedFile, { force: true }); this.qr = { state: "idle", url: null, message: "" }; }
  async mkdir(p: string) { fs.mkdirSync(path.join(this.root, p), { recursive: true }); }
  async upload(file: string, dest: string) {
    await sleep(800);
    if (dest.includes("敏感词")) return { ok: false, out: '{"ok": false, "msg": "文件名包含敏感词"}' };
    const t = path.join(this.root, dest);
    fs.mkdirSync(path.dirname(t), { recursive: true });
    if (fs.existsSync(t)) return { ok: true, out: "skip existing" };
    fs.copyFileSync(file, t);
    return { ok: true, out: "ok" };
  }
  private realPath(p: string): string {
    const local = path.resolve(this.root, "." + p);
    if (local !== path.resolve(this.root) && !local.startsWith(path.resolve(this.root) + path.sep)) throw new Error("非法路径");
    return local;
  }
  async list(p: string): Promise<CloudListing> {
    const dir = this.realPath(p);
    const files: CloudFile[] = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((d) => p !== "/" || d.name !== ".logged").map((d) => {
      const full = path.join(dir, d.name);
      const st = fs.statSync(full);
      const cp = (p === "/" ? "" : p) + "/" + d.name;
      return { name: d.name, path: cp, size: st.size, isDir: d.isDirectory(), modifiedAt: st.mtime.toISOString(), isVideo: isVideoPath(d.name) };
    }) : [];
    return { path: p, parent: p === "/" ? null : p.replace(/\/[^/]+$/, "") || "/", files: sortFiles(files) };
  }
  async stream(p: string, range?: string): Promise<OpenStream> {
    const file = this.realPath(p);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error("文件不存在");
    const size = fs.statSync(file).size;
    let start = 0, end = size - 1, status = 200;
    const m = /bytes=(\d*)-(\d*)/.exec(range || "");
    if (m) {
      status = 206;
      if (m[1]) start = +m[1]; else if (m[2]) start = Math.max(0, size - +m[2]);
      if (m[1] && m[2]) end = Math.min(+m[2], size - 1);
      if (start >= size || start > end) return { status: 416, headers: { "Content-Range": `bytes */${size}` }, stream: Readable.from([]) };
    }
    const headers: Record<string, string> = { "Content-Type": mimeOf(p), "Accept-Ranges": "bytes", "Content-Length": String(end - start + 1), "Cache-Control": "no-store" };
    if (status === 206) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    return { status, headers, stream: fs.createReadStream(file, { start, end }) };
  }
}
