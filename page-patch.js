// ============================================================
// 页面补丁（运行在页面主世界，document_start，先于 B 站任何脚本执行）
//
// 目的：让播放器相信"当前账号是大会员"。
//
// 背景（实测根因）：
//   B 站播放器的清晰度菜单与"手动切换"由播放器内部 userStore 决定：
//       isSuperUser = !!info && !info.err && vipType !== 0 && vipStatus === 1
//   而 info 来自 api.bilibili.com/x/player/wbi/v2（以及 nav）。
//   扩展的 DNR 规则只会替换"请求头 Cookie"，能拿到会员流；但页面自身
//   （播放器 JS 读到的响应）仍可能是普通账号视角，于是清晰度菜单里
//   1080P60 / 4K 只显示"大会员"徽标、点击被会员校验拦下 —— 看得到切不了。
//
// 本脚本做两件事：
//   1) 请求层兜底：包裹 XHR / fetch，把"账号身份"类响应改成会员态
//      （仅在扩展已启用并成功取到会员信息时；取流没被替换时不硬撑，
//        避免"假解锁"导致播放失败）。
//   2) 状态层兜底：SSR 的 window.__INITIAL_STATE__.user 也用访问器改写。
//
// 频道协议（与 content-bridge.js 约定）：
//   window 事件 "bili-hq-stream:info"  detail = {active, user:{isLogin,vipStatus,vipType}}
// ============================================================

