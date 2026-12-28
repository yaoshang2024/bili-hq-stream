// ============================================================
// Bilibili 高清流切换器 —— 后台 Service Worker（MV3）
//
// 原理：
//   用 chrome.declarativeNetRequest 规则，**只**把"播放器取流"这一类请求的
//   Cookie 请求头替换为配置里的会员账号 Cookie，使服务器按该账号的权益返回
//   高清流；页面本身（页头、推荐、动态、消息…）仍然是当前浏览器的账号。
//
//   ⚠️ 影响面纪律（v1.3 收紧，务必遵守）：
//     只替换 api.bilibili.com 下**播放器路径**的 XHR：
//         /x/player/*      取流(playurl)、播放器账号信息(wbi/v2)、分P、截图…
//         /pgc/player/* 和 /ogv/player/playview    番剧 / 影视取流
//         /pugv/player/*   课程取流
//     常驻规则不替换主文档与 x/web-interface/nav。电影按钮只对一个新标签页的
//     首次电影文档临时生效（见 openMovie）。
//     那会把整站渲染成会员账号（页头显示对方头像/未读/「发消息」按钮），
//     等于"切号"，违背本扩展初衷。实测窄口径下页面身份保持本账号
//     （__INITIAL_STATE__.user.mid = 本账号、vipStatus 0），而点击 4K 时
//     播放器自己发起的 playurl 走会员 Cookie，返回
//     quality 120 / dashIds 含 116,120，画面实测 3840x2160。
//
//   v1.2 起的三处修复（保留）：
//     ① 原子更新：updateDynamicRules 单次调用同时 remove+add，消除旧版
//        "先删后加"两次调用之间的规则真空窗口（表现为"有些刷新一下才行"）。
//     ② 规则常驻：不在每次 Service Worker 唤醒时重建，只在必要时重建。
//     ③ 页面补丁（page-patch.js）：把播放器读到的账号对齐成会员态，
//        解锁清晰度菜单与手动切换；取流未替换时不硬撑会员态。
// ============================================================

const SWAP_HEADER = "Cookie";

// ---------------- 规则定义 ----------------
// 每条规则给出 condition 的差异部分；action 统一为"整体替换 Cookie 头"。
// 动态规则与会话规则（测试用）共用同一套定义，只有 id 基址与优先级不同。

const RULES = [
  {
    // 仅供本扩展自身发起的测试/取账号信息请求使用（如 nav 探测）
    key: "marker",
    cond: {
      urlFilter: "_hqswap=1",
      initiatorDomains: [chrome.runtime.id],
      resourceTypes: ["xmlhttprequest"],
      requestDomains: ["api.bilibili.com"]
    }
  },
  {
    // 播放器对 api 的请求：取流 + 播放器账号信息（**不动页面其它部分**）
    key: "player",
    cond: {
      requestDomains: ["api.bilibili.com"],
      resourceTypes: ["xmlhttprequest"],
      urlFilter: "||api.bilibili.com/x/player/"
    }
  },
  {
    // 番剧 / 影视取流
    key: "pgc-player",
    episode: true,
    cond: {
      requestDomains: ["api.bilibili.com"],
      resourceTypes: ["xmlhttprequest"],
      urlFilter: "|https://api.bilibili.com/pgc/player/"
    }
  },
  {
    // 课程取流
    key: "pugv-player",
    cond: {
      requestDomains: ["api.bilibili.com"],
      resourceTypes: ["xmlhttprequest"],
      urlFilter: "||api.bilibili.com/pugv/player/"
    }
  },
  {
    // 嵌入播放器（https://player.bilibili.com/player.html?bvid=...）：
    // 这是一个独立播放器文档页面，整个文档用会员账号没有问题（它只负责播放）。
    key: "embed-nav",
    cond: {
      requestDomains: ["player.bilibili.com"],
      resourceTypes: ["main_frame"]
    }
  },
  {
    // 新版番剧播放器；仅此读取播放信息的接口，排除其他 OGV 业务。
    key: "ogv-playview",
    episode: true,
    cond: {
      regexFilter: "^https://api\\.bilibili\\.com/ogv/player/playview(\\?|$)",
      isUrlFilterCaseSensitive: true,
      initiatorDomains: ["www.bilibili.com", "player.bilibili.com"],
      requestMethods: ["get", "post"],
      resourceTypes: ["xmlhttprequest"]
    }
  }
];

