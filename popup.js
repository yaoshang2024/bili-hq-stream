const $ = (id) => document.getElementById(id);

async function refresh() {
  const { enabled, cookie, autoTopQuality, vipEpisodes } = await chrome.storage.local.get({
    enabled: false,
    cookie: "",
    vipEpisodes: true,
    autoTopQuality: true
  });
  $("toggle").checked = !!enabled;
  $("vipEpisodes").checked = vipEpisodes !== false;
  $("autoTop").checked = autoTopQuality !== false;

  const el = $("hasCookie");
  if (cookie && cookie.trim()) {
    el.textContent = "已配置";
    el.className = "state ok";
  } else {
    el.textContent = "未配置";
    el.className = "state warn";
  }

  // 向后台确认规则是否真的生效（DNR 规则数量是判断依据）
  try {
    chrome.runtime.sendMessage({ type: "status" }, (st) => {
      if (chrome.runtime.lastError || !st || !st.ok) return;
      const rules = $("rules");
      const ok = st.ruleCount > 0;
      rules.textContent = ok ? st.ruleCount + " 条生效" : "未生效";
      rules.className = "state " + (ok ? "ok" : "warn");
      if (st.accountId) {
        $("accountId").textContent = "…" + String(st.accountId).slice(-6);
      }
    });
  } catch (_) { /* 忽略 */ }
}

// 判断当前标签是不是可直接生效的视频页
const VIDEO_URL_RE = /^https?:\/\/(www|player)\.bilibili\.com\/(video|bangumi\/play|cheese\/play|list|medialist\/play|festival|player\.html)/;

async function showMovieActions(tab) {
  try {
    const info = await chrome.tabs.sendMessage(tab.id, { type: "movie-info" }, { frameId: 0 });
    const page = new URL(tab.url);
    if (!info?.film || info.url !== page.origin + page.pathname.replace(/\/$/, "")) return;
    $("movie").hidden = false;
    $("openMovie").disabled = !$("toggle").checked || !$("vipEpisodes").checked;
    $("openMovie").dataset.tabId = String(tab.id);
    $("movieNote").textContent = (info.paid ? "本站标为单片付费。已有观看权时无需重复购买。" : "") +
      "新标签页首次加载会使用高清账号，页头可能显示该账号。";
    $("edgeMovie").href = "microsoft-edge:" + info.url;
    $("edgeMovie").hidden = !/Win/.test(navigator.platform) || /Edg\//.test(navigator.userAgent);
    $("retryEpisode").textContent = "当前电影重新取流";
    $("tabHint").textContent = $("edgeMovie").hidden
      ? "播放范围以本片实际授权为准。" : "Edge 入口使用 Edge 已登录的账号。";
  } catch (_) { /* 旧标签页需刷新 */ }
}

$("openMovie").addEventListener("click", async () => {
  const button = $("openMovie");
  button.disabled = true;
  try {
    const reply = await chrome.runtime.sendMessage({ type: "open-movie", tabId: Number(button.dataset.tabId) });
    if (!reply?.ok) $("hint").textContent = reply?.error || "请刷新电影页面后重试。";
  } catch (_) { $("hint").textContent = "请重新加载扩展，再刷新电影页面。"; }
  finally { button.disabled = false; }
});

function refreshTabHint() {
  // 未申请 tabs 权限时仍可读当前活动标签（有 host 权限即可）；无该 API 时静默跳过
  if (!chrome.tabs || !chrome.tabs.query) return;
  try {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      const hit = tab && VIDEO_URL_RE.test(tab.url || "");
      const episode = /^https:\/\/www\.bilibili\.com\/bangumi\/play\/(ep|ss)\d+\/?([?#]|$)/.test(tab?.url);
      $("movie").hidden = true;
      if (episode) showMovieActions(tab);
      $("retryEpisode").hidden = !episode;
      $("retryEpisode").disabled = !$("toggle").checked || !$("vipEpisodes").checked;
      $("tabHint").textContent = episode
        ? "若仍为试看，可重新取流。播放范围以高清账号实际权益为准。"
        : (hit ? "规则对下一次取流生效。" : "打开视频页即自动生效。");
    });
  } catch (_) { /* 忽略 */ }
}

$("toggle").addEventListener("change", async (e) => {
  const on = e.target.checked;
  await chrome.storage.local.set({ enabled: on });
  // 规则由后台 storage.onChanged 原子刷新；这里再主动确认一次
  chrome.runtime.sendMessage({ type: "apply" }, (st) => {
    void chrome.runtime.lastError;
    if (st && st.ok) {
      $("rules").textContent = (st.ruleCount || 0) + " 条生效";
      $("rules").className = "state " + ((st.ruleCount || 0) > 0 ? "ok" : "warn");
    }
  });
  $("hint").textContent = on
    ? "已启用：请刷新已打开的剧集。"
    : "已停用：已打开的视频页刷新后恢复本机账号取流。";
  refreshTabHint();
});

$("vipEpisodes").addEventListener("change", async (e) => {
  await chrome.storage.local.set({ vipEpisodes: e.target.checked });
  const result = await chrome.runtime.sendMessage({ type: "apply" });
  $("hint").textContent = result?.ok
    ? "番剧 / 影视设置已更新，请刷新已打开的剧集。"
    : "规则更新失败，请重新加载扩展。";
  await refresh();
  refreshTabHint();
});

$("retryEpisode").addEventListener("click", async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const response = await chrome.tabs.sendMessage(tab.id, { type: "retry-episode" }, { frameId: 0 });
    $("hint").textContent = response.message;
  } catch (_) {
    $("hint").textContent = "请刷新当前剧集页面后重试。";
  }
});

$("autoTop").addEventListener("change", async (e) => {
  const on = e.target.checked;
  await chrome.storage.local.set({ autoTopQuality: on });
  $("hint").textContent = on
    ? "打开视频页会自动切到该视频可用的最高画质（不修改你的账号偏好）。"
    : "已关闭自动最高画质：起播画质跟随你的账号设置。";
});

$("openOptions").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

refresh().then(refreshTabHint);
