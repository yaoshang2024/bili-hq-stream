const $ = (id) => document.getElementById(id);

const VIP_TYPE = { 0: "无", 1: "月度大会员", 2: "年度大会员" };

// 规范化用户粘贴的 Cookie：
// - 去掉换行符
// - 去掉可能一起复制进来的 "cookie:" 前缀
function normalizeCookie(raw) {
  let s = String(raw || "").replace(/\r?\n/g, "").trim();
  const m = s.match(/^cookie\s*:\s*(.*)$/i);
  if (m) s = m[1].trim();
  return s;
}

async function load() {
  const { enabled, cookie, autoTopQuality, vipEpisodes } = await chrome.storage.local.get({
    enabled: false,
    cookie: "",
    vipEpisodes: true,
    autoTopQuality: true
  });
  $("enabled").checked = !!enabled;
  $("cookie").value = cookie || "";
  $("autoTopQuality").checked = autoTopQuality !== false;
  $("vipEpisodes").checked = vipEpisodes !== false;
}

$("vipEpisodes").addEventListener("change", async (e) => {
  await chrome.storage.local.set({ vipEpisodes: e.target.checked });
  const result = await chrome.runtime.sendMessage({ type: "apply" });
  $("status").textContent = result?.ok
    ? "已更新番剧 / 影视设置，请刷新已打开的剧集。"
    : "更新规则失败，请重新加载扩展。";
});

// 默认最高画质开关即时保存
$("autoTopQuality").addEventListener("change", async (e) => {
  await chrome.storage.local.set({ autoTopQuality: e.target.checked });
  const st = $("status");
  st.textContent = e.target.checked
    ? "已开启默认最高画质：打开视频页会自动切到最高清晰度。"
    : "已关闭默认最高画质：起播画质跟随你的账号设置。";
  st.className = "status";
});

// 启用开关即时保存（无需点保存按钮）
$("enabled").addEventListener("change", async (e) => {
  await chrome.storage.local.set({ enabled: e.target.checked });
  chrome.runtime.sendMessage({ type: "apply" }, () => void chrome.runtime.lastError);
});

$("save").addEventListener("click", async () => {
  const cookie = normalizeCookie($("cookie").value);
  const enabled = $("enabled").checked;
  const autoTopQuality = $("autoTopQuality").checked;
  const vipEpisodes = $("vipEpisodes").checked;
  await chrome.storage.local.set({ cookie, enabled, autoTopQuality, vipEpisodes });
  chrome.runtime.sendMessage({ type: "apply" }, () => void chrome.runtime.lastError);
  const st = $("status");
  if (!cookie) {
    st.textContent = "已保存（Cookie 为空，替换不会生效）";
    st.className = "status warn";
  } else if (!/SESSDATA=/.test(cookie)) {
    st.textContent = "已保存，但未检测到 SESSDATA，可能无法识别登录态";
    st.className = "status warn";
  } else {
    st.textContent = "已保存，请刷新已打开的剧集。";
    st.className = "status";
  }
});

$("test").addEventListener("click", async () => {
  const bvidRaw = $("bvid").value.trim();
  const resultEl = $("result");
  resultEl.style.display = "block";
  if (!bvidRaw) {
    resultEl.textContent = "请先输入 BV 号或视频链接";
    return;
  }
  // 先保存当前 Cookie 输入，保证测试结果与配置一致
  const cookie = normalizeCookie($("cookie").value);
  if (!cookie) {
    resultEl.textContent = "请先填写 Cookie";
    return;
  }
  await chrome.storage.local.set({ cookie });
  resultEl.textContent = "测试中，请稍候…";
  $("test").disabled = true;
  chrome.runtime.sendMessage({ type: "test", bvid: bvidRaw }, (resp) => {
    $("test").disabled = false;
    if (chrome.runtime.lastError) {
      resultEl.textContent = "测试失败：" + chrome.runtime.lastError.message;
      return;
    }
    renderResult(resp);
  });
});

function fmtAccount(a) {
  if (!a) return "（无数据）";
  if (!a.isLogin) return "未登录" + (a.error ? "（" + a.error + "）" : "");
  const vip = a.vipStatus
    ? "大会员（" + (VIP_TYPE[a.vipType] || "其他类型") + "）"
    : "非大会员";
  const mid = a.mid ? "（ID " + a.mid + "）" : "";
  return (a.uname || "未知用户") + mid + " — " + vip;
}

function renderResult(resp) {
  const el = $("result");
  el.style.display = "block";
  if (!resp || resp.ok === false) {
    el.textContent = "测试失败：" + ((resp && resp.error) || "后台无响应");
    return;
  }
  const lines = [];
  lines.push("【替换 Cookie 账号】" + fmtAccount(resp.account));
  if (resp.browserAccount) {
    lines.push("【当前浏览器账号（参考）】" + fmtAccount(resp.browserAccount));
  }
  if (resp.video) {
    if (!resp.video.ok) {
      lines.push("【视频测试】失败：" + resp.video.error);
    } else {
      lines.push("【视频可用清晰度（替换 Cookie 后）】");
      (resp.video.formats || []).forEach((f) => {
        lines.push("  qn " + f.qn + " — " + f.desc);
      });
      if (resp.video.maxDashId) {
        lines.push("实际取流最高 qn：" + resp.video.maxDashId);
      }
      lines.push("画质列表仅供参考，实际可用档位请在播放器中确认。");
    }
  } else {
    lines.push("（未提供 BV 号，跳过视频测试）");
  }
  lines.push("主开关：" + ($("enabled").checked ? "已启用" : "未启用（启用并保存后才会实际替换）"));
  lines.push("番剧 / 影视：" + ($("vipEpisodes").checked ? "随主开关启用，具体权益请打开剧集验证" : "已关闭"));
  lines.push("推荐、动态和消息默认使用浏览器账号。");
  lines.push("通过扩展单独打开电影时，新页面的页头可能显示高清账号。");
  lines.push("结果含账号信息，请勿直接截图分享。");
  el.textContent = lines.join("\n");
}

