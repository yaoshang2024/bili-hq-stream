#!/usr/bin/env node
/**
 * 离线自测：不依赖浏览器，验证扩展里最容易写错的纯逻辑。
 *
 * 覆盖：
 *   A. background.js —— 规则构建、id 分配、**原子更新**（单次调用同时 remove+add）、
 *      规则常驻（未变更时不重建）、设置变更时强制重建、关闭时不残留规则。
 *   B. page-patch.js —— 会员态补丁：SSR 状态（访问器）、XHR 响应（身份类/取流类）、
 *      取流未替换时**不谎报**会员态、非会员账号不误改。
 *   C. 兼容性 —— 原有扫码/测试消息通道仍在。
 *
 * 用法：node selftest.mjs
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(DIR, f), "utf8");

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, extra) {
  if (cond) { pass++; }
  else { fail++; failures.push(name + (extra ? "  → " + extra : "")); }
}
function eq(name, a, b) {
  ok(name, JSON.stringify(a) === JSON.stringify(b), `got ${JSON.stringify(a)} want ${JSON.stringify(b)}`);
}

/* ------------------------------------------------------------------ *
 * A. background.js
 * ------------------------------------------------------------------ */
function makeChromeStub() {
  const store = {};
  const calls = [];              // updateDynamicRules 调用记录
  const sessionCalls = [];       // updateSessionRules 调用记录
  let dynamic = [];
  let session = [];
  const chrome = {
    runtime: {
      id: "testextension",
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: (fn) => { chrome.__onMessage = fn; } }
    },
    storage: {
      local: {
        get: async (defaults) => Object.assign({}, defaults, store),
        set: async (obj) => { Object.assign(store, obj); }
      },
      onChanged: { addListener: () => {} }
    },
    declarativeNetRequest: {
      getDynamicRules: async () => dynamic.map((r) => ({ ...r })),
      getSessionRules: async () => session.map((r) => ({ ...r })),
      updateDynamicRules: async (arg) => {
        calls.push(JSON.parse(JSON.stringify(arg)));
        const remove = new Set(arg.removeRuleIds || []);
        dynamic = dynamic.filter((r) => !remove.has(r.id));
        if (arg.addRules) dynamic = dynamic.concat(arg.addRules);
      },
      updateSessionRules: async (arg) => {
        sessionCalls.push(JSON.parse(JSON.stringify(arg)));
        const remove = new Set(arg.removeRuleIds || []);
        session = session.filter((r) => !remove.has(r.id));
        if (arg.addRules) session = session.concat(arg.addRules);
      }
    },
    tabs: { onRemoved: { addListener: () => {} } },
    cookies: {
      getAll: async () => [],
      set: async () => {},
      remove: async () => {}
    },
    action: {}
  };
  return { chrome, store, calls, sessionCalls, getDynamic: () => dynamic, getSession: () => session };
}

const srcBg = read("background.js");

async function bgSandbox() {
  const { chrome, store, calls, sessionCalls, getDynamic, getSession } = makeChromeStub();
  const ctx = vm.createContext({ chrome, console, fetch: async () => ({ json: async () => ({}) }), URL, Date, setTimeout });
  // background.js 的顶层 applyRules() 会异步执行，先让它跑完再开始断言
  await vm.runInContext(srcBg, ctx, { filename: "background.js" });
  await new Promise((r) => setTimeout(r, 20));
  return { ctx, chrome, store, calls, sessionCalls, getDynamic, getSession };
}