const DYNAMIC_BASE_ID = 1;
const SESSION_BASE_ID = 101;

// 旧版规则 id 的兼容清理列表（升级时需要一并删除）：
// 动态规则曾用过 1..5，会话规则用过 101..105。
const LEGACY_DYNAMIC_IDS = [1, 2, 3, 4, 5];
const LEGACY_SESSION_IDS = [101, 102, 103, 104, 105];

function ruleIds(baseId) {
  return RULES.map((_, i) => baseId + i);
}

function cookieAction(cookie) {
  return {
    type: "modifyHeaders",
    requestHeaders: [{ header: SWAP_HEADER, operation: "set", value: cookie }]
  };
}

// 生成完整规则；priorityBase 越大越优先（同一请求命中多条时取高优先级）
function buildRules(cookie, baseId, priorityBase, vipEpisodes = true) {
  return RULES.flatMap((r, i) => {
    if (r.episode && !vipEpisodes) return [];
    // 测试只需带标记的扩展自身请求，不能临时接管正在播放的其他标签页。
    if (baseId === SESSION_BASE_ID && r.key !== "marker") return [];
    const action = cookieAction(cookie);
    if (r.episode || r.key === "marker") {
      action.responseHeaders = [{ header: "Set-Cookie", operation: "remove" }];
    }
    return [{
      id: baseId + i,
      priority: priorityBase + (RULES.length - i),
      condition: { ...r.cond },
      action
    }];
  });
}

async function getSettings() {
  return chrome.storage.local.get({ enabled: false, cookie: "" });
}

function cookieAccountId(cookie) {
  const m = String(cookie || "").match(/(?:^|;\s*)DedeUserID=([^;]+)/);
  return m ? m[1].trim() : "";
}

// ---------------- 常驻动态规则 ----------------
//
// 单次原子更新：removeRuleIds 与 addRules 放在同一次调用里，DNR 内部按原子
// 语义生效，不出现"已删未加"的真空窗口。
//
// 规则常驻：浏览器重启后动态规则依然存在，因此**不**在每次 Service Worker
// 唤醒时重建（重建有窗口，还会让正在加载的页面错过替换）。仅在需要时重建：
//   · 设置变更（storage.onChanged / 选项页保存）
//   · 扩展安装或更新
//   · 规则版本变化（RULES_VERSION，例如本次影响面收紧）
//   · 现有规则与期望不一致（被外部清掉时自愈）

const RULES_VERSION = 4;

async function readState() {
  return chrome.storage.local.get({
    enabled: false,
    cookie: "",
    rulesVersion: 0,
    vipEpisodes: true,
    // 默认最高画质：打开视频页自动切到该视频可用的最高清晰度
    autoTopQuality: true
  });
}

async function currentDynamicRuleIds() {
  const rules = await chrome.declarativeNetRequest.getDynamicRules();
  return rules.map((r) => r.id);
}

// 测试用的临时会话规则必须能被可靠清理：若测试中途页面/工作线程被打断
// （关闭标签、Service Worker 被杀），残留的会话规则会让"已关闭开关"的浏览器
// 仍在替换部分请求 —— 表现为"关了还生效"。这里在所有可能的入口都清理一遍。
async function clearSessionRules() {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: Array.from(new Set(LEGACY_SESSION_IDS.concat(ruleIds(SESSION_BASE_ID))))
    });
  } catch (_) { /* 无残留时静默 */ }
}

// 设置事件与弹窗确认可能同时到达；串行读取最新配置，避免旧写入覆盖新设置。
let rulesPending = Promise.resolve();
function applyRules(opts) {
  const job = rulesPending.then(() => updateRules(opts));
  rulesPending = job.catch(() => {});
  return job;
}

