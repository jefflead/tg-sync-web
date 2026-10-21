import path from "path";
import fs from "fs";
import { kvGet, kvSet, getSettings } from "./db";
import { CloudApi, MockCloud, RealCloud, cloudProxyUrl } from "./cloud";
import { TgClientApi } from "./tg/types";
import { MockTg } from "./tg/mock";
import { RealTg } from "./tg/real";

export const MOCK = /^(1|true|yes)$/i.test(process.env.MOCK || "");
export const DATA_DIR = path.resolve(process.env.DATA_DIR || "/data");
export const TMP_DIR = path.join(DATA_DIR, "tmp");
// 优先使用 CLOUD189_BIN 环境变量；否则若项目本地 bin/ 下存在 cloud189 可执行文件则用它，最后回退到 PATH 中的 cloud189
function resolveCloud189Bin(): string {
  if (process.env.CLOUD189_BIN) return process.env.CLOUD189_BIN;
  const root = path.join(__dirname, "..");
  for (const name of ["cloud189.exe", "cloud189"]) {
    const p = path.join(root, "bin", name);
    if (fs.existsSync(p)) return p;
  }
  return "cloud189";
}
export const CLOUD189_BIN = resolveCloud189Bin();

let cloud: CloudApi | undefined;
export function getCloud(): CloudApi {
  if (!cloud) {
    if (MOCK) cloud = new MockCloud(path.join(DATA_DIR, "mockcloud"));
    else {
      const s = getSettings();
      const proxy = cloudProxyUrl({ type: s.cloudProxyType, host: s.cloudProxyHost, port: s.cloudProxyPort, user: s.cloudProxyUser, pass: s.cloudProxyPass });
      cloud = new RealCloud(CLOUD189_BIN, path.join(DATA_DIR, "cloud189", "config.json"), proxy);
    }
  }
  return cloud;
}
/** 代理等连接参数变更后重建实例（会终止常驻 share 进程） */
export function resetCloud() { cloud?.shutdown?.(); cloud = undefined; }

export function apiCreds(): { apiId: number; apiHash: string; source: "env" | "ui" | "none" } {
  const eid = process.env.TG_API_ID, eh = process.env.TG_API_HASH;
  if (eid && eh) return { apiId: +eid, apiHash: eh, source: "env" };
  const id = kvGet("tg_api_id"), h = kvGet("tg_api_hash");
  if (id && h) return { apiId: +id, apiHash: h, source: "ui" };
  return { apiId: 0, apiHash: "", source: "none" };
}

export function newTg(session: string): TgClientApi {
  if (MOCK) return new MockTg(session);
  const c = apiCreds();
  if (!c.apiId || !c.apiHash) throw new Error("请先填写 api_id / api_hash");
  const s = getSettings();
  return new RealTg({ apiId: c.apiId, apiHash: c.apiHash, session, transport: s.transport, autoFallbackWss: s.autoFallbackWss,
    proxyType: s.proxyType, proxyHost: s.proxyHost, proxyPort: s.proxyPort, proxyUser: s.proxyUser, proxyPass: s.proxyPass, proxySecret: s.proxySecret });
}

// 共享的已登录客户端（同步与频道列表共用一个连接）
let shared: TgClientApi | null = null;
let sharedP: Promise<TgClientApi> | null = null;
export const getSession = () => kvGet("tg_session") || "";
export async function getTg(): Promise<TgClientApi> {
  if (!getSession()) throw new Error("Telegram 未登录");
  if (shared) return shared;
  if (!sharedP) sharedP = (async () => { const c = newTg(getSession()); await c.connect(); shared = c; return c; })().finally(() => { sharedP = null; });
  return sharedP;
}
export async function resetTg() { const s = shared; shared = null; if (s) await s.disconnect(); }
export function saveSession(s: string, user: unknown) { kvSet("tg_session", s); kvSet("tg_user", JSON.stringify(user)); }
export function ensureDirs() { for (const d of [DATA_DIR, TMP_DIR]) fs.mkdirSync(d, { recursive: true }); }
