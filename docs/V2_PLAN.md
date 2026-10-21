# v2 规划：多网盘后端

> 状态：规划中（未开始编码）。目标是把「天翼云盘」从硬编码变成**可插拔的存储后端**，同时保持 v1 的所有能力与现有数据可平滑迁移。

---

## 一、目标与范围

### 目标

1. **多后端并存**：同一实例可同时登录多个网盘（如天翼云盘 + 阿里云盘 + 本地/NAS），不同频道可指定落到不同后端。
2. **一致性能力**：所有后端都实现「登录 / 建目录 / 上传 / 列目录 / 流式播放」5 个核心能力；不具备的能力显式降级（见第四节）。
3. **零破坏升级**：v1 的数据库、设置、登录态在升级后继续可用；默认后端仍是天翼云盘。
4. **易扩展**：新增一个后端 = 新增一个文件 + 一行注册，不改动引擎与业务代码。

### 不在本次范围

- 双向同步 / 去重合并（只做「上传到某个后端」）。
- 网盘之间的转存、迁移工具（可作为 v2.x）。
- 用户体系与多租户（仍是单管理员自托管）。

---

## 二、现状与改造点

v1 已经预留了接口抽象，扩展成本比想象中低。

### 2.1 现有抽象

[src/cloud/index.ts](src/cloud/index.ts) 中的 `CloudApi` 就是 v2 的契约：

```ts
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
```

`RealCloud`（cloud189 CLI）与 `MockCloud`（本地文件系统）已经证明这套接口足够用。

### 2.2 需要改的地方（逐文件）

| 文件 | 现状 | v2 改造 |
|---|---|---|
| [src/cloud/index.ts](src/cloud/index.ts) | `CloudApi` + `RealCloud` + `MockCloud` 全在一个文件 | 拆成 `src/cloud/types.ts`（契约）、`src/cloud/cloud189.ts`、`src/cloud/mock.ts`、`src/cloud/registry.ts`；`index.ts` 只做 re-export |
| [src/ctx.ts](src/ctx.ts) | `getCloud()` 单例，`resolveCloud189Bin()` 硬编码 cloud189 | `getCloud(id = 默认后端)`，按后端缓存实例（`Map<string, CloudApi>`）；`resetCloud(id?)` 单个或全部重建 |
| [src/db.ts](src/db.ts) | `Settings` 里是扁平的 `cloudProxy*`；`docs` 表无后端字段 | 新增 `backends` 表 + `Settings.cloudRoot` 语义调整；`docs` 增 `backend` 列；迁移见第五节 |
| [src/engine.ts](src/engine.ts) | `getCloud()`；两处硬编码 `throw new Error("天翼云盘未登录")`（第 61、270 行） | `getCloud(ch.backend)`；错误信息改用后端的 `displayName`，如 `` `${cloud.displayName} 未登录` `` |
| [src/server.ts](src/server.ts) | `/api/cloud/*` 单后端 | 新增 `/api/backends` 管理；`/api/cloud/*` 保留并接受 `?backend=`（默认后端），保证前端与 v1 兼容 |
| [public/app.js](public/app.js), [public/index.html](public/index.html) | 「天翼云盘」页、标题写死天翼 | 「云盘」页顶部加后端切换；标题/导航文案泛化为「云盘」，具体名称由后端 `displayName` 提供 |
| [Dockerfile](Dockerfile) | 只装 cloud189 | 按启用的后端安装对应 CLI / 依赖（见 6.2 体积策略） |

---

## 三、数据结构设计

### 3.1 后端实例表（新增）

```sql
CREATE TABLE IF NOT EXISTS backends (
  id          TEXT PRIMARY KEY,   -- 后端实例 ID，如 'default'、'ali1'
  type        TEXT NOT NULL,      -- 后端类型，如 'cloud189'、'aliyun'、'local'
  name        TEXT NOT NULL,      -- 显示名，如 '天翼云盘（主）'
  config      TEXT NOT NULL,      -- JSON：非敏感配置（根目录、CLI 路径、自定义参数）
  proxy       TEXT,               -- JSON：{ type, host, port, user, pass }，与 Telegram 代理独立
  enabled     INTEGER DEFAULT 1,
  created_at  TEXT
);
```

登录态**不入库**：仍放在 `data/backends/<id>/` 下的后端私有文件（如 cloud189 的 `config.json`、阿里云盘的 token 文件），这样 v1 的 `data/cloud189/config.json` 只需迁移目录。

### 3.2 频道绑定后端

```sql
ALTER TABLE channels ADD COLUMN backend TEXT;   -- NULL = 使用默认后端
```