async function updateRules(opts) {
  const force = !!(opts && opts.force);
  const { enabled, cookie, rulesVersion, vipEpisodes } = await readState();
  const value = String(cookie || "").trim();
  const wanted = enabled && value ? buildRules(value, DYNAMIC_BASE_ID, 10, vipEpisodes) : [];
  const wantIds = wanted.map(r => r.id);
  const haveIds = await currentDynamicRuleIds();

  if (!force && rulesVersion === RULES_VERSION) {
    const same =
      haveIds.length === wantIds.length && wantIds.every((id) => haveIds.includes(id));
    if (same) {
      return { active: !!(enabled && value), changed: false, ruleCount: haveIds.length };
    }
  }

  const removeRuleIds = Array.from(new Set(LEGACY_DYNAMIC_IDS.concat(haveIds, wantIds)));
  const update = { removeRuleIds };
  if (enabled && value) {
    update.addRules = wanted;
  }

  await chrome.declarativeNetRequest.updateDynamicRules(update);
  await chrome.storage.local.set({ rulesVersion: RULES_VERSION });
  // 停用（或未配置）时，顺手清掉可能残留的测试会话规则
  if (!enabled || !value) await clearSessionRules();

  return {
    active: !!(enabled && value),
    changed: true,
    ruleCount: (update.addRules || []).length,
    reason: !value ? "尚未配置 Cookie" : (!enabled ? "未启用" : undefined)
  };
}

// ---------------- 生命周期 ----------------

chrome.runtime.onInstalled.addListener(() => {
  applyRules({ force: true }).catch((e) => console.warn("applyRules failed:", e));
});

chrome.runtime.onStartup.addListener(() => {
  applyRules().catch((e) => console.warn("applyRules failed:", e));
  clearSessionRules();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (!("enabled" in changes) && !("cookie" in changes) && !("vipEpisodes" in changes)) return;
  memberInfoCache = { at: 0, value: null };
  endMovieLaunch(movieLaunch).catch(() => {});
  applyRules({ force: true }).catch((e) => console.warn("applyRules failed:", e));
});

// 顶层只做幂等自愈检查（版本或规则集变化时才真正重建）
applyRules().catch((e) => console.warn("applyRules failed:", e));

// 仅由扩展弹窗触发：独立标签页的首个电影文档。常驻规则仍不包含主文档。
// 只接受当前官方播放页，不接收页面给出的 URL、Cookie 或任意请求参数。
function movieUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.origin !== "https://www.bilibili.com" || u.username || u.password) return "";
    const match = /^\/bangumi\/play\/((?:ep|ss)[1-9]\d{0,14})\/?$/.exec(u.pathname);
    return match ? u.origin + "/bangumi/play/" + match[1] : "";
  } catch (_) { return ""; }
}

const MOVIE_RULE = 201;
let movieLaunch = null;
// 若上次在导航过程中被强制中断，清掉遗留的单次规则。
chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [MOVIE_RULE] })
  .catch(() => {});
async function endMovieLaunch(launch) {
  if (!launch || movieLaunch !== launch) return;
  launch.cancelled = true;
  clearTimeout(launch.timer);
  if (!launch.cleanup) {
    launch.cleanup = chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [MOVIE_RULE] })
      .then(() => { if (movieLaunch === launch) movieLaunch = null; })
      .catch(error => { launch.cleanup = null; throw error; });
  }
  return launch.cleanup;
}

