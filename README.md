# tg-sync-web：Telegram 频道视频同步到天翼云盘

自托管 Web 应用：用你自己的 Telegram 账号读取你关注的频道/群组，把**视频**（含相册中的视频）定时下载并上传到**天翼云盘**（cloud.189.cn）。

- Node 20 + TypeScript + Express + GramJS（`telegram` 2.26.22）+ SQLite（better-sqlite3）
- 上传使用 [gowsp/cloud189](https://github.com/gowsp/cloud189) v0.7.0 命令行（镜像构建时下载并校验 sha256）
- 单容器，数据全部在命名卷 `/data`（数据库、Telegram 会话、天翼云盘登录、临时下载目录、日志）

## 亮点：像刷抖音一样刷视频

不只是后台搬运工具，播放体验是重点：

- **两条竖屏信息流**：Telegram 频道里的视频（不用等上传完成就能看）和天翼云盘里的视频，都可以全屏上滑/下滑切换。
- **短视频手势**：单击暂停/播放，双击左半屏快退 10 秒、右半屏快进 10 秒；桌面端可用方向键 / `J` `K` 切换与暂停。
- **全屏选集 + 搜索**：播放中按 `L` 或点「☰ 选集」打开竖版缩略图列表，边播边跳。
- **随手保存**：刷 Telegram 视频时点「⬇ 保存到云盘」直接入队上传。
- **秒开缩略图**：浏览器端截首帧（自动跳过黑屏首帧），回存服务端缓存，下次直接读图。
- **边下边播**：视频流支持 HTTP Range，拖动进度条不落地到磁盘。

> 截图位置见 [OPEN_SOURCE.md](OPEN_SOURCE.md#32-截图清单建议-6-张)（发布时放入 `docs/screenshots/` 并在上方插入）。

## 相关文档

- [OPEN_SOURCE.md](OPEN_SOURCE.md)：开源发布前检查清单、隐私审计结果、截图与免责声明
- [docs/V2_PLAN.md](docs/V2_PLAN.md)：v2 规划 —— 接入天翼云盘之外的其他网盘类型

## 一、部署

需要 Docker 与 Docker Compose v2。

```bash
tar xzf tg-sync-web.tar.gz && cd tg-sync-web    # 或解压 zip
cp .env.example .env
nano .env            # 至少修改 ADMIN_PASSWORD
docker compose up -d --build
```

浏览器打开 `http://服务器IP:8181`，输入管理密码登录。

> 建议放在反向代理（Nginx/Caddy）后面并启用 HTTPS；通过 HTTPS 访问时 Cookie 会自动加 `Secure`。

### 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `ADMIN_PASSWORD` | 是 | 网页管理密码。未设置时程序拒绝启动 |
| `TG_API_ID` / `TG_API_HASH` | 否 | Telegram API 凭据；不填则在网页中填写（保存在数据卷） |
| `TZ` | 否 | 容器时区，默认 `Asia/Shanghai`（同步开始时间使用“设置”页中的时区） |
| `PORT` | 否 | 容器内监听端口，默认 8080 |
| `DATA_DIR` | 否 | 数据目录，默认 `/data` |
| `MOCK` | 否 | 仅开发测试：`1` 时使用模拟的 Telegram 与云盘 |

## 二、首次设置

1. **Telegram**（“Telegram”页）
   1. 在 <https://my.telegram.org> → *API development tools* 创建应用，得到 `api_id` 和 `api_hash`（若未在 `.env` 中提供，就在页面填写并保存）。
   2. 输入手机号（含国际区号，如 `+8613800000000`），点“发送登录码”。登录码会发到你的 Telegram App。
   3. 输入登录码；若账号开启了二步验证，再输入二步验证密码。
   4. 成功后显示账号名称。会话保存在数据卷中，可随时“退出登录”或“退出并清除 api_id/api_hash”。
   > 必须使用你本人的账号（MTProto 用户 API）。Bot Token 无法读取你关注的频道。
2. **天翼云盘**（“天翼云盘”页）：点“扫码登录”，页面显示二维码，用天翼云盘 App 扫码并在手机上确认，状态变为“已登录”。
3. **频道**（“频道”页）：点“刷新列表”获取你的频道/群组。勾选要同步的频道，可修改：
   - **开始时间**：只同步此时间之后的消息，默认当天 00:00（按设置的时区）；
   - **云盘目录**：默认 `/Telegram/<频道名>`。
   勾选后自动保存。涉及未成年人的频道显示为灰色，**不支持同步**。
4. **设置**：同步间隔（默认 120 分钟，0 = 仅手动）、并发数（默认 3）、最大文件大小（默认 4096 MB）、云盘根目录、时区、Telegram 连接方式/代理、天翼云盘代理、通知。
5. 回到“仪表盘”点“全部立即同步”，或等待定时任务（启用频道后约 30 秒内会自动开始首次同步）。

## 三、同步规则

- 每个频道只取上次处理位置（last_id）之后的新消息，只处理视频（含相册）。
- 按 Telegram 文档 ID 去重，同一视频不会重复上传。
- 上传使用“同名跳过”策略；**上传成功后**才标记完成，并删除本地临时文件。
- 文件名被云盘拒绝（敏感词等）时，自动改名为 `<消息ID>.mp4` 重试一次。
- 下载失败的消息会在下次运行时自动重试；上传失败的进入“失败列表”，可手动“重试”。
- last_id 只推进到“最早一条未完成/下载失败消息”之前，不会漏掉。
- 处理 FloodWait（等待后重试）；同一时间只会有一个同步在运行。
- 每次下载前检查磁盘剩余空间（需大于文件大小 + 200 MB）。
- 安全规则（不可关闭）：标题/用户名含未成年相关词的频道不能启用（同步时还会复查，防止频道改名）；说明文字或文件名含相关词的消息直接跳过，日志只记录消息 ID。

## 四、更新

```bash
cd tg-sync-web
# 替换为新版本代码（保留 .env）
docker compose up -d --build
```

数据在命名卷中，重建容器不会丢失。

## 五、备份与恢复数据卷

卷名一般为 `<目录名>_tgsync-data`（用 `docker volume ls` 查看）。

```bash
# 备份（建议先停止，保证 SQLite 一致）
docker compose stop
docker run --rm -v tg-sync-web_tgsync-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/tgsync-backup.tar.gz -C /data --exclude=./tmp .
docker compose start

# 恢复
docker compose down
docker run --rm -v tg-sync-web_tgsync-data:/data -v "$PWD":/backup alpine \
  sh -c "rm -rf /data/* && tar xzf /backup/tgsync-backup.tar.gz -C /data && chown -R 1000:1000 /data"
docker compose up -d
```

备份文件中包含 Telegram 会话与天翼云盘登录信息，请妥善保管。

## 六、故障排查

**查看日志**：网页“日志”页，或 `docker compose logs -f`；日志文件位于卷内 `logs/app.log`。

**Telegram 连接失败 / 很慢**
- 默认使用 TCP 直连；失败时自动回退到 WSS（经 `*.web.telegram.org` 的 443 端口）。可在“设置”中固定为 WSS。
- 服务器无法直连 Telegram 时，在“设置”中配置 **SOCKS5** 或 **MTProxy** 代理，保存后在 Telegram 页点“测试连接”。代理地址如在宿主机上，请使用宿主机局域网 IP（容器内的 `127.0.0.1` 指容器自身）。
- 注：GramJS 不支持 HTTP 代理，如只有 HTTP 代理，请改用 SOCKS5（多数代理软件同时提供）。
- 出现 `FLOOD_WAIT` 属正常限流，程序会自动等待。
- `AUTH_KEY_UNREGISTERED` / `SESSION_REVOKED`：会话失效，请在 Telegram 页退出并重新登录。

**天翼云盘访问慢 / 无法连接（服务器在境外）**
在“设置” → “天翼云盘代理”中配置 **HTTP** 或 **SOCKS5** 代理（与 Telegram 代理独立）。该代理覆盖扫码登录、列目录、创建目录、上传、在线播放（含二维码图片与视频直链）。代理地址如在宿主机上，请使用宿主机局域网 IP（容器内的 `127.0.0.1` 指容器自身）。保存后云盘连接会立即重建，常驻的文件分享服务也会重启。

**天翼云盘：`设备ID不存在，需要二次设备校验`**
天翼账号开启了“设备锁”。登录 <https://e.dlife.cn/index.do> 关闭“设备锁”，然后在“天翼云盘”页重新扫码登录。

**上传因文件名被拒绝**
天翼云盘会拒绝包含敏感词的文件名。程序已自动用 `<消息ID>.mp4` 重试一次；仍失败的会出现在失败列表，可手动重试。

**磁盘空间不足**：下载会被跳过并记录失败，下次运行自动重试。可降低并发或最大文件大小。

**“禁止保存”标签**：该频道开启了内容保护，个别情况下媒体可能无法下载。

## 七、本地开发

```bash
npm ci
npm test                         # 编译 + 单元测试
MOCK=1 ADMIN_PASSWORD=admin DATA_DIR=./data PORT=8080 npm start   # 模拟模式（需先 npm run build）
```

MOCK 模式：Telegram 登录码 `12345`；手机号以 `2` 结尾时需要二步验证，密码 `mockpass`；天翼云盘扫码约 6 秒后自动登录，“上传”的文件复制到 `data/mockcloud/`。

## 目录结构

```
src/server.ts      HTTP 服务、认证、API、SSE
src/engine.ts      同步引擎（收集 → 并发下载/上传）
src/state.ts       纯逻辑：last_id 推进、去重、并发池、FloodWait
src/safety.ts      未成年人内容过滤词表（唯一来源）
src/tg/            GramJS 客户端（TCP/WSS/代理）与 MOCK
src/cloud/         cloud189 CLI 封装与 MOCK
src/db.ts          SQLite 表结构与设置
src/tests/         单元测试
public/            前端（原生 JS，无需构建）
bin/               第三方 cloud189 CLI 说明（二进制构建时下载，不入库）
```

## 致谢

- [gowsp/cloud189](https://github.com/gowsp/cloud189)：天翼云盘 CLI（Apache-2.0）
- [GramJS](https://github.com/gram-js/gramjs)：Telegram MTProto 客户端

## 免责声明

本项目仅用于同步你有权访问的内容，请遵守所在地法律法规与 Telegram / 天翼云盘的服务条款。项目内置的未成年人相关内容的过滤规则不可关闭。作者不对使用者的同步内容与后果负责。

## 许可证

[MIT](LICENSE)
