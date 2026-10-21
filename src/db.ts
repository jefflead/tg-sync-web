import Database from "better-sqlite3";
import fs from "fs";
import path from "path";

export type DB = Database.Database;
let db: DB;

export interface Settings {
  intervalMinutes: number; concurrency: number; maxFileSizeMB: number; cloudRoot: string; timezone: string;
  transport: "tcp" | "wss"; autoFallbackWss: boolean;
  proxyType: "" | "socks5" | "mtproxy"; proxyHost: string; proxyPort: number; proxyUser: string; proxyPass: string; proxySecret: string;
  cloudProxyType: "" | "http" | "socks5"; cloudProxyHost: string; cloudProxyPort: number; cloudProxyUser: string; cloudProxyPass: string;
  webhookUrl: string; tgBotToken: string; tgBotChatId: string; notifyOnUpload: boolean; notifyOnFailure: boolean;
}
export const DEFAULT_SETTINGS: Settings = {
  intervalMinutes: 120, concurrency: 3, maxFileSizeMB: 4096, cloudRoot: "/Telegram", timezone: "Asia/Shanghai",
  transport: "tcp", autoFallbackWss: true,
  proxyType: "", proxyHost: "", proxyPort: 1080, proxyUser: "", proxyPass: "", proxySecret: "",
  cloudProxyType: "", cloudProxyHost: "", cloudProxyPort: 7890, cloudProxyUser: "", cloudProxyPass: "",
  webhookUrl: "", tgBotToken: "", tgBotChatId: "", notifyOnUpload: false, notifyOnFailure: true,
};

export function openDb(file: string): DB {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.exec(`
  CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
  CREATE TABLE IF NOT EXISTS channels (
    id TEXT PRIMARY KEY, title TEXT, username TEXT, type TEXT, noforwards INTEGER DEFAULT 0,
    enabled INTEGER DEFAULT 0, start_ts INTEGER, cloud_dir TEXT, last_id INTEGER DEFAULT 0,
    present INTEGER DEFAULT 1, updated_at TEXT, fav INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS docs (
    doc_id TEXT PRIMARY KEY, channel_id TEXT, msg_id INTEGER, name TEXT, size INTEGER, cloud_path TEXT, at TEXT);
  CREATE INDEX IF NOT EXISTS docs_at ON docs(at);
  CREATE TABLE IF NOT EXISTS pending (channel_id TEXT, msg_id INTEGER, PRIMARY KEY(channel_id, msg_id));
  CREATE TABLE IF NOT EXISTS failures (
    id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT, msg_id INTEGER, doc_id TEXT, kind TEXT, reason TEXT, at TEXT,
    UNIQUE(channel_id, msg_id));
  CREATE TABLE IF NOT EXISTS skipped (channel_id TEXT, msg_id INTEGER, reason TEXT, at TEXT, PRIMARY KEY(channel_id, msg_id));
  CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY AUTOINCREMENT, started TEXT, finished TEXT, trigger TEXT, summary TEXT);
  `);
  // 迁移：为旧库补充 fav 列
  const cols = db.prepare("PRAGMA table_info(channels)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "fav")) db.exec("ALTER TABLE channels ADD COLUMN fav INTEGER DEFAULT 0");
  return db;
}
export const getDb = () => db;

export function kvGet(k: string): string | null {
  const r = db.prepare("SELECT v FROM kv WHERE k=?").get(k) as { v: string } | undefined;
  return r ? r.v : null;
}
export function kvSet(k: string, v: string | null) {
  if (v === null) db.prepare("DELETE FROM kv WHERE k=?").run(k);
  else db.prepare("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, v);
}
export function getSettings(): Settings {
  const raw = kvGet("settings");
  return { ...DEFAULT_SETTINGS, ...(raw ? JSON.parse(raw) : {}) };
}
export function saveSettings(s: Partial<Settings>) {
  kvSet("settings", JSON.stringify({ ...getSettings(), ...s }));
}

export interface ChannelRow {
  id: string; title: string; username: string; type: string; noforwards: number; enabled: number;
  start_ts: number | null; cloud_dir: string | null; last_id: number; present: number; updated_at: string; fav: number;
}
export const listChannels = () => db.prepare("SELECT * FROM channels ORDER BY fav DESC, enabled DESC, title").all() as ChannelRow[];
export const getChannel = (id: string) => db.prepare("SELECT * FROM channels WHERE id=?").get(id) as ChannelRow | undefined;
