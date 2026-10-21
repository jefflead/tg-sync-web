# 开源发布说明（OPEN_SOURCE）

本文档是把这个仓库公开到 GitHub 前的检查清单与说明，包含三部分：

1. 隐私 / 信息泄露审计结果与处理建议
2. 发布前必做清单（LICENSE、截图、README 等）
3. 开源后的维护约定（分支、Issue、协作）

---

## 一、这个项目是什么

**tg-sync-web** 是一个自托管的 Web 应用：用你自己的 Telegram 账号读取你关注的频道/群组，把**视频**定时下载并上传到**天翼云盘**，然后在网页里像刷抖音一样竖屏刷视频。

### 核心亮点：抖音式刷视频

项目不只是「下载 + 上传」的后台工具，播放体验是重点：

| 能力 | 说明 |
|---|---|
| **两条抖音式信息流** | ① Telegram 频道里的视频，不必等上传完成就能直接刷；② 天翼云盘里的视频，按目录直接刷 |
| **全屏竖屏滑动** | 上滑下一个、下滑上一个，手机端体验最佳；桌面端方向键 / `J` `K` 翻页，`L` 选集，`S` 保存 |
| **单击暂停、双击左右快退/快进 10 秒** | 与短视频 App 一致的手势（见 `bindQuickSeek`） |
| **全屏选集面板** | 右上角「☰ 选集」随时打开当前可播放列表（快捷键 `L`），支持搜索、竖版缩略图、滚动预取 |
| **就地保存到云盘** | 刷 Telegram 视频时点「⬇ 保存到云盘」可直接入队上传，未上传的也能先看 |
| **秒开缩略图** | 浏览器端截首帧，自动跳过黑屏首帧，回存服务端磁盘缓存（`data/thumbs/`），下次直接读图 |
| **进度条拖动 + 断点续播** | 视频流走 HTTP Range，边下边播，不落本地磁盘 |

实现位置：`public/app.js` 中的 `openReels()`、`openPicker()`、`pumpThumbs()`、`bindQuickSeek()`；流式播放接口 `GET /api/cloud/stream`、`GET /api/channels/:id/video`。

---

## 二、信息泄露审计结果

审计范围：全部 Git 历史（2 个 commit）、33 个被跟踪文件、`package-lock.json`、`.env` / `data/` 是否入库、全仓正则扫描真实姓名 / 公司 / 邮箱 / 手机号 / 凭据 / 本机路径。

### 2.1 结论速览

| 项 | 结果 | 说明 |
|---|---|---|
| 源码 / 文档中的真实姓名、公司、邮箱 | ✅ 无 | 全仓检索无命中 |
| 源码中的硬编码账号、密码、Token、api_hash | ✅ 无 | 凭据全部来自环境变量或网页填写 |
| 真实手机号 | ✅ 无 | 仅有示例号 `+8613800000000`（README、前端提示、MOCK） |
| 本机绝对路径（`C:\code\...`、`/home/...`、`/Users/...`） | ✅ 无 | 仅 `DATA_DIR` 默认值 `/data`（容器内路径） |
| `.env` 是否入库 | ✅ 否 | 在 `.gitignore` 中，从未进入历史 |
| `data/` 是否入库 | ✅ 否 | 同上；数据库、云盘登录态、日志、临时文件均未提交 |
| `package-lock.json` 私有 registry | ✅ 无 | 全部为 `registry.npmjs.org` |
| **Git 提交作者信息** | ⚠️ 需处理 | 见 2.2 |
| **本地 `data/app.db`** | ⚠️ 分发前必须排除 | 见 2.3 |
| **根目录 LICENSE** | ⚠️ 缺失 | 见 2.4 |
| GitHub 仓库地址 / 账号名（`jefflead`） | ℹ️ 公开即暴露 | 见 2.5 |

### 2.2 Git 提交作者信息（公开前必须处理）

```
$ git log --format='%h | %an <%ae> | %cn <%ce>'
c0f3c8f | 周川 <zhouchuan@ylzinfo.com> | trae-solo-agent <solo-agent@trae.ai>
1f56823 | 周川 <zhouchuan@ylzinfo.com> | trae-solo-agent <solo-agent@trae.ai>
```

- **author** 是真实姓名 + 公司邮箱，会随 commit 永久公开（GitHub 页面、`git log`、各种镜像站）。
- **committer** 是工具生成的 `trae-solo-agent <solo-agent@trae.ai>`，同样会显示。
- 仓库目前是**私有**、仅推到 `origin/main`，尚未公开，是改写历史的最佳时机。

处理方式（仓库还未被他人克隆，推荐直接在现有历史上改）：

