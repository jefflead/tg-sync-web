import { TelegramClient, Api } from "telegram";
import { StringSession } from "telegram/sessions";
import { PromisedWebSockets } from "telegram/extensions/PromisedWebSockets";
import { ConnectionTCPObfuscated } from "telegram/network";
import { computeCheck } from "telegram/Password";
import { strippedPhotoToJpg } from "telegram/Utils";
import fs from "fs";
import { Readable } from "stream";
import bigInt from "big-integer";
import { TgClientApi, TgOptions, TgMessage, TgChannel, TgUser, SignInResult, TgVideoStream, TgThumb } from "./types";
import { info, warn } from "../log";

// WSS 模式：把 DC IP 映射到 Telegram 官方 web 客户端的 WSS 主机（参考原型 wsspatch.js）
function wssHost(ip: string): string {
  if (ip.startsWith("91.108.56.")) return "flora"; // DC5
  if (ip.startsWith("149.154.175.")) return +ip.split(".")[3] >= 100 ? "aurora" : "pluto"; // DC3 / DC1
  if (ip.startsWith("149.154.167.")) return +ip.split(".")[3] >= 90 ? "vesta" : "venus"; // DC4 / DC2
  if (ip.startsWith("91.108.4.")) return "vesta";
  return "venus";
}
(PromisedWebSockets.prototype as any).getWebSocketLink = function (ip: string, _port: number, test: boolean) {
  return `wss://${wssHost(ip)}.web.telegram.org/apiws${test ? "_test" : ""}`;
};

// Telegram upload.getFile 单次最大 512KB，且 offset 必须按该块大小对齐
const CHUNK = 512 * 1024;

