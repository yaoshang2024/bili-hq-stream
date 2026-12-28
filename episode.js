// 番剧首屏可能内嵌浏览器账号的试看结果，完全没有发起 XHR。
// 等站点接管预加载的播放器后，使用与站内切集相同的原生 reload 入口。
(() => {
  "use strict";
  const route = () => /^\/bangumi\/play\/(ep|ss)([1-9]\d*)\/?$/.exec(location.pathname);
  const initialPath = location.pathname;
  if (!route()) return;

  let enabled = false;
  let vip = false;
  let attempted = false;
  let pending = false;
  let timer;
  let tries = 0;

  function needsRequest(result) {
    if (!result) return false;
    const video = result.video_info || result;
    const detail = result.play_check?.play_detail;
    return detail === "PLAY_PREVIEW" || detail === "PLAY_NONE" ||
      video.is_preview === true || Number(video.is_preview) === 1;
  }

  function request(manual) {
    const page = route();
    if (!page || !enabled) return "请先启用番剧替换，并确认高清账号已登录。";
    if (pending) return "正在重新取流，请稍候。";
    const player = window.player;
    if (typeof player?.reload !== "function") return "播放器尚未就绪，请稍后再试。";

    try {
      const current = player.getManifest?.() || {};
      const id = Number(page[2]);
      const isEpisode = page[1] === "ep";
      const playingId = Number(isEpisode ? current.episodeId : current.seasonId);
      if (playingId && playingId !== id) return "正在切集，请稍后再试。";

      // ss 页面优先沿用正在看的那一集，防止切到会员账号上次观看的集数。
      const ep = isEpisode ? id : Number(current.episodeId);
      const config = ep > 0 ? { episodeId: ep } : { seasonId: id };
      const t = Number(document.querySelector("video")?.currentTime);
      if (t > 0 && Number.isFinite(t)) config.t = String(Math.floor(t));
      attempted = true;
      pending = true;
      clearTimeout(timer);
      Promise.resolve(player.reload(config)).then((ok) => {
        if (ok !== false && location.pathname === page[0]) {
          window.dispatchEvent(new CustomEvent("bili-hq-stream:video-changed"));
        }
      }).catch(() => { /* 保留站点的错误和提示，不重复尝试 */ })
        .finally(() => { pending = false; });
      return manual ? "已请求重新取流，请查看播放器返回的结果。" : "";
    } catch (_) {
      pending = false;
      return "播放器未能重新取流，请刷新页面。";
    }
  }

  function start() {
    clearTimeout(timer);
    if (!enabled || !vip || attempted || location.pathname !== initialPath || document.readyState !== "complete") return;
    const data = window.__PLAYURL_HYDRATE_DATA__ || window.__playinfo__;
    const result = data?.result || data?.data;
    if (!needsRequest(result)) return;
    const ep = result.supplement?.ogv_episode_info?.episode_id ||
      result.play_view_business_info?.episode_info?.ep_id;
    const page = route();
    if (page[1] === "ep" && ep && Number(ep) !== Number(page[2])) return;
    if (typeof window.player?.reload === "function") {
      request(false);
    } else if (++tries < 20) {
      timer = setTimeout(start, 250);
    }
  }

  window.addEventListener("bili-hq-stream:info", ({ detail }) => {
    // 购买过电影的账号可能并非大会员：登录有效即可手动请求，权益仍由服务器判定。
    enabled = !!(detail?.active && detail.vipEpisodes && detail.user?.isLogin);
    vip = Number(detail?.user?.vipStatus) === 1;
    start();
  });
  window.addEventListener("load", start, { once: true });
  window.addEventListener("bili-hq-stream:retry-episode", () => {
    window.dispatchEvent(new CustomEvent("bili-hq-stream:episode-result", { detail: request(true) }));
  });
})();
