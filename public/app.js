"use strict";
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtSize = (b) => { b = +b || 0; const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0; while (b >= 1024 && i < 4) { b /= 1024; i++; } return b.toFixed(i ? 1 : 0) + " " + u[i]; };
const fmtTime = (t) => (t ? new Date(t).toLocaleString("zh-CN", { hour12: false }) : "-");
function toast(msg, err) { const d = document.createElement("div"); d.textContent = msg; if (err) d.className = "e"; $("#toast").appendChild(d); setTimeout(() => d.remove(), err ? 6000 : 3000); }
async function api(path, opt = {}) {
  const r = await fetch("/api" + path, { method: opt.method || "GET", headers: { "content-type": "application/json", "x-requested-with": "tgsw" }, body: opt.body ? JSON.stringify(opt.body) : undefined });
  if (r.status === 401) { location.href = "/login"; throw new Error("未登录"); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "请求失败 " + r.status);
  return j;
}
const post = (p, b) => api(p, { method: "POST", body: b || {} });
async function act(fn, okMsg) { try { const r = await fn(); if (okMsg) toast(okMsg); return r; } catch (e) { toast(e.message, true); } }

let live = { status: null, logs: [] };
let timers = [];
let closeReels = null;
let closeModal = null;
let closePicker = null;
const views = {};
function route() {
  timers.forEach(clearInterval); timers = [];
  if (closePicker) closePicker();
  if (closeReels) closeReels();
  if (closeModal) closeModal();
  if (thumbObs) { thumbObs.disconnect(); thumbObs = null; }
  const name = (location.hash || "#dashboard").slice(1);
  document.querySelectorAll("nav a").forEach((a) => a.classList.toggle("on", a.getAttribute("href") === "#" + name));
  (views[name] || views.dashboard)($("#view"));
}
window.addEventListener("hashchange", route);

// ---------- SSE ----------
function connectSSE() {
  const es = new EventSource("/api/events");
  es.addEventListener("status", (e) => { live.status = JSON.parse(e.data); if (views.onStatus) views.onStatus(live.status); });
  es.addEventListener("log", (e) => { const l = JSON.parse(e.data); live.logs.push(l); if (live.logs.length > 2000) live.logs.shift(); if (views.onLog) views.onLog(l); });
  es.onerror = () => {};
}

// ---------- 仪表盘 ----------
views.dashboard = async (el) => {
  el.innerHTML = `<div class="grid" id="cards"></div>
  <div class="card"><div class="row"><h3 class="sp">当前运行</h3><button class="primary" id="syncAll">全部立即同步</button><button class="danger" id="stop">停止</button></div><div id="run"></div></div>
  <div class="card"><div class="row"><h3 class="sp">失败列表</h3></div><div id="fails"></div></div>
  <div class="card"><h3>最近上传</h3><div id="hist"></div></div>
  <div class="card"><h3>运行记录</h3><div id="runs"></div></div>`;
  $("#syncAll").onclick = () => act(() => post("/sync"), "已开始同步");
  $("#stop").onclick = () => act(() => post("/stop"), "已请求停止");
  const [tg, cloud, st, chs] = await Promise.all([api("/tg"), api("/cloud"), api("/status"), api("/channels")]);
  const en = chs.channels.filter((c) => c.enabled).length;
  const next = st.intervalMinutes && st.lastRunAt ? fmtTime(st.lastRunAt + st.intervalMinutes * 60000) : "-";
  $("#cards").innerHTML = `
   <div class="card"><div class="muted">Telegram</div><div class="stat ${tg.loggedIn ? "ok" : "err"}">${tg.loggedIn ? "已登录" : "未登录"}</div><div>${esc(tg.user?.name || "")} ${tg.user?.username ? "@" + esc(tg.user.username) : ""}</div></div>
   <div class="card"><div class="muted">天翼云盘</div><div class="stat ${cloud.loggedIn ? "ok" : "err"}">${cloud.loggedIn ? "已登录" : "未登录"}</div></div>
   <div class="card"><div class="muted">同步中的频道</div><div class="stat">${en}</div><div class="muted">共 ${chs.channels.length} 个</div></div>
   <div class="card"><div class="muted">上次运行 / 下次计划</div><div>${fmtTime(st.lastRunAt || null)}</div><div class="muted">下次：${next}</div></div>`;
  views.onStatus = renderRun; renderRun(live.status || st.status);
  loadLists();
  timers.push(setInterval(loadLists, 15000));
};
let lastRunning = null;
function renderRun(s) {
  const el = $("#run"); if (!el || !s) return;
  if (lastRunning === true && !s.running) loadLists();
  lastRunning = s.running;
  const st = s.stats || {};
  el.innerHTML = `<p><b>${s.running ? "运行中" : "空闲"}</b>　${esc(s.phase)}　${s.trigger ? `<span class="muted">触发：${esc(s.trigger)}</span>` : ""}　<span class="muted">开始 ${fmtTime(s.startedAt)}${s.finishedAt ? "，结束 " + fmtTime(s.finishedAt) : ""}</span></p>
  <p class="muted">新视频 ${st.found || 0}　已上传 ${st.uploaded || 0}　安全过滤 ${st.skippedSafety || 0}　超大跳过 ${st.tooBig || 0}　失败 ${st.failed || 0}　${fmtSize(st.bytes)}${s.running ? `　队列剩余 ${Math.max(0, s.queued)} / ${s.total}` : ""}</p>
  ${s.files && s.files.length ? `<table><tr><th>频道</th><th>消息</th><th>文件</th><th>大小</th><th>状态</th><th>进度</th></tr>${s.files.filter((f) => f.state !== "排队").concat(s.files.filter((f) => f.state === "排队").slice(0, 20)).map((f) => `<tr><td>${esc(f.channel)}</td><td>${f.msgId}</td><td>${esc(f.name)}</td><td>${fmtSize(f.size)}</td><td>${esc(f.state)}</td><td><div class="bar"><i style="width:${f.pct}%"></i></div>${f.pct}%</td></tr>`).join("")}</table>` : ""}`;
}
async function loadLists() {
  const [h, f, r] = await Promise.all([api("/history?limit=30"), api("/failures"), api("/runs")]);
  if (!$("#hist")) return;
  $("#hist").innerHTML = h.length ? `<table><tr><th>文件名</th><th>频道</th><th>大小</th><th>时间</th><th>云盘路径</th></tr>${h.map((x) => `<tr><td>${esc(x.name)}</td><td>${esc(x.channel)}</td><td>${fmtSize(x.size)}</td><td>${fmtTime(x.at)}</td><td class="muted">${esc(x.cloud_path)}</td></tr>`).join("")}</table>` : `<p class="muted">暂无</p>`;
  $("#fails").innerHTML = f.length ? `<table><tr><th>频道</th><th>消息</th><th>类型</th><th>原因</th><th>时间</th><th></th></tr>${f.map((x) => `<tr><td>${esc(x.channel)}</td><td>${x.msg_id}</td><td>${x.kind === "download" ? '<span class="tag">下载（下次自动重试）</span>' : '<span class="tag red">上传</span>'}</td><td class="muted" style="max-width:380px;word-break:break-all">${esc(x.reason)}</td><td>${fmtTime(x.at)}</td><td class="row"><button data-r="${x.id}">重试</button><button data-d="${x.id}" class="danger">忽略</button></td></tr>`).join("")}</table>` : `<p class="muted">没有失败项</p>`;
  $("#fails").querySelectorAll("[data-r]").forEach((b) => (b.onclick = () => act(async () => { const r = await post(`/failures/${b.dataset.r}/retry`); toast(r.queued); loadLists(); })));
  $("#fails").querySelectorAll("[data-d]").forEach((b) => (b.onclick = () => act(async () => { await api(`/failures/${b.dataset.d}`, { method: "DELETE" }); loadLists(); })));
  $("#runs").innerHTML = r.length ? `<table><tr><th>开始</th><th>结束</th><th>触发</th><th>结果</th></tr>${r.slice(0, 10).map((x) => `<tr><td>${fmtTime(x.started)}</td><td>${fmtTime(x.finished)}</td><td>${esc(x.trigger)}</td><td class="muted">${esc(x.summary || "运行中")}</td></tr>`).join("")}</table>` : `<p class="muted">暂无</p>`;
}