```bash
# 1) 配置一个公开身份（建议用 GitHub noreply 邮箱，避免暴露真实邮箱）
git config user.name "jefflead"
git config user.email "12345678+jefflead@users.noreply.github.com"   # 数字为 GitHub 用户 ID

# 2) 把历史里两次提交的 author/committer 一起改写（不改内容）
git rebase -r --root --exec 'git commit --amend --no-edit --reset-author'

# 3) 核对：不应再出现真实姓名或公司邮箱
git log --format='%h | %an <%ae> | %cn <%ce>'

# 4) 强推覆盖远程（仓库私有且只有你自己，可安全执行）
git push --force-with-lease origin main
```

> 若不想动历史，替代方案：**新建一个空仓库**，把当前工作区重新做一次初始提交（这样只有 1 个干净 commit），旧仓库保留为私有备份。两种方式都建议先 `git clone` 一份本地备份。

GitHub 侧还需要做的：

- 仓库 Settings → 确认 **private 期间**不要开启 fork；
- 用公开邮箱之外的身份提交后，检查 `https://github.com/jefflead/tg-sync-web/commits` 不再显示旧作者；
- 如果历史已被搜索引擎或镜像抓取，改 history 也清不掉镜像，届时以「公开新仓库」方式发布更稳。

### 2.3 本地数据目录（不要打包分发）

`data/` 已被 `.gitignore` / `.dockerignore` 排除，但**手动压缩 zip/tar 分发时要特别小心**。本机当前内容：

| 文件 | 内容 | 敏感度 |
|---|---|---|
| `data/app.db` | `tg_api_id`、`tg_api_hash`、`tg_session`（登录会话，等价于账号令牌）、`tg_user`（账号信息） | 极高 |
| `data/app.db` 的 `channels` 表 | 你订阅的频道列表（约 90 条），等于你的**兴趣画像** | 极高（私人） |
| `data/cloud189/config.json` | 天翼云盘登录态（Cookie/Token） | 极高 |
| `data/logs/app.log` | 运行日志，含频道名、消息 ID、文件名 | 高 |
| `data/thumbs/` | 视频首帧截图缓存 | 中 |
| `data/tmp/`、`data/mockcloud/` | 临时下载、MOCK 模式文件 | 低 |

分发代码时的正确做法：

```bash
# 用 git 打包（只含被跟踪文件），不要直接压缩整个目录
git archive --format=zip -o tg-sync-web-src.zip HEAD

# 或在 GitHub 上 Releases → Source code (zip)
```

`.dockerignore` 已排除 `node_modules dist data .env *.tar.gz *.zip .git`，所以 `docker build` 也不会把数据打进去。

### 2.4 LICENSE

