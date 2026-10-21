import { Readable } from "stream";

export interface TgChannel { id: string; title: string; username: string; type: "频道" | "群组"; noforwards: boolean }
export interface TgVideoStream { status: number; headers: Record<string, string>; stream: Readable }
export interface TgThumb { type: string; size: number; w: number; h: number }
export interface TgVideo { docId: string; fileName: string; size: number; mime: string; thumb: TgThumb | null }
export interface TgMessage { id: number; date: number; text: string; video: TgVideo | null; groupedId: string | null; raw: unknown }
export interface TgUser { id: string; name: string; username: string; phone: string }
export type SignInResult = { ok: true; user: TgUser } | { ok: false; needPassword: true; hint: string };

export interface TgClientApi {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  sessionString(): string;
  transportUsed(): string;
  sendCode(phone: string): Promise<{ phoneCodeHash: string }>;
  signIn(phone: string, phoneCodeHash: string, code: string): Promise<SignInResult>;
  checkPassword(password: string): Promise<TgUser>;
  me(): Promise<TgUser>;
  listChannels(): Promise<TgChannel[]>;
  /** 按 id 升序迭代 id > minId 且（minId=0 时）date >= startTs 的消息 */
  iterMessages(channelId: string, minId: number, startTs: number): AsyncIterable<TgMessage>;
  /** 列出频道最近的视频消息（按 id 升序），仅用于人工挑选；beforeId 传入时只取更早（id 更小）的消息，用于分页 */
  listVideos(channelId: string, limit: number, beforeId?: number): Promise<TgMessage[]>;
  getMessages(channelId: string, ids: number[]): Promise<TgMessage[]>;
  download(msg: TgMessage, outFile: string, onProgress: (done: number, total: number) => void): Promise<void>;
  /** 按 HTTP Range 流式读取视频分片，供网页在线播放 */
  streamVideo(channelId: string, msgId: number, range?: string): Promise<TgVideoStream>;
  /** 读取视频内嵌的缩略图（JPEG） */
  thumbnail(channelId: string, msgId: number): Promise<Buffer>;
}

export interface TgOptions {
  apiId: number; apiHash: string; session: string;
  transport: "tcp" | "wss"; autoFallbackWss: boolean;
  proxyType: "" | "socks5" | "mtproxy"; proxyHost: string; proxyPort: number; proxyUser: string; proxyPass: string; proxySecret: string;
}