// ---------- 频道 ----------
views.channels = async (el) => {
  el.innerHTML = `<div class="card"><div class="row chrow"><h3 class="sp">频道 / 群组</h3><span class="muted" id="ref"></span><button id="refresh">刷新列表</button><button class="primary" id="syncAll">全部立即同步</button></div>
  <p class="muted">★ 收藏用于标记关注；勾选「自动同步」后按开始时间自动同步；点「查看消息」可弹窗浏览视频、全屏滑动播放并手动挑选保存到云盘。修改开始时间若要对已同步过的频道生效，请勾选「重置进度」。</p><div id="list">加载中…</div></div>`;
  $("#refresh").onclick = () => act(async () => { $("#refresh").disabled = true; try { const r = await post("/channels/refresh"); toast(`已刷新：${r.count} 个`); await load(); } finally { $("#refresh").disabled = false; } });
  $("#syncAll").onclick = () => act(() => post("/sync"), "已开始同步");
  async function load() {
    const { channels: all, refreshedAt } = await api("/channels");
    const channels = all.filter((c) => !c.noforwards);
    $("#ref").textContent = refreshedAt ? "上次刷新 " + fmtTime(refreshedAt) : "尚未获取，请点击刷新列表";
    if (!channels.length) { $("#list").innerHTML = `<p class="muted">暂无频道。请先完成 Telegram 登录，然后点击“刷新列表”。</p>`; return; }
    $("#list").innerHTML = `<table><tr class="chead"><th>收藏</th><th>自动同步</th><th>名称</th><th>类型</th><th>开始时间</th><th>云盘目录</th><th>状态</th><th></th></tr>${channels.map((c) => c.blocked
      ? `<tr class="blocked" title="${esc(c.blockReason)}"><td class="c-fav" colspan="2"><input type="checkbox" disabled></td><td class="c-name">${esc(c.title)}<div class="muted">${c.username ? "@" + esc(c.username) : ""}</div></td><td class="c-type">${esc(c.type)}</td><td class="c-start" colspan="3"><span class="tag grey">${esc(c.blockReason)}</span></td><td class="c-act"></td></tr>`
      : `<tr data-id="${esc(c.id)}"><td class="c-fav" data-label="收藏"><input type="checkbox" class="fav" ${c.fav ? "checked" : ""} title="收藏"></td><td class="c-en" data-label="自动同步"><input type="checkbox" class="en" ${c.enabled ? "checked" : ""}></td><td class="c-name" data-label="名称">${esc(c.title)}<div class="muted">${c.username ? "@" + esc(c.username) : ""}${c.present ? "" : ' <span class="tag red">已不在对话列表</span>'}</div></td>
        <td class="c-type" data-label="类型">${esc(c.type)}</td>
        <td class="c-start" data-label="开始时间"><input type="datetime-local" class="st" value="${esc(c.start)}"><label class="muted c-rs"><input type="checkbox" class="rs"> 重置进度</label></td>
        <td class="c-dir" data-label="云盘目录"><input type="text" class="dir" value="${esc(c.cloud_dir)}"></td>
        <td class="c-stat" data-label="状态">已传 ${c.uploaded}${c.failures ? `<br><span class="err">失败 ${c.failures}</span>` : ""}<br>last_id ${c.last_id}</td>
        <td class="c-act row"><button class="save">保存</button><button class="view">查看消息</button><button class="sync" ${c.enabled ? "" : "disabled"}>立即同步</button></td></tr>`).join("")}</table>`;
    $("#list").querySelectorAll("tr[data-id]").forEach((tr) => {
      const id = tr.dataset.id;
      const title = $(".en", tr) ? tr.children[2].textContent.trim() : "";
      const save = () => act(async () => { await api(`/channels/${id}`, { method: "PUT", body: { enabled: $(".en", tr).checked, fav: $(".fav", tr).checked, start: $(".st", tr).value, cloud_dir: $(".dir", tr).value, resetProgress: $(".rs", tr).checked } }); await load(); }, "已保存");
      $(".save", tr).onclick = save; $(".en", tr).onchange = save; $(".fav", tr).onchange = save;
      $(".sync", tr).onclick = () => act(() => post(`/channels/${id}/sync`), "已开始同步该频道");
      $(".view", tr).onclick = () => openViewer(id, title);
    });
  }
  async function openViewer(id, title) {
    if (closeModal) closeModal();
    const ov = document.createElement("div");
    ov.className = "modal";
    ov.innerHTML = `<div class="modal-box"><div class="row modal-head"><h3 class="sp">消息列表：${esc(title)}</h3><button class="primary" id="vsave" disabled>保存选中文件</button><button id="vreels" disabled>滑动浏览（抖音式）</button><span class="muted" id="vcount"></span><button class="mclose" title="关闭（Esc）">✕</button></div>
      <p id="vmsg" class="muted">加载中…</p><div class="modal-body" id="vbody"></div></div>`;
    document.body.appendChild(ov);
    document.body.style.overflow = "hidden";
    const close = () => { if (closePicker) closePicker(); document.removeEventListener("keydown", onKey); ov.remove(); document.body.style.overflow = ""; closeModal = null; };
    // 抖音式浏览叠在弹窗之上时，Esc 只关闭 Reels，不连弹窗一起关
    const onKey = (e) => { if (e.key === "Escape" && !document.querySelector(".reels")) close(); };
    closeModal = close;
    document.addEventListener("keydown", onKey);
    $(".mclose", ov).onclick = close;
    ov.onclick = (e) => { if (e.target === ov) close(); };
    const body = $("#vbody", ov), msgEl = $("#vmsg", ov);
    // 分页：每页 50 条（含缩略图请求，太多会卡），「加载更多」用已加载的最小消息 id 作 beforeId
    const PAGE = 50;
    let items = [], playlist = [], hasMore = false, loading = false;
    const saveTip = (r) => (r.queued ? `已加入保存队列（前面还有 ${r.position} 个任务），会自动开始` : `已开始保存 ${r.count} 个文件，可在仪表盘查看进度`);
    const markSaved = (mid, queued) => {
      const x = items.find((it) => it.id === mid);
      if (x) { if (queued) x.queuedSave = true; else x.uploaded = true; }
      const tr = body.querySelector(`tr[data-mid="${mid}"]`);
      if (!tr) return;
      const tags = $(".tags", tr);
      if (tags && queued && !/排队中/.test(tags.textContent)) tags.insertAdjacentHTML("afterbegin", '<span class="tag grey">排队中</span> ');
      if (tags && !queued && !/已上传/.test(tags.textContent)) tags.insertAdjacentHTML("afterbegin", '<span class="tag green">已上传</span> ');
      const qb = $(".qs", tr);
      if (qb) { qb.disabled = true; qb.textContent = queued ? "排队中" : "已保存"; }
    };
    const rowHtml = (x) => {
      const tags = [x.uploaded ? '<span class="tag green">已上传</span>' : "", x.safety ? '<span class="tag red">安全过滤</span>' : "", x.ad ? `<span class="tag" title="${esc(x.adReason)}">广告</span>` : ""].filter(Boolean).join(" ");
      const dis = x.uploaded || x.safety;
      const off = x.ad;
      const thumb = `<span class="thumb-wrap">${x.thumb ? `<img class="thumb" loading="lazy" src="/api/channels/${id}/thumb?msg=${x.id}" alt="">` : `<span class="thumb empty">无</span>`}<i class="thumb-play"></i></span>`;
      return `<tr data-mid="${x.id}"${off ? ' data-ad="1"' : ""}><td><input type="checkbox" class="pick" ${dis || off ? "" : "checked"} ${dis ? "disabled" : ""}></td><td>${thumb}</td><td>${x.id}</td><td>${esc(x.fileName || x.id + ".mp4")}</td><td>${fmtSize(x.size)}</td><td>${fmtTime(x.date * 1000)}</td><td class="muted" style="max-width:320px;word-break:break-word">${esc(x.text)}</td><td class="tags">${tags}</td><td class="row" style="gap:6px;flex-wrap:nowrap"><button class="play" ${x.safety ? "disabled" : ""}>播放</button><button class="qs" ${x.uploaded || x.safety ? "disabled" : ""}>${x.uploaded ? "已保存" : "保存"}</button></td></tr>`;
    };
    // 表头固定，行按页追加，避免一次渲染太多行 + 缩略图请求
    body.innerHTML = `<table><thead><tr><th><input type="checkbox" id="call"></th><th>预览</th><th>消息</th><th>文件</th><th>大小</th><th>时间</th><th>说明</th><th>标记</th><th>操作</th></tr></thead><tbody></tbody></table>
      <div class="row" style="justify-content:center;padding:10px 0"><button id="vmore" hidden>加载更多</button><span class="muted" id="vend" hidden>已经到底了</span></div>`;
    const tbody = $("tbody", body), moreBtn = $("#vmore", body), endEl = $("#vend", body);
    const picks = () => [...tbody.querySelectorAll("tr[data-mid]")].filter((tr) => $(".pick", tr).checked);
    const upd = () => {
      const n = picks().length;
      $("#vcount", ov).textContent = n ? `已选 ${n} 个` : "";
      $("#vsave", ov).disabled = n === 0;
    };
    const refreshMsg = () => {
      const ads = items.filter((x) => x.ad).length;
      msgEl.innerHTML = `已加载 ${items.length} 个视频（按时间倒序），其中疑似广告 ${ads} 个（已默认取消勾选）；已上传过的会标注。点视频缩略图、缩略图上的播放图标、「播放」按钮或「滑动浏览」都会直接进入抖音式全屏播放（从该条开始，可上下滑动切换），播放界面右上角可直接保存到云盘。`;
    };
    // 新追加的行需要重新绑定缩略图/播放/勾选/单条保存
    const bindRows = (rows) => rows.forEach((tr) => {
      const wrap = $(".thumb-wrap", tr);
      if (wrap) {
        const img = $("img.thumb", wrap);
        if (img) img.onerror = () => { const s = document.createElement("span"); s.className = "thumb empty"; s.textContent = "无"; img.replaceWith(s); };
        // 点击缩略图（或没有预览图时的占位格）直接进入全屏滑动浏览
        wrap.onclick = () => {
          const idx = playlist.findIndex((x) => x.id === +tr.dataset.mid);
          if (idx < 0) return toast("该视频已被安全过滤，无法播放", true);
          openReelsAt(idx);
        };
      }
      $(".pick", tr).onchange = upd;
      const pb = $(".play", tr);
      pb.onclick = () => {
        const idx = playlist.findIndex((x) => x.id === +tr.dataset.mid);
        if (idx < 0) return toast("该视频已被安全过滤，无法播放", true);
        openReelsAt(idx);
      };
      const qb = $(".qs", tr);
      qb.onclick = () => act(async () => {
        const mid = +tr.dataset.mid;
        qb.disabled = true;
        try {
          const r = await post(`/channels/${id}/save`, { ids: [mid] });
          markSaved(mid, r.queued);
          toast(saveTip(r));
        } catch (e) { qb.disabled = false; throw e; }
      });
    });
    async function loadPage() {
      if (loading) return;
      const first = !items.length;
      loading = true;
      moreBtn.hidden = first;
      moreBtn.disabled = true;
      moreBtn.textContent = "加载中…";
      try {
        const beforeId = first ? 0 : Math.min(...items.map((x) => x.id));
        const r = await api(`/channels/${id}/messages?limit=${PAGE}` + (beforeId ? `&beforeId=${beforeId}` : ""));
        const seen = new Set(items.map((x) => x.id));
        const fresh = r.items.filter((x) => !seen.has(x.id));
        items = items.concat(fresh);
        playlist = items.filter((x) => !x.safety);
        hasMore = !!r.hasMore;
        if (fresh.length) {
          const n = tbody.children.length;
          tbody.insertAdjacentHTML("beforeend", fresh.map(rowHtml).join(""));
          bindRows([...tbody.children].slice(n));
          upd();
        }
        $("#vreels", ov).disabled = !playlist.length;
        if (!items.length) { msgEl.textContent = "没有找到视频消息"; return; }
        refreshMsg();
      } catch (e) {
        if (first) msgEl.textContent = e.message; else toast(e.message, true);
        hasMore = false;
      } finally {
        loading = false;
        moreBtn.hidden = !hasMore;
        endEl.hidden = hasMore || !items.length;
        moreBtn.disabled = false;
        moreBtn.textContent = "加载更多";
      }
    }
    $("#call", ov).onchange = () => { tbody.querySelectorAll(".pick").forEach((b) => { if (!b.disabled) b.checked = $("#call", ov).checked; }); upd(); };
    $("#vsave", ov).onclick = () => act(async () => {
      const ids = picks().map((tr) => +tr.dataset.mid);
      if (!ids.length) throw new Error("未选择任何文件");
      const r = await post(`/channels/${id}/save`, { ids });
      ids.forEach((m) => markSaved(m, r.queued));
      toast(saveTip(r));
    });
    moreBtn.onclick = loadPage;
    // 抖音式浏览：整频道已加载视频（含已上传的，便于回看；安全过滤项不列出）
    const openReelsAt = (idx) => {
      if (!playlist.length) return toast("没有可播放的视频", true);
      const list = playlist.map((x) => ({
        name: x.fileName || x.id + ".mp4", size: x.size, date: x.date, src: `/api/channels/${id}/video?msg=${x.id}`,
      }));
      openReels(list, idx >= 0 ? idx : 0, title, {
        save: true,
        isSaved: (i) => !!playlist[i]?.uploaded,
        isQueued: (i) => !!playlist[i]?.queuedSave,
        markSaved: (i, queued) => { const it = playlist[i]; if (it) markSaved(it.id, queued); },
        onSave: async (i) => {
          const it = playlist[i];
          if (!it || it.uploaded || it.queuedSave) return false;
          const r = await post(`/channels/${id}/save`, { ids: [it.id] });
          if (r.queued) it.queuedSave = true; else it.uploaded = true;
          toast(r.queued ? `已加入保存队列（前面还有 ${r.position} 个任务），会自动开始` : `已开始保存消息 ${it.id}`);
          return r;
        },
      });
    };
    $("#vreels", ov).onclick = () => openReelsAt(-1);
    await loadPage();
  }
  load().catch((e) => toast(e.message, true));
};