// ---------------- 扫码登录（自动获取 Cookie） ----------------

const qrState = { timer: null, key: null, expiresAt: 0, scanned: false };

// 二维码有效期约 180 秒（以 B 站服务器返回的 86038 为准，本地倒计时仅作提示）
const QR_TTL_MS = 180000;

function stopPolling() {
  if (qrState.timer) {
    clearInterval(qrState.timer);
    qrState.timer = null;
  }
}

function fmtCountdown(msLeft) {
  const s = Math.max(0, Math.ceil(msLeft / 1000));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}

function updateQrStatus() {
  if (!qrState.key) return;
  const left = qrState.expiresAt - Date.now();
  if (qrState.scanned) {
    $("qrStatus").textContent = "已扫码，请在手机上点击「确认登录」";
  } else if (left > 0) {
    $("qrStatus").textContent =
      "请用手机哔哩哔哩 App（已登录高清账号）扫码 · 剩余 " + fmtCountdown(left);
  } else {
    $("qrStatus").textContent = "二维码可能已过期（有效期约 3 分钟），请重新生成";
  }
}

function renderQr(url) {
  // qrcode-generator 库需手动指定版本号，从小到大尝试直到容量足够
  for (let t = 6; t <= 20; t += 2) {
    try {
      const qr = qrcode(t, "M");
      qr.addData(url);
      qr.make();
      $("qrBox").innerHTML = qr.createSvgTag({ cellSize: 4, margin: 8, scalable: true });
      return;
    } catch (_) {
      /* 容量不足，尝试更大的版本 */
    }
  }
  $("qrStatus").textContent = "二维码渲染失败，请重试";
}

$("qrStart").addEventListener("click", () => {
  stopPolling();
  $("qrBox").innerHTML = "";
  $("qrAccount").textContent = "";
  $("qrStatus").textContent = "正在获取二维码…";
  chrome.runtime.sendMessage({ type: "qrcode" }, (resp) => {
    if (chrome.runtime.lastError || !resp || !resp.ok) {
      $("qrStatus").textContent =
        "获取二维码失败：" +
        ((resp && resp.error) ||
          (chrome.runtime.lastError && chrome.runtime.lastError.message) ||
          "未知错误");
      return;
    }
    renderQr(resp.url);
    qrState.key = resp.qrcodeKey;
    qrState.scanned = false;
    qrState.expiresAt = resp.expiresAt || Date.now() + QR_TTL_MS;
    updateQrStatus();
    qrState.timer = setInterval(pollOnce, 2000);
  });
});

function pollOnce() {
  if (!qrState.key) return;
  chrome.runtime.sendMessage({ type: "qrcode-poll", qrcodeKey: qrState.key }, (resp) => {
    if (chrome.runtime.lastError || !resp || !resp.ok) {
      // 把异常显示出来（网络抖动或回执处理异常），避免被静默吞掉
      if (resp && resp.error) {
        $("qrStatus").textContent = "轮询异常：" + resp.error;
      }
      return;
    }
    if (resp.status === "waiting") {
      updateQrStatus();
      return;
    }
    if (resp.status === "scanned") {
      qrState.scanned = true;
      updateQrStatus();
      return;
    }
    if (resp.status === "expired") {
      stopPolling();
      $("qrStatus").textContent = qrState.scanned
        ? "二维码状态异常：已扫码但服务器提示已失效（可能是确认超时），请重新生成再试"
        : "二维码已过期（有效期约 3 分钟），请重新生成";
      return;
    }
    if (resp.status === "success") {
      stopPolling();
      $("cookie").value = resp.cookie || "";
      $("enabled").checked = true;
      $("qrStatus").textContent = "登录成功！Cookie 已自动填入并启用，打开视频页即自动生效。";
      // 校验并显示账号信息
      chrome.runtime.sendMessage({ type: "test", bvid: "" }, (t) => {
        if (chrome.runtime.lastError || !t || !t.ok || !t.account) return;
        if (t.account.isLogin) {
          const vip = t.account.vipStatus
            ? "大会员（" + (VIP_TYPE[t.account.vipType] || "其他类型") + "）"
            : "非大会员";
          $("qrAccount").textContent =
            "登录账号：" + (t.account.uname || "未知用户") + " — " + vip;
        } else {
          $("qrAccount").textContent = "账号校验未通过：" + (t.account.error || "未登录");
        }
      });
      return;
    }
    stopPolling();
    $("qrStatus").textContent = "状态异常：" + (resp.message || "未知") + "，请重新生成二维码";
  });
}

window.addEventListener("beforeunload", stopPolling);

load();