async function openMovie(sourceTabId) {
  if (movieLaunch) throw new Error("上一部电影正在载入，请稍后再试。");
  const source = await chrome.tabs.get(sourceTabId);
  const url = movieUrl(source.url);
  if (!url || !source.active) throw new Error("请从当前电影播放页打开。");
  const info = await chrome.tabs.sendMessage(source.id, { type: "movie-info" }, { frameId: 0 });
  if (!info?.film || info.url !== url) throw new Error("请刷新电影页后重试。");
  const account = await memberPageInfo();
  if (!account.active || !account.vipEpisodes || !account.user?.isLogin) {
    throw new Error("请先启用番剧 / 影视替换，并在设置页确认高清账号登录有效。");
  }
  if (movieLaunch) throw new Error("电影正在载入，请稍后再试。");
  const launch = movieLaunch = {};
  try {
    const tab = await chrome.tabs.create({ active: false, url: "about:blank", windowId: source.windowId });
    launch.tabId = tab.id;
    const settings = await readState();
    if (movieLaunch !== launch || launch.cancelled || !settings.enabled || !settings.vipEpisodes || !settings.cookie ||
        settings.cookie.trim() !== memberInfoCache.cookie) throw new Error("账号配置已变化，请重试。");
    const action = cookieAction(settings.cookie.trim());
    action.responseHeaders = [
      { header: "Set-Cookie", operation: "remove" },
      { header: "Cache-Control", operation: "set", value: "private, no-store" }
    ];
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [MOVIE_RULE],
      addRules: [{
        id: MOVIE_RULE, priority: 60, action,
        condition: {
          tabIds: [tab.id], urlFilter: "|" + url + "|", isUrlFilterCaseSensitive: true,
          resourceTypes: ["main_frame"], requestMethods: ["get"]
        }
      }]
    });
    if (movieLaunch !== launch || launch.cancelled) throw new Error("配置已变更，请重试。");
    launch.timer = setTimeout(() => endMovieLaunch(launch).catch(() => {}), 20000);
    await chrome.tabs.update(tab.id, { url, active: true });
    return { ok: true };
  } catch (error) {
    await endMovieLaunch(launch);
    if (launch.tabId) {
      const tab = await chrome.tabs.get(launch.tabId).catch(() => null);
      if (tab?.url === "about:blank" && !tab.active) await chrome.tabs.remove(launch.tabId);
    }
    throw error;
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (movieLaunch?.tabId === tabId) endMovieLaunch(movieLaunch).catch(() => {});
});

// ---------------- 消息处理 ----------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (!msg || typeof msg !== "object") {
        sendResponse({ ok: false, error: "无效消息" });
        return;
      }
      if (msg.type === "apply") {
        sendResponse({ ok: true, ...(await applyRules({ force: true })) });
      } else if (msg.type === "status") {
        const { enabled, cookie, autoTopQuality, vipEpisodes } = await readState();
        const rules = await chrome.declarativeNetRequest.getDynamicRules();
        sendResponse({
          ok: true,
          enabled: !!enabled,
          vipEpisodes,
          autoTopQuality: autoTopQuality !== false,
          hasCookie: !!(cookie || "").trim(),
          accountId: cookieAccountId(cookie),
          ruleCount: rules.length,
          ruleIds: rules.map((r) => r.id)
        });
      } else if (msg.type === "member-page-info") {
        if (movieLaunch && movieLaunch.tabId === _sender.tab?.id && _sender.frameId === 0) {
          await endMovieLaunch(movieLaunch);
        }
        // 供页面补丁脚本使用：用会员 Cookie 取一份"会员视角"的账号信息
        sendResponse(await memberPageInfo());
      } else if (msg.type === "open-movie" && _sender.url === chrome.runtime.getURL("popup.html")) {
        sendResponse(await openMovie(msg.tabId));
      } else if (msg.type === "test") {
        sendResponse(await runTest(msg.bvid));
      } else if (msg.type === "qrcode") {
        sendResponse(await qrcodeGenerate());
      } else if (msg.type === "qrcode-poll") {
        sendResponse(await qrcodePoll(msg.qrcodeKey));
      } else {
        sendResponse({ ok: false, error: "未知消息类型：" + msg.type });
      }
    } catch (e) {
      sendResponse({ ok: false, error: (e && e.message) || String(e) });
    }
  })();
  return true; // 异步 sendResponse
});

// ---------------- 工具函数 ----------------

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function apiGet(url) {
  const resp = await fetch(url, { credentials: "include", cache: "no-store" });
  let json;
  try {
    json = await resp.json();
  } catch (_) {
    json = { code: -1, message: "HTTP " + resp.status + "，响应不是 JSON" };
  }
  return json;
}

function normalizeBvid(input) {
  const m = String(input || "").match(/BV[0-9A-Za-z]{10}/);
  return m ? m[0] : String(input || "").trim();
}