// ---------- Telegram ----------
views.telegram = async (el) => {
  const s = await api("/tg");
  if (s.loggedIn) {
    el.innerHTML = `<div class="card"><h3>Telegram 账号</h3><p class="ok">已登录：<b>${esc(s.user?.name)}</b> ${s.user?.username ? "@" + esc(s.user.username) : ""} ${esc(s.user?.phone || "")}</p>
    <p class="muted">api_id 来源：${s.credsSource === "env" ? "环境变量" : s.credsSource === "ui" ? "网页填写" : "MOCK"}</p>
    <div class="row"><button id="test">测试连接</button><button class="danger" id="lo">退出登录</button><button class="danger" id="reset">退出并清除 api_id/api_hash</button></div><p id="tr" class="muted"></p></div>`;
    $("#test").onclick = () => act(async () => { $("#tr").textContent = "连接中…"; const r = await post("/tg/test"); $("#tr").textContent = `连接正常（${r.transport}），账号 ${r.user.name}`; }).catch(() => {});
    $("#lo").onclick = () => confirm("确定退出 Telegram 登录？") && act(async () => { await post("/tg/logout"); route(); }, "已退出");
    $("#reset").onclick = () => confirm("确定退出并清除 api_id/api_hash？") && act(async () => { await post("/tg/logout", { resetCreds: true }); route(); }, "已重置");
    return;
  }
  const needCreds = s.credsSource === "none";
  el.innerHTML = `<div class="card"><h3>Telegram 登录</h3>
  <ol class="steps muted"><li>在 <a href="https://my.telegram.org" target="_blank" rel="noopener">my.telegram.org</a> → API development tools 创建应用，获得 api_id 与 api_hash。</li><li>输入手机号（含国际区号，如 +8613800000000），获取登录码（会发送到你的 Telegram App）。</li><li>输入登录码；如开启了二步验证，再输入密码。</li></ol>
  ${s.mock ? `<p class="warn">MOCK 模式：登录码 12345；手机号以 2 结尾时需二步验证，密码 mockpass。</p>` : ""}
  <div id="creds" ${needCreds ? "" : "hidden"}><label class="f"><span>api_id</span><input type="text" id="aid"></label><label class="f"><span>api_hash</span><input type="password" id="ah"></label><button id="saveCreds">保存</button><hr></div>
  ${!needCreds ? `<p class="muted">api_id：${s.apiId || "MOCK"}（${s.credsSource === "env" ? "来自环境变量" : "已在网页保存"}）</p>` : ""}
  <div id="s1"><label class="f"><span>手机号</span><input type="text" id="phone" placeholder="+86..." value="${esc(s.phone || "")}"></label><button class="primary" id="send" ${needCreds ? "disabled" : ""}>发送登录码</button></div>
  <div id="s2" hidden><label class="f"><span>登录码</span><input type="text" id="code" autocomplete="one-time-code"></label><button class="primary" id="signin">登录</button></div>
  <div id="s3" hidden><label class="f"><span>二步验证密码 <span id="hint" class="muted"></span></span><input type="password" id="pw"></label><button class="primary" id="pwb">提交</button></div></div>`;
  const step = (n) => { $("#s2").hidden = n < 2; $("#s3").hidden = n < 3; };
  if (s.loginStep === "code") step(2); if (s.loginStep === "password") { step(3); $("#hint").textContent = s.hint ? "提示：" + s.hint : ""; }
  $("#saveCreds").onclick = () => act(async () => { await post("/tg/creds", { apiId: $("#aid").value, apiHash: $("#ah").value }); route(); }, "已保存");
  $("#send").onclick = () => act(async () => { $("#send").disabled = true; try { await post("/tg/send-code", { phone: $("#phone").value }); step(2); toast("登录码已发送"); } finally { $("#send").disabled = false; } });
  $("#signin").onclick = () => act(async () => { const r = await post("/tg/sign-in", { code: $("#code").value }); if (r.needPassword) { step(3); $("#hint").textContent = r.hint ? "提示：" + r.hint : ""; } else { toast("登录成功"); route(); } });
  $("#pwb").onclick = () => act(async () => { await post("/tg/password", { password: $("#pw").value }); toast("登录成功"); route(); });
};