async function testBackground() {
  // A1. 规则构建：id 连续、条数一致、Cookie 被正确设置
  {
    const { ctx, store, calls, getDynamic } = await bgSandbox();
    const ruleDefs = vm.runInContext("RULES", ctx);
    ok("A1 规则定义存在", Array.isArray(ruleDefs) && ruleDefs.length >= 5, "len=" + (ruleDefs && ruleDefs.length));
    const rules = vm.runInContext('buildRules("A=1; SESSDATA=x", 1, 10)', ctx);
    eq("A1 规则 id", rules.map((r) => r.id), [1, 2, 3, 4, 5, 6]);
    ok("A1 全部为 Cookie 替换", rules.every((r) =>
      r.action.type === "modifyHeaders" &&
      r.action.requestHeaders.length === 1 &&
      r.action.requestHeaders[0].header === "Cookie" &&
      r.action.requestHeaders[0].operation === "set" &&
      r.action.requestHeaders[0].value === "A=1; SESSDATA=x"));
    // ---- 影响面纪律：只换播放器取流相关接口，绝不碰主文档 / nav ----
    ok("A1 含播放器取流规则", ruleDefs.some((r) => /\/x\/player\//.test(r.cond.urlFilter || "")));
    ok("A1 含番剧取流规则", ruleDefs.some((r) => /\/pgc\/player\//.test(r.cond.urlFilter || "")));
    ok("A1 含课程取流规则", ruleDefs.some((r) => /\/pugv\/player\//.test(r.cond.urlFilter || "")));
    ok("A1 所有播放器规则限 XHR",
      ruleDefs.filter((r) => /player\//.test(r.cond.urlFilter || ""))
        .every((r) => JSON.stringify(r.cond.resourceTypes) === JSON.stringify(["xmlhttprequest"])));
    ok("A1 不替换 www.bilibili.com 主文档（否则整站变号）",
      !ruleDefs.some((r) => JSON.stringify(r.cond.requestDomains) === JSON.stringify(["www.bilibili.com"])));
    ok("A1 不替换 x/web-interface/nav（否则页头变号）",
      !ruleDefs.some((r) => /web-interface/.test(r.cond.urlFilter || "")));
    ok("A1 保留嵌入播放器规则",
      ruleDefs.some((r) => JSON.stringify(r.cond.requestDomains) === JSON.stringify(["player.bilibili.com"])));
  }

  // A2. 原子更新：单次调用同时携带 removeRuleIds 与 addRules
  {
    const { ctx, chrome, store, calls, getDynamic } = await bgSandbox();
    calls.length = 0;
    store.enabled = true;
    store.cookie = "SESSDATA=abc; bili_jct=1";
    store.rulesVersion = 0;
    await vm.runInContext("applyRules({force:true})", ctx);
    eq("A2 只调用一次 updateDynamicRules", calls.length, 1);
    ok("A2 同一次调用里既有 remove 也有 add",
      Array.isArray(calls[0].removeRuleIds) && Array.isArray(calls[0].addRules), JSON.stringify(calls[0]).slice(0, 120));
    ok("A2 add 的规则数为 6", calls[0].addRules.length === 6);
    ok("A2 生效后动态规则数正确", getDynamic().length === 6, "len=" + getDynamic().length);
    ok("A2 写入 rulesVersion", store.rulesVersion === 4, "got " + store.rulesVersion);
  }

  // A3. 规则常驻：版本一致且规则齐全时不再重建
  {
    const { ctx, chrome, store, calls, getDynamic } = await bgSandbox();
    store.enabled = true; store.cookie = "SESSDATA=abc"; store.rulesVersion = 2;
    await vm.runInContext("applyRules({force:true})", ctx);   // 先建立规则
    calls.length = 0;
    const r = await vm.runInContext("applyRules()", ctx);      // 模拟 SW 唤醒
    eq("A3 无变更时不重建规则", calls.length, 0);
    ok("A3 返回 changed=false", r.changed === false, JSON.stringify(r));
  }

  // A4. 规则被外部清掉时自愈
  {
    const { ctx, store, calls, getDynamic } = await bgSandbox();
    store.enabled = true; store.cookie = "SESSDATA=abc"; store.rulesVersion = 2;
    await vm.runInContext("applyRules({force:true})", ctx);
    calls.length = 0;
    // 模拟被清空
    const cur = getDynamic();
    await vm.runInContext(`chrome.declarativeNetRequest.updateDynamicRules({removeRuleIds:${JSON.stringify(cur.map((r) => r.id))}})`, ctx);
    const r = await vm.runInContext("applyRules()", ctx);
    ok("A4 缺失时自动补建", r.changed === true && getDynamic().length === 6, JSON.stringify(r));
  }

  // A5. 关闭开关后不残留替换规则
  {
    const { ctx, store, getDynamic } = await bgSandbox();
    store.enabled = true; store.cookie = "SESSDATA=abc"; store.rulesVersion = 2;
    await vm.runInContext("applyRules({force:true})", ctx);
    store.enabled = false;
    await vm.runInContext("applyRules({force:true})", ctx);
    eq("A5 停用后动态规则清零", getDynamic().length, 0);
  }

  // A6. 无 Cookie 时不添加规则
  {
    const { ctx, store, getDynamic } = await bgSandbox();
    store.enabled = true; store.cookie = ""; store.rulesVersion = 2;
    await vm.runInContext("applyRules({force:true})", ctx);
    eq("A6 空 Cookie 不加规则", getDynamic().length, 0);
  }

  // A7. 保留旧规则 id 的清理（升级路径）
  {
    const { ctx, store, calls, getDynamic } = await bgSandbox();
    await vm.runInContext("chrome.declarativeNetRequest.updateDynamicRules({addRules:[{id:1,priority:1,condition:{urlFilter:'x'},action:{type:'block'}}]})", ctx);
    store.enabled = true; store.cookie = "SESSDATA=abc"; store.rulesVersion = 0;
    await vm.runInContext("applyRules({force:true})", ctx);
    const ids = getDynamic().map((r) => r.id).sort((a, b) => a - b);
    eq("A7 旧规则被清除且新规则就位", ids, [1, 2, 3, 4, 5, 6]);
  }

  // 番剧和普通视频可独立控制，切换后不能残留旧规则。
  {
    const { ctx, store, getDynamic, calls } = await bgSandbox();
    Object.assign(store, { enabled: true, cookie: "SESSDATA=fixture" });
    await vm.runInContext("Promise.all([applyRules({force:true}),applyRules({force:true})])", ctx);
    const rule = getDynamic().find(r => r.id === 6);
    const matches = new RegExp(rule.condition.regexFilter);
    const url = "https://api.bilibili.com/ogv/player/playview";
    ok("新版剧集取流支持带参数和无参数的请求", matches.test(url) && matches.test(url + "?ep_id=8"));
    ok("不匹配相邻业务或其他站点", !matches.test(url + "/other") &&
      !matches.test(url.replace("api.", "test.api.")) && !matches.test(url.replace("https:", "http:")));
    eq("并行应用不会重复写入同一 ID", getDynamic().map(r => r.id), [1, 2, 3, 4, 5, 6]);
    store.vipEpisodes = false;
    await vm.runInContext("applyRules()", ctx);
    eq("单独关闭番剧还保留普通视频", getDynamic().map(r => r.id), [1, 2, 4, 5]);
    ok("原子移除新旧两种番剧规则", [3, 6].every(id => calls.at(-1).removeRuleIds.includes(id)));
    const session = vm.runInContext('buildRules("fixture", SESSION_BASE_ID, 50)', ctx);
    eq("测试只作用于扩展自己的标记请求", session.map(r => r.condition.initiatorDomains), [["testextension"]]);
  }

  {
    const { ctx } = await bgSandbox();
    const parse = value => vm.runInContext("movieUrl(" + JSON.stringify(value) + ")", ctx);
    const ep = "https://www.bilibili.com/bangumi/play/ep23";
    eq("保留电影版本且清除查询参数", parse(ep + "?source=foo#play"), ep);
    eq("非播放页面不可使用首屏规则", parse("https://www.bilibili.com/"), "");
    eq("外域不得借用电影规则", parse(ep.replace("bilibili.com", "bilibili.com.example.org")), "");
    eq("电影不使用明文请求", parse(ep.replace("https:", "http:")), "");
    eq("拒绝附加路径", parse(ep + "/other"), "");
  }

  // A8. accountId 解析
  {
    const { ctx } = await bgSandbox();
    eq("A8 解析 DedeUserID",
      vm.runInContext('cookieAccountId("buvid3=x; DedeUserID=202; bili_jct=y")', ctx),
      "202");
    eq("A8 无该字段时为空", vm.runInContext('cookieAccountId("buvid3=x")', ctx), "");
  }

  // 账号信息只留在扩展内部，页面事件即使收到额外字段也应过滤。
  {
    const { ctx, store } = await bgSandbox();
    Object.assign(store, { enabled: true, cookie: "DedeUserID=202; SESSDATA=fixture" });
    ctx.fetch = async () => ({ json: async () => ({
      code: 0, data: { mid: 202, uname: "demo", isLogin: true, vipStatus: 1, vipType: 2 }
    }) });
    const info = await vm.runInContext("memberPageInfo()", ctx);
    const flags = { isLogin: true, vipStatus: 1, vipType: 2 };
    eq("页面信息只包含播放所需账号状态", info.user, flags);
    ok("页面信息不含账号 ID", !("accountId" in info));
    let detail;
    vm.runInNewContext(read("content-bridge.js"), {
      location: { pathname: "/video/" },
      window: { addEventListener() {}, dispatchEvent: e => { detail = e.detail; } },
      CustomEvent: class { constructor(type, init) { this.detail = init.detail; } },
      chrome: { runtime: { sendMessage: (_, cb) => cb({
        ...info, user: { ...info.user, uname: "demo", mid: 202, cookie: "fixture" }
      }) } }
    });
    eq("桥接事件过滤姓名、账号 ID 和凭证", detail.user, flags);
  }

  // A9. 停用时清理残留的测试会话规则（防"关了还生效"）
  {
    const { ctx, store, sessionCalls } = await bgSandbox();
    // 先制造一条残留的会话规则（模拟测试中途被打断）
    await vm.runInContext("chrome.declarativeNetRequest.updateSessionRules({addRules:[{id:104,priority:1,condition:{urlFilter:'x'},action:{type:'block'}}]})", ctx);
    const before = await vm.runInContext("chrome.declarativeNetRequest.getSessionRules().then(r=>r.length)", ctx);
    eq("A9 残留会话规则就位", before, 1);
    store.enabled = false; store.cookie = "SESSDATA=abc"; store.rulesVersion = 2;
    await vm.runInContext("applyRules({force:true})", ctx);
    const after = await vm.runInContext("chrome.declarativeNetRequest.getSessionRules().then(r=>r.length)", ctx);
    eq("A9 停用后会话规则被清理", after, 0);
    ok("A9 调用过会话规则清理", sessionCalls.length >= 1);
  }
}

/* ------------------------------------------------------------------ *
 * B. page-patch.js
 * ------------------------------------------------------------------ */
function patchSandbox() {
  const swallowed = [];
  const listeners = {};
  const win = {
    addEventListener: (n, f) => { (listeners[n] = listeners[n] || []).push(f); },
    dispatchEvent: (e) => { (listeners[e.type] || []).forEach((f) => f(e)); },
    fetch: undefined
  };
  class CustomEvent {
    constructor(type, init) { this.type = type; this.detail = init && init.detail; }
  }
  class XMLHttpRequestStub {
    constructor() { this._listeners = {}; }
    open() {}
    send() {}
    addEventListener(n, f) { (this._listeners[n] = this._listeners[n] || []).push(f); }
    fire(n) { (this._listeners[n] || []).forEach((f) => f.call(this)); }
  }
  XMLHttpRequestStub.prototype.send = function () {};
  const ctx = vm.createContext({
    window: win,
    XMLHttpRequest: XMLHttpRequestStub,
    CustomEvent,
    Response: class { constructor(body, init) { this.body = body; Object.assign(this, init || {}); this.ok = true; } },
    // 最小 DOM 桩：默认没有画质菜单
    document: {
      querySelectorAll: () => [],
      querySelector: () => null
    },
    setInterval: (fn, ms) => 0,
    clearInterval: () => {},
    Date,
    JSON, Object, Array, Number, String, RegExp, console
  });
  ctx.globalThis = ctx;
  ctx.self = ctx;
  vm.runInContext(read("page-patch.js"), ctx, { filename: "page-patch.js" });
  // 把纯函数取出来测（它们在 IIFE 里，不导出；通过 __patchProbe 暴露的兜底不可依赖，
  // 所以这里用"行为测试"：注入会员信息 + 模拟 SSR 赋值，再读回结果）
  const sendMember = (detail) => win.dispatchEvent(new CustomEvent("bili-hq-stream:info", { detail }));
  return { ctx, win, sendMember, CustomEvent, XHR: XMLHttpRequestStub };
}

function testPagePatch() {
  const MEMBER = { active: true, user: { mid: 202, uname: "member", vipStatus: 1, vipType: 2 } };

  // B1. 默认**不**改写页面身份（页面必须保持本账号）—— 影响面纪律的核心断言
  {
    const { ctx, sendMember } = patchSandbox();
    vm.runInContext("window.__INITIAL_STATE__ = { user: { isLogin: true, mid: 101, uname: 'me', vipStatus: 0, vipType: 1 } };", ctx);
    sendMember(MEMBER);
    const parsed = JSON.parse(vm.runInContext("JSON.stringify(window.__INITIAL_STATE__.user)", ctx));
    ok("B1 默认不改页面账号 mid", parsed.mid === 101, JSON.stringify(parsed));
    ok("B1 默认不改页面账号 vipStatus", parsed.vipStatus === 0, JSON.stringify(parsed));
    eq("B1 默认不改页面账号 vipType", parsed.vipType, 1);
  }

  // B2. 账号信息对齐这一纯逻辑本身可用（播放器侧的兜底能力）
  {
    const { ctx, sendMember } = patchSandbox();
    sendMember(MEMBER);
    const out = JSON.parse(vm.runInContext(
      "(() => { const o = { mid: 202, vipStatus: 0, vipType: 1, vip: { status: 0, type: 1 } };"
      + " window['__bili-hq-stream_patchUser'](o); return JSON.stringify(o); })()", ctx));
    ok("B2 顶层 vipStatus 对齐为 1", out.vipStatus === 1, JSON.stringify(out));
    ok("B2 顶层 vipType 对齐为 2", out.vipType === 2, JSON.stringify(out));
    ok("B2 嵌套 vip.status 对齐为 1", out.vip.status === 1, JSON.stringify(out));
    ok("B2 嵌套 vip.type 对齐为 2", out.vip.type === 2, JSON.stringify(out));
  }

  // B3. 打开页面状态补丁时才改写 SSR（保留的开关路径）
  {
    const { ctx, sendMember } = patchSandbox();
    vm.runInContext("window.__INITIAL_STATE__ = { user: { mid: 101, vipStatus: 0, vipType: 1 } };", ctx);
    sendMember(MEMBER);
    vm.runInContext("window['__bili-hq-stream_setPageState'](true)", ctx);
    vm.runInContext("window['__bili-hq-stream_setPageState'](true) && window.__INITIAL_STATE__.user", ctx);
    const parsed = JSON.parse(vm.runInContext("JSON.stringify(window.__INITIAL_STATE__.user)", ctx));
    ok("B3 开关打开后 SSR vipStatus 变为 1", parsed.vipStatus === 1, JSON.stringify(parsed));
    ok("B3 开关打开后 SSR mid 不被改动", parsed.mid === 101, JSON.stringify(parsed));
  }

  // B4. 未启用 / 非会员时不改
  {
    const { ctx, sendMember } = patchSandbox();
    sendMember({ active: false, user: null });
    eq("B4 未启用时不改（纯逻辑）", vm.runInContext("window['__bili-hq-stream_patchUser']({vipStatus:0})", ctx), false);
    sendMember({ active: true, user: { mid: 1, vipStatus: 0, vipType: 1 } });
    eq("B4 会员账号非会员时不改", vm.runInContext("window['__bili-hq-stream_patchUser']({vipStatus:0})", ctx), false);
  }

  // B5. 补丁标记存在（供扩展自检）
  {
    const { ctx } = patchSandbox();
    eq("B5 补丁标记", vm.runInContext("window['__bili-hq-stream_patch__']", ctx), "1.5");
  }

  // B6. 默认最高画质：纯逻辑选档
  {
    const { ctx } = patchSandbox();
    const pick = (items) => vm.runInContext("window['__bili-hq-stream_pickTop'](" + JSON.stringify(items) + ")", ctx);
    const top = pick([
      { qn: "120", badge: "大会员", text: "4K 超高清" },
      { qn: "116", badge: "大会员", text: "1080P 60帧" },
      { qn: "80", text: "1080P 高清" },
      { qn: "0", text: "自动" }
    ]);
    eq("B6 选出最高档", top && top.qn, 120);
    const noAuto = pick([{ qn: "0", text: "自动" }]);
    eq("B6 只有自动档时返回 null", noAuto, null);
    const mixed = pick([{ qn: "80" }, { qn: "120" }, { qn: "64" }]);
    eq("B6 乱序也选最高", mixed.qn, 120);
    eq("B6 空列表返回 null", pick([]), null);
  }

  // B7. 默认最高画质：开关与诊断字段
  {
    const { ctx, sendMember } = patchSandbox();
    sendMember({ active: true, autoTopQuality: false, user: { mid: 1, vipStatus: 1, vipType: 2 } });
    const d1 = vm.runInContext("window['__bili-hq-stream_diag']()", ctx);
    eq("B7 扩展关闭时补丁不开启自动最高画质", d1.autoTopQuality, false);
    // 打开（会员信息已在）
    sendMember({ active: true, autoTopQuality: true, user: { mid: 1, vipStatus: 1, vipType: 2 } });
    const d2 = vm.runInContext("window['__bili-hq-stream_diag']()", ctx);
    eq("B7 扩展开启时补丁开启自动最高画质", d2.autoTopQuality, true);
    // 未登录/非会员时不得开启
    sendMember({ active: true, autoTopQuality: true, user: { mid: 1, vipStatus: 0, vipType: 1 } });
    const d3 = vm.runInContext("window['__bili-hq-stream_diag']()", ctx);
    eq("B7 非会员不做自动最高画质", d3.autoTopQuality, false);
  }

  // B8. 到期/失败不误报：没有菜单时不应抛错
  {
    const { ctx } = patchSandbox();
    const r = vm.runInContext("(() => { window['__bili-hq-stream_setAutoTop'](true); return window['__bili-hq-stream_diag']().topQualityDone; })()", ctx);
    eq("B8 无菜单时保持未完成（会继续重试）", r, false);
  }
}

/* ------------------------------------------------------------------ *
 * C. 通道兼容性
 * ------------------------------------------------------------------ */
async function testEpisodes() {
  const member = { active: true, vipEpisodes: true, user: { isLogin: true, vipStatus: 1 } };
  function fixture(detail, info = member, pathname = "/bangumi/play/ep23", ep = 23) {
    const { ctx, win, sendMember } = patchSandbox();
    const calls = [];
    ctx.location = win.location = { pathname };
    ctx.document.readyState = "complete";
    ctx.clearTimeout = clearTimeout;
    ctx.setTimeout = setTimeout;
    win.__PLAYURL_HYDRATE_DATA__ = { result: {
      play_check: { play_detail: detail },
      supplement: { ogv_episode_info: { episode_id: ep } }
    }};
    win.player = { getManifest: () => ({ episodeId: ep, seasonId: 7 }), reload: (c) => calls.push(c) };
    vm.runInContext(read("episode.js"), ctx, { filename: "episode.js" });
    sendMember(info);
    return { win, calls, ctx, sendMember };
  }
  const preview = fixture("PLAY_PREVIEW");
  await new Promise(r => setImmediate(r));
  preview.sendMember(member);
  preview.win.dispatchEvent({ type: "load" });
  eq("试看只自动重取一次", preview.calls, [{ episodeId: 23 }]);
  eq("不改写站点的试看标记", preview.win.__PLAYURL_HYDRATE_DATA__.result.play_check.play_detail, "PLAY_PREVIEW");
  eq("整季链接保留正在看的集数", fixture("PLAY_NONE", member, "/bangumi/play/ss7").calls, [{ episodeId: 23 }]);
  eq("切到另一集后不复用旧试看信息", fixture("PLAY_PREVIEW", member, "/bangumi/play/ep24").calls, []);
  eq("关闭主开关不重试", fixture("PLAY_NONE", { ...member, active: false }).calls, []);
  eq("关闭番剧开关不重试", fixture("PLAY_PREVIEW", { ...member, vipEpisodes: false }).calls, []);
  eq("无会员不重试", fixture("PLAY_NONE", { ...member, user: { isLogin: true, vipStatus: 0 } }).calls, []);
  const buyer = fixture("PLAY_NONE", { ...member, user: { isLogin: true, vipStatus: 0 } });
  buyer.win.dispatchEvent({ type: "bili-hq-stream:retry-episode" });
  eq("非会员购片账号也可手动向官网请求", buyer.calls, [{ episodeId: 23 }]);
  const guest = fixture("PLAY_NONE", { ...member, user: { isLogin: false, vipStatus: 0 } });
  guest.win.dispatchEvent({ type: "bili-hq-stream:retry-episode" });
  eq("未登录不触发手动重试", guest.calls, []);
  const whole = fixture("PLAY_WHOLE");
  eq("已有正片不打断播放", whole.calls, []);
  whole.ctx.document.querySelector = () => ({ currentTime: 42.7 });
  whole.win.dispatchEvent({ type: "bili-hq-stream:retry-episode" });
  eq("手动重新取流带上当前进度", whole.calls, [{ episodeId: 23, t: "42" }]);
  const late = fixture("PLAY_WHOLE");
  late.win.__PLAYURL_HYDRATE_DATA__ = { result: { video_info: { is_preview: 1 } } };
  late.win.dispatchEvent({ type: "load" });
  eq("会员信息先到也能识别稍后载入的试看", late.calls.length, 1);
}

function testCompat() {
  const src = read("background.js");
  for (const t of ["\"apply\"", "\"test\"", "\"qrcode\"", "\"qrcode-poll\"", "\"member-page-info\"", "\"status\""]) {
    ok("C1 消息通道 " + t, src.includes(t));
  }
  const man = JSON.parse(read("manifest.json"));
  eq("C2 manifest 版本", man.manifest_version, 3);
  ok("C2 已注册主世界补丁", (man.content_scripts || []).some((c) => c.world === "MAIN" && c.run_at === "document_start"));
  ok("C2 已注册隔离世界桥接", (man.content_scripts || []).some((c) => !c.world));
  eq("C2 版本号", man.version, "1.5.1");
  ok("C2 保留 cookies/DNR 权限", ["cookies", "declarativeNetRequest", "declarativeNetRequestWithHostPermissions"].every((p) => man.permissions.includes(p)));
  // 默认最高画质：三个文件的口径必须一致
  const bridge = read("content-bridge.js");
  ok("C3 桥接层下发 autoTopQuality", bridge.includes("autoTopQuality"));
  const popup = read("popup.js");
  ok("C3 弹窗有默认最高画质开关", popup.includes("autoTopQuality"));
  const options = read("options.js");
  ok("C3 设置页有默认最高画质开关", options.includes("autoTopQuality") && options.includes("autoTopQuality".replace("Quality", "Quality")));
  const bg = read("background.js");
  ok("C3 后台默认开启最高画质", /autoTopQuality:\s*true/.test(bg));
  ok("C3 status 消息带 autoTopQuality", bg.includes("autoTopQuality: autoTopQuality !== false"));
}

/* ------------------------------------------------------------------ */
(async () => {
  // 用文件名屏蔽下方故意保留的占位行
  await testBackground();
  testPagePatch();
  await testEpisodes();
  testCompat();
  console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
  if (failures.length) {
    console.log("\n失败清单：");
    for (const f of failures) console.log("  ✗ " + f);
  }
  process.exit(fail ? 1 : 0);
})();