// ---------------- 页面补丁所需的会员账号信息 ----------------

let memberInfoCache = { at: 0, value: null };

async function memberPageInfo() {
  await rulesPending;
  const { enabled, cookie, autoTopQuality, vipEpisodes } = await readState();
  const value = String(cookie || "").trim();
  if (!enabled || !value) {
    return { ok: true, active: false, autoTopQuality: false, reason: !value ? "未配置 Cookie" : "未启用" };
  }
  const wantTop = autoTopQuality !== false;
  if (memberInfoCache.cookie === value && memberInfoCache.value && Date.now() - memberInfoCache.at < 10000) {
    // 缓存命中也带上最新开关（开关可能刚被用户改动）
    return Object.assign({}, memberInfoCache.value, { autoTopQuality: wantTop, vipEpisodes });
  }

  let nav = null;
  try {
    nav = await apiGet("https://api.bilibili.com/x/web-interface/nav?_hqswap=1");
  } catch (e) {
    const out = { ok: true, active: true, autoTopQuality: wantTop, user: null, error: (e && e.message) || String(e) };
    memberInfoCache = { at: Date.now(), cookie: value, value: out };
    return out;
  }

  const d = (nav && nav.data) || {};
  const info = {
    ok: true,
    active: true,
    autoTopQuality: wantTop,
    vipEpisodes,
    user: (nav && nav.code === 0)
      ? {
        isLogin: !!d.isLogin,
        vipStatus: d.isLogin && Number(d.vipStatus ?? d.vip?.status) === 1 ? 1 : 0,
        vipType: d.vipType || 0
      }
      : null,
    error: (nav && nav.code !== 0) ? (nav.message || ("code " + nav.code)) : undefined
  };
  memberInfoCache = { at: Date.now(), cookie: value, value: info };
  return info;
}

// ---------------- 连通性测试 ----------------

async function runTest(bvidInput) {
  const { cookie } = await readState();
  const value = String(cookie || "").trim();
  if (!value) {
    return { ok: false, error: "尚未配置 Cookie，请先在设置页填写并保存" };
  }

  const result = { ok: true, account: null, browserAccount: null, video: null };

  // 临时会话规则：即使主开关关闭，测试也能使用填写的 Cookie
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: Array.from(new Set(LEGACY_SESSION_IDS.concat(ruleIds(SESSION_BASE_ID)))),
    addRules: buildRules(value, SESSION_BASE_ID, 50)
  });

  try {
    await sleep(200); // 等待规则生效

    // 1) 替换 Cookie 的账号信息（nav + 标记 → 命中替换规则）
    const nav = await apiGet("https://api.bilibili.com/x/web-interface/nav?_hqswap=1");
    if (nav && nav.code === 0 && nav.data) {
      result.account = {
        isLogin: !!nav.data.isLogin,
        uname: nav.data.uname || "",
        mid: nav.data.mid || 0,
        vipStatus: !!nav.data.vipStatus,
        vipType: nav.data.vipType || 0
      };
    } else {
      result.account = {
        isLogin: false,
        error: (nav && nav.message) || "接口异常"
      };
    }

    // 2) 视频清晰度测试（best-effort：该接口可能需要 wbi 签名，失败不影响结论）
    const bvid = normalizeBvid(bvidInput);
    if (bvid) {
      const page = await apiGet(
        "https://api.bilibili.com/x/player/pagelist?bvid=" +
        encodeURIComponent(bvid) + "&_hqswap=1"
      );
      if (!page || page.code !== 0 || !Array.isArray(page.data) || page.data.length === 0) {
        result.video = {
          ok: false,
          error: "获取视频信息失败：" + ((page && page.message) || "未知错误")
        };
      } else {
        const cid = page.data[0].cid;
        const play = await apiGet(
          "https://api.bilibili.com/x/player/wbi/playurl?bvid=" + encodeURIComponent(bvid) +
          "&cid=" + cid + "&qn=127&fnval=4048&fourk=1&_hqswap=1"
        );
        if (!play || play.code !== 0) {
          result.video = {
            ok: false,
            error:
              "playurl 请求失败：" + ((play && play.message) || "未知错误") +
              "。该接口部分参数需要 wbi 签名，失败不代表 Cookie 无效——" +
              "上面账号信息正常即可说明替换生效（实际取流请打开视频页验证）。"
          };
        } else {
          const d = play.data || {};
          const ids = (d.dash && Array.isArray(d.dash.video))
            ? d.dash.video.map((v) => v.id)
            : [];
          result.video = {
            ok: true,
            returnedQuality: d.quality,
            maxDashId: ids.length ? Math.max.apply(null, ids) : null,
            formats: (d.support_formats || []).map((f) => ({
              qn: f.quality,
              desc: f.new_desc || f.display_desc || "qn " + f.quality
            }))
          };
        }
      }
    }
  } finally {
    // 移除临时测试规则
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: Array.from(new Set(LEGACY_SESSION_IDS.concat(ruleIds(SESSION_BASE_ID))))
    });
  }

  return result;
}

