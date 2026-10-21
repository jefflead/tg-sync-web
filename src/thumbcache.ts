import fs from "fs";
import path from "path";
import crypto from "crypto";

// 缩略图磁盘缓存：目录不存在时懒创建；读失败按未命中处理
export function thumbCache(dir: string) {
  const fileOf = (key: string) => path.join(dir, crypto.createHash("sha1").update(key).digest("hex") + ".jpg");
  return {
    get(key: string): Buffer | null {
      try { return fs.readFileSync(fileOf(key)); } catch { return null; }
    },
    set(key: string, buf: Buffer) {
      try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(fileOf(key), buf); } catch {}
    },
  };
}