- `channels.cloud_dir` 语义不变，仍是**该后端内**的路径。
- 频道列表接口返回 `backend`，前端在「云盘目录」旁显示后端名，并提供下拉选择。

### 3.3 已上传记录

```sql
ALTER TABLE docs ADD COLUMN backend TEXT;       -- v1 数据迁移后填 'default'
```

`docs.doc_id` 是 Telegram 文档 ID，**全局唯一**，所以去重仍然是全局的：同一个视频默认只会上传到一处。若允许「一个视频存多份」到多个后端，需要把主键改为 `(doc_id, backend)`——**v2 先不做**，保持去重语义不变，避免复杂度。

### 3.4 设置项

`Settings` 变更（[src/db.ts](src/db.ts)）：

```ts
// 新增
defaultBackend: string;            // 默认 'default'
// 保留但语义收窄：仅作为「默认后端」的根目录（v1 兼容）
cloudRoot: string;
// 迁移后废弃（保留读取，不再写）：cloudProxyType/Host/Port/User/Pass
```

代理配置从 `Settings` 迁到 `backends.proxy`：v1 的 5 个 `cloudProxy*` 字段在迁移时写入 `default` 后端的 `proxy` 字段，读取时若 `backends` 行不存在则回退读取旧字段（双读、单写）。

---

## 四、接口契约 v2

### 4.1 后端能力声明

新增**可选**能力与静态元信息，避免所有后端被迫实现用不到的方法：

```ts
export interface BackendMeta {
  type: string;               // 'cloud189' | 'aliyun' | 'local' | ...
  displayName: string;        // 界面上显示的名字
  authMode: "qr" | "token" | "password" | "none";
  caps: {
    stream: boolean;          // 支持 HTTP Range 流式播放
    thumbnail: boolean;       // 后端自带缩略图
    rename: boolean;          // 支持服务端改名/移动
    share: boolean;           // 支持生成分享链接
  };
}

export interface CloudApi {
  readonly meta: BackendMeta;
  // ---- 认证 ----
  isLoggedIn(): Promise<{ loggedIn: boolean; detail: string }>;
  startQr?(): void;                        // authMode = qr
  qrStatus?(): QrStatus;
  fetchQrImage?(): Promise<{ type: string; body: Buffer }>;
  loginWithToken?(token: string): Promise<void>;   // authMode = token
  logout(): Promise<void>;
  // ---- 文件 ----
  mkdir(p: string): Promise<void>;
  upload(file: string, destPath: string, progress?: (pct: number) => void): Promise<UploadResult>;
  list(p: string): Promise<CloudListing>;
  stream(p: string, range?: string): Promise<OpenStream>;   // caps.stream = false 时抛「不支持在线播放」
  shutdown?(): void;
}
```

**统一错误语义**：不再用字符串判断，`upload` 失败时 `UploadResult` 增加 `reason: "name_rejected" | "quota" | "auth" | "network" | "unknown"`，引擎据 `name_rejected` 决定是否改名重试（替代现在无条件重试一次的做法）。

### 4.2 注册表

```ts
// src/cloud/registry.ts
export type BackendFactory = (inst: BackendInstance) => CloudApi;
const factories = new Map<string, BackendFactory>();

export function registerBackend(type: string, f: BackendFactory) { factories.set(type, f); }
export function createBackend(inst: BackendInstance): CloudApi {
  const f = factories.get(inst.type);
  if (!f) throw new Error(`未知的云盘类型：${inst.type}`);
  return f(inst);
}
```

内置注册（`src/cloud/index.ts`）：

```ts
registerBackend("cloud189", (i) => new Cloud189({ bin: resolveBin("cloud189"), configPath: ..., proxyUrl: proxyOf(i) }));
registerBackend("local",    (i) => new LocalFs(i.config.root));   // 复用现在的 MockCloud 逻辑，去掉登录/MOCK 语义
if (MOCK) registerBackend("mock", () => new MockCloud(...));
```

---

## 五、迁移方案（v1 → v2）

启动时在 `openDb()` 之后执行一次幂等迁移（新增 `schema_version` 到 `kv`）：

1. `ALTER TABLE channels ADD COLUMN backend TEXT`（已存在则跳过，沿用 v1 的 `PRAGMA table_info` 判断法）。
2. `ALTER TABLE docs ADD COLUMN backend TEXT`，并 `UPDATE docs SET backend='default' WHERE backend IS NULL`。
3. 建 `backends` 表；若为空，插入一条：
   ```json
   { "id": "default", "type": "cloud189", "name": "天翼云盘", "enabled": 1,
     "proxy": { "type": "<旧 cloudProxyType>", "host": "...", ... } }
   ```