// ---------- 天翼云盘 ----------
views.cloud = async (el) => {
  el.innerHTML = `<div class="card"><h3>天翼云盘</h3><div id="cs">检查中…</div></div>`;
  const s = await api("/cloud");
  const render = (st) => {
    const q = st.qr || {};
    const active = ["starting", "waiting", "scanned"].includes(q.state);
    $("#cs").innerHTML = `${st.loggedIn ? `<p class="ok">已登录</p><pre class="muted">${esc(st.detail)}</pre>` : `<p class="err">未登录</p>`}
     ${active ? `<p>${esc(q.message)}</p>${q.url ? `<img class="qr" src="/api/cloud/qr.img?t=${Date.now()}" alt="二维码">` : ""}<p class="muted">打开天翼云盘 App 扫一扫，并在手机上确认登录。</p>` : q.state === "failed" ? `<p class="err">${esc(q.message)}</p>` : ""}
     <div class="row"><button class="primary" id="qr">${st.loggedIn ? "重新扫码登录" : "扫码登录"}</button>${st.loggedIn ? `<button class="danger" id="lo">退出登录</button>` : ""}</div>
     <p class="muted">若上传报“设备ID不存在，需要二次设备校验”，请到 <a href="https://e.dlife.cn/index.do" target="_blank" rel="noopener">e.dlife.cn</a> 关闭“设备锁”后重新登录。</p>`;
    $("#qr").onclick = () => act(async () => { await post("/cloud/qr"); poll(); });
    if ($("#lo")) $("#lo").onclick = () => confirm("确定退出天翼云盘？") && act(async () => { await post("/cloud/logout"); route(); }, "已退出");
  };
  let lastState = "";
  const poll = () => {
    timers.forEach(clearInterval); timers = [];
    timers.push(setInterval(async () => {
      const q = await api("/cloud/qr-status");
      if (q.state === "logged" || q.state === "failed") { timers.forEach(clearInterval); timers = []; if (q.state === "logged") toast("天翼云盘登录成功"); render(await api("/cloud")); return; }
      if (q.state !== lastState) { lastState = q.state; render({ ...s, loggedIn: false, qr: q }); }
    }, 1500));
  };
  render(s);
  if (["starting", "waiting", "scanned"].includes(s.qr?.state)) poll();
};