// ---------------- 扫码登录（自动获取 Cookie） ----------------
//
// 调用 B 站官方扫码登录接口（与网页版登录二维码同一套流程）。
// 2026 年 8 月起 B 站改版：登录成功后不再把 SESSDATA 拼在回执 URL 上，
// 而是通过 Set-Cookie 下发。因此登录成功后需要：
//   1. 读取 poll 响应写入浏览器 Cookie jar 的登录态
//   2. 若不足，访问 data.url（crossDomain 票据链接）让其 Set-Cookie 写入 jar
//   3. 用 chrome.cookies 读取登录态，合并设备 Cookie 后保存
//   4. 恢复本机原登录态（不影响当前浏览器的登录账号）
// 注意：浏览器 fetch 无法读取 Set-Cookie 响应头（安全限制），但 Set-Cookie
// 仍会被网络栈处理并写入 Cookie jar，可用 chrome.cookies 读取。

// 设备指纹类 Cookie：与账号无关，来自本机浏览器，可直接复用
const DEVICE_COOKIE_NAMES = ["buvid3", "buvid4", "b_nut", "buvid2", "b_lsid", "_uuid"];

async function getDeviceCookies() {
  try {
    const all = await chrome.cookies.getAll({ domain: "bilibili.com" });
    const map = new Map();
    for (const c of all) {
      if (DEVICE_COOKIE_NAMES.includes(c.name) && !map.has(c.name)) {
        map.set(c.name, c.value);
      }
    }
    return Array.from(map, ([k, v]) => k + "=" + v);
  } catch (_) {
    return [];
  }
}

// 账号级 Cookie：登录成功后需恢复原值，避免改变本浏览器当前登录账号
const ACCOUNT_COOKIE_NAMES = ["SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5"];

async function snapshotAccountCookies() {
  try {
    const all = await chrome.cookies.getAll({ domain: "bilibili.com" });
    const list = all.filter((c) => ACCOUNT_COOKIE_NAMES.includes(c.name));
    const map = new Map(list.map((c) => [c.name, c.value]));
    return { list, map };
  } catch (_) {
    return { list: [], map: new Map() };
  }
}

function cookieSetObj(c) {
  const host = c.domain.replace(/^\./, "");
  const o = {
    url: "https://" + host + c.path,
    name: c.name,
    value: c.value,
    path: c.path,
    secure: c.secure,
    httpOnly: c.httpOnly,
    sameSite: c.sameSite
  };
  if (c.domain.startsWith(".")) o.domain = c.domain;
  if (c.expirationDate) o.expirationDate = c.expirationDate;
  return o;
}

async function restoreAccountCookies(snapshot) {
  try {
    const now = await chrome.cookies.getAll({ domain: "bilibili.com" });
    for (const c of now) {
      if (!ACCOUNT_COOKIE_NAMES.includes(c.name)) continue;
      await chrome.cookies.remove({
        url: "https://" + c.domain.replace(/^\./, "") + c.path,
        name: c.name
      });
    }
    for (const c of snapshot.list) {
      await chrome.cookies.set(cookieSetObj(c));
    }
  } catch (_) {
    /* 恢复失败不影响主流程 */
  }
}