- 仓库**根目录没有 LICENSE**：没有 LICENSE 的仓库默认「保留所有权利」，别人无法合法使用/修改。
- `bin/LICENSE` 是第三方项目 [gowsp/cloud189](https://github.com/gowsp/cloud189) 的 Apache-2.0 协议文件，且仍是未填写的模板（`Copyright [yyyy] [name of copyright owner]`）——它是历史遗留，`bin/cloud189` 二进制本身已被 gitignore，会在镜像构建时下载。
- 依赖协议：`telegram`(MIT)、`express`(MIT)、`better-sqlite3`(MIT)、`proxy-agent`(MIT)，均与本项目协议兼容。

建议：

1. 在根目录新增 `LICENSE`（推荐 **MIT**；若希望修改者回馈，可用 Apache-2.0 或 AGPL-3.0），把年份和署名填成你公开用的名字（如 `jefflead`），**不要**写公司名。
2. 决定 `bin/LICENSE`、`bin/README.md` 的归属：这两个文件是第三方内容的说明，可以保留并在 README 致谢中说明；也可以直接删掉（`bin/` 目录本身不被跟踪，删除不影响构建）。

### 2.5 其他需要考虑的暴露面

- **仓库名 / 用户名**：`jefflead/tg-sync-web`。如果你在其他平台也用这个 ID，会形成跨平台关联。
- **README 里的部署细节**：目前没有写你的服务器 IP / 域名 / 端口映射，保持这样即可；发布截图时注意遮挡浏览器地址栏。
- **提交信息**：两条 commit message 是正常的功能描述，无个人信息。
- **`.idea/`**：被 `.gitignore` 排除，未入库，安全（可在开源前顺手从本地删掉）。

---

## 三、发布前清单

### 3.1 必做

- [ ] 处理 Git 作者信息（2.2），并确认 `git log` 干净
- [ ] 根目录新增 `LICENSE`（2.4）
- [ ] 用 `git archive` 或 GitHub Release 分发，确认压缩包内**无** `data/`、`.env`
- [ ] README 顶部补项目截图（3.2），并把「抖音式刷视频」放在第一屏
- [ ] README 增加「截图」「常见问题」「免责声明」三个小节
- [ ] 检查 `docker-compose.yml` 中无个人主机名/路径
- [ ] 确认 GitHub 仓库从 private 切到 public 后，Actions / Secrets 中没有残留凭据（当前项目未用 GitHub Actions，无需处理）

### 3.2 截图清单（建议 6 张）

按重要性排序，建议放在 README 顶部「亮点」之后：

| 序号 | 文件名（建议） | 内容 | 拍摄要点 |
|---|---|---|---|
| 1 | `docs/screenshots/reels-telegram.webp` | **抖音式刷 Telegram 视频**（全屏竖屏 + 右侧「⬇ 保存到云盘」） | 用 MOCK 模式或自己的测试频道；遮挡频道名 |
| 2 | `docs/screenshots/reels-cloud.webp` | **抖音式刷天翼云盘视频**（全屏竖屏 + 顶部选集按钮） | 用中性文件名（如 `demo-01.mp4`） |
| 3 | `docs/screenshots/picker.webp` | 选集面板（竖版缩略图 + 搜索 + 「已保存」标签） | 展示缩略图效果 |
| 4 | `docs/screenshots/channels.webp` | 频道列表（勾选、开始时间、云盘目录） | 用测试频道 |
| 5 | `docs/screenshots/dashboard.webp` | 仪表盘（同步进度、各文件状态、统计） | 同步进行中截图更生动 |
| 6 | `docs/screenshots/settings.webp` | 设置页（代理、并发、大小上限） | 可展示「天翼云盘代理」 |

截图注意事项：

- 推荐启动 MOCK 模式拍（`MOCK=1`），假数据天然不泄露，且 `src/tg/mock.ts` 与 `src/cloud/index.ts` 的 MOCK 已有演示频道和视频；
- 截图统一宽高比（建议手机竖屏 9:16 裁剪），存 `.webp` 控制体积（每张 < 200 KB）；
- 图片放 `docs/screenshots/`，README 用相对路径引用，例如：

```markdown
<p align="center">
  <img src="docs/screenshots/reels-telegram.webp" width="260" alt="抖音式刷 Telegram 视频">
  <img src="docs/screenshots/reels-cloud.webp" width="260" alt="抖音式刷天翼云盘视频">
</p>
```

### 3.3 README 需要补的内容

现有 [README.md](README.md) 是偏「部署手册」的中文文档，开源版建议调整结构：

```
# 项目名 + 一句话简介
[徽章：License / Node / Docker]
[截图：抖音式刷视频 2 张]
## 为什么有意思（抖音式刷视频 4 条要点）
## 功能特性
## 快速开始（docker compose）
## 截图
## 常见问题
## 免责声明（见下）
## 参与贡献 / 致谢
```

### 3.4 免责声明（建议原文）

> 本项目仅用于同步你有权访问的内容，请遵守所在地法律法规与 Telegram / 天翼云盘的服务条款。
> 项目内置针对未成年人相关内容的强制过滤规则（见 `src/safety.ts`），该规则不可关闭，且同步时会复查频道是否改名。
> 作者不对使用者的同步内容与后果负责。

---

## 四、开源后的维护约定

- **分支**：`main` 保持可运行（`npm test` 通过），新功能走 `feat/*`、修复走 `fix/*`。
- **提交信息**：`feat: ...` / `fix: ...` / `docs: ...` / `refactor: ...`，正文说明「为什么」。
- **Issue 模板**：至少要求提供 部署方式（Docker/裸机）、`docker compose logs` 片段、是否 MOCK 可复现；**提醒用户不要粘贴 `data/` 内容、会话、api_hash、云盘 Cookie**。
- **安全报告**：在 README 注明「请勿在公开 Issue 中贴凭据」，并给出私下联系方式（可在 GitHub 个人主页留邮箱）。
- **版本**：语义化版本；`v2` 的规划见 [docs/V2_PLAN.md](docs/V2_PLAN.md)。

---

## 五、审计方法与可复现命令

```bash
# 提交者信息
git log --all --format='%h | %an <%ae> | %cn <%ce> | %ad' --date=short

# 历史中所有出现过的路径（确认没有 .env / data）
git log --all --pretty=format: --name-only | sort -u

# 被跟踪文件清单
git ls-files

# 依赖来源检查（是否用了私有 registry）
grep -o '"resolved": "[^"]*"' package-lock.json | sort -u

# 正则扫描（姓名/公司/邮箱/手机号/凭据/本机路径）
# 在 ripgrep 中执行：
rg -n -i 'zhouchuan|ylzinfo|jefflead|周川|@qq\.com|@163\.com|@gmail\.com|C:\\code|/Users/|/home/' --glob '!node_modules' --glob '!dist'
```