// ---------- 视频（云盘 · 抖音式浏览） ----------
// 用视频流在浏览器端截首帧生成缩略图：懒加载、并发 2、按路径缓存
const thumbs = new Map();
const thumbQueue = [];
let thumbJobs = 0, thumbEpoch = 0, thumbObs = null, reelsOpen = false, pickerOpen = false, prefetching = false;
function pumpThumbs() {
  // 选集面板打开时也允许截帧（如在全屏播放中打开选集），但同时只跑 1 个，避免抢播放带宽
  while ((!reelsOpen || pickerOpen) && thumbJobs < (reelsOpen ? 1 : 3) && thumbQueue.length) {
    const job = thumbQueue.shift();
    if (job.epoch !== thumbEpoch || (!job.apply && !job.node.isConnected)) continue;
    thumbJobs++;
    const v = document.createElement("video");
    v.muted = true; v.playsInline = true; v.preload = "auto";
    let done = false;
    const finish = (url) => {
      if (done) return;
      done = true; clearTimeout(timer);
      v.removeAttribute("src"); try { v.load(); } catch {}
      if (job.key) thumbs.set(job.key, url);
      if (job.apply) job.apply(url);
      else if (url && job.node.isConnected && job.epoch === thumbEpoch) $(".vi", job.node).innerHTML = `<img src="${url}" alt="">`;
      thumbJobs--; pumpThumbs();
    };
    // 存到服务端，下次打开选集直接读图，不必再拉视频流截帧
    const save = (blob) => {
      if (!job.save || !blob) return;
      fetch("/api/cloud/thumb?path=" + encodeURIComponent(job.save), { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: blob }).catch(() => {});
    };
    const timer = setTimeout(() => finish(""), 25000);
    // 截当前帧；若几乎全黑（首帧黑屏的常见情况），向后 seek 再截一次
    let retried = false;
    const grab = () => {
      const w = 176, h = Math.max(1, Math.round(w * (v.videoHeight || 9) / (v.videoWidth || 16)));
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      const ctx = c.getContext("2d");
      ctx.drawImage(v, 0, 0, w, h);
      if (!retried && v.duration > 1) {
        let sum = 0;
        const d = ctx.getImageData(0, 0, w, h).data;
        for (let i = 0; i < d.length; i += 4) sum += (d[i] + d[i + 1] + d[i + 2]) / 3;
        if (sum / (d.length / 4) < 14) {
          retried = true;
          try { v.currentTime = Math.min(3, v.duration * .2); return; } catch {}
        }
      }
      c.toBlob((blob) => {
        if (!blob) return finish("");
        save(blob);
        const fr = new FileReader();
        fr.onload = () => finish(String(fr.result));
        fr.onerror = () => finish("");
        fr.readAsDataURL(blob);
      }, "image/jpeg", .72);
    };
    v.onloadeddata = () => { try { grab(); } catch { finish(""); } };
    v.onseeked = () => { if (retried) { try { grab(); } catch { finish(""); } } };
    v.onerror = () => finish("");
    v.src = job.src || "/api/cloud/stream?path=" + encodeURIComponent(job.file.path);
  }
}
function wantThumb(file, node, epoch) {
  const hit = thumbs.get("cloud:" + file.path);
  if (hit !== undefined) { if (hit) $(".vi", node).innerHTML = `<img src="${hit}" alt="">`; return; }
  thumbQueue.push({ key: "cloud:" + file.path, file, save: file.path, node, epoch });
  pumpThumbs();
}
// 通用截帧：把 src 处的视频首帧画到 canvas，回调 apply(dataUrl)，按 key 缓存
// 传 savePath 时会把截帧结果保存到服务端（下次直接请求图片）
function wantFrame(key, src, apply, savePath) {
  const hit = thumbs.get(key);
  if (hit !== undefined) { apply(hit); return; }
  thumbQueue.push({ key, src, apply, save: savePath, epoch: thumbEpoch });
  pumpThumbs();
}

// ---------- 选集面板（播放界面通用） ----------
// items: [{ name, sub, saved, src }]，src 为视频地址时自动截首帧作为竖版缩略图
// onPick(i) 由调用方负责切换到第 i 个视频
function openPicker({ title, items, cur = 0, onPick }) {
  if (closePicker) closePicker();
  const ov = document.createElement("div");
  ov.className = "picker";
  ov.innerHTML = `<div class="picker-box" role="dialog" aria-label="选集">
    <div class="picker-head"><b class="sp">${esc(title || "选集")}</b><span class="muted">共 ${items.length} 个</span><button class="pclose" title="关闭（Esc）">✕</button></div>
    <div class="picker-search"><input type="search" placeholder="搜索名称…"></div>
    <div class="picker-list"></div></div>`;
  document.body.appendChild(ov);
  const listEl = $(".picker-list", ov), qEl = $(".picker-search input", ov);
  pickerOpen = true;
  let obs = null;
  const close = () => {
    document.removeEventListener("keydown", onKey, true);
    if (obs) obs.disconnect();
    pickerOpen = false; prefetching = false; pumpThumbs();
    ov.remove(); closePicker = null;
  };
  const pick = (i) => { close(); if (onPick) onPick(i); };
  const render = (kw = "") => {
    const q = kw.trim().toLowerCase();
    const rows = items.map((it, i) => ({ it, i })).filter(({ it }) => !q || String(it.name || "").toLowerCase().includes(q));
    if (!rows.length) { listEl.innerHTML = `<p class="muted" style="padding:14px">没有匹配的选集</p>`; return; }
    listEl.innerHTML = rows.map(({ it, i }) => `<button class="pitem${i === cur ? " on" : ""}" data-i="${i}">
      <span class="pth" data-i="${i}"><span class="pth-ph">▶</span></span>
      <span class="pn"><span class="pt">${esc(it.name)}</span>${it.sub ? `<span class="pm">${esc(it.sub)}</span>` : ""}</span>
      ${i === cur ? '<span class="tag green">播放中</span>' : it.saved ? '<span class="tag">已保存</span>' : ""}</button>`).join("");
    listEl.querySelectorAll(".pitem").forEach((b) => (b.onclick = () => pick(+b.dataset.i)));
    // 竖版缩略图：优先读服务端已缓存的截图（秒开），没有才截帧；播放器打开时也允许（pickerOpen）
    if (obs) obs.disconnect();
    obs = new IntersectionObserver((es) => es.forEach((e) => {
      if (!e.isIntersecting) return;
      const box = e.target, it = items[+box.dataset.i];
      obs.unobserve(box);
      if (!it) return;
      const put = (url) => {
        if (!url || !box.isConnected) return;
        const img = new Image();
        img.src = url; img.alt = "";
        box.innerHTML = ""; box.appendChild(img);
      };
      if (it.poster) return put(it.poster); // 已有封面图（如频道消息缩略图），直接使用
      const grab = () => wantFrame(it.key || it.src, it.src, put, it.path);
      if (it.path) {
        const img = new Image();
        img.onload = () => { thumbs.set(it.key || it.src, img.src); put(img.src); };
        img.onerror = grab;
        img.src = "/api/cloud/thumb?path=" + encodeURIComponent(it.path);
      } else if (it.src) grab();
    }), { root: listEl, rootMargin: "160px" });
    listEl.querySelectorAll(".pth").forEach((n) => obs.observe(n));
    // 后台预取：打开面板后把尚未缓存的缩略图逐个后台请求，滚动到哪都有图
    if (!prefetching) {
      prefetching = true;
      const targets = items.filter((it) => it.path).slice(0, 300);
      (async () => {
        for (const it of targets) {
          if (!listEl.isConnected || !ov.isConnected) break;
          const key = it.key || it.src;
          if (thumbs.get(key)) continue;
          const url = await new Promise((res) => {
            const img = new Image();
            img.onload = () => res(img.src);
            img.onerror = () => res("");
            img.src = "/api/cloud/thumb?path=" + encodeURIComponent(it.path);
          });
          if (url) thumbs.set(key, url);
          else wantFrame(key, it.src, () => {}, it.path); // 未缓存则补截一帧并存盘，下次秒开
        }
        prefetching = false;
      })();
    }
    const on = $(".pitem.on", listEl);
    if (on) {
      const top = on.getBoundingClientRect().top - listEl.getBoundingClientRect().top + listEl.scrollTop;
      listEl.scrollTop = Math.max(0, top - (listEl.clientHeight - on.offsetHeight) / 2);
    }
  };
  // 捕获阶段拦截 Esc，避免同时关闭下层的播放器
  const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); close(); } };
  document.addEventListener("keydown", onKey, true);
  $(".pclose", ov).onclick = close;
  ov.onclick = (e) => { if (e.target === ov) close(); };
  qEl.oninput = () => render(qEl.value);
  closePicker = close;
  render();
}

