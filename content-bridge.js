// ============================================================
// 内容脚本（隔离世界，document_start）
//
// 职责：把"扩展是否启用 + 会员账号信息"送进页面主世界，
//       供 page-patch.js 把播放器读到的账号对齐成会员态。
//
// 只传开关、登录和会员状态。不要把昵称、UID 或 Cookie 放进页面事件。
// ============================================================

const EVT = "bili-hq-stream:info";
const READY_EVT = "bili-hq-stream:ready";

let sequence = 0;
function push() {
  const seq = ++sequence;
  try {
    chrome.runtime.sendMessage({ type: "member-page-info" }, (resp) => {
      if (seq !== sequence) return;
      if (chrome.runtime.lastError) return; // 扩展更新/SW 未就绪时忽略
      if (!resp || resp.ok !== true) return;
      try {
        window.dispatchEvent(new CustomEvent(EVT, {
          detail: {
            active: !!resp.active,
            vipEpisodes: !!resp.vipEpisodes,
            autoTopQuality: resp.autoTopQuality !== false,
            user: resp.user ? {
              isLogin: !!resp.user.isLogin,
              vipStatus: Number(resp.user.vipStatus) === 1 ? 1 : 0,
              vipType: Number(resp.user.vipType) || 0
            } : null,
            reason: resp.reason || ""
          }
        }));
      } catch (_) { /* 静默 */ }
    });
  } catch (_) { /* 静默 */ }
}

// 只读站点提供的片种与定价，不把公开报价当成某个账号的购买记录。
function movieInfo() {
  if (location.origin !== "https://www.bilibili.com") return null;
  const m = /^\/bangumi\/play\/(ep|ss)([1-9]\d{0,14})\/?$/.exec(location.pathname);
  if (!m) return null;
  const url = location.origin + "/bangumi/play/" + m[1] + m[2];
  try {
    const data = JSON.parse(document.getElementById("__NEXT_DATA__")?.textContent || "{}");
    const queries = data.props?.pageProps?.dehydratedState?.queries || [];
    const key = m[1] === "ep" ? "ep_id" : "season_id";
    const season = queries.find(q => String(q.queryKey?.[1]?.[key]) === m[2] &&
      Number(q.state?.data?.season_type) === 2)?.state.data;
    if (season) {
      const price = Number(season.payment?.vip_price);
      return { film: true, url, paid: price > 0 && Number.isFinite(price) };
    }
  } catch (_) { /* 站点改版时再看标题 */ }
  return document.title.includes("-电影-") ? { film: true, url, paid: false } : null;
}

// 主世界脚本可能晚于本脚本注入，故两者都监听对方的"就绪"信号
window.addEventListener(READY_EVT, push, false);
if (location.pathname.startsWith("/bangumi/play/")) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if ("enabled" in changes || "cookie" in changes || "vipEpisodes" in changes) {
      // 立即取消旧账号的待执行操作，等新规则生效后再取会员状态。
      sequence++;
      window.dispatchEvent(new CustomEvent(EVT, { detail: { active: false, autoTopQuality: false } }));
      push();
    } else if ("autoTopQuality" in changes) push();
  });
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (msg?.type === "movie-info") {
      respond(movieInfo());
      return;
    }
    if (msg?.type !== "retry-episode") return;
    let message = "请刷新番剧页后重试。";
    const receive = (e) => { if (typeof e.detail === "string") message = e.detail; };
    window.addEventListener("bili-hq-stream:episode-result", receive, { once: true });
    window.dispatchEvent(new CustomEvent("bili-hq-stream:retry-episode"));
    window.removeEventListener("bili-hq-stream:episode-result", receive);
    respond({ message });
  });
}
push();