(() => {
  "use strict";

  const KEY = "bili-hq-stream";
  const EVT = "bili-hq-stream:info";

  // 与 DNR 规则保持一致：这些接口的响应决定"页面认为你是谁"
  const PLAYER_API_RE = /^https?:\/\/api\.bilibili\.com\/x\/player\/(wbi\/)?v2(?:\?|$)/;
  // 这些接口返回"当前请求账号可用清晰度"（playurl 家族）
  const PLAYURL_RE = /^https?:\/\/api\.bilibili\.com\/x\/player\/(wbi\/)?playurl(?:\?|$)/;

  // 扩展是否已启用 + 会员信息来源（由 content-bridge 注入）
  let member = null; // {active, user:{isLogin,vipStatus,vipType}}

  function memberReady() {
    return !!(member && member.active && member.user && member.user.vipStatus);
  }

  // 把一份"账号信息对象"改成会员态；返回是否真的改动了
  //
  // 注意：这里**不做** mid 一致性校验。本扩展只替换 bilibili 域名下请求的
  // Cookie，播放器看到的账号本来就已经是会员账号；而"浏览器登录 mid 与会员
  // mid 不同"恰恰是正常且预期的情形（换账号取流），早期版本因此校验会漏改。
  function patchUserObject(obj) {
    if (!obj || typeof obj !== "object") return false;
    let changed = false;

    // 顶层 vipType / vipStatus（x/player/wbi/v2、nav 的形态）
    // 注意：vipStatus 与 vipType 是一对，只改其一会自相矛盾（vipStatus=1 但
    // vipType=0 会被播放器判为非会员），所以两者一并写成会员账号的值。
    if ("vipStatus" in obj || "vipType" in obj) {
      const wantType = member.user.vipType || 2;
      if (Number(obj.vipStatus) !== 1) { obj.vipStatus = 1; changed = true; }
      if (Number(obj.vipType) !== wantType) { obj.vipType = wantType; changed = true; }
    }
    // 嵌套 vip 对象（nav 的形态：data.vip.status）
    if (obj.vip && typeof obj.vip === "object" && "status" in obj.vip) {
      const wantType = member.user.vipType || 2;
      if (Number(obj.vip.status) !== 1) { obj.vip.status = 1; changed = true; }
      if ("type" in obj.vip && Number(obj.vip.type) !== wantType) { obj.vip.type = wantType; changed = true; }
    }
    return changed;
  }

  // 是否顺带改写页面的 SSR 状态（window.__INITIAL_STATE__.user）。
  // 播放器的账号身份主要来自 x/player/wbi/v2（网络层已换会员 Cookie），
  // 因此这里默认**不改**页面的用户状态 —— 避免页头/其它组件出现本账号
  // 没有的会员标记。只有确认某类页面非此不可时才打开。
  let patchPageState = false;

  // ============ 默认最高规格（尽量起播即最高） ============
  // 机制（播放器源码 4.10.4 + 实测）：
  //   起播画质由 dash 的"自动切换上限"决定；会员路径是
  //     setAutoSwitchQualityFor("video", true)
  //       .setAutoSwitchTopQualityFor("video", computeAutoTopVideoQuality())
  //   非会员被 dc.vipStatus 显式压到 FHD_80(80)，所以首播只有 1080P；
  //   更关键的是：**主文档 SSR 的 manifest 里根本没有 120 的地址**
  //   （实测 dash 只有 [80,64,32,16]，即使 accept_quality 含 120）。
  //   => 要拿到 4K，必须让播放器再发一次 playurl（这条经 DNR 用会员 Cookie）。
  //
  // 实测另一结论：底层 dash 对象（setAutoSwitchTopQualityFor / setQualityFor）
  // **在页面里不可达**（对 window.player 深搜 4 层、含不可枚举与 Symbol 属性
  // 均为空，被封在闭包内），因此只剩"等价于用户点一次最高档"这一条路。
  //
  // 实现要点：播放器一挂出画质菜单就立刻点（目标是赶在首帧之前，观感上就是
  // "直接以最高规格起播"），点选后服务端下发 4K manifest，播放器随即起播 4K。
  // 不写任何账号偏好，不碰云端设置。
  let autoTopQuality = false;
  let topQualityDone = false;
  let topQualityTries = 0;
  let topQualityMode = "idle";     // click | off
  let topQualityTarget = 0;
  let topQualityClickedAt = 0;
  let firstPlayAt = 0;             // 首帧时刻，用于判断是否"起播即最高"
  const TOP_TRIES_MAX = 120;       // 500ms/次 -> 最多约 1 分钟
  const TOP_RETRY_MS = 1200;       // 点选未生效后的重试间隔

  // 从画质菜单/播放信息里算出"本次可用的最高档"（纯逻辑，便于测试）
  function pickTopQuality(items) {
    const valid = (items || [])
      .map((it) => ({ ...it, qn: Number(it.qn) }))
      .filter((it) => Number.isFinite(it.qn) && it.qn > 0);
    if (!valid.length) return null;
    valid.sort((a, b) => (b.qn - a.qn) || (String(b.badge || "").localeCompare(String(a.badge || ""))));
    return valid[0];
  }

  // 可用档位：优先"能真正播放的" dash 列表，退回 accept_quality / 菜单 DOM
  function availableQualityNumbers() {
    const out = new Set();
    try {
      const d = (window.__playinfo__ && window.__playinfo__.data) || {};
      const dash = d.dash && d.dash.video;
      if (Array.isArray(dash)) dash.forEach((v) => { if (v && Number(v.id) > 0) out.add(Number(v.id)); });
      if (!out.size) {
        [d.accept_quality, d.support_formats && d.support_formats.map((f) => f.quality)]
          .forEach((arr) => (arr || []).forEach((q) => { if (Number(q) > 0) out.add(Number(q)); }));
      }
    } catch (_) { /* 静默 */ }
    try {
      document.querySelectorAll(".bpx-player-ctrl-quality-menu-item").forEach((el) => {
        const q = Number(el.getAttribute("data-value"));
        if (q > 0) out.add(q);
      });
    } catch (_) { /* 静默 */ }
    return out;
  }

  function topQualityNumber() {
    const nums = Array.from(availableQualityNumbers());
    return nums.length ? Math.max.apply(null, nums) : 0;
  }

  function rememberFirstPlay() {
    if (firstPlayAt) return;
    try {
      const v = document.querySelector("video");
      if (v && !v.paused && v.currentTime > 0) firstPlayAt = Date.now();
    } catch (_) { /* 静默 */ }
  }

  function readMenuItems() {
    return Array.from(document.querySelectorAll(".bpx-player-ctrl-quality-menu-item")).map((el) => ({
      qn: el.getAttribute("data-value"),
      badge: (el.querySelector(".bpx-player-ctrl-quality-badge") || {}).textContent || "",
      text: (el.querySelector(".bpx-player-ctrl-quality-text") || {}).textContent || "",
      el
    }));
  }

  // 等价于用户手动点一次最高档（会员菜单里的最高项）
  function trySwitchToTopByClick() {
    const items = readMenuItems();
    if (!items.length) return "no-menu";
    const target = pickTopQuality(items);
    if (!target || !target.el) return "no-target";
    topQualityTarget = target.qn;
    const gq = (window.player && window.player.getQuality && window.player.getQuality()) || {};
    if (Number(gq.nowQ) === target.qn) { topQualityDone = true; return "already"; }
    try {
      target.el.click();
      topQualityMode = "click";
      topQualityClickedAt = Date.now();
      window["__" + KEY + "_topq_clicked"] = { qn: target.qn, at: topQualityClickedAt, text: target.text };
      return "clicked:" + target.qn;
    } catch (e) {
      return "click-error:" + e.message;
    }
  }

  function trySwitchToTop() {
    if (!autoTopQuality || topQualityDone) return "off";
    if (topQualityTries++ > TOP_TRIES_MAX) { topQualityDone = true; return "gaveup"; }
    return trySwitchToTopByClick();
  }

  // 校验是否真的到位；未生效则过了重试间隔再试
  // 完成条件取严：nowQ 与 realQ 都要达到目标（避免"刚点下去短暂跳变"被误判成功）
  function verifyTopSwitch() {
    if (!autoTopQuality || topQualityDone) return;
    rememberFirstPlay();
    const clicked = window["__" + KEY + "_topq_clicked"];
    if (!clicked) return;
    const gq = (window.player && window.player.getQuality && window.player.getQuality()) || {};
    const reachedNow = Number(gq.nowQ) === Number(clicked.qn);
    const reachedReal = Number(gq.realQ) >= Math.min(Number(clicked.qn), 116);
    if (reachedNow && reachedReal) {
      topQualityDone = true;
      window["__" + KEY + "_topq_done"] = {
        qn: clicked.qn, via: "click", at: Date.now(),
        // 首帧之前就点选成功 => 观感上算"起播即最高"
        beforeFirstFrame: !firstPlayAt || clicked.at < firstPlayAt
      };
      return;
    }
    if (Date.now() - clicked.at > TOP_RETRY_MS) delete window["__" + KEY + "_topq_clicked"];
  }

  function topQualityTick() {
    if (!autoTopQuality) return;
    verifyTopSwitch();
    if (!topQualityDone) trySwitchToTop();
  }

  function currentQualityText() {
    const el = document.querySelector(".bpx-player-ctrl-quality-result-name");
    return el ? el.textContent.trim() : "";
  }

  // 递归兜底：万一字段位置与预期不同，也在树里找一遍
  function deepPatchVip(obj, depth) {
    if (!obj || typeof obj !== "object" || (depth || 0) > 4) return;
    patchUserObject(obj);
    for (const k in obj) {
      const v = obj[k];
      if (v && typeof v === "object") deepPatchVip(v, (depth || 0) + 1);
    }
  }

  // playurl 响应：若服务端没给到会员清晰度（说明这次没换到 Cookie），
  // 不谎报会员态，交给用户刷新/排查。
  function serverGrantedMemberQuality(data) {
    if (!data || typeof data !== "object") return false;
    const ids = [];
    if (data.dash && Array.isArray(data.dash.video)) {
      for (const v of data.dash.video) if (v && v.id) ids.push(Number(v.id));
    }
    if (Array.isArray(data.accept_quality)) {
      for (const q of data.accept_quality) ids.push(Number(q));
    }
    if (Array.isArray(data.support_formats)) {
      for (const f of data.support_formats) if (f && f.quality) ids.push(Number(f.quality));
    }
    return ids.some((q) => q >= 116); // 116 = 1080P60，会员档起点
  }

  function patchPayload(url, data) {
    if (!memberReady() || !data || typeof data !== "object") return false;

    let touched = false;
    if (PLAYER_API_RE.test(url)) {
      // 账号身份类：直接改成会员态
      deepPatchVip(data, 0);
      touched = true;
    } else if (PLAYURL_RE.test(url)) {
      // 取流类：只在服务端确实给了会员清晰度时才对齐身份
      if (serverGrantedMemberQuality(data)) {
        deepPatchVip(data, 0);
        touched = true;
      }
    }
    return touched;
  }

  // ---------------- XHR ----------------
  try {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url) {
      try { this[KEY + ":url"] = String(url || ""); } catch (_) { /* 只读属性时忽略 */ }
      return origOpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function () {
      try {
        const url = this[KEY + ":url"] || "";
        if (memberReady() && (PLAYER_API_RE.test(url) || PLAYURL_RE.test(url))) {
          this.addEventListener("readystatechange", function () {
            if (this.readyState !== 4) return;
            try {
              if (this.responseType && this.responseType !== "text" && this.responseType !== "json") {
                return; // arraybuffer/blob 之类不动
              }
              const raw = this.responseType === "json" ? this.response : this.responseText;
              const json = typeof raw === "string" ? JSON.parse(raw) : raw;
              if (!json || typeof json !== "object") return;
              if (json.code !== 0) return;
              if (!patchPayload(url, json.data)) return;
              // 覆盖 responseText / response
              if (this.responseType === "json") {
                Object.defineProperty(this, "response", { configurable: true, get: () => json });
              } else {
                const text = JSON.stringify(json);
                Object.defineProperty(this, "responseText", { configurable: true, get: () => text });
                if (this.responseType === "") {
                  Object.defineProperty(this, "response", { configurable: true, get: () => text });
                }
              }
            } catch (_) { /* 解析失败就放行原响应 */ }
          });
        }
      } catch (_) { /* 任何异常都不能影响原请求 */ }
      return origSend.apply(this, arguments);
    };
  } catch (_) { /* 环境异常时静默 */ }

  // ---------------- fetch ----------------
  try {
    const origFetch = window.fetch;
    if (typeof origFetch === "function") {
      window.fetch = function (input, init) {
        const url = (typeof input === "string") ? input : (input && input.url) || "";
        const p = origFetch.apply(this, arguments);
        if (!memberReady() || !(PLAYER_API_RE.test(url) || PLAYURL_RE.test(url))) return p;
        return p.then((resp) => {
          try {
            if (!resp || !resp.ok) return resp;
            const ctype = (resp.headers && resp.headers.get("content-type")) || "";
            if (ctype.indexOf("json") < 0) return resp;
            return resp.clone().json().then((json) => {
              try {
                if (json && typeof json === "object" && json.code === 0 && patchPayload(url, json.data)) {
                  return new Response(JSON.stringify(json), {
                    status: resp.status,
                    statusText: resp.statusText,
                    headers: resp.headers
                  });
                }
              } catch (_) { /* 落到原响应 */ }
              return resp;
            }).catch(() => resp);
          } catch (_) {
            return resp;
          }
        });
      };
    }
  } catch (_) { /* 静默 */ }

  // ---------------- SSR 状态（window.__INITIAL_STATE__.user） ----------------
  // 默认只做"只读"访问器（原样返回），不改写页面账号；patchPageState 打开时
  // 才顺带对齐会员标记。
  try {
    let stateValue;
    const holder = {
      get() {
        const v = stateValue;
        if (patchPageState && v && typeof v === "object" && memberReady()) {
          if (v.user && typeof v.user === "object") patchUserObject(v.user);
          else if (v.data && v.data.user && typeof v.data.user === "object") patchUserObject(v.data.user);
        }
        return v;
      },
      set(nv) {
        stateValue = nv;
        if (patchPageState && nv && typeof nv === "object" && memberReady()) {
          if (nv.user && typeof nv.user === "object") patchUserObject(nv.user);
        }
      },
      configurable: true
    };
    Object.defineProperty(window, "__INITIAL_STATE__", holder);
    if (window.__INITIAL_STATE__) holder.set(window.__INITIAL_STATE__);
  } catch (_) { /* 静默 */ }

  // ---------------- 与扩展隔离世界通信 ----------------
  window.addEventListener(EVT, (e) => {
    try {
      const detail = e && e.detail;
      if (detail && typeof detail === "object") {
        // 番剧授权结果由站点原样处理；关闭番剧替换时也停止自动选档。
        member = window.location?.pathname.startsWith("/bangumi/play/") && !detail.vipEpisodes
          ? null : detail;
        // 默认最高画质开关：由扩展下发（只有扩展启用且配置了 Cookie 时才开）
        if (typeof detail.autoTopQuality === "boolean") {
          autoTopQuality = detail.autoTopQuality && memberReady();
          if (autoTopQuality) startTopQualityLoop();
          else stopTopQualityWatch();
        }
        // 对齐一次"播放器自己的"用户信息（若页面状态补丁开启）
        if (patchPageState && memberReady() && window.__INITIAL_STATE__ && window.__INITIAL_STATE__.user) {
          patchUserObject(window.__INITIAL_STATE__.user);
        }
      }
    } catch (_) { /* 静默 */ }
  }, false);

  // ---------------- 默认最高画质：启动轮询 ----------------
  // 播放器在页面加载后异步挂载画质菜单，因此用短间隔轮询（最多约 40 秒），
  // 命中后由 verifyTopSwitch 校验是否真的切换成功。
  // ---------------- 默认最高规格：启动触发器 ----------------
  // 触发越早越好：B 站播放器一挂出画质菜单就点（MutationObserver 监听 + 轮询
  // 兜底），目标是赶在首帧之前完成点选，从而让 4K 的 playurl 尽早发出、
  // 观感上相当于"直接以最高规格起播"。
  let topQTimer = null;
  let topQObserver = null;
  let topQLastRun = 0;

  function topQualityTrigger(reason) {
    const now = Date.now();
    // 限频：DOM 变动可能非常频繁，避免把重试预算烧光
    if (now - topQLastRun < 120 && reason === "mutation") return;
    topQLastRun = now;
    try { verifyTopSwitch(); } catch (_) { /* 静默 */ }
    try { if (!topQualityDone) trySwitchToTop(); } catch (_) { /* 静默 */ }
    if (topQualityDone) stopTopQualityWatch();
  }

  function startTopQualityWatch() {
    if (!autoTopQuality) return;
    // 1) DOM 监听：只在画质菜单相关节点出现时才响应（避免高频无关变动）
    try {
      if (!topQObserver && window.MutationObserver) {
        topQObserver = new MutationObserver((records) => {
          for (const rec of records) {
            const nodes = rec.addedNodes || [];
            for (const n of nodes) {
              if (!n || n.nodeType !== 1) continue;
              const cls = n.className;
              const name = typeof cls === "string" ? cls : (n.getAttribute && n.getAttribute("class")) || "";
              if (/bpx-player-ctrl-quality|bpx-player-ctrl/.test(name) ||
                  (n.querySelector && n.querySelector(".bpx-player-ctrl-quality-menu-item"))) {
                topQualityTrigger("mutation");
                return;
              }
            }
          }
        });
        const target = document.documentElement || document.body || document;
        if (target) topQObserver.observe(target, { childList: true, subtree: true });
      }
    } catch (_) { /* 静默 */ }
    // 2) 轮询兜底（DOM 事件缺失或在 iframe 内时）
    if (!topQTimer) {
      topQTimer = setInterval(() => topQualityTrigger("tick"), 500);
    }
    // 3) 首帧/播放事件也算检查点
    try {
      const v = document.querySelector("video");
      if (v && !v.__bhsHooked) {
        v.__bhsHooked = true;
        ["loadeddata", "playing"].forEach((ev) =>
          v.addEventListener(ev, () => { rememberFirstPlay(); topQualityTrigger("video:" + ev); }, { once: true }));
      }
    } catch (_) { /* 静默 */ }
  }

  function stopTopQualityWatch() {
    if (topQTimer) { clearInterval(topQTimer); topQTimer = null; }
    if (topQObserver) { try { topQObserver.disconnect(); } catch (_) { } topQObserver = null; }
  }

  // 兼容旧名（外部若引用 startTopQualityLoop）
  function startTopQualityLoop() { startTopQualityWatch(); }

  // 页面内切换视频（SPA）时重置，让新视频也能自动切到最高
  try {
    window.addEventListener("bili-hq-stream:video-changed", () => {
      topQualityDone = false;
      topQualityTries = 0;
      delete window["__" + KEY + "_topq_clicked"];
      delete window["__" + KEY + "_topq_done"];
      stopTopQualityWatch();
      startTopQualityWatch();
    }, false);
  } catch (_) { /* 静默 */ }

  // 供扩展侧确认补丁已就位（并暴露最小诊断信息，便于自动化验证）
  try { window["__" + KEY + "_patch__"] = "1.5"; } catch (_) { /* 静默 */ }
  try {
    window["__" + KEY + "_diag"] = () => ({
      hasMember: !!member,
      memberReady: memberReady(),
      patchPageState: patchPageState,
      autoTopQuality: autoTopQuality,
      topQualityDone: topQualityDone,
      topQualityTries: topQualityTries,
      topQualityMode: topQualityMode,
      topQualityTarget: topQualityTarget,
      availableQualities: Array.from(availableQualityNumbers()).sort((a, b) => b - a),
      topQualityClicked: window["__" + KEY + "_topq_clicked"] || null,
      topQualityResult: window["__" + KEY + "_topq_done"] || null,
      user: member ? member.user : null
    });
    // 运行时开关（默认由扩展下发）；便于自动化测试与临时关闭
    window["__" + KEY + "_setPageState"] = (on) => { patchPageState = !!on; return patchPageState; };
    window["__" + KEY + "_patchUser"] = (obj) => (memberReady() ? patchUserObject(obj) : false);
    window["__" + KEY + "_setAutoTop"] = (on) => {
      autoTopQuality = !!on;
      topQualityDone = false;
      topQualityTries = 0;
      if (autoTopQuality) { trySwitchToTop(); startTopQualityLoop(); }
      else if (topQTimer) { clearInterval(topQTimer); topQTimer = null; }
      return autoTopQuality;
    };
    // 纯逻辑：给定菜单项，选出该点的最高档（供自测）
    window["__" + KEY + "_pickTop"] = (items) => pickTopQuality(items);
    window["__" + KEY + "_nowQualityText"] = currentQualityText;
  } catch (_) { /* 静默 */ }

  // 广播"补丁已就位"，让隔离世界的内容脚本立即推送会员信息
  try {
    window.dispatchEvent(new CustomEvent("bili-hq-stream:ready", { detail: null }));
  } catch (_) { /* 静默 */ }
})();