// 双击左/右半屏快退/快进 10 秒；单击仍执行 onTap（如暂停/播放）
function bindQuickSeek(video, host, onTap) {
  const STEP = 10;
  const tip = document.createElement("div");
  tip.className = "seek-tip";
  host.appendChild(tip);
  let down = null, lastTap = 0, tapTimer = 0, hideTimer = 0;
  const showTip = (back) => {
    tip.textContent = back ? "« 快退 10 秒" : "快进 10 秒 »";
    tip.className = "seek-tip show " + (back ? "l" : "r");
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => (tip.className = "seek-tip " + (back ? "l" : "r")), 600);
  };
  video.addEventListener("pointerdown", (e) => { down = { x: e.clientX, y: e.clientY }; });
  // 有些浏览器双击视频会默认全屏，这里拦掉
  video.addEventListener("dblclick", (e) => e.preventDefault());
  video.addEventListener("pointerup", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const moved = down && (Math.abs(e.clientX - down.x) > 8 || Math.abs(e.clientY - down.y) > 8);
    down = null;
    if (moved) { lastTap = 0; return; } // 滑动翻页/拖动进度不当作点击
    const now = Date.now();
    if (now - lastTap < 280) {
      lastTap = 0;
      clearTimeout(tapTimer); tapTimer = 0; // 取消双击第一下触发的单击动作
      const r = video.getBoundingClientRect();
      const back = e.clientX - r.left < r.width / 2;
      if (isFinite(video.duration) && video.duration > 0) {
        video.currentTime = Math.min(Math.max(0, video.currentTime + (back ? -STEP : STEP)), Math.max(0, video.duration - .05));
      }
      showTip(back);
    } else {
      lastTap = now;
      if (onTap) tapTimer = setTimeout(() => { tapTimer = 0; onTap(); }, 280);
    }
  });
}
function openReels(vids, start, title, opts = {}) {
  if (closeReels) closeReels(true);
  const srcOf = (f) => f.src || "/api/cloud/stream?path=" + encodeURIComponent(f.path);
  const ov = document.createElement("div");
  ov.className = "reels";
  ov.innerHTML = `<div class="reels-bar"><button class="vclose">✕</button><button class="vpick" title="选集（L）">☰ 选集</button><span class="vtitle">${esc(title || "云盘")} <span class="vpos"></span></span><span class="vtime"></span>${opts.save ? `<button class="vsave">⬇ 保存到云盘</button>` : ""}<button class="vmute">🔇 静音</button></div>
  <div class="reels-scroll">${vids.map((f, i) => `<section class="reel" data-i="${i}">
    <video playsinline webkit-playsinline muted preload="none" data-src="${esc(srcOf(f))}"></video>
    <div class="reel-load">加载中…</div><div class="reel-play">▶</div>
    <div class="reel-meta"><b>${esc(f.name)}</b><span>${fmtSize(f.size)}　${fmtTime(f.modifiedAt || (f.date ? f.date * 1000 : 0))}</span></div>
    <div class="reel-bar" title="拖动调整进度"><i></i></div></section>`).join("")}</div>`;
  document.body.appendChild(ov);
  document.body.style.overflow = "hidden";
  // 手机浏览器地址栏/工具栏会让 100vh 高于可视区域，导致底部进度条被挤出屏幕；按可视视口高度校正
  const vv = window.visualViewport;
  const fitHeight = () => { ov.style.height = (vv ? vv.height : window.innerHeight) + "px"; };
  fitHeight();
  if (vv) vv.addEventListener("resize", fitHeight);
  reelsOpen = true; // 播放时暂停缩略图截帧，避免抢占带宽
  thumbQueue.length = 0;
  const scroller = $(".reels-scroll", ov), secs = [...ov.querySelectorAll(".reel")];
  const posEl = $(".vpos", ov), muteBtn = $(".vmute", ov), timeEl = $(".vtime", ov);
  const vid = (i) => secs[i] && $("video", secs[i]);
  const ensure = (i) => { const v = vid(i); if (v && !v.src) v.src = v.dataset.src; };
  const dur = (s) => {
    if (!isFinite(s) || s <= 0) return "0:00";
    s = Math.floor(s);
    const m = Math.floor(s / 60), h = Math.floor(m / 60);
    return (h ? h + ":" + String(m % 60).padStart(2, "0") : m) + ":" + String(s % 60).padStart(2, "0");
  };
  let curIdx = start;
  function play(i) {
    ensure(i - 1); ensure(i); ensure(i + 1);
    secs.forEach((s, j) => { const v = $("video", s); if (j === i) { if (v.paused) v.play().catch(() => {}); } else if (!v.paused) v.pause(); });
    curIdx = i;
    posEl.textContent = `${i + 1}/${secs.length}`;
    const v = vid(i);
    timeEl.textContent = v && isFinite(v.duration) ? `${dur(v.currentTime)} / ${dur(v.duration)}` : "";
    if (saveBtn) syncSaveBtn();
  }
  let errShown = false;
  secs.forEach((s) => {
    const v = $("video", s), flag = $(".reel-play", s), load = $(".reel-load", s);
    const bar = $(".reel-bar", s), fill = $(".reel-bar i", s);
    bindQuickSeek(v, s, () => (v.paused ? v.play().catch(() => {}) : v.pause()));
    v.onplay = () => { flag.style.opacity = 0; };
    v.onpause = () => { flag.style.opacity = 1; };
    v.onwaiting = () => { load.style.display = "block"; };
    v.onplaying = v.oncanplay = () => { load.style.display = "none"; };
    // 进度条：点击/拖动定位
    let dragging = false;
    const seek = (e) => {
      const r = bar.getBoundingClientRect();
      const p = Math.min(1, Math.max(0, (e.clientX - r.left) / (r.width || 1)));
      if (isFinite(v.duration) && v.duration > 0) v.currentTime = p * v.duration;
      fill.style.width = p * 100 + "%";
      if (curIdx === +s.dataset.i) timeEl.textContent = `${dur(p * (v.duration || 0))} / ${dur(v.duration)}`;
    };
    const move = (e) => seek(e);
    const up = () => {
      dragging = false; bar.classList.remove("on");
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", up);
    };
    bar.onpointerdown = (e) => {
      if (!isFinite(v.duration) || v.duration <= 0) return;
      e.preventDefault();
      dragging = true; bar.classList.add("on"); seek(e);
      document.addEventListener("pointermove", move);
      document.addEventListener("pointerup", up);
      document.addEventListener("pointercancel", up);
    };
    v.ontimeupdate = () => {
      if (!isFinite(v.duration) || v.duration <= 0) return;
      if (!dragging) fill.style.width = (v.currentTime / v.duration * 100) + "%";
      if (curIdx === +s.dataset.i) timeEl.textContent = `${dur(v.currentTime)} / ${dur(v.duration)}`;
    };
    v.onerror = () => { load.textContent = "无法播放此文件"; if (!errShown) { errShown = true; toast("部分视频无法播放（格式不受浏览器支持）", true); } };
  });
  const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.intersectionRatio > .55) play(+e.target.dataset.i); }), { root: scroller, threshold: [0, .55, 1] });
  secs.forEach((s) => io.observe(s));
  const close = () => {
    if (closePicker) closePicker();
    io.disconnect(); document.removeEventListener("keydown", onKey);
    if (vv) vv.removeEventListener("resize", fitHeight);
    secs.forEach((s) => { const v = $("video", s); v.pause(); v.removeAttribute("src"); try { v.load(); } catch {} });
    ov.remove(); document.body.style.overflow = document.querySelector(".modal") ? "hidden" : ""; closeReels = null; reelsOpen = false; pumpThumbs();
  };
  // ---- 快捷键 / 一键保存 ----
  const saveBtn = $(".vsave", ov);
  const syncSaveBtn = () => {
    if (!saveBtn || !opts.onSave) return;
    const done = opts.isSaved && opts.isSaved(curIdx);
    const queued = opts.isQueued && opts.isQueued(curIdx);
    saveBtn.disabled = !!done || !!queued;
    saveBtn.textContent = done ? "✓ 已在云盘" : queued ? "已加入保存队列" : "⬇ 保存到云盘";
  };
  const doSave = async () => {
    if (!opts.onSave || saveBtn?.disabled) return;
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "保存中…"; }
    try {
      const r = await opts.onSave(curIdx);
      if (r === false) { syncSaveBtn(); return; }
      if (opts.markSaved) opts.markSaved(curIdx, r && r.queued);
      if (saveBtn) {
        if (r && r.queued) { saveBtn.textContent = `已排队（前面 ${r.position} 个）`; saveBtn.disabled = true; }
        else { saveBtn.textContent = "✓ 已保存"; saveBtn.disabled = true; }
      }
    } catch (e) {
      toast(e.message, true);
      syncSaveBtn();
    }
  };
  if (saveBtn) saveBtn.onclick = doSave;
  const go = (d) => {
    const i = Math.min(secs.length - 1, Math.max(0, curIdx + d));
    if (i === curIdx) return;
    scroller.scrollTo({ top: secs[i].offsetTop, behavior: "smooth" });
  };
  const jump = (i) => {
    i = Math.min(secs.length - 1, Math.max(0, i));
    scroller.scrollTop = secs[i].offsetTop;
    play(i);
  };
  const showPicker = () => openPicker({
    title: `${title || "云盘"} · 选集`,
    cur: curIdx,
    items: vids.map((f, i) => ({
      name: f.name,
      sub: `${fmtSize(f.size)}　${fmtTime(f.modifiedAt || (f.date ? f.date * 1000 : 0))}`,
      saved: !!(opts.isSaved && opts.isSaved(i)) || !!(opts.isQueued && opts.isQueued(i)),
      src: srcOf(f),
      key: f.path ? "cloud:" + f.path : srcOf(f),
      path: f.path || "",
    })),
    onPick: jump,
  });
  const onKey = (e) => {
    if (e.target && /input|textarea|select/i.test(e.target.tagName)) return;
    if (closePicker) return; // 选集面板打开时，方向键/空格留给它和列表滚动
    switch (e.key) {
      case "Escape": return close();
      case "l": case "L": return showPicker();
      case "s": case "S": e.preventDefault(); return void doSave();
      case "m": case "M": return void muteBtn.click();
      case " ": case "k": case "K": {
        e.preventDefault();
        const v = vid(curIdx); if (!v) return;
        v.paused ? v.play().catch(() => {}) : v.pause();
        return;
      }
      case "ArrowDown": case "ArrowRight": case "j": case "J": e.preventDefault(); return go(1);
      case "ArrowUp": case "ArrowLeft": e.preventDefault(); return go(-1);
    }
  };
  curIdx = start; syncSaveBtn();
  closeReels = close;
  document.addEventListener("keydown", onKey);
  $(".vclose", ov).onclick = close;
  $(".vpick", ov).onclick = showPicker;
  const setMute = (m) => { secs.forEach((s) => ($("video", s).muted = m)); muteBtn.textContent = m ? "🔇 静音" : "🔊 声音"; };
  muteBtn.onclick = () => setMute(!vid(0).muted);
  requestAnimationFrame(() => { scroller.scrollTop = secs[start].offsetTop; play(start); });
}
views.videos = async (el) => {
  el.innerHTML = `<div class="card"><div class="row"><h3 class="sp">云盘视频</h3><span class="muted" id="vinfo"></span><button id="vroot">回到根目录</button></div>
  <div class="crumb" id="vcrumb"></div><div class="vlist" id="vlist">加载中…</div>
  <p class="muted">点目录进入子目录；点视频即进入全屏滑动浏览（上滑下一个、下滑上一个），手机端体验最佳。播放界面右上角「☰ 选集」可直接打开当前目录的视频列表并跳转（快捷键 L）。</p></div>`;
  let cur = "/", vids = [];
  const cntCache = new Map();
  // 懒加载各子目录的文件数量（并发 3，避免一次拉起过多 cloud189 进程）
  const fillCounts = (nodes) => {
    let i = 0;
    const worker = async () => {
      while (i < nodes.length) {
        const node = nodes[i++], p = node.dataset.dir, vs = node.querySelector(".vs");
        try {
          let c = cntCache.get(p);
          if (!c) {
            const r = await api("/cloud/list?path=" + encodeURIComponent(p));
            c = { n: r.files.length, v: r.files.filter((f) => !f.isDir && f.isVideo).length };
            cntCache.set(p, c);
          }
          if (!node.isConnected) continue;
          vs.textContent = c.n === 0 ? "空" : c.v === c.n ? `${c.n} 个视频` : `${c.n} 项${c.v ? ` · ${c.v} 视频` : ""}`;
        } catch { if (node.isConnected) vs.textContent = ""; }
      }
    };
    Promise.all([worker(), worker(), worker()]).catch(() => {});
  };
  const load = async (p) => {
    try {
      const r = await api("/cloud/list?path=" + encodeURIComponent(p));
      vids = r.files.filter((f) => !f.isDir && f.isVideo);
      const dirs = r.files.filter((f) => f.isDir), other = r.files.filter((f) => !f.isDir && !f.isVideo);
      $("#vinfo").textContent = `目录 ${dirs.length}　视频 ${vids.length}${other.length ? "　其他 " + other.length : ""}`;
      const parts = r.path.split("/").filter(Boolean);
      $("#vcrumb").innerHTML = `<a data-p="/">根目录</a>` + parts.map((s, i) => ` / <a data-p="/${parts.slice(0, i + 1).map(encodeURIComponent).join("/")}">${esc(s)}</a>`).join("");
      $("#vcrumb").querySelectorAll("a").forEach((a) => (a.onclick = () => load(a.dataset.p)));
      $("#vlist").innerHTML = (!dirs.length && !vids.length && !other.length) ? `<p class="muted">空目录</p>` :
        dirs.map((f) => `<div class="vitem" data-dir="${esc(f.path)}"><span class="vi">📁</span><span class="vn">${esc(f.name)}</span><span class="vs">…</span></div>`).join("") +
        vids.map((f, i) => `<div class="vitem" data-vid="${i}"><span class="vi">🎬</span><span class="vn">${esc(f.name)}</span><span class="vs">${fmtSize(f.size)}</span></div>`).join("") +
        other.map((f) => `<div class="vitem off"><span class="vi">📄</span><span class="vn">${esc(f.name)}</span><span class="vs">${fmtSize(f.size)}</span></div>`).join("");
      const dirNodes = [...$("#vlist").querySelectorAll("[data-dir]")];
      dirNodes.forEach((n) => (n.onclick = () => load(n.dataset.dir)));
      $("#vlist").querySelectorAll("[data-vid]").forEach((n) => (n.onclick = () => openReels(vids, +n.dataset.vid, parts[parts.length - 1] || "云盘")));
      $("#vroot").onclick = () => load("/");
      fillCounts(dirNodes.slice(0, 60));
      // 缩略图：进入可视区才截帧
      thumbEpoch++; thumbQueue.length = 0;
      if (thumbObs) thumbObs.disconnect();
      thumbObs = new IntersectionObserver((es) => es.forEach((e) => {
        if (!e.isIntersecting) return;
        thumbObs.unobserve(e.target);
        wantThumb(vids[+e.target.dataset.vid], e.target, thumbEpoch);
      }), { rootMargin: "300px" });
      $("#vlist").querySelectorAll("[data-vid]").forEach((n) => thumbObs.observe(n));
    } catch (e) { $("#vlist").innerHTML = `<p class="err">${esc(e.message)}</p>`; if (/未登录/.test(e.message)) toast("请先到「天翼云盘」页面登录", true); }
  };
  load(cur).catch((e) => toast(e.message, true));
};