async function restoreIfChanged(snapshot) {
  const now = await snapshotAccountCookies();
  const changed = ACCOUNT_COOKIE_NAMES.some(
    (n) => (now.map.get(n) || "") !== (snapshot.map.get(n) || "")
  );
  if (changed) await restoreAccountCookies(snapshot);
}

async function qrcodeGenerate() {
  const json = await apiGet(
    "https://passport.bilibili.com/x/passport-login/web/qrcode/generate" +
      "?source=main-fe-header&go_url=" + encodeURIComponent("https://www.bilibili.com/") +
      "&_ts=" + Date.now()
  );
  if (!json || json.code !== 0 || !json.data || !json.data.url || !json.data.qrcode_key) {
    return { ok: false, error: (json && json.message) || "生成二维码失败" };
  }
  return {
    ok: true,
    url: json.data.url,
    qrcodeKey: json.data.qrcode_key,
    expiresAt: Date.now() + 180000
  };
}

async function qrcodePoll(qrcodeKey) {
  const snap = await snapshotAccountCookies();
  try {
    const json = await apiGet(
      "https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=" +
        encodeURIComponent(qrcodeKey || "") + "&source=main-fe-header"
    );
    if (!json || json.code !== 0 || !json.data) {
      return { ok: false, error: (json && json.message) || "查询扫码状态失败" };
    }
    const d = json.data;
    // 86101 未扫码；86090 已扫码待确认；86038 已过期；0 成功
    if (d.code === 86101) return { ok: true, status: "waiting" };
    if (d.code === 86090) return { ok: true, status: "scanned" };
    if (d.code === 86038) return { ok: true, status: "expired" };
    if (d.code !== 0) {
      return { ok: true, status: "unknown", message: d.message || "code " + d.code };
    }

    const WANTED = ["SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5"];
    const found = new Map();

    if (d.cookie_info && Array.isArray(d.cookie_info.cookies)) {
      for (const c of d.cookie_info.cookies) {
        if (c && c.name && c.value && WANTED.includes(c.name) && !found.has(c.name)) {
          found.set(c.name, c.value);
        }
      }
    }
    if (d.url) {
      try {
        const u = new URL(d.url);
        for (const name of WANTED) {
          const v = u.searchParams.get(name);
          if (v && !found.has(name)) found.set(name, v);
        }
      } catch (_) { /* url 非法时跳过 */ }
    }
    const afterPoll = await snapshotAccountCookies();
    for (const n of WANTED) {
      const v = afterPoll.map.get(n);
      if (v && v !== snap.map.get(n) && !found.has(n)) found.set(n, v);
    }
    if (!found.has("SESSDATA") && d.url) {
      try {
        await fetch(d.url, { credentials: "include", redirect: "follow", cache: "no-store" });
      } catch (_) { /* 忽略 */ }
      const afterLand = await snapshotAccountCookies();
      for (const n of WANTED) {
        const v = afterLand.map.get(n);
        if (v && v !== snap.map.get(n) && !found.has(n)) found.set(n, v);
      }
    }

    if (!found.has("SESSDATA")) {
      return {
        ok: false,
        error:
          "已扫码登录，但未能从浏览器 Cookie 获取 SESSDATA。" +
          "B 站 2026-08 改版后凭证经 Set-Cookie 下发，当前浏览器可能未在扩展请求中处理该响应头。" +
          "请改用手动 Cookie 方式：F12→Network→任一 api.bilibili.com 请求→复制 cookie 值→" +
          "粘贴到设置页并保存（手动方式必然可用）。"
      };
    }

    const loginCookies = WANTED.filter((n) => found.has(n)).map((n) => n + "=" + found.get(n));
    const deviceCookies = await getDeviceCookies();
    const cookie = deviceCookies.concat(loginCookies).join("; ");

    await chrome.storage.local.set({ cookie, enabled: true });
    await applyRules({ force: true });
    return { ok: true, status: "success", cookie };
  } finally {
    await restoreIfChanged(snap);
  }
}
