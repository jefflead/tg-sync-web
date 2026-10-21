import fs from "fs";
import path from "path";
import { EventEmitter } from "events";

export const bus = new EventEmitter();
bus.setMaxListeners(100);
const ring: { t: string; level: string; msg: string }[] = [];
let logFile: string | null = null;

export function initLogFile(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  logFile = path.join(dir, "app.log");
  try { if (fs.statSync(logFile).size > 20 * 1024 * 1024) fs.renameSync(logFile, logFile + ".1"); } catch {}
}
export function log(level: "info" | "warn" | "error", ...a: unknown[]) {
  const msg = a.map((x) => (x instanceof Error ? x.message : typeof x === "string" ? x : JSON.stringify(x))).join(" ");
  const e = { t: new Date().toISOString(), level, msg };
  ring.push(e);
  if (ring.length > 2000) ring.shift();
  const line = `${e.t} [${level}] ${msg}`;
  console.log(line);
  if (logFile) fs.appendFile(logFile, line + "\n", () => {});
  bus.emit("log", e);
}
export const info = (...a: unknown[]) => log("info", ...a);
export const warn = (...a: unknown[]) => log("warn", ...a);
export const error = (...a: unknown[]) => log("error", ...a);
export const recentLogs = (n = 500) => ring.slice(-n);