4. 登录态目录迁移：`data/cloud189/config.json` → `data/backends/default/config.json`（`fs.rename`，已存在则跳过）。
5. 缩略图缓存键加后端前缀：旧键 `cloud:<path>` → 新键 `<backendId>:<path>`。由于 `thumbCache` 用 sha1 命名，直接换前缀会让旧缓存失效（可接受，会重新截帧）；也可启动时按旧键批量重命名。
6. 写入 `kv.schema_version = 2`；迁移失败不阻断启动，但要 `warn` 并保持 v1 行为（只使用 `default`）。

回滚：v2 增加了列与表，v1 代码读取旧表结构不受影响（多余列/表会被忽略），因此**降级只需换回镜像**，数据不丢。

---

## 六、后端候选与差异

### 6.1 首批候选

| 后端 | 接入方式 | 认证 | 流式播放 | 难度 | 备注 |
|---|---|---|---|---|---|
| **cloud189**（已实现） | cloud189 CLI（spawn） | 扫码 | ✅ 常驻 share 进程 + 302 直链 | — | v1 现状 |
| **local / NAS** | 文件系统 / WebDAV | 无 | ✅ | 低 | 复用 `MockCloud` 逻辑；适合作为第二个后端打通全链路 |
| **aliyun（阿里云盘）** | [aliyunpan](https://github.com/tickstep/aliyunpan) CLI 或 HTTP API | 扫码 / refresh_token | ✅ 直链 | 中 | 与 cloud189 同构，最适合验证抽象是否干净 |
| **115** | 115 开放平台 / 第三方 CLI | Cookie / 扫码 | ✅ | 中 | 有频率限制，需要退避 |
| **OneDrive / Google Drive** | 官方 HTTP API + OAuth | OAuth | ⚠️ 需代理或临时直链过期 | 中高 | 境外服务，需单独配置代理（已有 `backends.proxy`） |
| **S3 兼容（MinIO / R2）** | AWS SDK | AK/SK | ✅ 预签名 URL | 中 | 适合自建；`list` 为扁平 key，需要模拟目录 |

### 6.2 打包与体积

- `Dockerfile` 现有多阶段构建 + sha256 校验模式延续，但**按后端分构建参数**：
  ```dockerfile
  ARG BACKENDS="cloud189"
  ```
  只下载启用的 CLI，避免镜像里塞 5 个二进制。
- 纯 HTTP 后端（S3、OneDrive）不需要外部二进制，直接 `npm` 依赖。
- 也支持「运行时挂载」：`data/bin/<backend>/` 放入可执行文件，优先级高于镜像内路径（沿用 `CLOUD189_BIN` 的思路）。

### 6.3 能力差异对前端的影响

| 差异 | 处理方式 |
|---|---|
| 无流式播放（`caps.stream=false`） | 「云盘视频」页显示「该后端不支持在线播放，仅可下载」，禁掉抖音式浏览入口 |
| 无缩略图接口 | 继续用浏览器端截帧（现状不依赖后端缩略图），无需改动 |
| 认证方式不同 | 「云盘」页按 `authMode` 渲染扫码 / Token 输入 / AK-SK 表单 |
| 路径分隔/大小写 | 后端内部统一转成 `/a/b/c` 规范路径，`cloudPath()` 校验保持不变 |
| 上传大小限制 | 后端声明 `maxFileSizeMB`，引擎取 `min(设置值, 后端上限)` |

---

## 七、API 设计

### 7.1 新增/调整的接口

```
GET    /api/backends                 列出后端实例（不含敏感字段）+ 各自登录态
POST   /api/backends                 新增后端 { type, name, config, proxy }
PATCH  /api/backends/:id             修改（name/config/proxy/enabled）
DELETE /api/backends/:id             删除（要求无频道引用；登录态目录一并清理）
POST   /api/backends/:id/login       authMode=qr 时启动扫码；token 方式 body 传 token
GET    /api/backends/:id/login       { state, url, message }
GET    /api/backends/:id/login.img   二维码图片
POST   /api/backends/:id/logout
GET    /api/backends/:id/list?path=  列目录（前端统一走这个）
GET    /api/backends/:id/stream?path= 流式播放（Range 透传）
GET/POST /api/backends/:id/thumb     缩略图缓存读写
```

### 7.2 v1 兼容层

`/api/cloud`、`/api/cloud/qr`、`/api/cloud/qr-status`、`/api/cloud/qr.img`、`/api/cloud/logout`、`/api/cloud/list`、`/api/cloud/stream`、`/api/cloud/thumb` 全部保留为**默认后端的别名**（内部转发到 `/api/backends/:defaultId/*`）。这样可以：

- 先发后端抽象（内部改动），前端继续用 v1 接口；
- 前端再切到新接口，最后考虑是否移除别名（建议至少保留一个 minor 版本）。

---

## 八、前端改造

1. **导航**：「天翼云盘」→「云盘」，页面内顶部放后端下拉（`<select>`），选中项存 `localStorage`。
2. **仪表盘**：`cloud.loggedIn` 卡片改为按后端列出 `名称 · 已登录/未登录`，未登录的给跳转链接。
3. **视频页**：目录浏览与抖音式浏览的 URL 都带上当前后端；缩略图 key 加后端前缀。
4. **频道页**：每个频道行增加「后端」下拉，未选择时显示「默认（天翼云盘）」。
5. **设置页**：「天翼云盘代理」改名为「云盘代理」，并移入各后端的配置卡片；全局设置只留默认后端与根目录。
6. **文案**：`public/index.html` 的 `<title>`、`.brand`、`login.html` 中的产品名改为通用名（如「TG 云同步」），后端名动态渲染。

---

## 九、里程碑

| 阶段 | 内容 | 验收标准 |
|---|---|---|
| **M1 抽象** | 拆 `types.ts` / `registry.ts`；`ctx` 支持多实例；`backends` 表 + 迁移；v1 接口保留 | v1 全部测试通过；`docker compose up` 后行为与 v1 完全一致 |
| **M2 第二后端** | 实现 `local`（文件系统）后端，端到端跑通上传 + 抖音式播放 | 同一频道切到 `local` 后端可同步、可在线播放 |
| **M3 前端多后端** | 云盘页后端切换、频道绑定后端、设置页重构 | 界面上可管理 2 个后端且互不干扰 |
| **M4 第一个真实网盘** | `aliyun` 或 `115`（选社区 CLI 成熟的） | 扫码登录、上传、流式播放、失败重试全部可用 |
| **M5 打磨** | 能力降级 UI、错误 `reason` 细分、文档与截图 | README 增加「支持的网盘」表；新增后端文档 `docs/ADD_BACKEND.md` |

---

## 十、测试策略

- **契约测试**：一份 `CloudApi` 通用用例（登录 → mkdir → upload → list → stream(Range) → 重名跳过 → 非法路径），对所有注册的后端跑一遍；`local` 与 `mock` 在 CI 跑，真实网盘手动触发。
- **引擎测试**：沿用 `MOCK`（[src/tests/engine.test.ts](src/tests/engine.test.ts)），新增「两个频道绑定不同后端」的用例，断言 `docs.backend` 正确。
- **迁移测试**：用一个 v1 结构的 SQLite 样本库启动，断言迁移后 `channels.backend IS NULL`、`docs.backend='default'`、`backends` 有 `default` 行。
- **回归**：`npm test`（编译 + 单测）作为合并前必过项。

---

## 十一、风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 第三方 CLI 接口不稳定 / 停止维护 | 后端不可用 | 后端按类型隔离，单个后端损坏不影响其他；记录 CLI 版本并固定（现 Dockerfile 已固定 v0.7.0 + sha256） |
| 网盘风控（频控、封号） | 上传失败 | 每后端独立并发上限与退避；`UploadResult.reason` 区分 `quota`/`auth`；不要共用一个账号高频跑多后端 |
| 流式播放实现差异大 | 抖音式浏览体验不一致 | `caps.stream` 显式声明，不支持就降级为下载；播放器本身不变 |
| 配置项膨胀 | 设置页难用 | 代理/根目录等**下放到后端实例**，全局设置只保留跨后端项 |
| 迁移出错导致登录态丢失 | 用户重新扫码 | 迁移前自动备份 `data/app.db` 与登录态目录到 `data/backup-v1-<ts>/`；迁移失败保持 v1 路径可用 |

---

## 十二、开工顺序（建议）

1. 建 `docs/ADD_BACKEND.md` 骨架（先写文档，逼着接口定清楚）。
2. 拆 `src/cloud/`，不改任何行为，跑通测试（M1）。
3. 写 `local` 后端 + 契约测试（M2），此时抽象里的坑会集中暴露。
4. 迁移 + 前端多后端（M1/M3 交叉）。
5. 接第一个真实网盘（M4）。

> 一句话总结：**v2 的关键不是「多支持几个网盘」，而是把 `CloudApi` 从「够用一个后端」变成「能容纳差异」的契约。**