function userOf(u: any): TgUser {
  return { id: String(u.id), name: [u.firstName, u.lastName].filter(Boolean).join(" "), username: u.username || "", phone: u.phone || "" };
}
// 取文档最大的一张缩略图（VideoSize / PhotoSize），供列表预览
function pickThumb(thumbs: any[]): TgThumb | null {
  let best: TgThumb | null = null;
  for (const t of thumbs || []) {
    if (!t || !t.type) continue;
    let size = 0;
    if (t.className === "VideoSize" || t.className === "PhotoSize") size = Number(t.size || 0);
    else if (t.className === "PhotoSizeProgressive") size = Math.max(...(t.sizes || [0]));
    else if (t.className === "PhotoCachedSize" || t.className === "PhotoStrippedSize") size = (t.bytes || []).length;
    else continue;
    if (!size) continue;
    if (!best || size > best.size) best = { type: String(t.type), size, w: Number(t.w || 0), h: Number(t.h || 0) };
  }
  return best;
}
function toMsg(m: any): TgMessage {
  const doc = m.document;
  const isVid = !!doc && (!!m.video || /^video\//.test(doc.mimeType || ""));
  let video = null;
  if (isVid) {
    const fa = (doc.attributes || []).find((a: any) => a.className === "DocumentAttributeFilename");
    video = {
      docId: doc.id.toString(), fileName: fa ? fa.fileName : "", size: Number(doc.size), mime: doc.mimeType || "",
      thumb: pickThumb(doc.thumbs),
    };
  }
  return { id: m.id, date: m.date, text: m.message || "", video, groupedId: m.groupedId ? m.groupedId.toString() : null, raw: m };
}

export class RealTg implements TgClientApi {
  private c!: TelegramClient;
  private used = "";
  private ents = new Map<string, any>();
  constructor(private o: TgOptions) {}

  private make(wss: boolean) {
    const o = this.o;
    const params: any = { connectionRetries: 3, floodSleepThreshold: 60, autoReconnect: true };
    if (wss) Object.assign(params, { useWSS: true, networkSocket: PromisedWebSockets, connection: ConnectionTCPObfuscated });
    if (o.proxyType === "socks5" && o.proxyHost) {
      params.proxy = { ip: o.proxyHost, port: +o.proxyPort, socksType: 5, username: o.proxyUser || undefined, password: o.proxyPass || undefined, timeout: 15 };
    } else if (o.proxyType === "mtproxy" && o.proxyHost) {
      params.proxy = { ip: o.proxyHost, port: +o.proxyPort, MTProxy: true, secret: o.proxySecret, timeout: 15 };
    }
    const c = new TelegramClient(new StringSession(o.session), o.apiId, o.apiHash, params);
    c.setLogLevel("none" as any);
    return c;
  }
  private async tryConnect(wss: boolean) {
    const c = this.make(wss);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("连接超时")), 30000); });
    try { await Promise.race([c.connect(), timeout]); }
    catch (e) { try { await c.destroy(); } catch {} throw e; }
    finally { clearTimeout(timer); }
    this.c = c; this.used = wss ? "WSS" : "TCP";
  }
  async connect() {
    const wantWss = this.o.transport === "wss";
    try { await this.tryConnect(wantWss); }
    catch (e: any) {
      if (wantWss || !this.o.autoFallbackWss) throw new Error("Telegram 连接失败: " + e.message);
      warn("TCP 连接 Telegram 失败，自动回退到 WSS:", e.message);
      try { await this.tryConnect(true); } catch (e2: any) { throw new Error("Telegram 连接失败（TCP 与 WSS 均失败）: " + e2.message); }
    }
    info(`Telegram 已连接（${this.used}${this.o.proxyType ? " + 代理" : ""}）`);
  }
  async disconnect() { try { await this.c?.destroy(); } catch {} }
  sessionString() { return (this.c.session as StringSession).save(); }
  transportUsed() { return this.used; }

  async sendCode(phone: string) {
    const r = await this.c.sendCode({ apiId: this.o.apiId, apiHash: this.o.apiHash }, phone);
    return { phoneCodeHash: r.phoneCodeHash };
  }
  async signIn(phone: string, phoneCodeHash: string, code: string): Promise<SignInResult> {
    try {
      const r: any = await this.c.invoke(new Api.auth.SignIn({ phoneNumber: phone, phoneCodeHash, phoneCode: code }));
      return { ok: true, user: userOf(r.user) };
    } catch (e: any) {
      if (e.errorMessage !== "SESSION_PASSWORD_NEEDED") throw new Error(e.errorMessage || e.message);
      const pw: any = await this.c.invoke(new Api.account.GetPassword());
      return { ok: false, needPassword: true, hint: pw.hint || "" };
    }
  }
  async checkPassword(password: string) {
    const pw = await this.c.invoke(new Api.account.GetPassword());
    const r: any = await this.c.invoke(new Api.auth.CheckPassword({ password: await computeCheck(pw, password) }));
    return userOf(r.user);
  }
  async me() { return userOf(await this.c.getMe()); }
  async listChannels() {
    const out: TgChannel[] = [];
    this.ents.clear();
    for await (const d of this.c.iterDialogs({})) {
      if (!d.isChannel) continue;
      const e: any = d.entity;
      this.ents.set(e.id.toString(), e);
      out.push({ id: e.id.toString(), title: d.title || "", username: e.username || "", type: e.broadcast ? "频道" : "群组", noforwards: !!e.noforwards });
    }
    return out;
  }
  private async ent(id: string) {
    if (!this.ents.has(id)) await this.listChannels();
    const e = this.ents.get(id);
    if (!e) throw new Error("找不到频道 " + id + "（可能已退出）");
    return e;
  }
  async *iterMessages(channelId: string, minId: number, startTs: number) {
    const e = await this.ent(channelId);
    for await (const m of this.c.iterMessages(e, { reverse: true, minId, offsetDate: minId ? undefined : startTs } as any)) {
      if ((m as any).className !== "Message") continue;
      if (m.id <= minId) continue;
      if (!minId && m.date < startTs) continue;
      yield toMsg(m);
    }
  }
  async getMessages(channelId: string, ids: number[]) {
    const e = await this.ent(channelId);
    const r = await this.c.getMessages(e, { ids });
    return r.filter((m: any) => m && m.className === "Message").map(toMsg);
  }
  async listVideos(channelId: string, limit: number, beforeId?: number) {
    const e = await this.ent(channelId);
    const out: TgMessage[] = [];
    // offsetId 表示“从该 id 往前（更早）翻”，不传则从最新消息开始
    const opts: any = { limit, filter: new Api.InputMessagesFilterVideo() };
    if (beforeId) opts.offsetId = beforeId;
    for await (const m of this.c.iterMessages(e, opts)) {
      if ((m as any).className !== "Message") continue;
      const msg = toMsg(m);
      if (msg.video) out.push(msg);
      if (out.length >= limit) break;
    }
    return out.sort((a, b) => a.id - b.id);
  }
  // 分片拉取并顺序写盘（offset 保持 512KB 对齐），避免 downloadMedia 的原生层崩溃
  async download(msg: TgMessage, outFile: string, onProgress: (d: number, t: number) => void) {
    let doc: any = (msg.raw as any)?.document;
    if (!doc) throw new Error("该消息不包含可下载的文件");
    const total = msg.video?.size || doc.size || 0;
    const fd = fs.openSync(outFile, "w");
    try {
      let dcId: number | undefined = doc.dcId;
      let written = 0;
      let timeouts = 0;
      let refreshed = false;
      while (!total || written < total) {
        const loc = new Api.InputDocumentFileLocation({ id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference, thumbSize: "" });
        let bytes: Buffer;
        try {
          bytes = await this.getFileChunk(loc, written, dcId);
        } catch (e: any) {
          const em = e?.errorMessage || "";
          if (em === "FILEREF_UPGRADE_NEEDED" || em === "FILE_REFERENCE_EXPIRED" || em === "FILE_REFERENCE_INVALID") {
            if (refreshed) throw new Error("Telegram 文件引用已失效，请刷新消息列表后重试");
            refreshed = true;
            const fresh = await this.c.getMessages((msg.raw as any).peerId, { ids: [msg.id] } as any);
            const m: any = (fresh || []).find((x: any) => x && x.id === msg.id);
            if (!m || !m.document) throw new Error("该消息已无法访问");
            doc = m.document; dcId = doc.dcId; continue;
          }
          const mm = /^FILE_MIGRATE_(\d+)$/.exec(em);
          if (mm || e?.newDc) { dcId = mm ? +mm[1] : e.newDc; continue; }
          if (em === "TIMEOUT" && ++timeouts <= 2) continue;
          throw e;
        }
        if (!bytes.length) break;
        fs.writeSync(fd, bytes);
        written += bytes.length;
        onProgress(written, total || written);
        if (bytes.length < CHUNK) break;
      }
      if (total && written < total) throw new Error(`下载不完整（${written}/${total} 字节）`);
    } finally {
      fs.closeSync(fd);
    }
  }
  // 从指定 DC 读取一段文件数据：offset 需按 512KB 对齐、limit 固定 512KB
  // （Telegram 要求 limit 为 4096 的 2 的幂倍数，且 offset % 524288 + limit 不能超过 524288）
  private async getFileChunk(loc: Api.InputDocumentFileLocation, offset: number, dcId?: number): Promise<Buffer> {
    const sender = await this.c.getSender(dcId as any);
    const req = new Api.upload.GetFile({ location: loc, offset: bigInt(offset), limit: CHUNK });
    const res: any = await this.c.invokeWithSender(req, sender);
    if (res && res.className === "upload.FileCdnRedirect") throw new Error("视频被 Telegram 分流到 CDN，暂不支持在线播放");
    return (res?.bytes || Buffer.alloc(0)) as Buffer;
  }
  async streamVideo(channelId: string, msgId: number, range?: string): Promise<TgVideoStream> {
    let msg = (await this.getMessages(channelId, [msgId])).find((m) => m.id === msgId);
    if (!msg || !msg.video) throw new Error("该消息不包含可播放的视频");
    const size = msg.video.size;
    const mime = msg.video.mime || "video/mp4";
    let start = 0, end = size - 1, status = 200;
    const r = /bytes=(\d*)-(\d*)/.exec(range || "");
    if (r) {
      status = 206;
      if (r[1]) { start = +r[1]; end = r[2] ? Math.min(+r[2], size - 1) : size - 1; }
      else if (r[2]) { start = Math.max(0, size - +r[2]); end = size - 1; }
      if (start >= size || start > end) return { status: 416, headers: { "Content-Range": `bytes */${size}` }, stream: Readable.from([]) };
    }
    const headers: Record<string, string> = {
      "Content-Type": mime, "Accept-Ranges": "bytes", "Cache-Control": "no-store",
      "Content-Length": String(end - start + 1),
    };
    if (status === 206) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;

    const self = this;
    const need = end - start + 1;
    async function* gen() {
      let doc = (msg!.raw as any).document;
      let dcId: number | undefined = doc?.dcId;
      let o = start;
      let refreshed = false;
      let timeouts = 0;
      let sent = 0;
      while (sent < need) {
        const aligned = o - (o % CHUNK);
        const loc = new Api.InputDocumentFileLocation({
          id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference, thumbSize: "",
        });
        let bytes: Buffer;
        try {
          bytes = await self.getFileChunk(loc, aligned, dcId);
        } catch (e: any) {
          const em = e?.errorMessage || "";
          if (em === "FILEREF_UPGRADE_NEEDED" || em === "FILE_REFERENCE_EXPIRED" || em === "FILE_REFERENCE_INVALID") {
            if (refreshed) throw new Error("Telegram 文件引用已失效，请刷新消息列表后重试");
            refreshed = true;
            const fresh = (await self.getMessages(channelId, [msgId])).find((m) => m.id === msgId);
            if (!fresh || !fresh.video) throw new Error("该消息已无法访问");
            msg = fresh;
            doc = (fresh.raw as any).document;
            dcId = doc?.dcId;
            continue;
          }
          const m = /^FILE_MIGRATE_(\d+)$/.exec(em);
          if (m || e?.newDc) { dcId = m ? +m[1] : e.newDc; continue; }
          if (em === "TIMEOUT" && ++timeouts <= 2) continue;
          throw e;
        }
        if (!bytes.length) return;
        const skip = o - aligned;
        const buf = skip ? bytes.subarray(skip) : bytes;
        if (!buf.length) return;
        const rest = need - sent;
        const part = buf.length > rest ? buf.subarray(0, rest) : buf;
        sent += part.length;
        o += buf.length;
        yield part;
        // 短读说明已到文件末尾
        if (bytes.length < CHUNK) return;
      }
    }
    return { status, headers, stream: Readable.from(gen(), { objectMode: false }) };
  }
  async thumbnail(channelId: string, msgId: number): Promise<Buffer> {
    const msg = (await this.getMessages(channelId, [msgId])).find((m) => m.id === msgId);
    const doc = (msg?.raw as any)?.document;
    const want = msg?.video?.thumb;
    if (!doc || !want) throw new Error("该消息不包含可用的缩略图");
    const thumb = (doc.thumbs || []).find((t: any) => t.type === want.type);
    if (!thumb) throw new Error("该消息不包含可用的缩略图");
    if (thumb.className === "PhotoStrippedSize") return strippedPhotoToJpg(thumb.bytes);
    if (thumb.className === "PhotoCachedSize") return Buffer.from(thumb.bytes);
    const loc = new Api.InputDocumentFileLocation({
      id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference, thumbSize: thumb.type,
    });
    const parts: Buffer[] = [];
    const total = Number(thumb.size);
    for (let o = 0; o < total; o += CHUNK) {
      const bytes = await this.getFileChunk(loc, o, doc.dcId);
      if (!bytes.length) break;
      parts.push(bytes);
      if (bytes.length < CHUNK) break;
    }
    return Buffer.concat(parts);
  }
}