// ---------- 设置 ----------
views.settings = async (el) => {
  const s = await api("/settings");
  const f = (k, label, type = "text", extra = "") => `<label class="f"><span>${label}</span><input type="${type}" name="${k}" value="${esc(s[k])}" ${extra}></label>`;
  const cb = (k, label) => `<label class="f"><input type="checkbox" name="${k}" ${s[k] ? "checked" : ""}> ${label}</label>`;
  el.innerHTML = `<form id="sf"><div class="grid">
  <div class="card"><h3>同步</h3>${f("intervalMinutes", "同步间隔（分钟，0 = 仅手动）", "number", 'min="0"')}${f("concurrency", "并发数（同时处理的视频数）", "number", 'min="1" max="10"')}${f("maxFileSizeMB", "最大文件大小（MB）", "number", 'min="1"')}${f("cloudRoot", "云盘根目录")}${f("timezone", "时区")}</div>
  <div class="card"><h3>Telegram 连接</h3><label class="f"><span>传输方式</span><select name="transport"><option value="tcp">TCP（默认）</option><option value="wss">WebSocket (WSS)</option></select></label>${cb("autoFallbackWss", "TCP 连接失败时自动回退 WSS")}
   <label class="f"><span>代理</span><select name="proxyType"><option value="">不使用</option><option value="socks5">SOCKS5</option><option value="mtproxy">MTProxy</option></select></label>${f("proxyHost", "代理地址")}${f("proxyPort", "代理端口", "number")}${f("proxyUser", "SOCKS5 用户名（可选）")}${f("proxyPass", "SOCKS5 密码（可选）", "password")}${f("proxySecret", "MTProxy secret")}</div>
  <div class="card"><h3>天翼云盘代理（可选）</h3><label class="f"><span>代理类型</span><select name="cloudProxyType"><option value="">不使用</option><option value="http">HTTP</option><option value="socks5">SOCKS5</option></select></label>${f("cloudProxyHost", "代理地址")}${f("cloudProxyPort", "代理端口", "number")}${f("cloudProxyUser", "用户名（可选）")}${f("cloudProxyPass", "密码（可选）", "password")}<p class="muted">用于访问天翼云盘（登录、列目录、上传、播放），与上面的 Telegram 代理相互独立。</p></div>
  <div class="card"><h3>通知（可选）</h3>${f("webhookUrl", "Webhook 地址（POST JSON）", "url")}${f("tgBotToken", "Telegram Bot Token", "password")}${f("tgBotChatId", "Telegram Chat ID")}${cb("notifyOnUpload", "上传成功时通知")}${cb("notifyOnFailure", "失败时通知")}<button type="button" id="nt">发送测试通知</button></div>
  </div><button class="primary" type="submit">保存设置</button></form>`;
  $("[name=transport]").value = s.transport; $("[name=proxyType]").value = s.proxyType; $("[name=cloudProxyType]").value = s.cloudProxyType;
  $("#sf").onsubmit = (e) => { e.preventDefault(); const b = {}; for (const i of e.target.elements) { if (!i.name) continue; b[i.name] = i.type === "checkbox" ? i.checked : i.value; } act(() => api("/settings", { method: "PUT", body: b }), "已保存"); };
  $("#nt").onclick = () => act(() => post("/notify/test"), "已发送（请检查接收端）");
};

// ---------- 日志 ----------
views.logs = async (el) => {
  el.innerHTML = `<div class="card"><div class="row"><h3 class="sp">日志</h3><label><input type="checkbox" id="auto" checked> 自动滚动</label></div><div class="logs" id="lg"></div></div>`;
  const lg = $("#lg");
  const line = (l) => `<div class="${l.level}">${esc(fmtTime(l.t))} [${l.level}] ${esc(l.msg)}</div>`;
  const logs = await api("/logs?n=1000"); live.logs = logs;
  lg.innerHTML = logs.map(line).join(""); lg.scrollTop = lg.scrollHeight;
  views.onLog = (l) => { if (!document.body.contains(lg)) return; lg.insertAdjacentHTML("beforeend", line(l)); if ($("#auto").checked) lg.scrollTop = lg.scrollHeight; };
};

api("/tg").then((t) => { if (t.mock) $("#mock").hidden = false; }).catch(() => {});
connectSSE(); route();
