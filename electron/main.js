const { app, BrowserWindow, ipcMain, session, safeStorage, shell, dialog, clipboard, screen, net, nativeImage, Menu } = require('electron');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const { Engine } = require('./engine');
const { demoDriver, makeRealDriver, ffmpegConcat, buildReversePromptVideo } = require('./drivers');
const { adapters } = require('./adapters');
const { startApi } = require('./apiServer');
const { PLATFORMS, GOOGLE_SHARED_PLATFORMS, byId } = require('./platforms');
const {
  WEBRTC_LEAK_GUARD_SWITCH,
  BLOCKED_FINGERPRINT_PERMISSIONS,
  buildCleanChromeUserAgent,
  sanitizeSecChUa,
  getAccountViewportSize,
} = require('./antiRisk');
const llm = require('./llm');
const { generateTotp } = require('./totp');
const { autofillScript, overlayScript, detectLoggedInScript } = require('./loginHelper');
const { ChromeEngineManager, profileKeyForAccount } = require('./chromeEngine');
const storageHygiene = require('./storageHygiene');
const sheet = require('./sheetImporter');
const multiLauncher = require('./multiLauncher');
const commander = require('./commanderProtocol');
const gdrive = require('./gdriveUpload');
const socialExtractor = require('./socialExtractor');
const ffmpegMgr = require('./ffmpegManager');
const motionPresets = require('./motionPresets');
const selectorMgr = require('./selectorManager');
const visionLocator = require('./visionLocator');
const teamBundle = require('./teamBundle');
const updater = require('./updater');
const pkg = require('../package.json');
const { ActivityLog } = require('./activityLog');

// 全 8 平台统一防风控启动参数：
// 1) 阻断非代理 WebRTC UDP 路由，防止绑独立代理时泄露真实出口 IP
// 2) 全局默认 User-Agent 清洗掉 Electron/ 与 ClipHive/ 标识，保持与真实 Chromium 版本一致的纯净 Chrome UA
if (app && app.commandLine && typeof app.commandLine.appendSwitch === 'function') {
  app.commandLine.appendSwitch(WEBRTC_LEAK_GUARD_SWITCH[0], WEBRTC_LEAK_GUARD_SWITCH[1]);
}
if (app && typeof app.userAgentFallback === 'string') {
  app.userAgentFallback = buildCleanChromeUserAgent(app.userAgentFallback, process.versions.chrome);
}

/** 识别实际硬件架构：若在 Apple Silicon (M1–M4) 上误装了 Intel x64 版（通过 Rosetta 2 转译运行），自动返回 arm64 供一键更新无缝切换为原生高速版 */
const isRunningUnderRosetta = () => Boolean(process.platform === 'darwin' && app && app.runningUnderARM64Translation);
const getEffectiveArch = () => updater.resolveEffectiveArch(process.platform, process.arch, isRunningUnderRosetta());

// macOS 从访达/应用程序启动 GUI 时不会继承终端 PATH，自动补全 Homebrew 路径确保 ffmpeg/ffprobe 正常可用
if (process.platform === 'darwin') {
  const extra = ['/opt/homebrew/bin', '/usr/local/bin'];
  const cur = String(process.env.PATH || '').split(':');
  for (const p of extra) if (!cur.includes(p)) cur.unshift(p);
  process.env.PATH = cur.join(':');
}

let mainWin, engine, api, activityLog, chromeEngine;
let lastUpdateInfo = null;
let downloadedUpdateFile = '';
const accountWins = new Map();

const enc = (s) => {
  try {
    return safeStorage.isEncryptionAvailable() ? 'enc:' + safeStorage.encryptString(s).toString('base64') : 'raw:' + Buffer.from(s).toString('base64');
  } catch {
    return 'raw:' + Buffer.from(String(s || '')).toString('base64');
  }
};
const dec = (s) => {
  if (!s) return '';
  try {
    return s.startsWith('enc:') ? safeStorage.decryptString(Buffer.from(s.slice(4), 'base64')) : Buffer.from(s.slice(4), 'base64').toString();
  } catch {
    return '';
  }
};

/** 兼容开发模式与打包后 app.asar.unpacked 的真实磁盘图标路径，避免 Windows 任务栏/标题栏读不到 asar 内的 .ico */
function resolveAppIconPath() {
  const candidates = process.platform === 'win32'
    ? [
      path.join(__dirname, '..', 'public', 'icon.ico').replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1'),
      path.join(__dirname, '..', 'public', 'icon.ico'),
      path.join(__dirname, '..', 'public', 'logo.png').replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1'),
      path.join(__dirname, '..', 'public', 'logo.png'),
    ]
    : [
      path.join(__dirname, '..', 'public', 'logo.png').replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1'),
      path.join(__dirname, '..', 'public', 'logo.png'),
    ];
  return candidates.find((p) => fs.existsSync(p)) || path.join(__dirname, '..', 'public', 'logo.png');
}

/** 使用 Electron Chromium 原生网络栈发请求：自动走系统代理（Clash/v2rayN/Surge）并携带真实浏览器指纹，避免 Node fetch 直连被 403 拦截 */
const appFetch = (url, init = {}) => {
  const uaPlatform = process.platform === 'darwin'
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : 'Windows NT 10.0; Win64; x64';
  const headers = {
    'User-Agent': `Mozilla/5.0 (${uaPlatform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome || '130.0.0.0'} Safari/537.36`,
    ...(init.headers || {}),
  };
  return (net && typeof net.fetch === 'function' ? net.fetch : fetch)(url, { ...init, headers });
};

/** 采集窗口所有 frame/iframe 的可见按钮、输入框、文件上传与视频节点（不含密码或输入值），供新平台精准联调 */
async function dumpWindowDom(win, platformId) {
  const frames = win.webContents.mainFrame.framesInSubtree || [win.webContents.mainFrame];
  const probeJs = `(() => {
    const bar = document.getElementById('__hive_bar');
    const vis = (e) => {
      if (!e || (bar && bar.contains(e))) return false;
      const r = e.getBoundingClientRect();
      const s = getComputedStyle(e);
      return (r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none') || (e.tagName === 'INPUT' && e.type === 'file');
    };
    const pick = (e) => {
      const r = e.getBoundingClientRect();
      return {
        tag: e.tagName.toLowerCase(),
        type: e.getAttribute('type') || '',
        role: e.getAttribute('role') || '',
        ariaLabel: (e.getAttribute('aria-label') || '').slice(0, 80),
        tooltip: (e.getAttribute('data-tooltip') || e.getAttribute('title') || '').slice(0, 80),
        placeholder: (e.getAttribute('placeholder') || '').slice(0, 80),
        contentEditable: e.isContentEditable || false,
        text: (e.innerText || e.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60),
        disabled: !!e.disabled || e.getAttribute('aria-disabled') === 'true',
        rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      };
    };
    const sel = 'button, [role="button"], [role="tab"], [role="menuitem"], [role="option"], textarea, [contenteditable="true"], input[type="file"], input[type="text"], video';
    const items = Array.from(document.querySelectorAll(sel)).filter(vis).slice(0, 260).map(pick);
    const quotaHints = (document.body ? document.body.innerText : '')
      .split(/\\r?\\n/).map((l) => l.trim())
      .filter((l) => l.length > 0 && l.length < 90 && /剩|額度|额度|次數|次数|上限|remaining|left|limit|credit|quota|omni|veo|720p|1080p|\\d+\\s*\\/\\s*\\d+/i.test(l))
      .slice(0, 40);
    return { origin: location.origin, path: location.pathname, count: items.length, quotaHints, items };
  })()`;

  const frameDumps = [];
  for (const f of frames) {
    try {
      const d = await f.executeJavaScript(probeJs, true);
      if (d && (d.count > 0 || (d.quotaHints && d.quotaHints.length))) frameDumps.push(d);
    } catch { /* cross-frame or unloaded */ }
  }
  const debugDir = path.join(app.getPath('userData'), 'data', 'debug');
  fs.mkdirSync(debugDir, { recursive: true });
  const safePlat = String(platformId || 'unknown').replace(/[^a-z0-9_-]/gi, '') || 'unknown';
  const outFile = path.join(debugDir, `dom_${safePlat}.json`);
  let history = [];
  try { history = JSON.parse(fs.readFileSync(outFile, 'utf8')); if (!Array.isArray(history)) history = []; } catch { history = []; }
  history.push({ at: new Date().toISOString(), frameCount: frameDumps.length, frames: frameDumps });
  if (history.length > 8) history = history.slice(-8);
  fs.writeFileSync(outFile, JSON.stringify(history, null, 2), 'utf8');
  return { outFile, frameCount: frameDumps.length, totalControls: frameDumps.reduce((t, x) => t + x.count, 0) };
}

/** 像素级空心装饰环检测：Google One / AI Pro 的彩色光环中心 40%×40% 全是透明像素，绝不能当头像存！ */
function isHollowRingImage(img) {
  try {
    if (!img || img.isEmpty() || typeof img.toBitmap !== 'function') return false;
    const sz = img.getSize();
    if (!sz || sz.width < 16 || sz.height < 16) return false;
    const bmp = img.toBitmap(); // Electron BGRA 4 bytes/pixel
    if (!bmp || bmp.length < sz.width * sz.height * 4) return false;
    const x0 = Math.floor(sz.width * 0.3);
    const x1 = Math.ceil(sz.width * 0.7);
    const y0 = Math.floor(sz.height * 0.3);
    const y1 = Math.ceil(sz.height * 0.7);
    let total = 0;
    let transparent = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const a = bmp[(y * sz.width + x) * 4 + 3];
        total++;
        if (a < 24) transparent++;
      }
    }
    return total > 0 && (transparent / total) >= 0.8;
  } catch {
    return false;
  }
}

/** 检查已存头像是否需要自动重抓（空头像 / 旧 JPEG 黑底头像 / 之前误抓的 Google AI Pro 空心光环） */
function shouldRefreshStoredAvatar(avatarDataUrl) {
  if (!avatarDataUrl) return true;
  if (/^data:image\/jpeg/i.test(avatarDataUrl)) return true;
  if (/^data:image\/png;base64,/i.test(avatarDataUrl) && nativeImage && typeof nativeImage.createFromBuffer === 'function') {
    try {
      const buf = Buffer.from(avatarDataUrl.slice(avatarDataUrl.indexOf(',') + 1), 'base64');
      const img = nativeImage.createFromBuffer(buf);
      if (img && !img.isEmpty() && isHollowRingImage(img)) return true;
    } catch { /* ignore */ }
  }
  return false;
}

/** 把任意光栅头像 Buffer 压缩成 96x96 轻量 PNG DataURL（完整保留透明 Alpha 通道 + 自动拦截 Google 空心光环叠加层！） */
function compressAvatarBuffer(buf, mime = '') {
  if (!buf || buf.length < 100 || buf.length > 2 * 1024 * 1024) return '';
  try {
    if (nativeImage && typeof nativeImage.createFromBuffer === 'function') {
      const img = nativeImage.createFromBuffer(buf);
      if (img && !img.isEmpty()) {
        if (isHollowRingImage(img)) return '';
        const sz = img.getSize();
        const scaled = (sz.width > 96 || sz.height > 96) ? img.resize({ width: 96, height: 96, quality: 'good' }) : img;
        if (isHollowRingImage(scaled)) return '';
        const png = scaled.toPNG();
        if (png && png.length > 100 && png.length <= 90000) {
          return `data:image/png;base64,${png.toString('base64')}`;
        }
        // 极少数复杂照片 PNG 超 90KB 时才回退 JPEG
        const jpg = scaled.toJPEG(85);
        if (jpg && jpg.length > 100 && jpg.length <= 60000) {
          return `data:image/jpeg;base64,${jpg.toString('base64')}`;
        }
      }
    }
  } catch { /* fallback below */ }
  if (buf.length <= 80000 && /^image\/(?:png|jpe?g|webp|gif|avif)/i.test(mime)) {
    return `data:${mime.split(';')[0]};base64,${buf.toString('base64')}`;
  }
  return '';
}

/** 从已登录的平台窗口自动抓取账号真实昵称与头像（精准绕开 Google AI Pro 空心装饰环，支持多候选逐一校验，并压缩为轻量 DataURL） */
async function extractWindowProfile(win, platform = '', hintProfile = null) {
  if (!win || win.isDestroyed()) return { displayName: '', avatar: '' };
  try {
    const raw = await win.webContents.executeJavaScript(`(() => {
      let displayName = '';
      const candidates = [];
      const seen = new Set();
      const isDecorRing = (u, alt = '') => {
        const s = String(u || '') + ' ' + String(alt || '');
        return /gstatic\\.com\\/.*(?:ring|border|badge|googleone|google_one|pro_ring|halo|g1_|og_)|(?:^|[/_-])(?:ring|halo|border|frame|badge|overlay)(?:[/_.-]|$)|logo|brand|favicon|emoji|sticker|mascot|spinner|loading/i.test(s);
      };
      const pushUrl = (u, priority = 10, alt = '') => {
        const s = String(u || '').trim();
        if (!s || !/^https?:|^data:image\\//i.test(s) || /^data:image\\/svg/i.test(s)) return;
        if (isDecorRing(s, alt)) return;
        if (seen.has(s)) return;
        seen.add(s);
        // 真实 Google 头像照片（lh3.googleusercontent.com/a/ 或 /ogw/）绝对最高优先级
        let p = priority;
        if (/lh\\d+\\.googleusercontent\\.com\\/(?:a|ogw|a-)\\b/i.test(s)) p += 100;
        else if (/googleusercontent\\.com/i.test(s)) p += 60;
        else if (/gstatic\\.com/i.test(s)) p -= 50;
        candidates.push({ url: s, p });
      };
      const cleanBgUrl = (el) => {
        if (!el) return '';
        const bg = getComputedStyle(el).backgroundImage || '';
        const m = /url\\(["']?(https?:[^"')]+|data:image\\/[^"')]+)["']?\\)/i.exec(bg);
        return m && m[1] ? m[1] : '';
      };
      // 1. Google 系（Flow / Vids）：扫描账号按钮内部所有 img 与背景图（严防只拿第 1 个 img 抓到 AI Pro 彩色空心环！）
      const gNodes = Array.from(document.querySelectorAll('flow-header-user-icon, [aria-label*="Google 帳戶"], [aria-label*="Google 账号"], [aria-label*="Google Account" i], a[href*="SignOutOptions"], button[aria-label*="帳戶詳細資料"], button[aria-label*="Account details" i]'));
      for (const gBtn of gNodes) {
        const al = (gBtn.getAttribute('aria-label') || (gBtn.querySelector('[aria-label]') && gBtn.querySelector('[aria-label]').getAttribute('aria-label')) || '').replace(/\\s+/g, ' ').trim();
        if (!displayName) {
          const m = /(?:Google\\s*(?:帳戶|账号|Account))[：:\\s]+([^(\\n,]+)/i.exec(al);
          if (m && m[1]) displayName = m[1].trim();
        }
        for (const gImg of Array.from(gBtn.querySelectorAll('img'))) {
          pushUrl(gImg.currentSrc || gImg.src || '', 80, (gImg.alt || '') + ' ' + (gImg.className || ''));
        }
        pushUrl(cleanBgUrl(gBtn), 70, gBtn.className || '');
        for (const sub of Array.from(gBtn.querySelectorAll('[style*="url"], div, span')).slice(0, 20)) {
          pushUrl(cleanBgUrl(sub), 70, sub.className || '');
        }
      }
      // 1.5 Google 头像全页扫描兜底：收集页面上所有 googleusercontent.com 头像图（含隐藏/不同尺寸的真实照片）
      for (const i of Array.from(document.querySelectorAll('img'))) {
        const s = i.currentSrc || i.src || '';
        if (/googleusercontent\\.com|lh\\d+\\.google/i.test(s)) {
          const r = i.getBoundingClientRect();
          if ((r.width === 0 && r.height === 0) || (r.width >= 16 && r.width <= 160 && Math.abs(r.width - r.height) <= 20)) {
            pushUrl(s, 75, (i.alt || '') + ' ' + (i.className || ''));
          }
        }
      }
      // 2. 通用平台（Muse AI / Dola / Vidu）：找页面角落、侧栏、设置面板或账户区域的用户头像与昵称（避开聊天正文 AI 生成图）
      const imgs = Array.from(document.querySelectorAll('img')).filter((i) => {
        if (i.closest && i.closest('div[class*="hatch-agent-bubble-bg"], article, main [data-testid*="message"]')) return false;
        const r = i.getBoundingClientRect();
        const s = (i.currentSrc || i.src || '');
        const st = getComputedStyle(i);
        const isRound = parseFloat(st.borderRadius) >= 12 || (st.borderRadius || '').includes('%');
        const alt = ((i.alt || '') + ' ' + (i.className || '') + ' ' + ((i.parentElement && (i.parentElement.getAttribute('aria-label') || i.parentElement.getAttribute('data-testid'))) || '')).toLowerCase();
        return r.width >= 18 && r.width <= 112 && Math.abs(r.width - r.height) <= 16
          && /^https?:|^data:image\\//i.test(s)
          && !isDecorRing(s, alt)
          && (/googleusercontent|avatar|profile|user|account|photo|gravatar|fbcdn|scontent/i.test(s) || /avatar|profile|account|user|帳戶|账号|頭像|头像/i.test(alt) || isRound);
      });
      for (const im of imgs) {
        const s = im.currentSrc || im.src || '';
        const boost = /avatar|profile|fbcdn|scontent|gravatar/i.test(s) ? 55 : 25;
        pushUrl(s, boost, im.alt || '');
        if (!displayName) {
          const pTxt = ((im.alt || '') || (im.parentElement && (im.parentElement.getAttribute('aria-label') || im.parentElement.innerText)) || '').replace(/\\s+/g, ' ').trim();
          if (pTxt && pTxt.length >= 2 && pTxt.length <= 36 && !/@/.test(pTxt) && !/avatar|profile|icon|logo|image/i.test(pTxt)) {
            displayName = pTxt;
          }
        }
      }
      // 3. CSS background-image 圆形头像兜底
      for (const el of Array.from(document.querySelectorAll('div, span, a, button'))) {
        const r = el.getBoundingClientRect();
        if (r.width < 18 || r.width > 96 || Math.abs(r.width - r.height) > 12) continue;
        const st = getComputedStyle(el);
        const isRound = parseFloat(st.borderRadius) >= 12 || (st.borderRadius || '').includes('%');
        if (!isRound) continue;
        const u = cleanBgUrl(el);
        if (u) pushUrl(u, 20, el.className || '');
      }
      candidates.sort((a, b) => b.p - a.p);
      return { displayName: displayName.slice(0, 36), avatarUrls: candidates.slice(0, 8).map((c) => c.url) };
    })()`, true).catch(() => ({ displayName: '', avatarUrls: [] }));

    const mergedName = String((raw && raw.displayName) || (hintProfile && hintProfile.displayName) || '').trim();
    const urlPool = [];
    const addCand = (u) => {
      const s = String(u || '').trim();
      if (s && !urlPool.includes(s)) urlPool.push(s);
    };
    for (const u of (raw && Array.isArray(raw.avatarUrls) ? raw.avatarUrls : [])) addCand(u);
    if (hintProfile && Array.isArray(hintProfile.avatarUrls)) {
      for (const u of hintProfile.avatarUrls) addCand(u);
    }
    if (hintProfile && hintProfile.avatarUrl) addCand(hintProfile.avatarUrl);

    let avatar = '';
    for (const u of urlPool) {
      if (/^data:image\/(?:png|jpe?g|webp|gif|avif);base64,/i.test(u)) {
        const b64 = u.slice(u.indexOf(',') + 1);
        const mime = u.slice(5, u.indexOf(';'));
        avatar = compressAvatarBuffer(Buffer.from(b64, 'base64'), mime);
      } else if (/^https?:\/\//i.test(u)) {
        const tryFetch = async (fn) => {
          const r = await fn(u);
          if (!r || !r.ok) return '';
          const ct = String((r.headers && r.headers.get ? r.headers.get('content-type') : '') || '').toLowerCase();
          if (!/^image\/(?:png|jpe?g|webp|gif|avif)/i.test(ct)) return '';
          const buf = Buffer.from(await r.arrayBuffer());
          return compressAvatarBuffer(buf, ct);
        };
        avatar = await tryFetch((url) => win.webContents.session.fetch(url)).catch(() => '');
        if (!avatar) avatar = await tryFetch((url) => appFetch(url)).catch(() => '');
      }
      if (avatar) break;
    }
    return { displayName: mergedName, avatar };
  } catch {
    return { displayName: '', avatar: '' };
  }
}

/** 把抓到的昵称与头像落盘，并自动同步给同邮箱的 Google Flow / Google Vids / Gemini 兄弟号 */
function applyAccountProfile(acc, prof) {
  if (!acc || !prof || (!prof.displayName && !prof.avatar)) return;
  const patch = {};
  if (prof.displayName && !acc.displayName) patch.displayName = prof.displayName;
  if (prof.avatar) patch.avatar = prof.avatar;
  if (Object.keys(patch).length) engine.updateAccount(acc.id, patch);
  if (GOOGLE_SHARED_PLATFORMS.includes(acc.platform) && acc.email) {
    const sibs = engine.state.accounts.filter((x) => x.id !== acc.id && GOOGLE_SHARED_PLATFORMS.includes(x.platform) && String(x.email || '').toLowerCase() === String(acc.email).toLowerCase());
    for (const sib of sibs) {
      const sibPatch = {};
      if (prof.displayName && !sib.displayName) sibPatch.displayName = prof.displayName;
      if (prof.avatar) sibPatch.avatar = prof.avatar;
      if (Object.keys(sibPatch).length) engine.updateAccount(sib.id, sibPatch);
    }
  }
}

/** 同一个 Google 邮箱在 Flow、Google Vids、Gemini 三个平台池共享浏览器登录分区（登一次 3 边全通，额度账本仍各自独立！） */
function partitionForAccount(acc) {
  if (GOOGLE_SHARED_PLATFORMS.includes(acc.platform) && acc.email) {
    const key = String(acc.email).trim().toLowerCase().replace(/[^a-z0-9]/g, '_');
    return `persist:google_${key}`;
  }
  return `persist:${acc.platform}_${acc.id}`;
}

/** 判断同一 Chrome 资料夹（如 Google 1 登 3 通共享同邮箱）下是否有任何账号正在忙 */
function isProfileBusy(acc) {
  if (!engine || !acc) return false;
  const key = profileKeyForAccount(acc);
  return engine.state.accounts.some((a) => a.busy && profileKeyForAccount(a) === key);
}

/** 收集当前正在打开/使用中的浏览器分区与正版 Chrome 资料夹键，供手动清理和启动保洁跳过活跃会话 */
function getActiveStorageLocks() {
  const activePartitions = new Set();
  if (engine) {
    for (const [accId, w] of accountWins.entries()) {
      if (!w || w.isDestroyed()) continue;
      const a = engine.state.accounts.find((x) => x.id === accId);
      if (a) activePartitions.add(String(partitionForAccount(a) || '').replace(/^persist:/i, ''));
    }
  }
  const activeChromeKeys = new Set();
  if (chromeEngine) {
    for (const k of chromeEngine.workerSessions.keys()) activeChromeKeys.add(k);
    for (const k of chromeEngine.pureLoginSessions.keys()) activeChromeKeys.add(k);
  }
  return { activePartitions, activeChromeKeys };
}

const chromeLoginProbes = new Map();

/** 仅用于内置 Electron 浏览器引擎：每个账号独立持久化分区 + 独立代理 */
async function openBuiltinAccountWindow(acc, { show = true } = {}) {
  let win = accountWins.get(acc.id);
  if (win && !win.isDestroyed()) { if (show) { win.show(); win.focus(); } return win; }
  const plat = byId(acc.platform);
  const ses = session.fromPartition(partitionForAccount(acc));
  // 全 8 平台统一防风控会话加固：纯净桌面 Chrome UA + Sec-CH-UA 去 Electron 痕迹 + 拒绝硬件指纹权限探测
  if (!ses.__cliphiveAntiRisk) {
    ses.__cliphiveAntiRisk = true;
    const cleanUa = buildCleanChromeUserAgent(ses.getUserAgent(), process.versions.chrome);
    ses.setUserAgent(cleanUa);
    try {
      ses.setPermissionCheckHandler((_wc, perm) => !BLOCKED_FINGERPRINT_PERMISSIONS.has(String(perm || '')));
      ses.setPermissionRequestHandler((_wc, perm, cb) => cb(!BLOCKED_FINGERPRINT_PERMISSIONS.has(String(perm || ''))));
    } catch { /* ignore */ }
    try {
      ses.webRequest.onBeforeSendHeaders((details, cb) => {
        const hdrs = details.requestHeaders || {};
        // Google 登录鉴权域保持请求头与 navigator.userAgentData 原生一致，避免触发 BotGuard 不安全拦截
        const isGoogleAuth = /^https?:\/\/accounts\.google\.com\//i.test(String(details.url || ''));
        for (const k of Object.keys(hdrs)) {
          if (!isGoogleAuth && (/^sec-ch-ua$/i.test(k) || /^sec-ch-ua-full-version-list$/i.test(k))) {
            hdrs[k] = sanitizeSecChUa(hdrs[k]);
          } else if (/^user-agent$/i.test(k) && /Electron|ClipHive/i.test(String(hdrs[k] || ''))) {
            hdrs[k] = cleanUa;
          }
        }
        cb({ requestHeaders: hdrs });
      });
    } catch { /* ignore */ }
  }
  // 全局静默下载兜底：若后台队员窗口触发了未认领的多余下载（如 Flow 批次连下第2个），自动静默取消，绝不在桌面弹出 Windows「保存」框
  if (!ses.__cliphiveDlGuard) {
    ses.__cliphiveDlGuard = true;
    ses.on('will-download', (_ev, item) => {
      // 给适配器专属监听 1 个微任务机会先调用 setSavePath；若未被认领且窗口处于隐藏后台模式则自动取消
      if (!item.getSavePath() && ses.listenerCount('will-download') <= 1) {
        try { item.cancel(); } catch { /* ignore */ }
      }
    });
  }
  if (acc.proxy) {
    await ses.setProxy({ proxyRules: acc.proxy });
  } else if (engine.state.settings.allowSystemNetwork !== false) {
    await ses.setProxy({ mode: 'system' });
  } else {
    await ses.setProxy({ mode: 'direct' });
  }
  const vp = getAccountViewportSize(acc.id);
  win = new BrowserWindow({
    width: vp.width, height: vp.height, show,
    title: `${plat.name} - ${acc.email}`,
    icon: resolveAppIconPath(),
    webPreferences: { session: ses, contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  win.setMenuBarVisibility(false);
  accountWins.set(acc.id, win);

  let loginCompleting = false;
  let autoDetectStreak = 0;
  let lastAutoProbeAt = 0;
  let pendingQuotaAfterHide = false;
  let lastOverlayLoggedIn = null;
  let lastOverlaySentAt = 0;
  let injectBusy = false;

  const completeAccountLogin = async ({ hideWindow = false, refreshQuotaNow = false, source = 'manual' } = {}) => {
    if (loginCompleting) {
      if (hideWindow && win && !win.isDestroyed()) win.hide();
      return;
    }
    loginCompleting = true;
    try {
      const cur = engine.state.accounts.find((a) => a.id === acc.id);
      if (!cur) return;
      const wasLoggedIn = !!cur.loggedIn;
      const prof = (!win.isDestroyed()) ? await extractWindowProfile(win, acc.platform).catch(() => ({ displayName: '', avatar: '' })) : { displayName: '', avatar: '' };
      const patch = { loggedIn: true, sessionEngine: 'builtin', needsAttention: false, cooldownUntil: 0 };
      if (prof.displayName && !cur.displayName) patch.displayName = prof.displayName;
      if (prof.avatar) patch.avatar = prof.avatar;
      engine.updateAccount(acc.id, patch);
      // 若为 Google 系账号（Flow / Vids / Gemini），自动同步同邮箱其他所有 Google 兄弟池的在线状态、引擎归属与头像昵称（1 登 3 通）
      if (GOOGLE_SHARED_PLATFORMS.includes(acc.platform) && acc.email) {
        const sibs = engine.state.accounts.filter((x) => x.id !== acc.id && GOOGLE_SHARED_PLATFORMS.includes(x.platform) && String(x.email || '').toLowerCase() === String(acc.email).toLowerCase());
        for (const sib of sibs) {
          const sibPatch = { loggedIn: true, sessionEngine: 'builtin', needsAttention: false, cooldownUntil: 0 };
          if (prof.displayName && !sib.displayName) sibPatch.displayName = prof.displayName;
          if (prof.avatar) sibPatch.avatar = prof.avatar;
          engine.updateAccount(sib.id, sibPatch);
        }
      }
      if (!wasLoggedIn) {
        const how = source === 'auto' ? '已自动识别登录成功' : source === 'close' ? '关窗时自动识别已登录' : '账号登录成功';
        activityLog && activityLog.add('ok', 'account', `${how}：[${plat.name}] ${prof.displayName ? `${prof.displayName} (${acc.email})` : acc.email} 已上线，可以接单干活`);
      }
      if (hideWindow && win && !win.isDestroyed()) {
        win.hide();
      } else if (win && !win.isDestroyed() && win.isVisible()) {
        // 原地把左下角浮窗切为绿色「已自动识别上线」，让用户安心随时关窗
        const fullNow = engine.state.accounts.find((a) => a.id === acc.id);
        const pwdNow = fullNow ? dec(fullNow.password) : '';
        const totpNow = fullNow && fullNow.totp ? generateTotp(dec(fullNow.totp)) : null;
        win.webContents.executeJavaScript(overlayScript({
          platformName: plat.name,
          email: (fullNow && fullNow.email) || acc.email || '',
          hasTotp: !!totpNow,
          hasPassword: !!pwdNow,
          loggedIn: true,
        })).catch(() => {});
      }
      if (plat && plat.adapterReady) {
        if (refreshQuotaNow) {
          pendingQuotaAfterHide = false;
          refreshAccountQuota(acc.id).catch(() => {});
        } else {
          // 自动识别时暂不抢占用户正在看的窗口，等用户关窗/点收起后再后台刷新额度
          pendingQuotaAfterHide = true;
        }
      }
    } finally {
      loginCompleting = false;
    }
  };

  const runInject = (force = false) => {
    if (!win || win.isDestroyed()) return;
    const full = engine.state.accounts.find((a) => a.id === acc.id);
    if (!full) return;
    // 后台隐藏窗口（队员正在干活 / 额度检测）完全不注入任何登录辅助脚本，彻底零开销
    const visible = win.isVisible();
    if (!visible) return;
    // 在 Google 官方登录域上保持 100% 纯净零 DOM 注入（绝不插浮窗/自动填表，避免触发「此浏览器或应用可能不安全」）
    const curUrl = String(win.webContents.getURL() || '');
    if (/^https?:\/\/accounts\.google\.com\//i.test(curUrl)) return;
    // 上一轮脚本还没返回时不叠加，防止主线程积压；全部返回后立即释放，不误丢 SPA 快速跳转事件
    if (injectBusy && !force) return;
    injectBusy = true;
    const safetyUnlock = setTimeout(() => { injectBusy = false; }, 2500);
    const tasks = [];
    const pwd = dec(full.password);
    const totp = full.totp ? generateTotp(dec(full.totp)) : null;
    // 左下角浮窗：仅在「浮窗被网页重建丢失」或「登录状态发生变化」时才重新注入；平时只发一条 1 行轻量探针
    const needOverlayFull = lastOverlayLoggedIn !== !!full.loggedIn || Date.now() - lastOverlaySentAt > 8000;
    const sendOverlay = () => {
      if (!win || win.isDestroyed()) return Promise.resolve();
      lastOverlayLoggedIn = !!full.loggedIn;
      lastOverlaySentAt = Date.now();
      return win.webContents.executeJavaScript(overlayScript({
        platformName: plat.name,
        email: full.email || '',
        hasTotp: !!totp,
        hasPassword: !!pwd,
        loggedIn: !!full.loggedIn,
      })).catch(() => {});
    };
    if (needOverlayFull) {
      tasks.push(sendOverlay());
    } else {
      tasks.push(win.webContents.executeJavaScript(`!!document.getElementById('__hive_bar')`).then((has) => {
        if (!has && win && !win.isDestroyed()) return sendOverlay();
      }).catch(() => {}));
    }
    // 仅在账号确实保存了密码或 2FA 密钥时才自动填表；默认免存密码模式下，仅在输入框空白时友好帮填一次邮箱，绝不干扰用户手动输入（脚本内置打字守卫，用户打字/组词时自动退让）
    if ((!full.loggedIn || force || totp) && (pwd || totp || full.email)) {
      tasks.push(win.webContents.executeJavaScript(autofillScript({
        email: full.email,
        password: pwd,
        totpCode: totp ? totp.code : '',
        remainSec: totp ? totp.remainSec : 0,
        force,
      })).catch(() => {}));
    }
    // 未登录状态下低频（≥3 秒）自动轮询检测是否已完成登录（连续 2 次确认即自动上线 + 抓头像；用户打字时探针自动跳过）
    if (!full.loggedIn && !loginCompleting && Date.now() - lastAutoProbeAt >= 3000) {
      lastAutoProbeAt = Date.now();
      tasks.push(win.webContents.executeJavaScript(detectLoggedInScript(acc.platform)).then((det) => {
        if (det && det.reason === 'typing') return;
        if (det && det.loggedIn) {
          autoDetectStreak++;
          if (autoDetectStreak >= 2) {
            autoDetectStreak = 0;
            completeAccountLogin({ hideWindow: false, refreshQuotaNow: false, source: 'auto' }).catch(() => {});
          }
        } else {
          autoDetectStreak = 0;
        }
      }).catch(() => {}));
    }
    Promise.allSettled(tasks).finally(() => {
      clearTimeout(safetyUnlock);
      injectBusy = false;
    });
  };

  // 必须在 loadURL 之前绑定事件，并配合 1 秒轮询兼容 Google 等单页分步登录（邮箱 → 密码 → 2FA）
  win.webContents.on('did-finish-load', () => runInject(false));
  win.webContents.on('did-navigate-in-page', () => runInject(false));
  win.webContents.on('console-message', (_e, _level, msg) => {
    if (msg === '__HIVE_CMD__:refill') runInject(true);
    else if (msg === '__HIVE_CMD__:home') win.loadURL(plat.url).catch(() => {});
    else if (msg === '__HIVE_CMD__:dump') {
      dumpWindowDom(win, acc.platform).then((res) => {
        if (!win.isDestroyed()) {
          win.webContents.executeJavaScript(`(() => { const m = document.getElementById('__hive_msg'); if (m) { m.style.color = '#3ddc97'; m.textContent = ${JSON.stringify(`✅ 已采集 ${res.frameCount} 个框架共 ${res.totalControls} 个控件！`)}; } })()`).catch(() => {});
        }
      }).catch(() => {});
    }
    else if (msg === '__HIVE_CMD__:done') {
      completeAccountLogin({ hideWindow: true, refreshQuotaNow: true, source: 'manual' }).catch(() => {});
    }
  });

  // 低频守护（2.5 秒一次，且仅可见窗口才真正执行；原为 1 秒/次，是 Mac M 系列打字卡顿的主因之一）
  const iv = setInterval(() => runInject(false), 2500);
  // 防误杀保护：点队员窗口右上角 × 时自动隐藏回后台，并顺手兜底检测一次是否刚登录完成！
  win.on('close', (e) => {
    if (mainWin && !mainWin.isDestroyed()) {
      e.preventDefault();
      const cur = engine.state.accounts.find((a) => a.id === acc.id);
      win.hide();
      if (cur && !cur.loggedIn && !loginCompleting && !win.isDestroyed()) {
        win.webContents.executeJavaScript(detectLoggedInScript(acc.platform, { ignoreTyping: true })).then((det) => {
          if (det && det.loggedIn) {
            completeAccountLogin({ hideWindow: false, refreshQuotaNow: true, source: 'close' }).catch(() => {});
          }
        }).catch(() => {});
      } else if (pendingQuotaAfterHide && plat && plat.adapterReady) {
        pendingQuotaAfterHide = false;
        refreshAccountQuota(acc.id).catch(() => {});
      }
    }
  });
  win.on('closed', () => { clearInterval(iv); accountWins.delete(acc.id); });

  const full = engine.state.accounts.find((a) => a.id === acc.id);
  const targetUrl = full && full.loggedIn ? plat.url : plat.loginUrl;
  // 防止外网慢加载导致 loadURL 无限期卡死，超过 25 秒自动放行交由适配器继续检测页面
  await Promise.race([
    win.loadURL(targetUrl).catch(() => {}),
    new Promise((r) => setTimeout(r, 25000)),
  ]);
  runInject(false);
  return win;
}

/** 正版 Chrome 纯登录窗口关闭后：静默用同一隔离资料夹探测登录态，自动上线 + 抓头像昵称 + 同步谷歌 1 登 3 通 + 测额度（按资料夹去重，防手动点「我已登完」与关窗回调并发竞态） */
async function probeChromeLoginAfterClose(acc, source = 'close') {
  if (!chromeEngine || !engine || !acc) return { ok: false, loggedIn: false };
  const key = profileKeyForAccount(acc);
  if (chromeLoginProbes.has(key)) return chromeLoginProbes.get(key);

  const run = (async () => {
    const cur = engine.state.accounts.find((a) => a.id === acc.id);
    if (!cur) return { ok: false, loggedIn: false };
    const plat = byId(cur.platform);
    if (!plat) return { ok: false, loggedIn: false };
    const wasLoggedIn = Boolean(cur.loggedIn);

    // 等待 Chrome 完全把 Cookie/SQLite 刷盘并释放 SingletonLock
    await new Promise((r) => setTimeout(r, 700));
    if (chromeEngine.isPureLoginOpen(cur)) return { ok: false, loggedIn: false };

    let win = null;
    try {
      win = await chromeEngine.openWorkerWindow(cur, {
        show: false,
        allowSystemNetwork: engine.state.settings.allowSystemNetwork !== false,
        preferredBrowserId: engine.state.settings.chromeBrowserId || '',
      });
      await Promise.race([
        win.loadURL(plat.url).catch(() => {}),
        new Promise((r) => setTimeout(r, 25000)),
      ]);
      let det = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        await new Promise((r) => setTimeout(r, attempt === 0 ? 1500 : 2500));
        if (win.isDestroyed()) break;
        det = await win.webContents.executeJavaScript(detectLoggedInScript(cur.platform, { ignoreTyping: true }), true).catch(() => null);
        if (det && det.loggedIn) break;
      }
      if (det && det.loggedIn) {
        const prof = (!win.isDestroyed()) ? await extractWindowProfile(win, cur.platform).catch(() => ({ displayName: '', avatar: '' })) : { displayName: '', avatar: '' };
        const patch = { loggedIn: true, sessionEngine: 'chrome', needsAttention: false, cooldownUntil: 0, lastError: '' };
        if (prof.displayName && !cur.displayName) patch.displayName = prof.displayName;
        if (prof.avatar) patch.avatar = prof.avatar;
        engine.updateAccount(cur.id, patch);
        if (GOOGLE_SHARED_PLATFORMS.includes(cur.platform) && cur.email) {
          const sibs = engine.state.accounts.filter((x) => x.id !== cur.id && GOOGLE_SHARED_PLATFORMS.includes(x.platform) && String(x.email || '').toLowerCase() === String(cur.email).toLowerCase());
          for (const sib of sibs) {
            const sibPatch = { loggedIn: true, sessionEngine: 'chrome', needsAttention: false, cooldownUntil: 0, lastError: '' };
            if (prof.displayName && !sib.displayName) sibPatch.displayName = prof.displayName;
            if (prof.avatar) sibPatch.avatar = prof.avatar;
            engine.updateAccount(sib.id, sibPatch);
          }
        }
        const how = wasLoggedIn
          ? '正版 Chrome 关窗后已同步最新状态与额度'
          : (source === 'manual' ? '已验证正版 Chrome 登录成功' : '正版 Chrome 关窗后自动识别上线');
        activityLog && activityLog.add('ok', 'account', `${how}：[${plat.name}] ${prof.displayName ? `${prof.displayName} (${cur.email})` : cur.email} 已上线，可以接单干活`);
        if (plat.adapterReady) {
          await refreshAccountQuota(cur.id).catch(() => {});
        }
        if (win && !win.isDestroyed()) {
          win.scheduleIdleClose(45000, () => isProfileBusy(cur));
        }
        return { ok: true, loggedIn: true };
      }
      if (win && !win.isDestroyed()) {
        await win.destroy().catch(() => {});
      }
      return { ok: true, loggedIn: false };
    } catch (e) {
      if (win && !win.isDestroyed()) await win.destroy().catch(() => {});
      return { ok: false, loggedIn: false, error: String(e && e.message ? e.message : e) };
    }
  })();

  chromeLoginProbes.set(key, run);
  try {
    return await run;
  } finally {
    if (chromeLoginProbes.get(key) === run) chromeLoginProbes.delete(key);
  }
}

/** 双引擎统一账号窗口入口：自动按单号绑定引擎(sessionEngine)/单号覆盖/用户登录选择路由「正版 Chrome 引擎」或「内置浏览器引擎」 */
async function openAccountWindow(acc, { show = true, forLogin = false, forceEngine = '' } = {}) {
  const plat = byId(acc.platform);
  const pickedBrowser = chromeEngine ? chromeEngine.pickBrowser(engine ? (engine.state.settings.chromeBrowserId || '') : '') : null;
  let resolved;
  if (forceEngine === 'chrome') {
    if (!pickedBrowser) throw new Error('本机未检测到 Chrome / Edge / Brave 浏览器，请选择内置浏览器登录或先安装 Google Chrome');
    resolved = { engine: 'chrome', browser: pickedBrowser };
  } else if (forceEngine === 'builtin') {
    resolved = { engine: 'builtin', browser: pickedBrowser };
  } else {
    resolved = chromeEngine
      ? chromeEngine.resolveEngineForAccount(acc, engine ? engine.state.settings : {})
      : { engine: 'builtin', browser: null };
  }

  if (resolved.engine === 'chrome') {
    const allowSys = engine ? engine.state.settings.allowSystemNetwork !== false : true;
    const prefBrowser = engine ? (engine.state.settings.chromeBrowserId || '') : '';
    if (forLogin) {
      // 若该队员正在干活或遇到验证码需要人工介入，且后台 CDP Chrome 窗口正开着，直接把它拉到主屏正中供用户实时查看/过验证
      const existingWorker = chromeEngine.getWorkerWindow(acc);
      if (existingWorker && (acc.busy || acc.needsAttention)) {
        await existingWorker.show();
        return { ok: true, mode: 'chrome_worker_shown', browserName: resolved.browser ? resolved.browser.name : 'Chrome' };
      }
      // 否则启动 100% 原生纯净正版 Chrome（零调试端口、零脚本注入），彻底通过 Google 等严格安全校验
      const full = engine ? engine.state.accounts.find((a) => a.id === acc.id) : acc;
      const targetUrl = full && full.loggedIn ? plat.url : plat.loginUrl;
      const res = await chromeEngine.launchPureLogin(acc, {
        targetUrl,
        allowSystemNetwork: allowSys,
        preferredBrowserId: prefBrowser,
        onExit: () => {
          probeChromeLoginAfterClose(acc, 'close').catch(() => {});
        },
      });
      activityLog && activityLog.add('info', 'account', `已打开正版 ${res.browserName} 独立隔离窗口登录 [${plat.name}] ${acc.email}（登录完成后直接关闭该 Chrome 窗口，软件会自动识别上线并刷新额度）`);
      return { ok: true, mode: 'chrome_pure_login', browserName: res.browserName, alreadyOpen: !!res.alreadyOpen };
    }
    // 后台干活 / 测额度 / 截屏监控：通过本地回环 CDP 复用同一个独立隔离资料夹
    const win = await chromeEngine.openWorkerWindow(acc, {
      show: !!show,
      allowSystemNetwork: allowSys,
      preferredBrowserId: prefBrowser,
    });
    return win;
  }

  return openBuiltinAccountWindow(acc, { show });
}

function createMainWindow() {
  mainWin = new BrowserWindow({ width: 1360, height: 860, minWidth: 1100, minHeight: 700, backgroundColor: '#0b1020', title: 'ClipHive 影巢', icon: resolveAppIconPath(), webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, webviewTag: true } });
  mainWin.setMenuBarVisibility(false);
  if (process.env.VITE_DEV) mainWin.loadURL('http://localhost:5173'); else mainWin.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  // 关闭主窗口时同步销毁所有后台隐藏的账号窗口与 ClipHive 拉起的正版 Chrome 队员进程（绝不碰用户私人 Chrome）
  mainWin.on('closed', () => {
    mainWin = null;
    for (const w of accountWins.values()) {
      try { if (w && !w.isDestroyed()) w.destroy(); } catch { /* ignore */ }
    }
    accountWins.clear();
    if (chromeEngine) chromeEngine.closeAll().catch(() => {});
    multiLauncher.cleanupAll();
    if (engine) engine.stop();
    if (api) { try { api.close(); } catch { /* ignore */ } }
    app.quit();
  });
}

async function refreshAccountQuota(id) {
  const acc = engine.state.accounts.find((x) => x.id === id);
  if (!acc) throw new Error('账号不存在');
  if (acc.busy) {
    // 队员正在生产视频时绝不抢占其窗口测额度，避免打断渲染或误报超时
    return { ok: true, skippedBusy: true, quota: acc.quota || { credits: acc.credits } };
  }
  const ad = adapters[acc.platform];
  if (!ad || !ad.readQuota) throw new Error('该平台暂不支持自动读额度');
  const win = await openAccountWindow(acc, { show: false });
  try {
    const q = await ad.readQuota(win);
    const hintProfile = q && q._profile ? q._profile : null;
    if (q && q._profile) delete q._profile;
    const needRefreshAvatar = shouldRefreshStoredAvatar(acc.avatar);
    const prof = (needRefreshAvatar || !acc.displayName || hintProfile) ? await extractWindowProfile(win, acc.platform, hintProfile).catch(() => ({ displayName: '', avatar: '' })) : { displayName: '', avatar: '' };
    // 若旧头像是误抓的 Google 空心装饰环且本次未能抓到新图，清空旧环让界面回退干净彩色首字母而不是白圈
    if (needRefreshAvatar && acc.avatar && !prof.avatar && /^data:image\/png;base64,/i.test(acc.avatar)) {
      engine.updateAccount(id, { avatar: '' });
    }
    const inQuotaLock = acc.quotaExhaustedUntil && acc.quotaExhaustedUntil > Date.now();
    // 若该号刚在实际生成时触发了平台周/日视频上限，测额度面板时绝不盲目覆盖复活，防止反复空跑！
    const patch = {
      loggedIn: true,
      needsAttention: false,
      lastError: '',
      credits: inQuotaLock ? 0 : q.credits,
      quota: { ...q, error: inQuotaLock ? '已触发平台生成上限（休眠避坑中，可点「解除冷却」强行恢复）' : null },
    };
    engine.updateAccount(id, patch);
    applyAccountProfile(engine.state.accounts.find((x) => x.id === id) || acc, prof);
    activityLog && activityLog.add('info', 'account', `测完额度：[${byId(acc.platform)?.name || acc.platform}] ${acc.email} 当前剩余 ${inQuotaLock ? '0（触发上限休眠中）' : q.credits}`);
    return { ok: true, quota: q };
  } catch (e) {
    const msg = String(e.message || e);
    if (msg === 'LOGIN_EXPIRED') {
      engine.updateAccount(id, { loggedIn: false, quota: { ...(acc.quota || {}), error: '登录态失效，请重新登录', checkedAt: Date.now() } });
      activityLog && activityLog.error('account', `账号 ${acc.email} 检查额度失败`, 'LOGIN_EXPIRED');
      return { ok: false, error: '登录态失效，请重新登录' };
    }
    if (msg === 'CAPTCHA') {
      engine.updateAccount(id, {
        needsAttention: true,
        cooldownUntil: Date.now() + 30 * 60 * 1000,
        quota: { ...(acc.quota || {}), error: '触发人机验证，已自动冷却 30 分钟护号，请点「🌐 窗口」手动验证一次', checkedAt: Date.now() },
      });
      activityLog && activityLog.error('account', `账号 ${acc.email} 测额度时触发人机验证，已自动停手保护冷却`, 'CAPTCHA');
      return { ok: false, error: '触发人机验证，已自动保护冷却，请点「🌐 窗口」手动验证一次' };
    }
    // 即使额度读取偶发失败，只要页面未掉登录，也顺手把真实头像和昵称抓回并同步给同邮箱兄弟号
    const prof = await extractWindowProfile(win, acc.platform).catch(() => ({ displayName: '', avatar: '' }));
    applyAccountProfile(acc, prof);
    engine.updateAccount(id, { quota: { ...(acc.quota || {}), error: msg, checkedAt: Date.now() } });
    activityLog && activityLog.error('account', `账号 ${acc.email} 检查额度失败`, msg);
    return { ok: false, error: msg };
  } finally {
    if (win && win.isChromeEngine && !win.isDestroyed()) {
      win.scheduleIdleClose(45000, () => isProfileBusy(acc));
    }
  }
}

function setupIpc() {
  const h = (name, fn) => ipcMain.handle(name, async (_e, ...a) => fn(...a));
  h('state', () => engine.snapshot());
  h('app:quit', () => { setTimeout(() => app.quit(), 120); });
  const validateBaseUrl = (u) => {
    const s = String(u || '').trim();
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) throw new Error('自定义 API Base URL 必须以 http:// 或 https:// 开头');
    return s;
  };
  h('llm:listModels', async (opt = {}) => {
    const useCap = opt && opt.target === 'captain' && engine.state.settings.captainLlm && engine.state.settings.captainLlm.key;
    const cfg = useCap ? engine.state.settings.captainLlm : engine.state.settings.llm;
    const key = (opt && opt.key) || (cfg && cfg.key ? dec(cfg.key) : '');
    const base = validateBaseUrl((opt && opt.base) || (cfg && cfg.base) || '');
    if (!key) return [];
    return llm.listAvailableModels({ key, base, fetchFn: appFetch });
  });
  h('captain:saveLlm', (c) => {
    if (!c || !String(c.key || '').trim()) {
      engine.setSettings({ captainLlm: null });
      return;
    }
    const base = validateBaseUrl(c.base);
    const keys = llm.parseKeyList(c.key);
    engine.setSettings({ captainLlm: { provider: String(c.provider || '').slice(0, 40), base, model: String(c.model || '').slice(0, 120), key: enc(keys.join('\n')), keyCount: Math.max(1, keys.length) } });
  });
  h('captain:clearLlm', () => { engine.setSettings({ captainLlm: null }); });
  const captainHistoryFile = () => path.join(engine.dataDir, 'captain_history.json');
  h('captain:getHistory', () => {
    try {
      const f = captainHistoryFile();
      if (!fs.existsSync(f)) return [];
      const arr = JSON.parse(fs.readFileSync(f, 'utf8'));
      return Array.isArray(arr) ? arr.slice(-80) : [];
    } catch { return []; }
  });
  h('captain:saveHistory', (list = []) => {
    try {
      const safe = (Array.isArray(list) ? list.slice(-80) : [])
        .filter((m) => m && typeof m === 'object')
        .map((m) => ({
          id: String(m.id || '').slice(0, 64),
          role: ['user', 'assistant', 'system'].includes(m.role) ? m.role : 'user',
          text: String(m.text || '').slice(0, 40000),
          images: Array.isArray(m.images)
            ? m.images.slice(0, 6).map((x) => (x && typeof x === 'object' ? { path: String(x.path || '').slice(0, 1024), name: String(x.name || '').slice(0, 200) } : null)).filter(Boolean)
            : undefined,
          at: Number.isFinite(Number(m.at)) ? Number(m.at) : Date.now(),
          usedModel: m.usedModel ? String(m.usedModel).slice(0, 80) : undefined,
          execResults: Array.isArray(m.execResults) ? m.execResults.map((x) => String(x || '').slice(0, 2000)).slice(0, 20) : undefined,
          execDone: m.execDone ? true : undefined,
          isError: m.isError ? true : undefined,
          retryText: m.retryText ? String(m.retryText).slice(0, 40000) : undefined,
        }));
      fs.mkdirSync(engine.dataDir, { recursive: true });
      fs.writeFileSync(captainHistoryFile(), JSON.stringify(safe), 'utf8');
    } catch { /* ignore */ }
    return true;
  });
  h('captain:clearHistory', () => {
    try { const f = captainHistoryFile(); if (fs.existsSync(f)) fs.unlinkSync(f); } catch { /* ignore */ }
    return true;
  });
  h('platforms', () => PLATFORMS);
  h('motion:list', () => motionPresets.listPresets(engine.state.settings.customMotionPresets || []));
  h('motion:saveCustom', (rawText = '') => {
    const parsed = motionPresets.parseCustomPresets(rawText);
    engine.setSettings({ customMotionPresets: parsed });
    return motionPresets.listPresets(parsed);
  });
  h('template:export', async () => {
    const bundle = teamBundle.exportTeamTemplate(engine.state.settings);
    const r = await dialog.showSaveDialog(mainWin, {
      title: '导出脱敏团队配置模板包（不含任何个人密钥与账号）',
      defaultPath: `ClipHive-团队模板-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'ClipHive 团队模板', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(r.filePath, JSON.stringify(bundle, null, 2), 'utf8');
    activityLog && activityLog.add('ok', 'system', '已导出脱敏团队配置模板包（已自动剔除个人 API Key、账号与云盘密钥）', r.filePath);
    return { ok: true, filePath: r.filePath };
  });
  h('template:import', async () => {
    const r = await dialog.showOpenDialog(mainWin, {
      title: '导入团队配置模板包（仅同步 SOP、运镜、表格与生产偏好，绝不覆盖你的账号和 Key）',
      properties: ['openFile'],
      filters: [{ name: 'ClipHive 团队模板', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    const raw = fs.readFileSync(r.filePaths[0], 'utf8');
    const patch = teamBundle.parseTeamTemplate(raw);
    engine.setSettings(patch);
    activityLog && activityLog.add('ok', 'system', `已导入团队配置模板包（共应用 ${Object.keys(patch).length} 项团队标准，个人账号与 Key 保持不变）`, r.filePaths[0]);
    return { ok: true, count: Object.keys(patch).length };
  });
  h('diagnostics:build', () => {
    return teamBundle.buildSanitizedDiagnostics({
      version: pkg.version || '1.2.0',
      mode: engine.state.settings.mode,
      selectorSync: selectorMgr.getSyncStatus(),
      ffmpegStatus: ffmpegMgr.findFfmpeg(engine.dataDir),
      pools: engine.quotas(),
      accounts: engine.snapshot().accounts,
      projects: engine.state.projects,
      recentLogs: activityLog ? activityLog.list(120) : [],
    });
  });
  h('selectors:sync', async () => {
    const repo = updater.normalizeRepo(engine.state.settings.updateRepo || pkg.updateRepo || updater.DEFAULT_REPO);
    const res = await selectorMgr.syncRemoteSelectors({ repo, dataDir: engine.dataDir, fetchFn: appFetch });
    if (res.ok) activityLog && activityLog.add('ok', 'system', `已热更新云端平台抗改版规则（版本：${res.updatedAt || '最新'}）`);
    return { ...res, status: selectorMgr.getSyncStatus() };
  });
  h('engine:setPaused', (paused) => engine.setPaused(!!paused, 'manual'));
  h('account:add', (a) => engine.addAccount({ ...a, password: a.password ? enc(a.password) : '', totp: a.totp ? enc(a.totp) : '' }));
  h('account:addBulk', (payload) => engine.addAccountsBulk(payload));
  h('account:update', (id, patch) => {
    if (!patch || typeof patch !== 'object') return;
    const next = { ...patch };
    // 禁止渲染端篡改账号主键、所属平台或内部并发令牌
    delete next.id;
    delete next.platform;
    delete next._runToken;
    delete next.busy;
    delete next.busySince;
    if (next.password) next.password = enc(next.password); else delete next.password;
    if (next.totp !== undefined) next.totp = next.totp ? enc(next.totp) : '';
    if (next.flowModel !== undefined) next.flowModel = String(next.flowModel || '').trim().slice(0, 100);
    if (next.flowProject !== undefined) next.flowProject = String(next.flowProject || '').trim().slice(0, 300);
    if (next.geminiAllowVideo !== undefined) next.geminiAllowVideo = Boolean(next.geminiAllowVideo);
    if (next.engineOverride !== undefined) {
      next.engineOverride = ['chrome', 'builtin'].includes(next.engineOverride) ? next.engineOverride : '';
    }
    engine.updateAccount(id, next);
  });
  h('account:totp', (id) => {
    const a = engine.state.accounts.find((x) => x.id === id);
    if (!a || !a.totp) return null;
    return generateTotp(dec(a.totp));
  });
  h('account:remove', async (id) => {
    const target = engine.state.accounts.find((x) => x.id === id);
    const w = accountWins.get(id);
    if (w && !w.isDestroyed()) { try { w.destroy(); } catch { /* ignore */ } }
    accountWins.delete(id);
    engine.removeAccount(id);
    if (target) {
      const partName = partitionForAccount(target);
      const stillSharedPart = engine.state.accounts.some((x) => partitionForAccount(x) === partName);
      if (!stillSharedPart) {
        storageHygiene.removeOrphanPartitionDir(app.getPath('userData'), partName);
      }
      if (chromeEngine) {
        const key = profileKeyForAccount(target);
        const stillSharedChrome = engine.state.accounts.some((x) => profileKeyForAccount(x) === key);
        if (!stillSharedChrome) {
          await chromeEngine.clearProfileCache(target).catch(() => {});
        }
      }
    }
  });
  h('account:cloneGoogle', (id, wantedTarget = '') => {
    const src = engine.state.accounts.find((x) => x.id === id);
    if (!src || !GOOGLE_SHARED_PLATFORMS.includes(src.platform)) throw new Error('仅支持在 Google Flow / Google Vids / Gemini 之间共享登录态');
    const targets = wantedTarget && GOOGLE_SHARED_PLATFORMS.includes(wantedTarget) && wantedTarget !== src.platform
      ? [wantedTarget]
      : GOOGLE_SHARED_PLATFORMS.filter((p) => p !== src.platform);
    const created = [];
    const existingIds = [];
    for (const targetPlat of targets) {
      const exists = engine.state.accounts.find((x) => x.platform === targetPlat && String(x.email || '').toLowerCase() === String(src.email || '').toLowerCase());
      if (exists) {
        if (src.loggedIn && !exists.loggedIn) {
          const syncPatch = { loggedIn: true, sessionEngine: src.sessionEngine || 'builtin' };
          if (src.displayName && !exists.displayName) syncPatch.displayName = src.displayName;
          if (src.avatar && !exists.avatar) syncPatch.avatar = src.avatar;
          engine.updateAccount(exists.id, syncPatch);
        }
        existingIds.push({ platform: targetPlat, id: exists.id });
        continue;
      }
      const newId = engine.addAccount({ platform: targetPlat, email: src.email, displayName: src.displayName || '', avatar: src.avatar || '', password: src.password, totp: src.totp, proxy: src.proxy, note: src.note, sessionEngine: src.sessionEngine || '', engineOverride: src.engineOverride || '' });
      if (src.loggedIn) engine.updateAccount(newId, { loggedIn: true, sessionEngine: src.sessionEngine || 'builtin' });
      created.push({ platform: targetPlat, id: newId });
    }
    if (created.length) {
      const names = created.map((c) => byId(c.platform)?.name || c.platform).join('、');
      activityLog && activityLog.add('ok', 'account', `已将 Google 账号 ${src.email} 一键打通同步到 [${names}]（1 登 3 通免重复登录，各池额度独立计算）`);
    }
    const first = created[0] || existingIds[0] || { platform: targets[0] || '', id: '' };
    return { ok: true, existed: created.length === 0, created, targetPlat: first.platform, id: first.id };
  });
  h('browser:engineInfo', () => {
    if (!chromeEngine) return { detected: [], preferred: 'builtin', active: 'builtin', chromeAvailable: false, chromeName: '', chromeId: '', activeLoginKeys: [] };
    return chromeEngine.getEngineInfo(engine ? engine.state.settings : {});
  });
  h('account:login', async (id, chosenEngine = '') => {
    const a = engine.state.accounts.find((x) => x.id === id);
    if (!a) return { ok: false, mode: 'missing' };
    const want = ['chrome', 'builtin'].includes(chosenEngine) ? chosenEngine : '';
    if (want) {
      // 用户在登录弹窗明确选择了引擎：记录为该号的归属引擎并清掉旧覆盖，后续派单/测额度全部自动沿用此引擎
      engine.updateAccount(a.id, { sessionEngine: want, engineOverride: '' });
    }
    const latest = engine.state.accounts.find((x) => x.id === id) || a;
    const r = await openAccountWindow(latest, { show: true, forLogin: true, forceEngine: want });
    if (r && r.mode) return r;
    return { ok: true, mode: 'builtin' };
  });
  h('account:finishLogin', async (id) => {
    const a = engine.state.accounts.find((x) => x.id === id);
    if (!a) return { ok: false, loggedIn: false, error: '账号不存在' };
    if (chromeEngine) {
      await chromeEngine.closePureLogin(a).catch(() => {});
      return probeChromeLoginAfterClose(a, 'manual');
    }
    return { ok: false, loggedIn: false };
  });
  h('account:clearCache', async (id) => {
    const a = engine.state.accounts.find((x) => x.id === id);
    if (!a) throw new Error('账号不存在');
    if (a.busy || isProfileBusy(a)) throw new Error('该队员（或共享同谷歌登录态的关联队员）正在执行任务，请稍后再清除登录缓存');
    // 1) 关闭并清空该账号的正版 Chrome 独立隔离资料夹
    if (chromeEngine) {
      await chromeEngine.clearProfileCache(a).catch(() => {});
    }
    // 2) 关闭并清空该账号的内置 Electron 分区会话缓存
    const bw = accountWins.get(id);
    if (bw && !bw.isDestroyed()) { try { bw.destroy(); } catch { /* ignore */ } }
    accountWins.delete(id);
    try {
      const ses = session.fromPartition(partitionForAccount(a));
      await ses.clearStorageData();
      await ses.clearCache();
    } catch { /* ignore */ }
    engine.updateAccount(id, { loggedIn: false, sessionEngine: '', needsAttention: false, lastError: '' });
    if (GOOGLE_SHARED_PLATFORMS.includes(a.platform) && a.email) {
      const sibs = engine.state.accounts.filter((x) => x.id !== a.id && GOOGLE_SHARED_PLATFORMS.includes(x.platform) && String(x.email || '').toLowerCase() === String(a.email).toLowerCase());
      for (const sib of sibs) engine.updateAccount(sib.id, { loggedIn: false, sessionEngine: '', needsAttention: false, lastError: '' });
    }
    activityLog && activityLog.add('info', 'account', `🧹 已清空 [${byId(a.platform)?.name || a.platform}] ${a.email} 的独立浏览器登录缓存（不影响你的私人 Chrome），请重新点「🔑 登录」`);
    return { ok: true };
  });
  h('account:markLoggedIn', (id, v) => engine.updateAccount(id, { loggedIn: !!v, needsAttention: false, cooldownUntil: 0, quotaExhaustedUntil: 0, consecutiveFails: 0, lastError: '' }));
  h('account:clearCooldown', (id) => {
    const a = engine.state.accounts.find((x) => x.id === id);
    if (!a) return false;
    const p = byId(a.platform);
    engine.updateAccount(id, {
      cooldownUntil: 0,
      quotaExhaustedUntil: 0,
      consecutiveFails: 0,
      needsAttention: false,
      lastError: '',
      quota: a.quota ? { ...a.quota, error: null } : a.quota,
      credits: a.credits > 0 ? a.credits : (p ? p.dailyFree : 50),
    });
    activityLog && activityLog.add('info', 'account', `已手动解除 [${p?.name || a.platform}] ${a.email} 的冷却休眠，恢复接单`);
    return true;
  });
  h('worker:screenshot', async (id, openIfClosed = false) => {
    const a = engine.state.accounts.find((x) => x.id === id);
    if (!a) throw new Error('账号不存在');
    let win = (chromeEngine && chromeEngine.getWorkerWindow(a)) || accountWins.get(id);
    if ((!win || win.isDestroyed()) && openIfClosed) {
      win = await openAccountWindow(a, { show: false });
      const plat = byId(a.platform);
      if (win && win.isChromeEngine && (!win.webContents.getURL() || win.webContents.getURL() === 'about:blank') && plat && plat.url) {
        await win.loadURL(plat.url).catch(() => {});
      }
      await new Promise((r) => setTimeout(r, 1200));
    }
    if (!win || win.isDestroyed()) return { ok: false, reason: '该队员后台窗口当前未打开（可点「打开窗口」或等派单后查看）' };
    const img = await win.webContents.capturePage();
    return {
      ok: true,
      url: win.webContents.getURL(),
      title: win.webContents.getTitle(),
      dataUrl: img.toDataURL(),
      capturedAt: Date.now(),
    };
  });
  h('account:checkQuota', async (id) => refreshAccountQuota(id));
  h('account:checkAllQuotas', async (platform = '') => {
    const results = [];
    const list = engine.state.accounts.filter((x) => x.enabled && (!platform || x.platform === platform));
    for (const a of list) {
      results.push({ id: a.id, platform: a.platform, email: a.email, ...(await refreshAccountQuota(a.id).catch((e) => ({ ok: false, error: String(e.message || e) }))) });
    }
    return results;
  });
  h('api:refreshPairCode', () => {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    engine.setSettings({ pairCode: code });
    return code;
  });
  h('launcher:info', () => ({
    browsers: multiLauncher.detectBrowsers().map(({ id, name }) => ({ id, name })),
    presets: multiLauncher.PRESETS,
  }));
  h('launcher:open', (opt) => {
    const workArea = screen.getPrimaryDisplay().workArea;
    return multiLauncher.launchMulti({ ...opt, workArea });
  });
  h('launcher:closeAll', () => { multiLauncher.cleanupAll(); return { ok: true }; });
  h('projects:create', (list, opt) => engine.createProjects(list, opt));
  h('shot:approve', (id) => engine.approve(id));
  h('shot:reject', (id, c, refImageFile = '') => engine.reject(id, c, refImageFile));
  h('shot:retry', (id) => engine.retryFailed(id));
  h('shot:retryNoImage', (id) => engine.retryWithoutImage(id));
  h('shot:edit', (id, patch) => engine.editShot(id, patch));
  h('project:launchVideos', (projectId, targetPlatform = '') => engine.launchProjectVideos(projectId, targetPlatform));
  h('project:composeNow', (projectId) => engine.composeProjectNow(projectId));
  h('settings:set', (p) => {
    if (!p || typeof p !== 'object') return;
    // 敏感凭据字段只能通过专属加密 IPC（llm:save / captain:saveLlm / gdrive:* / api:refreshPairCode）写入
    const { llm: _llm, captainLlm: _cap, gdrive: _gd, apiToken: _tok, pairCode: _pair, ...safePatch } = p;
    engine.setSettings(safePatch);
    if (safePatch.mode) engine.driver = safePatch.mode === 'real' ? realDriver : demoDriver;
  });
  h('llm:detect', async (key) => llm.resolve(key, appFetch));
  h('llm:storyboard', async (topic) => {
    const c = engine.state.settings.llm;
    if (!c) {
      return { title: topic.slice(0, 24), shots: [{ voiceover: topic, image_prompt: `${topic}, high quality cinematic`, video_prompt: `${topic}, smooth cinematic camera movement, natural motion`, duration: '8s' }] };
    }
    const res = await llm.storyboard({ key: dec(c.key), base: c.base, model: c.model, topic, fetchFn: appFetch });
    if (res.usedModel && res.usedModel !== c.model) { c.model = res.usedModel; engine.save(); }
    return res;
  });
  h('sheet:load', async (url) => sheet.fetchSheet(url, appFetch));
  h('sheet:loadCsv', async () => {
    const r = await dialog.showOpenDialog(mainWin, {
      title: '选择本地 Excel (.xlsx) 或 CSV 表格',
      filters: [{ name: 'Excel / CSV 表格', extensions: ['xlsx', 'csv'] }],
    });
    if (r.canceled || !r.filePaths.length) return null;
    const fp = r.filePaths[0];
    const parsed = sheet.readLocalSpreadsheet(fp);
    engine.setSettings({ sheetUrl: fp });
    return { ...parsed, filePath: fp };
  });
  h('sheet:formatName', (opt) => sheet.formatExportName(opt));
  h('sheet:prepare', async ({ rowIndex, title, foreignText, cnText, imageCell, langCode, segmentSec = 8, useAiDirector = false }) => {
    const destDir = path.join(engine.dataDir, 'imports', `${Date.now()}_${rowIndex || 0}`);
    const dl = await sheet.downloadCellImages(imageCell || '', destDir, appFetch);
    const c = engine.state.settings.llm;
    let directed;
    if (!useAiDirector || !c) {
      directed = llm.demoDirectFromAssets({ title, script: foreignText, images: dl.files, langCode, segmentSec });
    } else {
      directed = await llm.directFromAssets({ key: dec(c.key), base: c.base, model: c.model, title, script: foreignText, images: dl.files, langCode, segmentSec, fetchFn: appFetch });
      if (directed.usedModel && directed.usedModel !== c.model) { c.model = directed.usedModel; engine.save(); }
    }
    return {
      ...directed,
      title,
      cnText: cnText || '',
      origScript: foreignText || '',
      sourceImages: dl.files,
      failedImages: dl.failed,
      totalFoundImages: dl.totalFound,
    };
  });
  h('llm:save', (c) => {
    const keys = llm.parseKeyList(c.key);
    const normalized = keys.join('\n');
    engine.setSettings({ llm: { ...c, key: enc(normalized), keyCount: Math.max(1, keys.length) } });
  });
  h('llm:testVisual', async (cfg = null) => {
    const saved = engine.state.settings.llm;
    const key = cfg && cfg.key ? String(cfg.key).trim() : (saved && saved.key ? dec(saved.key) : '');
    const base = (cfg && cfg.base) || (saved && saved.base) || '';
    const model = (cfg && cfg.model) || (saved && saved.model) || '';
    if (!key) throw new Error('尚未填写或保存 API Key');
    const res = await llm.testVisualKey({ key, base, model, fetchFn: appFetch });
    // 自动自愈旧保存的 aiplatform.googleapis.com 地址：若实际通过 AI Studio 通道连上，立刻回写修正
    if (saved && saved.key && dec(saved.key) === key && res.usedBase && saved.base !== res.usedBase) {
      saved.base = res.usedBase;
      if (res.usedModel) saved.model = res.usedModel;
      engine.save();
    }
    return res;
  });
  h('llm:getKey', () => { const c = engine.state.settings.llm; return c && c.key ? dec(c.key) : ''; });
  h('llm:clear', () => { engine.state.settings.llm = null; engine.save(); });
  h('clipboard', (t) => clipboard.writeText(String(t)));
  h('projects:remove', (id) => engine.removeProject(id));
  h('projects:clear', () => engine.clearProjects());
  h('export', async (ids) => {
    const list = engine.state.projects.filter((p) => !ids || ids.includes(p.id));
    if (!list.length) return { ok: false, msg: '没有可导出的文案' };
    const name = list.length === 1 ? list[0].title.replace(/[\\/:*?"<>|]/g, '_') : `ClipHive全部文案_${list.length}个`;
    const r = await dialog.showSaveDialog(mainWin, { title: '导出文案', defaultPath: `${name}.md`, filters: [{ name: 'Markdown 文档', extensions: ['md'] }, { name: '纯文本', extensions: ['txt'] }, { name: 'JSON（可再导入）', extensions: ['json'] }] });
    if (r.canceled || !r.filePath) return { ok: false, msg: '已取消' };
    const json = r.filePath.toLowerCase().endsWith('.json');
    const out = json
      ? JSON.stringify(list.map((p) => ({ title: p.title, shots: p.shots.map((s) => ({ voiceover: s.voiceover, image_prompt: s.imagePrompt, video_prompt: s.videoPrompt, duration: s.duration })) })), null, 2)
      : list.map((p) => `# ${p.title}\n\n` + p.shots.map((s) => `## 镜头 ${s.index}（${s.duration}）\n- 口播：${s.voiceover}\n- 分镜图提示词：${s.imagePrompt}\n- 视频提示词：${s.videoPrompt}\n`).join('\n')).join('\n---\n\n');
    fs.writeFileSync(r.filePath, '\ufeff' + out, 'utf8');
    shell.showItemInFolder(r.filePath);
    return { ok: true, msg: `已导出 ${list.length} 个主题`, path: r.filePath };
  });
  h('open', (p) => shell.showItemInFolder(p));
  h('open:url', (u) => {
    const s = String(u || '').trim();
    if (!/^https?:\/\//i.test(s)) throw new Error('仅允许打开 http/https 链接');
    return shell.openExternal(s);
  });
  const getGdriveCred = () => {
    const g = engine.state.settings.gdrive;
    if (!g) return null;
    if (g.mode === 'oauth' && g.clientId && g.secretEnc) {
      return {
        mode: 'oauth',
        client_id: g.clientId,
        client_secret: dec(g.secretEnc),
        refresh_token: g.refreshTokenEnc ? dec(g.refreshTokenEnc) : '',
        token_uri: g.tokenUri || undefined,
        auth_uri: g.authUri || undefined,
        email: g.email || '',
      };
    }
    if (g.keyEnc && g.email) {
      return {
        mode: 'service_account',
        client_email: g.email,
        private_key: dec(g.keyEnc),
        project_id: g.projectId || '',
        token_uri: g.tokenUri || undefined,
      };
    }
    return null;
  };

  h('cloud:pickFolder', async () => {
    const r = await dialog.showOpenDialog(mainWin, {
      title: '选择成片云端同步文件夹（例如 Google Drive 本地同步目录）',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths.length) return null;
    engine.setSettings({ cloudFolder: r.filePaths[0] });
    return r.filePaths[0];
  });
  h('gdrive:pickJson', async () => {
    const r = await dialog.showOpenDialog(mainWin, {
      title: '选择 Google 授权 JSON 文件（支持 OAuth 客户端 JSON 或 服务账号 JSON）',
      filters: [{ name: 'Google 授权 JSON', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePaths.length) return null;
    const raw = fs.readFileSync(r.filePaths[0], 'utf8');
    const parsed = gdrive.parseGoogleAuthJson(raw);
    const prev = engine.state.settings.gdrive || {};
    if (parsed.mode === 'oauth') {
      engine.setSettings({
        gdrive: {
          mode: 'oauth',
          clientType: parsed.client_type,
          clientId: parsed.client_id,
          projectId: parsed.project_id,
          authUri: parsed.auth_uri,
          tokenUri: parsed.token_uri,
          folderId: prev.folderId || '',
          secretEnc: enc(parsed.client_secret),
          refreshTokenEnc: prev.clientId === parsed.client_id ? (prev.refreshTokenEnc || '') : '',
          email: prev.clientId === parsed.client_id ? (prev.email || '') : '',
        },
      });
      return { ok: true, mode: 'oauth', clientId: parsed.client_id, projectId: parsed.project_id };
    }
    engine.setSettings({
      gdrive: {
        mode: 'service_account',
        email: parsed.client_email,
        projectId: parsed.project_id,
        tokenUri: parsed.token_uri,
        folderId: prev.folderId || '',
        keyEnc: enc(parsed.private_key),
      },
    });
    return { ok: true, mode: 'service_account', email: parsed.client_email, projectId: parsed.project_id };
  });
  h('gdrive:auth', async () => {
    const cred = getGdriveCred();
    if (!cred || cred.mode !== 'oauth') throw new Error('请先导入 Google OAuth 客户端 JSON 文件');
    const state = crypto.randomBytes(12).toString('hex');
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { srv.close(); } catch { /* ignore */ }
        fn(val);
      };
      const escHtml = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      const htmlHeaders = { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" };
      const srv = http.createServer(async (req, res) => {
        try {
          const u = new URL(req.url, 'http://127.0.0.1');
          if (u.pathname !== '/callback') { res.writeHead(404); res.end('Not found'); return; }
          const err = u.searchParams.get('error');
          if (err) {
            res.writeHead(200, htmlHeaders);
            res.end(`<h2>❌ 授权已取消：${escHtml(err)}</h2><p>请关闭此页面回到 ClipHive。</p>`);
            return done(reject, new Error('Google 授权被拒绝或取消：' + err));
          }
          const code = u.searchParams.get('code');
          if (!code || u.searchParams.get('state') !== state) {
            res.writeHead(400, htmlHeaders);
            res.end('<h2>⚠️ 授权参数无效</h2>');
            return done(reject, new Error('授权回调缺少 code 或 state 不匹配'));
          }
          const addr = srv.address();
          const redirectUri = `http://127.0.0.1:${addr.port}/callback`;
          const tok = await gdrive.exchangeOAuthCode({
            client_id: cred.client_id,
            client_secret: cred.client_secret,
            token_uri: cred.token_uri,
            code,
            redirectUri,
            fetchFn: appFetch,
          });
          if (!tok.refresh_token && !cred.refresh_token) {
            throw new Error('Google 未返回 refresh_token，请在 Google 账号安全设置中移除旧授权后重试');
          }
          const email = await gdrive.fetchAuthorizedUserEmail(tok.access_token, appFetch);
          const cur = engine.state.settings.gdrive || {};
          engine.setSettings({
            gdrive: {
              ...cur,
              email: email || cur.email || '已授权 Gmail 账号',
              refreshTokenEnc: tok.refresh_token ? enc(tok.refresh_token) : cur.refreshTokenEnc,
            },
          });
          res.writeHead(200, htmlHeaders);
          res.end('<div style="font-family:sans-serif;padding:40px;text-align:center"><h2>✅ Google 云盘授权成功！</h2><p>已绑定账号：' + escHtml(email || '个人 Google 账号') + '</p><p>你可以关闭此页面，回到 ClipHive 影巢使用云盘直传。</p></div>');
          if (mainWin && !mainWin.isDestroyed()) { mainWin.show(); mainWin.focus(); }
          done(resolve, { ok: true, email: email || '已授权 Gmail 账号' });
        } catch (e) {
          res.writeHead(500, htmlHeaders);
          res.end(`<h2>❌ 授权失败</h2><pre>${escHtml(e && e.message ? e.message : e)}</pre>`);
          done(reject, e);
        }
      });
      const timer = setTimeout(() => done(reject, new Error('等待浏览器授权超时（3 分钟），请重试')), 180000);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const redirectUri = `http://127.0.0.1:${addr.port}/callback`;
        const authUrl = gdrive.buildOAuthUrl({
          client_id: cred.client_id,
          auth_uri: cred.auth_uri,
          redirectUri,
          state,
        });
        shell.openExternal(authUrl);
      });
      srv.on('error', (e) => done(reject, e));
    });
  });
  h('gdrive:setFolder', (input) => {
    const fid = gdrive.extractFolderId(input);
    const prev = engine.state.settings.gdrive || {};
    engine.setSettings({ gdrive: { ...prev, folderId: fid || String(input || '').trim() } });
    return { ok: !!fid, folderId: fid };
  });
  h('gdrive:clear', () => {
    engine.setSettings({ gdrive: null });
    return { ok: true };
  });
  h('gdrive:test', async () => {
    const cred = getGdriveCred();
    const fid = engine.state.settings.gdrive?.folderId;
    if (!cred) throw new Error('请先导入 Google 授权 JSON 文件');
    if (!fid) throw new Error('请先填写云端文件夹 ID 或链接');
    return gdrive.testFolderAccess({ credential: cred, folderId: fid, fetchFn: appFetch });
  });
  const sendUploadProgress = (payload) => {
    if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('upload:progress', payload);
  };

  /** 批量带实时进度与剩余时间预估上传文件列表到 Google 云盘 */
  const uploadBatchWithProgress = async (cred, fid, filePaths) => {
    const sizes = filePaths.map((fp) => (fs.existsSync(fp) ? fs.statSync(fp).size : 0));
    const totalBytes = sizes.reduce((a, b) => a + b, 0) || 1;
    let doneBytes = 0;
    const startedAt = Date.now();
    const uploaded = [];
    try {
      for (let i = 0; i < filePaths.length; i++) {
        const fp = filePaths[i];
        const fileName = path.basename(fp);
        const fileSize = sizes[i];
        const up = await gdrive.uploadFileToDrive({
          credential: cred,
          folderId: fid,
          filePath: fp,
          fileName,
          fetchFn: appFetch,
          onProgress: ({ loaded, percent }) => {
            const overallLoaded = doneBytes + loaded;
            const elapsedSec = Math.max(0.2, (Date.now() - startedAt) / 1000);
            const speedBps = overallLoaded / elapsedSec;
            const remainBytes = Math.max(0, totalBytes - overallLoaded);
            const etaSec = speedBps > 1024 ? Math.ceil(remainBytes / speedBps) : null;
            sendUploadProgress({
              active: true,
              fileIndex: i + 1,
              totalFiles: filePaths.length,
              fileName,
              filePercent: percent,
              overallPercent: Math.min(100, Math.round((overallLoaded / totalBytes) * 100)),
              speedMBs: Number((speedBps / (1024 * 1024)).toFixed(2)),
              etaSec,
            });
          },
        });
        doneBytes += fileSize;
        uploaded.push(up);
      }
      return uploaded;
    } finally {
      sendUploadProgress({ active: false });
    }
  };

  h('gdrive:uploadLocal', async () => {
    const cred = getGdriveCred();
    const fid = engine.state.settings.gdrive?.folderId;
    if (!cred) throw new Error('请先导入 Google 授权 JSON 文件');
    if (!fid) throw new Error('请先填写云端文件夹 ID 或链接');
    const r = await dialog.showOpenDialog(mainWin, {
      title: '选择要直传到 Google 云盘的本地视频',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '视频文件', extensions: ['mp4', 'mov', 'mkv', 'webm'] }, { name: '所有文件', extensions: ['*'] }],
    });
    if (r.canceled || !r.filePaths.length) return null;
    const uploaded = await uploadBatchWithProgress(cred, fid, r.filePaths);
    return { ok: true, count: uploaded.length, files: uploaded };
  });

  /** 将多段本地/已出成片 MP4 按顺序用 FFmpeg 智能归一化合并为一条完整视频，并自动入库成片清单与上云 */
  const mergeVideoFiles = async ({ files = [], title = '', autoUpload = true } = {}) => {
    const valid = (Array.isArray(files) ? files : []).filter((f) => typeof f === 'string' && f.trim() && fs.existsSync(f));
    if (valid.length < 2) throw new Error('请至少选择 2 段有效视频片段再进行合并');
    const nowTag = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const cleanTitle = String(title || `合成成片_${nowTag}`).trim();
    const safeName = cleanTitle.replace(/[\\/:*?"<>|]/g, '_') || `合成成片_${nowTag}`;
    const exportsDir = path.join(engine.dataDir, 'exports');
    fs.mkdirSync(exportsDir, { recursive: true });
    let outFile = path.join(exportsDir, `${safeName}.mp4`);
    if (fs.existsSync(outFile)) outFile = path.join(exportsDir, `${safeName}_${Date.now().toString(36).slice(-4)}.mp4`);

    activityLog && activityLog.add('info', 'compose', `开始手动拼片：正在将 ${valid.length} 段视频合并为「${cleanTitle}」…`);
    await ffmpegConcat(valid, outFile);

    const mergedPrj = {
      id: `merge_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      title: cleanTitle,
      platform: 'merge',
      platforms: ['merge'],
      withImage: false,
      lockPlatform: true,
      lockedPlatform: 'merge',
      createdAt: Date.now(),
      status: 'active',
      shots: [],
      finalFile: outFile,
      cloudFile: null,
      cloudLink: null,
      cloudError: null,
    };

    // 同步本地备份目录（若已绑定）
    const cloudDir = engine.state.settings.cloudFolder;
    if (cloudDir && fs.existsSync(outFile)) {
      try {
        fs.mkdirSync(cloudDir, { recursive: true });
        const dest = path.join(cloudDir, path.basename(outFile));
        fs.copyFileSync(outFile, dest);
        mergedPrj.cloudFile = dest;
      } catch (ce) {
        mergedPrj.cloudError = String(ce.message || ce);
      }
    }

    // 自动上传谷歌云盘（若已授权且勾选自动上传）
    const cred = getGdriveCred();
    const fid = engine.state.settings.gdrive?.folderId;
    if (autoUpload && cred && fid && (cred.mode !== 'oauth' || cred.refresh_token)) {
      try {
        const up = await uploadBatchWithProgress(cred, fid, [outFile]);
        if (up && up[0] && up[0].webViewLink) {
          mergedPrj.cloudLink = up[0].webViewLink;
          mergedPrj.cloudError = null;
          activityLog && activityLog.add('ok', 'cloud', `合并成片「${cleanTitle}」已自动上传谷歌云盘`, up[0].webViewLink);
        }
      } catch (ue) {
        mergedPrj.cloudError = String(ue.message || ue);
        activityLog && activityLog.error('cloud', `合并成片「${cleanTitle}」上传谷歌云盘失败`, mergedPrj.cloudError);
      }
    }

    engine.state.projects.unshift(mergedPrj);
    engine.save();
    activityLog && activityLog.add('ok', 'compose', `拼片完成：「${cleanTitle}」（由 ${valid.length} 段短片无缝合成）`, outFile);
    return { ok: true, id: mergedPrj.id, title: cleanTitle, file: outFile, count: valid.length, cloudLink: mergedPrj.cloudLink, cloudError: mergedPrj.cloudError };
  };

  h('delivery:pickLocalVideos', async () => {
    const r = await dialog.showOpenDialog(mainWin, {
      title: '选择要加入拼接的本地视频片段（可多选）',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '视频文件', extensions: ['mp4', 'mov', 'mkv', 'webm'] }, { name: '所有文件', extensions: ['*'] }],
    });
    if (r.canceled || !r.filePaths.length) return null;
    return r.filePaths.map((fp) => ({ path: fp, name: path.basename(fp) }));
  });
  h('delivery:mergeVideos', async (opt) => mergeVideoFiles(opt));
  h('cloud:sync', async () => {
    const cred = getGdriveCred();
    const fid = engine.state.settings.gdrive?.folderId;
    let apiCount = 0;
    const errors = [];
    if (cred && fid && (cred.mode !== 'oauth' || cred.refresh_token)) {
      const pending = engine.state.projects.filter((p) => p.finalFile && p.finalFile !== 'composing' && fs.existsSync(p.finalFile) && !p.cloudLink);
      const totalBytes = pending.reduce((n, p) => n + fs.statSync(p.finalFile).size, 0) || 1;
      let doneBytes = 0;
      const startedAt = Date.now();
      try {
        for (let i = 0; i < pending.length; i++) {
          const p = pending[i];
          const fSize = fs.statSync(p.finalFile).size;
          const fileName = path.basename(p.finalFile);
          try {
            const up = await gdrive.uploadFileToDrive({
              credential: cred,
              folderId: fid,
              filePath: p.finalFile,
              fileName,
              fetchFn: appFetch,
              onProgress: ({ loaded, percent }) => {
                const overallLoaded = doneBytes + loaded;
                const elapsedSec = Math.max(0.2, (Date.now() - startedAt) / 1000);
                const speedBps = overallLoaded / elapsedSec;
                const etaSec = speedBps > 1024 ? Math.ceil(Math.max(0, totalBytes - overallLoaded) / speedBps) : null;
                sendUploadProgress({
                  active: true,
                  fileIndex: i + 1,
                  totalFiles: pending.length,
                  fileName,
                  filePercent: percent,
                  overallPercent: Math.min(100, Math.round((overallLoaded / totalBytes) * 100)),
                  speedMBs: Number((speedBps / (1024 * 1024)).toFixed(2)),
                  etaSec,
                });
              },
            });
            p.cloudLink = up.webViewLink;
            p.cloudError = null;
            apiCount++;
          } catch (e) {
            p.cloudError = String(e.message || e);
            errors.push(`${p.title}: ${p.cloudError}`);
          }
          doneBytes += fSize;
        }
      } finally {
        if (pending.length) sendUploadProgress({ active: false });
      }
      if (apiCount) engine.save();
    }
    const localRes = engine.state.settings.cloudFolder ? engine.syncAllToCloud() : null;
    if (!cred && !localRes) {
      return { ok: false, count: 0, error: '请先导入 Google 授权 JSON 并填写云端文件夹 ID，或绑定本地同步盘目录' };
    }
    if (errors.length && apiCount === 0 && (!localRes || !localRes.count)) {
      return { ok: false, count: 0, error: errors[0] };
    }
    const total = apiCount + (localRes ? localRes.count : 0);
    return {
      ok: true,
      count: total,
      cloudFolder: cred && fid ? `Google 云盘文件夹 (${fid})` : (localRes?.cloudFolder || ''),
    };
  });
  h('cache:stats', () => {
    const base = engine.getCacheStats();
    const browser = storageHygiene.getBrowserCacheStats({
      userDataDir: app.getPath('userData'),
      dataDir: engine.dataDir,
      accounts: engine.state.accounts,
      partitionForAccount,
      profileKeyForAccount,
    });
    return { ...base, ...browser, dataDir: engine.dataDir };
  });
  h('cache:clean', async (opt = {}) => {
    const includeExports = Boolean(opt && opt.includeExports);
    const includeBrowserCache = opt && opt.includeBrowserCache !== undefined ? Boolean(opt.includeBrowserCache) : true;
    const res = engine.cleanAllUnusedAssets({ includeExports });
    const stale = storageHygiene.pruneStaleAppFiles({ dataDir: engine.dataDir });
    let browserRes = { deletedFiles: 0, freedBytes: 0, freedMB: 0, removedOrphans: 0 };
    if (includeBrowserCache) {
      // 仅对磁盘上已存在的内置分区调用 Electron 原生 session.clearCache()，避免为纯 Chrome 号创建空分区目录
      const { activePartitions, activeChromeKeys } = getActiveStorageLocks();
      const partsRoot = path.join(app.getPath('userData'), 'Partitions');
      const clearedParts = new Set();
      for (const a of engine.state.accounts) {
        try {
          const partSpec = partitionForAccount(a);
          const partName = String(partSpec || '').replace(/^persist:/i, '');
          if (!partName || clearedParts.has(partName)) continue;
          if (!activePartitions.has(partName) && !fs.existsSync(path.join(partsRoot, partName))) continue;
          clearedParts.add(partName);
          const ses = session.fromPartition(partSpec);
          await ses.clearCache().catch(() => {});
        } catch { /* ignore */ }
      }
      browserRes = storageHygiene.cleanBrowserCaches({
        userDataDir: app.getPath('userData'),
        dataDir: engine.dataDir,
        accounts: engine.state.accounts,
        partitionForAccount,
        profileKeyForAccount,
        activePartitions,
        activeChromeKeys,
        onlyOverMB: 0,
      });
    }
    const totalDeleted = res.deletedFiles + stale.deletedFiles + browserRes.deletedFiles;
    const totalFreedBytes = res.freedBytes + stale.freedBytes + browserRes.freedBytes;
    const totalFreedMB = Number((totalFreedBytes / (1024 * 1024)).toFixed(2));
    activityLog && activityLog.add('ok', 'system', includeExports
      ? `手动清空缓存、浏览器冗余缓存与历史成片（exports）：删掉 ${totalDeleted} 个文件，释放 ${totalFreedMB} MB 磁盘空间（所有账号登录态完整保留）`
      : `手动清理缓存与浏览器冗余缓存：删掉 ${totalDeleted} 个文件，释放 ${totalFreedMB} MB 磁盘空间（成片与所有账号登录态完整保留）`);
    return {
      ok: true,
      deletedFiles: totalDeleted,
      freedBytes: totalFreedBytes,
      freedMB: totalFreedMB,
      browserFreedMB: browserRes.freedMB,
      removedOrphans: browserRes.removedOrphans,
      includeExports,
    };
  });
  h('cache:openDir', (sub = '') => {
    if (sub === '__cloud__') {
      const cloudTarget = engine.state.settings.cloudFolder || path.join(engine.dataDir, 'exports');
      fs.mkdirSync(cloudTarget, { recursive: true });
      return shell.openPath(cloudTarget);
    }
    const ALLOWED_SUBS = new Set(['', 'assets', 'exports', 'imports', 'media', 'logs', 'updates']);
    const cleanSub = String(sub || '').trim();
    if (!ALLOWED_SUBS.has(cleanSub)) throw new Error('不允许打开非白名单目录');
    const rootDir = path.resolve(engine.dataDir);
    const target = cleanSub ? path.resolve(rootDir, cleanSub) : rootDir;
    if (target !== rootDir && !target.startsWith(rootDir + path.sep)) {
      throw new Error('目录路径越界');
    }
    fs.mkdirSync(target, { recursive: true });
    return shell.openPath(target);
  });
  h('logs:list', (limit = 500) => (activityLog ? activityLog.list(limit) : []));
  h('logs:clear', () => { activityLog && activityLog.clear(); return { ok: true }; });
  h('logs:add', (level, cat, text, detail) => (activityLog ? activityLog.add(level || 'info', cat || 'commander', text || '', detail || '') : null));
  h('logs:openDir', () => {
    if (!activityLog) return '';
    fs.mkdirSync(activityLog.dir, { recursive: true });
    return shell.openPath(activityLog.dir);
  });
  const buildLiveBriefing = async () => {
    let sheetPreview = null;
    const sheetUrl = engine.state.settings.sheetUrl;
    if (sheetUrl && (/^https?:\/\//i.test(sheetUrl) || fs.existsSync(sheetUrl))) {
      try {
        const data = await sheet.fetchSheet(sheetUrl, appFetch);
        const { foreignCol, cnCol, imageCol } = data.guessed;
        sheetPreview = {
          totalRows: data.rows.length,
          rows: data.rows.slice(0, 15).map((r, i) => ({
            index: i,
            cnPreview: cnCol >= 0 ? String(r[cnCol] || '').replace(/\s+/g, ' ').slice(0, 42) : '',
            foreignPreview: foreignCol >= 0 ? String(r[foreignCol] || '').replace(/\s+/g, ' ').slice(0, 42) : '',
            imageCount: imageCol >= 0 ? sheet.extractImageSpecs(r[imageCol] || '').length : 0,
          })),
        };
      } catch { /* ignore sheet fetch error in briefing */ }
    }
    const activeMotion = motionPresets.getPreset(engine.state.settings.motionPreset, engine.state.settings.customMotionPresets);
    // 扫描最近已导出的本地首帧图（cloudFolder 与 exports 目录），让队长直接精准引用 S01~S08.png 逐镜转视频
    const recentAssets = [];
    const seenAssets = new Set();
    const scanImgDir = (dir) => {
      try {
        if (!dir || !fs.existsSync(dir)) return;
        const ents = fs.readdirSync(dir, { withFileTypes: true })
          .filter((d) => d.isFile() && /\.(?:png|jpe?g|webp)$/i.test(d.name))
          .map((d) => {
            const full = path.join(dir, d.name);
            let mt = 0;
            try { mt = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
            return { full, name: d.name, mt };
          })
          .sort((a, b) => b.mt - a.mt);
        for (const it of ents) {
          if (!seenAssets.has(it.name)) {
            seenAssets.add(it.name);
            recentAssets.push(it.full);
          }
          if (recentAssets.length >= 24) break;
        }
      } catch { /* ignore */ }
    };
    scanImgDir(engine.state.settings.cloudFolder || '');
    scanImgDir(path.join(engine.dataDir, 'exports'));
    return commander.buildBriefing({
      pools: engine.quotas(),
      accounts: engine.snapshot().accounts,
      projects: engine.state.projects,
      sheetPreview,
      cloudFolder: engine.state.settings.cloudFolder || '',
      paused: !!engine.paused,
      lockedPlatform: engine.state.settings.lockedPlatform || '',
      genMode: engine.state.settings.genMode || 'auto',
      teamSop: engine.state.settings.teamSop || '',
      motionPresetLine: motionPresets.briefingLine(activeMotion),
      scriptBible: engine.state.settings.scriptBible || '',
      recentAssets,
    });
  };

  /** 兼容本地图片路径（C:\... / file:///...）与云盘/网页链接的统一素材加载器 */
  const resolveCommanderImages = async (rawSpec, destDir) => {
    const raw = String(rawSpec || '').trim();
    if (!raw) return [];
    const lines = raw.split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);
    const localFiles = [];
    const remoteLines = [];
    for (const line of lines) {
      const cleaned = line.replace(/^file:\/\/\/?/i, '').replace(/^["']|["']$/g, '').trim();
      const isAllowedImg = /\.(?:png|jpe?g|webp|bmp|gif)$/i.test(cleaned);
      if (cleaned && !/^https?:\/\//i.test(cleaned) && isAllowedImg && fs.existsSync(cleaned)) {
        const st = fs.statSync(cleaned);
        if (!st.isFile() || st.size > 25 * 1024 * 1024) continue;
        fs.mkdirSync(destDir, { recursive: true });
        const target = path.join(destDir, `${localFiles.length}_${path.basename(cleaned)}`);
        fs.copyFileSync(cleaned, target);
        localFiles.push(target);
      } else if (/^https?:\/\//i.test(line)) {
        remoteLines.push(line);
      }
    }
    if (remoteLines.length) {
      const dl = await sheet.downloadCellImages(remoteLines.join('\n'), destDir, appFetch);
      if (dl.files && dl.files.length) localFiles.push(...dl.files);
    }
    return localFiles;
  };

  h('commander:briefing', buildLiveBriefing);
  h('commander:pickLocalMedia', async () => {
    const r = await dialog.showOpenDialog(mainWin, {
      title: '选择本地参考图片发给队长（可多选）',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '图片素材', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    });
    if (r.canceled || !r.filePaths.length) return null;
    return r.filePaths.map((fp) => ({ path: fp, name: path.basename(fp) }));
  });
  h('commander:pickReverseMedia', async () => {
    const r = await dialog.showOpenDialog(mainWin, {
      title: '选择要反推提词的爆款视频或图片',
      properties: ['openFile'],
      filters: [
        { name: '视频与图片素材', extensions: ['mp4', 'mov', 'webm', 'mkv', 'png', 'jpg', 'jpeg', 'webp'] },
        { name: '视频文件', extensions: ['mp4', 'mov', 'webm', 'mkv'] },
        { name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp'] },
      ],
    });
    if (r.canceled || !r.filePaths.length) return null;
    const fp = r.filePaths[0];
    const ext = path.extname(fp).toLowerCase();
    const mediaType = /\.(?:mp4|mov|webm|mkv)$/i.test(ext) ? 'video' : 'image';
    return { path: fp, name: path.basename(fp), mediaType };
  });
  h('commander:reverseEngineStatus', () => socialExtractor.findYtdlpBinary(engine.dataDir));
  h('commander:installReverseEngine', async () => {
    const res = await socialExtractor.installPrivateYtdlp(engine.dataDir, appFetch);
    activityLog && activityLog.add('ok', 'system', `已一键安装内置社媒视频解析引擎（${res.sizeMB} MB），现支持直贴 Facebook / TikTok / YouTube / Instagram 链接提词`);
    return res;
  });
  h('commander:reversePrompt', async ({ filePath = '', mediaUrl = '', userHint = '' } = {}) => {
    const c = engine.state.settings.llm;
    if (!c || !c.key) throw new Error('请先到「设置」粘贴免费 Google Gemini API Key，即可使用爆款反推提词！');
    const emitStep = (step) => {
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('reverse:progress', { step, at: Date.now() });
      }
    };
    let actualPath = String(filePath || '').trim();
    let tempDownloaded = '';
    let tempCompressed = '';
    try {
      const ffBin = ffmpegMgr.findFfmpeg(engine.dataDir).path || '';
      if (!actualPath && String(mediaUrl || '').trim()) {
        const fetched = await socialExtractor.fetchMediaFromUrl({
          rawUrl: String(mediaUrl).trim(),
          dataDir: engine.dataDir,
          fetchFn: appFetch,
          BrowserWindow,
          session,
          allowSystemNetwork: engine.state.settings.allowSystemNetwork !== false,
          ffmpegPath: ffBin,
          allowInteractiveFallback: true,
          onStep: emitStep,
        });
        tempDownloaded = fetched.file;
        actualPath = fetched.file;
      }
      if (!actualPath || !fs.existsSync(actualPath)) throw new Error('请选择本地爆款视频/图片，或粘贴有效链接');
      const ext = path.extname(actualPath).toLowerCase();
      if (!/\.(?:mp4|mov|webm|mkv|m4v|png|jpe?g|webp|gif|bmp)$/i.test(ext)) {
        throw new Error('仅支持视频（MP4/MOV/WebM/MKV）或图片（PNG/JPG/WebP）文件进行爆款反推');
      }
      const isVideo = /\.(?:mp4|mov|webm|mkv|m4v)$/i.test(ext);
      let targetFile = actualPath;
      if (isVideo) {
        const size = fs.statSync(actualPath).size;
        if (size > 10 * 1024 * 1024 || /\.(?:mov|mkv)$/i.test(ext)) {
          emitStep('正在用 FFmpeg 极速压缩视频音画（保留原声）…');
          await ffmpegMgr.ensureFfmpeg(engine.dataDir, appFetch).catch(() => {});
          if (ffmpegMgr.findFfmpeg(engine.dataDir).path) {
            tempCompressed = path.join(engine.dataDir, 'assets', `rev_tmp_${Date.now()}.mp4`);
            targetFile = await buildReversePromptVideo({ videoFile: actualPath, outVideo: tempCompressed });
          } else if (size <= 18 * 1024 * 1024 && ext === '.mp4') {
            targetFile = actualPath;
          } else {
            throw new Error('视频体积较大需要压缩，但当前未就绪 FFmpeg（请保持网络畅通稍等软件自动下载视频组件后重试）');
          }
        }
      }
      emitStep(isVideo ? '视频已就绪，Gemini 正在逐镜看片听声反推 90%+ 提示词…' : '图片已就绪，Gemini 正在深度解析构图与光影反推提示词…');
      const res = await llm.reversePromptFromMedia({
        key: dec(c.key),
        base: c.base,
        model: c.model,
        mediaFile: targetFile,
        mediaType: isVideo ? 'video' : 'image',
        userHint,
        fetchFn: appFetch,
      });
      activityLog && activityLog.add('ok', 'commander', `爆款反推提词完成：「${res.title}」（${res.durationEst || (isVideo ? '视频' : '图片')} · 模型 ${res.usedModel}）`);
      return { ok: true, filePath: actualPath, mediaType: isVideo ? 'video' : 'image', result: res };
    } finally {
      emitStep('');
      if (tempDownloaded) { try { fs.unlinkSync(tempDownloaded); } catch { /* ignore */ } }
      if (tempCompressed) { try { fs.unlinkSync(tempCompressed); } catch { /* ignore */ } }
    }
  });
  h('commander:fissionPrompts', async (payload = {}) => {
    const c = engine.state.settings.llm;
    if (!c || !c.key) throw new Error('请先到「设置」粘贴免费 Google Gemini API Key，即可使用爆款批量裂变！');
    const res = await llm.fissionReversePrompts({
      key: dec(c.key),
      base: c.base,
      model: c.model,
      title: payload.title || '',
      styleSummary: payload.styleSummary || '',
      soundDesign: payload.soundDesign || '',
      cnPrompt: payload.cnPrompt || '',
      enPrompt: payload.enPrompt || '',
      qcCriteria: payload.qcCriteria || '',
      directions: payload.directions || '',
      count: payload.count || 3,
      mediaKind: payload.mediaKind || 'video',
      fetchFn: appFetch,
    });
    activityLog && activityLog.add('ok', 'commander', `爆款批量裂变完成：已基于「${payload.title || '参考模板'}」生成 ${res.variants.length} 套高细节二创变体`);
    return { ok: true, ...res };
  });
  h('commander:parse', (text) => commander.extractCommanderCommands(text));
  const executeCommanderActions = async (actions = []) => {
    activityLog && activityLog.add('info', 'commander', `开始执行队长下达的 ${actions.length} 条指令…`);
    const results = [];

    // 派单前 0 毫秒岗前体检：同时校验目标池在线人数与「图/视频能力匹配」（绝不把视频单错派或自动改派给纯生图池 ChatGPT/Gemini！）
    const poolCanDo = (poolObj, { needVideo = true, needImage = false } = {}) => {
      if (!poolObj || !poolObj.adapterReady || poolObj.usable <= 0 || poolObj.credits <= 0) return false;
      if (needImage && poolObj.platform === 'vids') return false;
      if (needVideo) {
        if (poolObj.platform === 'gemini') {
          return engine.state.accounts.some((a) => a.platform === 'gemini' && a.enabled && a.loggedIn && a.geminiAllowVideo && (!a.cooldownUntil || a.cooldownUntil <= Date.now()) && a.credits > 0);
        }
        return poolObj.supportsVideo !== false;
      }
      return poolObj.supportsImage !== false;
    };
    const preflightPlatform = (requested, isStrict, capOpt = { needVideo: true, needImage: false }) => {
      const globalLock = engine.state.settings.lockedPlatform || '';
      const target = requested || globalLock || (capOpt.needVideo === false ? 'flow' : 'muse');
      if (globalLock && target !== globalLock) {
        return { ok: false, reason: `已拦截派单：老板已开启平台硬锁（仅限 [${byId(globalLock)?.name || globalLock}]），禁止向 [${byId(target)?.name || target}] 池派单！` };
      }
      const pools = engine.quotas();
      const cur = pools.find((p) => p.platform === target);
      if (poolCanDo(cur, capOpt)) {
        return { ok: true, platform: target, redirected: false, note: '' };
      }
      if (globalLock || isStrict) {
        const capHint = cur && cur.usable > 0 && capOpt.needVideo && cur.supportsVideo === false
          ? `指定的 [${byId(target)?.name || target}] 池为纯生图池，无法直接执行视频任务`
          : `指定的 [${byId(target)?.name || target}] 池当前可用 0 人（额度已满/冷却/未登录）`;
        return { ok: false, reason: `岗前体检拦截：${capHint}，且该任务已锁死单平台，已拒绝盲派避免卡单！` };
      }
      const healthy = pools
        .filter((p) => p.platform !== target && poolCanDo(p, capOpt))
        .sort((a, b) => (b.usable - a.usable) || (b.credits - a.credits));
      if (healthy.length) {
        const best = healthy[0];
        const note = `⚡ 岗前体检发现 [${byId(target)?.name || target}] 当前不可接该阶段任务，已自动秒改派给满血健康池 [${best.name}]（可用 ${best.usable} 号 · 剩 ${best.credits}${best.quotaUnit || ''}）`;
        activityLog && activityLog.add('warn', 'dispatch', note);
        return { ok: true, platform: best.platform, redirected: true, note };
      }
      return { ok: false, reason: `岗前体检拦截：目标池 [${byId(target)?.name || target}] 与其他兼容平台池当前均无可用健康队员（额度已满/冷却/未登录），请先到「账号管理」解封或补充账号！` };
    };

    for (const act of actions) {
      try {
        if (act.action === 'check_workers') {
          const accs = engine.state.accounts.filter((a) => !act.platform || a.platform === act.platform);
          const lines = [];
          for (const a of accs) {
            const win = accountWins.get(a.id);
            const runSec = a.busy && a.busySince ? Math.max(1, Math.round((Date.now() - a.busySince) / 1000)) : 0;
            // 查找该队员当前正在执行的镜头，确认是否带有本地已下载的原图文件
            let shotInfo = '';
            for (const p of engine.state.projects) {
              const sh = p.shots.find((x) => x.currentAccount === a.id && x.status === 'running');
              if (sh) {
                const hasImg = sh.sourceImage && fs.existsSync(sh.sourceImage);
                const imgKb = hasImg ? Math.round(fs.statSync(sh.sourceImage).size / 1024) : 0;
                shotInfo = `当前任务:${p.title}·镜头${sh.index}(已跑${runSec}s) | 本地参考图:${hasImg ? `有(${imgKb}KB)` : '无'}`;
                break;
              }
            }
            let winInfo = '窗口未打开';
            if (win && !win.isDestroyed()) {
              try {
                const dom = await win.webContents.executeJavaScript(`(() => {
                  const u = location.href;
                  const onLogin = /accounts\\.google\\.com\\/.*signin|ServiceLogin/i.test(u);
                  const imgs = Array.from(document.querySelectorAll('img')).filter((i) => i.naturalWidth > 80 && !/avatar|icon|logo/i.test(i.src || '')).length;
                  const vids = document.querySelectorAll('video').length;
                  const stop = !!document.querySelector('[data-testid="hatch-composer-stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止"], mat-progress-spinner, mat-progress-bar, [role="progressbar"]');
                  const bubbles = Array.from(document.querySelectorAll('div[class*="hatch-agent-bubble-bg"]'));
                  const last = bubbles.length
                    ? (bubbles[bubbles.length - 1].innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 100)
                    : (document.body ? document.body.innerText.replace(/\\s+/g, ' ').trim().slice(-100) : '');
                  return { url: u.slice(0, 68), onLogin, imgs, vids, generating: stop, last };
                })()`);
                winInfo = dom.onLogin
                  ? `⚠停在登录页(${dom.url})`
                  : `网页:${dom.url} | 正在生成:${dom.generating ? '是' : '否'} | 页面大图:${dom.imgs}张 视频:${dom.vids}个${dom.last ? ` | 页面摘录:"${dom.last}"` : ''}`;
              } catch { winInfo = '窗口正在加载中'; }
            }
            const coolMin = a.cooldownUntil && a.cooldownUntil > Date.now() ? Math.ceil((a.cooldownUntil - Date.now()) / 60000) : 0;
            const health = !a.enabled ? '⏸已停用' : !a.loggedIn ? '⚠未登录' : (a.quotaExhaustedUntil && a.quotaExhaustedUntil > Date.now()) ? `🔴额度满休眠(${coolMin}m)` : coolMin > 0 ? `🟠冷却(${coolMin}m)` : a.busy ? '🟢工作中' : '⚪空闲';
            lines.push(`- [${a.platform}] ${a.email} | ${health} | 额:${a.credits}${a.lastError ? ` | 异常:${String(a.lastError).slice(0, 40)}` : ''} | ${shotInfo || '无运行中任务'} | ${winInfo}`);
          }
          const recentErrs = activityLog ? activityLog.list(30).filter((e) => e.level === 'error').slice(-3).map((e) => `  • ${e.text}`) : [];
          const summary = `队长查岗完成（共核查 ${accs.length} 名队员窗口）`;
          activityLog && activityLog.add('info', 'commander', summary);
          results.push(`🔍 ${summary}\n${lines.join('\n')}${recentErrs.length ? `\n最近异常：\n${recentErrs.join('\n')}` : '\n最近无异常报错。'}`);
        } else if (act.action === 'reassign_pool') {
          const r = engine.reassignPool({ fromPlatform: act.fromPlatform || '', toPlatform: act.toPlatform || '', titleContains: act.titleContains || '', force: Boolean(act.force) });
          let m;
          if (r.blockedByLock) {
            m = `已拦截跨池转单：老板已开启平台硬锁（仅限 [${r.lockedName}]），禁止转往 [${r.toName}] 池`;
          } else if (r.movedProjects > 0) {
            m = `跨池急救转单：原池已无可用额度账号，已将 ${r.movedProjects} 个项目（${r.movedShots} 个镜头）转派到 [${r.toName}] 池接力继续执行${r.skippedStrict ? `（另有 ${r.skippedStrict} 条指定单平台项目受硬锁保护未转）` : ''}`;
          } else if (r.skippedStrict > 0) {
            m = `已拦截转单：来源池中 ${r.skippedStrict} 条任务均被老板指定锁死原平台，禁止私自转池`;
          } else if (r.skippedHasCredits > 0 || r.skippedMixed > 0) {
            m = `已拦截提前跨池：来源池（${act.fromPlatform || '原池'}）仍有可用额度账号可继续在本平台轮询接力，仅当该平台全部账号积分耗尽无号可接力时才切换其他平台`;
          } else {
            m = `没有可迁移的排队/失败任务（来源池：${act.fromPlatform || '不限'}）`;
          }
          activityLog && activityLog.add(r.movedProjects > 0 ? 'ok' : 'warn', 'commander', m);
          results.push(`${r.blockedByLock || r.skippedStrict || r.skippedHasCredits ? '🔒' : r.movedProjects > 0 ? '🔀' : 'ℹ️'} ${m}`);
        } else if (act.action === 'toggle_account') {
          const target = engine.state.accounts.find((x) => (act.email && x.email.toLowerCase() === String(act.email).toLowerCase()) || (act.id && x.id === act.id));
          if (!target) throw new Error('未找到队员账号：' + (act.email || act.id));
          // 保护机制：禁止队长把该平台池最后一个在线账号停用，防止全军覆没
          if (!act.enabled) {
            const activeSiblings = engine.state.accounts.filter((x) => x.platform === target.platform && x.enabled && x.id !== target.id);
            if (activeSiblings.length === 0) {
              const m = `已拦截停用操作：${target.email} 是 [${target.platform}] 池最后一个启用中的队员，不可自动停用`;
              activityLog && activityLog.add('warn', 'commander', m);
              results.push(`🛡️ ${m}`);
              continue;
            }
          }
          engine.updateAccount(target.id, { enabled: !!act.enabled });
          const m = `队长已${act.enabled ? '启用' : '停用'}队员 [${target.platform}] ${target.email}`;
          activityLog && activityLog.add('info', 'commander', m);
          results.push(`👤 ${m}`);
        } else if (act.action === 'retry_failed') {
          const n = engine.retryAllFailed(act.platform || '');
          const m = n > 0 ? `队长下令重试：已将 ${n} 个失败镜头重新放回队列` : '当前没有失败镜头需要重试';
          activityLog && activityLog.add('info', 'commander', m);
          results.push(`🔁 ${m}`);
        } else if (act.action === 'read_sheet') {
          const url = act.url || engine.state.settings.sheetUrl;
          if (!url) throw new Error('未提供 Google 表格链接');
          const data = await sheet.fetchSheet(url, appFetch);
          const preview = data.rows.slice(0, 50).map((r, i) => {
            const cols = data.headers.map((h, ci) => `${h}:${String(r[ci] || '').replace(/\s+/g, ' ').trim()}`).filter((x) => !x.endsWith(':')).join(' | ');
            return `rowIndex=${i}: ${cols.slice(0, 320)}`;
          }).join('\n');
          const m = `已帮队长读取表格（共 ${data.rows.length} 行，表头：${data.headers.join(' / ')}）`;
          activityLog && activityLog.add('ok', 'commander', m);
          results.push(`✅ ${m}\n表头：${data.headers.join(' | ')}\n--- 表格内容（前 ${Math.min(50, data.rows.length)} 行，空列已省略）---\n${preview}`);
        } else if (act.action === 'update_sheet') {
          const cred = getGdriveCred();
          if (!cred) throw new Error('尚未授权 Google 账号（请先到「设置 → 谷歌云盘授权」完成登录授权）');
          const url = act.url || engine.state.settings.sheetUrl;
          if (!url) throw new Error('未提供 Google 表格链接');
          const r = await gdrive.updateSheetCell({
            credential: cred,
            sheetUrl: url,
            rowIndex: act.rowIndex ?? 0,
            column: act.column || '状态',
            value: act.value ?? '已完成',
            fetchFn: appFetch,
          });
          const m = `已回写表格 ${r.range} →「${r.value}」`;
          activityLog && activityLog.add('ok', 'commander', m);
          results.push(`✅ ${m}`);
        } else if (act.action === 'save_script') {
          const scriptText = String(act.script || act.content || act.text || '').trim().slice(0, 40000);
          if (!scriptText) throw new Error('save_script 缺少剧本内容');
          const curScript = String(engine.state.settings.scriptBible || '').trim();
          // 防止队长偷懒用 200 字简短摘要覆盖掉老板刚发进来的完整几千字原版剧本！
          if (!act.force && curScript.length >= 800 && scriptText.length < Math.min(600, Math.floor(curScript.length * 0.45))) {
            const m = `🛡️ 已保护完整原版剧本（${curScript.length} 字），未允许队长用简短摘要（${scriptText.length} 字）覆盖`;
            activityLog && activityLog.add('info', 'commander', m);
            results.push(m);
            continue;
          }
          engine.setSettings({ scriptBible: scriptText });
          const m = `📌 已将定稿剧本锁定至「剧本圣经」（共 ${scriptText.length} 字），后续所有分镜生图、转视频与审片均永久以此为准`;
          activityLog && activityLog.add('ok', 'commander', m);
          results.push(m);
        } else if (act.action === 'create_story') {
          const globalLock = engine.state.settings.lockedPlatform || '';
          const strictPlatform = Boolean(act.strictPlatform || globalLock);
          const genMode = ['auto', 't2v', 'i2v'].includes(engine.state.settings.genMode) ? engine.state.settings.genMode : 'auto';
          const rawDeliveryPre = String(act.deliveryMode || act.delivery_mode || '').trim().toLowerCase();
          const preImageOnly = rawDeliveryPre === 'image_only' || Boolean(act.imageOnly) || (!rawDeliveryPre && engine.state.settings.deliveryMode === 'image_only');
          const hasPreSuppliedImgs = Boolean(
            String(act.anchorImageUrl || act.anchor_image_url || act.imageUrl || act.image_url || '').trim() ||
            (Array.isArray(act.images) && act.images.length) ||
            (Array.isArray(act.shots) && act.shots.some((sh) => sh && String(sh.imageUrl || sh.image_url || sh.imagePath || sh.image || '').trim()))
          );
          let wantWithImage = Boolean(act.withImage || act.with_image);
          let genModeNote = '';
          if (!preImageOnly) {
            if (genMode === 't2v' && wantWithImage) {
              wantWithImage = false;
              genModeNote = '（已按「✍️ 文生视频」模式自动跳过首帧生图，直接文生视频开拍）';
            } else if (genMode === 'i2v' && !hasPreSuppliedImgs && !wantWithImage) {
              wantWithImage = true;
              genModeNote = '（已按「🖼️ 图生视频」模式自动启用先出首帧图定妆再转视频）';
            }
          }
          // Google Vids 仅支持视频（文生视频 + 图生视频）、不支持单生静图：
          // - 自由调度时若需生图，自动切至支持生图的健康池；
          // - 硬锁 Google Vids 且非「仅出图/强锁图生」时，自动降级为「✍️ Vids 直接文生视频 + 尾帧接力」，彻底杜绝卡死不动！
          let reqPlat = act.platform || globalLock || 'flow';
          if ((wantWithImage || preImageOnly) && reqPlat === 'vids') {
            if (!strictPlatform) {
              const imgPool = engine.quotas().find((q) => ['flow', 'gemini', 'chatgpt', 'muse', 'dreamina', 'vidu'].includes(q.platform) && q.adapterReady && q.usable > 0);
              if (imgPool) reqPlat = imgPool.platform;
            } else if (!preImageOnly && genMode !== 'i2v') {
              wantWithImage = false;
              genModeNote = '（Google Vids 不支持单独生静图，已自动切换为「✍️ Vids 直接文生视频 + 尾帧接力」开拍）';
            }
          }
          const pf = preflightPlatform(reqPlat, strictPlatform, {
            needVideo: !preImageOnly && !wantWithImage,
            needImage: wantWithImage || preImageOnly,
          });
          if (!pf.ok) {
            activityLog && activityLog.add('warn', 'commander', pf.reason);
            results.push(`🔒 ${pf.reason}`);
            continue;
          }
          const platform = pf.platform;
          if ((wantWithImage || preImageOnly) && platform === 'vids') {
            const msgV = preImageOnly
              ? 'Google Vids 仅支持生成视频，不支持「仅出图」模式，请解除平台硬锁或切换至 Google Flow / Gemini / Muse'
              : '你同时开启了「🖼️ 图生视频」与「🔒 硬锁 Google Vids」，但未传入本地首帧图且 Vids 不支持单独生图；请传本地首帧图、解除硬锁（先用 Flow 免费生图再转 Vids）或切到「✍️ 文生视频」';
            activityLog && activityLog.add('warn', 'commander', msgV);
            results.push(`⚠️ ${msgV}`);
            continue;
          }
          if (genModeNote) {
            activityLog && activityLog.add('info', 'commander', `生成模式生效${genModeNote}`);
          }
          const qcCriteria = String(act.qcCriteria || act.qc_criteria || act.requirements || '').trim();
          const characterProfile = String(act.characterProfile || act.character_profile || '').trim();
          const title = String(act.title || `串联成片-${Date.now().toString(36).slice(-4)}`).trim();
          const rawShots = Array.isArray(act.shots) ? act.shots : [];
          if (!rawShots.length) throw new Error('create_story 缺少 shots 镜头列表');
          // 防重复建单护栏：队列中已有同名未完成项目时直接拦截，彻底杜绝双倍烧额度！
          const dupStory = !act.allowDuplicate ? engine.findActiveDuplicate(title) : null;
          if (dupStory) {
            const doneCnt = dupStory.shots.filter((sh) => sh.status === 'approved').length;
            const m = `已拦截重复建单：「${title}」已在队列中推进（当前 ${doneCnt}/${dupStory.shots.length} 镜），绝不重复创建浪费额度！如需重拍请先用 clear_projects 删除旧任务`;
            activityLog && activityLog.add('warn', 'commander', m);
            results.push(`🛡️ ${m}`);
            continue;
          }
          const rawAnchor = act.anchorImageUrl || act.anchor_image_url || act.imageUrl || act.image_url || (Array.isArray(act.images) ? act.images.join('\n') : '');
          let anchorFiles = [];
          if (String(rawAnchor || '').trim()) {
            const destDir = path.join(engine.dataDir, 'imports', `story_${Date.now()}`);
            anchorFiles = await resolveCommanderImages(String(rawAnchor).trim(), destDir);
            if (anchorFiles.length) {
              activityLog && activityLog.add('info', 'commander', `已载入长片「${title}」的人物基准原图（${anchorFiles.length} 张），将全程锁脸续写`);
            }
          }
          const builtShots = [];
          for (let i = 0; i < rawShots.length; i++) {
            const sh = rawShots[i] || {};
            const imgPrompt = String(sh.image_prompt || sh.imagePrompt || sh.prompt || sh.video_prompt || sh.videoPrompt || sh.voiceover || '').trim();
            const vidPrompt = String(sh.video_prompt || sh.videoPrompt || sh.prompt || sh.image_prompt || sh.imagePrompt || sh.voiceover || '').trim();
            let shotImg = '';
            const rawShImg = sh.imageUrl || sh.image_url || sh.imagePath || sh.image || '';
            if (String(rawShImg || '').trim()) {
              const destDir = path.join(engine.dataDir, 'imports', `story_${Date.now()}_s${i}`);
              const sFiles = await resolveCommanderImages(String(rawShImg).trim(), destDir);
              shotImg = sFiles[0] || '';
            }
            const firstImg = shotImg || (i === 0 ? (anchorFiles[0] || '') : (wantWithImage ? (anchorFiles[0] || '') : ''));
            const useTail = wantWithImage ? false : (sh.useTailFrame !== undefined ? Boolean(sh.useTailFrame) : (i > 0 && !shotImg));
            builtShots.push({
              voiceover: sh.voiceover || `${title} 第${i + 1}段`,
              image_prompt: imgPrompt,
              video_prompt: vidPrompt || 'Natural cinematic continuation, exact same character face, clothing and scene.',
              duration: sh.duration || '8s',
              sourceImage: firstImg,
              anchorImage: anchorFiles[0] || firstImg || '',
              useTailFrame: useTail,
            });
          }
          const rawDelivery = String(act.deliveryMode || act.delivery_mode || '').trim().toLowerCase();
          const deliveryMode = ['image_only', 'clips_only', 'final_video'].includes(rawDelivery)
            ? rawDelivery
            : (act.imageOnly ? 'image_only' : (engine.state.settings.deliveryMode || 'final_video'));
          const effWithImage = deliveryMode === 'image_only' ? true : wantWithImage;
          const ids = engine.createProjects([{
            title,
            platform,
            withImage: effWithImage,
            imageOnly: deliveryMode === 'image_only',
            deliveryMode,
            lockPlatform: true,
            strictPlatform,
            characterProfile,
            qcCriteria,
            sourceImages: anchorFiles,
            shots: builtShots,
          }], { platform, withImage: effWithImage, imageOnly: deliveryMode === 'image_only', deliveryMode, lockPlatform: true, strictPlatform });
          if (ids.length && engine.paused) engine.setPaused(false);
          const endDesc = deliveryMode === 'image_only' ? '【仅出图·过图即止】' : deliveryMode === 'clips_only' ? '【仅出单镜·不拼片】' : '【自动拼成完整成片】';
          const modeDesc = effWithImage ? '先全镜生首帧图' : '自动尾帧/首帧接力';
          const m = `${pf.note ? pf.note + '；' : ''}队长串联建片：「${title}」（共 ${builtShots.length} 个镜头，锁死 [${byId(platform)?.name || platform}] 池，${modeDesc} · ${endDesc}${anchorFiles.length ? ` + ${anchorFiles.length}张人物基准原图锁脸` : ''}${characterProfile ? ' + 已注入固定人物资产铁面审片' : ''}${qcCriteria ? ' + 已绑定老板验收标准' : ''}）`;
          activityLog && activityLog.add('ok', 'commander', m);
          results.push(`🎬 ${m}`);
        } else if (act.action === 'create_jobs') {
          const globalLock = engine.state.settings.lockedPlatform || '';
          const strictPlatform = Boolean(act.strictPlatform || globalLock);
          const batchMediaPre = String(act.mediaType || act.media_type || act.type || act.stage || '').toLowerCase();
          const listPre = Array.isArray(act.jobs) ? act.jobs : [];
          const allImgJobs = listPre.length > 0 && listPre.every((j) => {
            const m = String((j && (j.mediaType || j.media_type || j.type || j.stage)) || batchMediaPre || '').toLowerCase();
            return m === 'image' || m === 'img' || m === 'picture' || m === 'photo' || Boolean(j && j.imageOnly);
          });
          const pf = preflightPlatform(act.platform || globalLock || (allImgJobs ? 'flow' : 'muse'), strictPlatform, {
            needVideo: !allImgJobs,
            needImage: allImgJobs,
          });
          if (!pf.ok) {
            activityLog && activityLog.add('warn', 'commander', pf.reason);
            results.push(`🔒 ${pf.reason}`);
            continue;
          }
          const platform = pf.platform;
          const batchQcCriteria = String(act.qcCriteria || act.qc_criteria || act.requirements || '').trim();
          const batchMedia = String(act.mediaType || act.media_type || act.type || act.stage || '').toLowerCase();
          const list = Array.isArray(act.jobs) ? act.jobs : [];
          if (!list.length) throw new Error('create_jobs 缺少 jobs 任务列表');
          const prepared = [];
          const imgFails = [];
          const dupSkipped = [];
          const batchTitles = new Set();
          for (let i = 0; i < list.length; i++) {
            const j = list[i] || {};
            const title = String(j.title || `总指挥任务-${i + 1}`).trim();
            const normT = title.toLowerCase();
            const dupJob = !act.allowDuplicate ? (batchTitles.has(normT) || engine.findActiveDuplicate(title)) : null;
            if (dupJob) {
              dupSkipped.push(title);
              continue;
            }
            batchTitles.add(normT);
            const prompt = String(j.prompt || j.image_prompt || j.imagePrompt || j.video_prompt || j.videoPrompt || j.voiceover || '').trim();
            const itemMedia = String(j.mediaType || j.media_type || j.type || j.stage || batchMedia || '').toLowerCase();
            const isImageOnly = itemMedia === 'image' || itemMedia === 'img' || itemMedia === 'photo' || itemMedia === 'picture';
            const rawImg = j.imagePath || j.imageUrl || j.image_url || j.sourceImage || j.source_image || j.image || j.url || j.link || j.asset || (Array.isArray(j.images) ? j.images.join('\n') : '');
            const imgCell = String(rawImg || '').trim();
            let files = [];
            if (imgCell) {
              const destDir = path.join(engine.dataDir, 'imports', `boss_${Date.now()}_${i}`);
              files = await resolveCommanderImages(imgCell, destDir);
              if (files.length === 0) {
                imgFails.push(`${title}（图片加载失败，请确认本地路径存在或云盘链接已设为「知道链接的任何人可查看」：${imgCell.slice(0, 60)}）`);
                activityLog && activityLog.error('commander', `「${title}」加载参考图失败，已跳过派单避免浪费额度`, imgCell);
                continue;
              }
              activityLog && activityLog.add('info', 'commander', `已载入「${title}」的参考原图（${files.length} 张），准备传给队员`);
            }
            const itemQc = String(j.qcCriteria || j.qc_criteria || batchQcCriteria || '').trim();
            prepared.push({
              title,
              platform,
              withImage: isImageOnly,
              imageOnly: isImageOnly,
              lockPlatform: true,
              qcCriteria: itemQc,
              sourceImages: files,
              shots: [{
                voiceover: j.voiceover || title,
                image_prompt: prompt || 'Cinematic high-resolution photograph, natural lighting, ultra detailed.',
                video_prompt: prompt || 'Natural cinematic motion, expressive facial reaction, smooth camera.',
                duration: j.duration || '8s',
                qcCriteria: itemQc,
                sourceImage: files[0] || '',
                imageOnly: isImageOnly,
                useTailFrame: false,
              }],
            });
          }
          const ids = prepared.length ? engine.createProjects(prepared, { platform, withImage: false, lockPlatform: true, strictPlatform }) : [];
          if (ids.length && engine.paused) engine.setPaused(false);
          const withImgCount = prepared.filter((p) => p.sourceImages && p.sourceImages.length > 0).length;
          const imgOnlyCnt = prepared.filter((p) => p.imageOnly).length;
          const kindLabel = imgOnlyCnt === prepared.length && imgOnlyCnt > 0 ? '纯生图' : imgOnlyCnt > 0 ? `图文混合(含${imgOnlyCnt}张图)` : '视频';
          const pauseHint = engine.paused ? '（注意：当前队列处于手动暂停状态，点顶部「▶ 继续开工」或下令 pause_queue:false 即可开跑）' : '';
          const dupNote = dupSkipped.length ? `（已自动拦截 ${dupSkipped.length} 条队列中已存在的同名重复单，避免双倍烧额度）` : '';
          const m = `${pf.note ? pf.note + '；' : ''}队长自由派单（${kindLabel}）：已校验参考图（${withImgCount}/${prepared.length} 条带参考原图），已把 ${ids.length} 条任务交给 [${byId(platform)?.name || platform}] 队员池${batchQcCriteria ? '（已绑定老板验收标准）' : ''}${pauseHint}${dupNote}${imgFails.length ? `（另有 ${imgFails.length} 条因图片下载失败未派单）` : ''}`;
          activityLog && activityLog.add(ids.length ? 'ok' : (dupSkipped.length && !imgFails.length ? 'warn' : 'error'), 'commander', m, imgFails.join('\n'));
          results.push(`${ids.length ? '✅' : (dupSkipped.length && !imgFails.length ? '🛡️' : '❌')} ${m}${imgFails.length ? '\n失败明细：\n- ' + imgFails.join('\n- ') : ''}`);
        } else if (act.action === 'dispatch_sheet') {
          const url = act.sheetUrl || engine.state.settings.sheetUrl;
          if (!url) throw new Error('工作台尚未填写 Google 表格链接');
          const globalLock = engine.state.settings.lockedPlatform || '';
          const strictPlatform = Boolean(act.strictPlatform || globalLock);
          const pf = preflightPlatform(act.platform || globalLock || 'muse', strictPlatform);
          if (!pf.ok) {
            activityLog && activityLog.add('warn', 'commander', pf.reason);
            results.push(`🔒 ${pf.reason}`);
            continue;
          }
          const platform = pf.platform;
          const sheetQc = String(act.qcCriteria || act.qc_criteria || act.requirements || '').trim();
          const data = await sheet.fetchSheet(url, appFetch);
          const { foreignCol, cnCol, imageCol } = data.guessed;
          const indices = Array.isArray(act.rowIndices) && act.rowIndices.length ? act.rowIndices : [0];
          const prepared = [];
          for (const idx of indices) {
            const r = data.rows[idx];
            if (!r) continue;
            const foreignText = foreignCol >= 0 ? String(r[foreignCol] || '').trim() : '';
            const cnText = cnCol >= 0 ? String(r[cnCol] || '').trim() : '';
            const imgCell = imageCol >= 0 ? String(r[imageCol] || '').trim() : r.find((c) => /drive\.google\.com|https?:\/\//i.test(String(c || ''))) || '';
            if (!foreignText && !cnText && !imgCell) continue;
            const title = sheet.formatExportName({
              userName: engine.state.settings.userName || '',
              cnText: cnText || foreignText || `反应镜头_${idx + 1}`,
              langCode: engine.state.settings.langCode || 'PT',
            });
            const destDir = path.join(engine.dataDir, 'imports', `cmd_${Date.now()}_${idx}`);
            const dl = await sheet.downloadCellImages(imgCell, destDir, appFetch);
            const directed = llm.demoDirectFromAssets({ title, script: foreignText || cnText || 'Natural authentic reaction shot, consistent character appearance and clothing, subtle expressive emotion.', images: dl.files, langCode: engine.state.settings.langCode || 'PT', segmentSec: 8 });
            prepared.push({ ...directed, title, cnText, origScript: foreignText || cnText, sourceImages: dl.files, platform, withImage: false, lockPlatform: true, qcCriteria: sheetQc, sheetUrl: url, sheetRowIndex: idx });
          }
          const ids = prepared.length ? engine.createProjects(prepared, { platform, withImage: false, lockPlatform: true, strictPlatform }) : [];
          if (ids.length && engine.paused) engine.setPaused(false);
          const m = `${pf.note ? pf.note + '；' : ''}队长派单：已把表格第 ${indices.map((i) => i + 1).join('、')} 条任务交给 [${byId(platform)?.name || platform}] 队员池（共 ${ids.length} 条项目）`;
          activityLog && activityLog.add('ok', 'commander', m);
          results.push(`✅ ${m}`);
        } else if (act.action === 'approve_shot') {
          const ok = engine.approve(act.shotId);
          const m = ok ? `队长放行：镜头 ${act.shotId} 已质检通过` : `镜头 ${act.shotId} 当前不在待质检状态`;
          activityLog && activityLog.add(ok ? 'ok' : 'warn', 'commander', m);
          results.push(ok ? `✅ ${m}` : `⚠️ ${m}`);
        } else if (act.action === 'reject_shot') {
          const ok = await engine.reject(act.shotId, act.comment || '队长要求返工优化');
          const m = ok ? `队长退回：镜头 ${act.shotId} 已退给队员返工（意见：${act.comment || ''}）` : `镜头 ${act.shotId} 无法退回`;
          activityLog && activityLog.add(ok ? 'warn' : 'error', 'commander', m);
          results.push(ok ? `↩️ ${m}` : `⚠️ ${m}`);
        } else if (act.action === 'check_quotas') {
          const list = engine.state.accounts.filter((x) => x.enabled && (!act.platform || x.platform === act.platform));
          let okCount = 0;
          for (const a of list) {
            const r = await refreshAccountQuota(a.id).catch((e) => ({ ok: false, error: String(e.message || e) }));
            if (r.ok) okCount++;
          }
          const m = `队长查额度：已测完 ${list.length} 个队员账号（成功 ${okCount} 个）`;
          activityLog && activityLog.add('ok', 'commander', m);
          results.push(`🔍 ${m}`);
        } else if (act.action === 'set_auto_qc') {
          engine.setSettings({ autoApprove: !!act.enabled });
          const m = `队长切换设置：自动质检放行已${act.enabled ? '开启' : '关闭'}`;
          activityLog && activityLog.add('info', 'commander', m);
          results.push(`🤖 ${m}`);
        } else if (act.action === 'sync_cloud') {
          const cred = getGdriveCred();
          const fid = engine.state.settings.gdrive?.folderId;
          let apiCount = 0;
          if (cred && fid && (cred.mode !== 'oauth' || cred.refresh_token)) {
            for (const p of engine.state.projects) {
              if (p.finalFile && p.finalFile !== 'composing' && fs.existsSync(p.finalFile) && !p.cloudLink) {
                try {
                  const up = await gdrive.uploadFileToDrive({ credential: cred, folderId: fid, filePath: p.finalFile, fileName: path.basename(p.finalFile), fetchFn: appFetch });
                  p.cloudLink = up.webViewLink; p.cloudError = null; apiCount++;
                } catch (ue) { p.cloudError = String(ue.message || ue); }
              }
            }
            if (apiCount) engine.save();
          }
          const r = engine.state.settings.cloudFolder ? engine.syncAllToCloud() : { ok: apiCount > 0, count: 0, cloudFolder: '', error: '未配置本地备份目录' };
          const total = apiCount + (r.ok ? r.count : 0);
          const m = `队长上云：谷歌云盘直传 ${apiCount} 条，本地目录同步 ${r.ok ? r.count : 0} 条（共 ${total} 条）`;
          activityLog && activityLog.add(total > 0 ? 'ok' : 'info', 'commander', m);
          results.push(`☁️ ${m}`);
        } else if (act.action === 'clear_projects') {
          const kw = String(act.titleContains || '').trim();
          const targets = act.all
            ? [...engine.state.projects]
            : kw
              ? engine.state.projects.filter((p) => String(p.title || '').includes(kw))
              : [];
          for (const p of targets) engine.removeProject(p.id);
          const m = `队长清队列：已删除 ${targets.length} 条旧任务${kw ? `（匹配「${kw}」）` : '（全部）'}，剩余 ${engine.state.projects.length} 条任务`;
          activityLog && activityLog.add('ok', 'commander', m);
          results.push(`🗑️ ${m}`);
        } else if (act.action === 'pause_queue') {
          const p = act.paused !== undefined ? !!act.paused : true;
          engine.setPaused(p, 'commander');
          const m = p ? '队长已下令暂停全部新任务派单' : '队长已下令恢复全自动派单开工';
          results.push(`${p ? '⏸' : '▶'} ${m}`);
        } else if (act.action === 'merge_videos') {
          const kw = String(act.titleContains || '').trim();
          const ids = Array.isArray(act.projectIds) ? act.projectIds : [];
          let targets = [];
          if (ids.length) {
            targets = ids.map((id) => engine.state.projects.find((p) => p.id === id)).filter(Boolean);
          } else {
            targets = engine.state.projects.filter((p) =>
              p.finalFile && p.finalFile !== 'composing' && fs.existsSync(p.finalFile) && p.platform !== 'merge' &&
              (!kw || String(p.title || '').includes(kw))
            );
          }
          const files = targets.map((p) => p.finalFile).filter((f) => f && f !== 'composing' && fs.existsSync(f));
          if (files.length < 2) {
            const m = `合并失败：仅找到 ${files.length} 条可用成片${kw ? `（匹配「${kw}」）` : ''}，至少需要 2 条成片才能合并`;
            activityLog && activityLog.add('warn', 'commander', m);
            results.push(`⚠️ ${m}`);
            continue;
          }
          const r = await mergeVideoFiles({
            files,
            title: String(act.title || (kw ? `${kw}_合并完整版` : `合成完整版_${Date.now().toString(36).slice(-4)}`)).trim(),
            autoUpload: act.autoUpload !== false,
          });
          const m = `队长拼片完成：「${r.title}」（已将 ${r.count} 段短片无缝合成完整 MP4${r.cloudLink ? `，并已自动上传云盘：${r.cloudLink}` : `，本地路径：${r.file}`}）`;
          results.push(`🎞️ ${m}`);
        } else {
          results.push(`⚠️ 未识别的指令：${act.action}`);
        }
      } catch (e) {
        const raw = String(e.message || e);
        activityLog && activityLog.error('commander', `执行总指挥指令（${act.action}）失败`, raw);
        results.push(`❌ 执行 ${act.action} 失败：${raw}`);
      }
    }
    const liveBar = commander.formatPoolStatusBar(engine.quotas(), engine.state.accounts, engine.state.settings.lockedPlatform || '');
    const reportText = `【ClipHive 助手执行回执】\n${results.join('\n')}\n${liveBar}\n（请队长结合以上回执与最新实时兵力简明汇报进度，后续派单仅派给 🟢可用 池）`;
    return { ok: true, results, reportText };
  };
  h('commander:execute', (actions = []) => executeCommanderActions(actions));
  h('commander:nativeChat', async ({ messages = [], autoExec = null } = {}) => {
    // 队长大脑优先使用「独立队长大脑配置（可配 GPT/Claude/DeepSeek/独立模型）」，未配时复用主 Gemini Key 并自动挑最强旗舰 Pro/Flash（绝不永久降级锁死在 flash-lite！）
    const capCfg = engine.state.settings.captainLlm;
    const useDedicated = Boolean(capCfg && capCfg.key);
    const c = useDedicated ? capCfg : engine.state.settings.llm;
    if (!c || !c.key) throw new Error('尚未配置免费 Google Gemini API Key，请先到「设置」粘贴 Key 即可使用内置原生队长！');
    const captainModel = useDedicated ? (capCfg.model || '') : (engine.state.settings.captainModel || '');
    const systemPrompt = await buildLiveBriefing();
    const res = await llm.nativeCaptainChat({
      key: dec(c.key),
      base: c.base,
      model: useDedicated ? (capCfg.model || '') : '',
      captainModel,
      systemPrompt,
      messages,
      fetchFn: appFetch,
    });
    if (res.usedBase && res.usedBase !== c.base && /^AQ\./.test(dec(c.key))) { c.base = res.usedBase; engine.save(); }

    const parsed = commander.extractCommanderCommands(res.text);
    const shouldExec = autoExec !== null ? !!autoExec : !!engine.state.settings.autoExecCommander;
    let execResult = null;
    let followUpText = '';
    if (parsed && parsed.actions.length && shouldExec) {
      execResult = await executeCommanderActions(parsed.actions);
      // 若本轮全是「读表/查岗/测额度」类只读侦察指令，自动把回执喂回队长做一次无缝汇总/下步决策！
      const readOnly = parsed.actions.every((a) => ['read_sheet', 'check_workers', 'check_quotas'].includes(a.action));
      if (readOnly) {
        try {
          const nextMsgs = [
            ...messages,
            { role: 'assistant', text: res.text },
            { role: 'user', text: execResult.reportText },
          ];
          const res2 = await llm.nativeCaptainChat({
            key: dec(c.key),
            base: c.base,
            model: useDedicated ? (capCfg.model || '') : '',
            captainModel,
            systemPrompt: await buildLiveBriefing(),
            messages: nextMsgs,
            fetchFn: appFetch,
          });
          followUpText = res2.text;
          const parsed2 = commander.extractCommanderCommands(followUpText);
          if (parsed2 && parsed2.actions.length) {
            const exec2 = await executeCommanderActions(parsed2.actions);
            execResult = {
              ok: true,
              results: [...execResult.results, ...exec2.results],
              reportText: `${execResult.reportText}\n\n${exec2.reportText}`,
            };
          }
        } catch { /* keep first result cleanly */ }
      }
    }
    return {
      ok: true,
      text: res.text,
      followUpText,
      usedModel: res.usedModel,
      parsed,
      execResult,
    };
  });
  h('api:info', () => {
    const p = (api && api.boundPort) || 8765;
    return {
      url: `http://127.0.0.1:${p}`,
      mcpUrl: `http://127.0.0.1:${p}/mcp`,
      token: engine.state.settings.apiToken,
      pairCode: engine.state.settings.pairCode,
    };
  });

  // 软件自动检查更新 + 一键下载安装新版（走系统代理，不依赖签名，团队小白一键升级）
  const getUpdateRepo = () => updater.normalizeRepo(engine.state.settings.updateRepo || pkg.updateRepo || updater.DEFAULT_REPO);
  h('app:info', () => ({
    version: pkg.version || '1.0.0',
    repo: getUpdateRepo(),
    isPackaged: !!app.isPackaged,
    runningUnderRosetta: isRunningUnderRosetta(),
    effectiveArch: getEffectiveArch(),
    lastUpdate: lastUpdateInfo,
    downloadedFile: downloadedUpdateFile && fs.existsSync(downloadedUpdateFile) ? downloadedUpdateFile : '',
  }));
  h('update:check', async (customRepo = '') => {
    const repo = updater.normalizeRepo(customRepo || getUpdateRepo());
    const res = await updater.checkForUpdate({
      currentVersion: pkg.version || '1.0.0',
      repo,
      arch: getEffectiveArch(),
      runningUnderARM64Translation: isRunningUnderRosetta(),
      fetchFn: appFetch,
    });
    lastUpdateInfo = res;
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send('update:status', res);
    }
    if (res.hasUpdate) {
      activityLog && activityLog.add('ok', 'system', `✨ 发现 ClipHive 新版本 v${res.latestVersion}（当前 v${res.currentVersion}），点顶部「一键更新」即可自动升级`);
    }
    return res;
  });
  h('update:download', async ({ downloadUrl = '', assetName = '', version = '' } = {}) => {
    const url = downloadUrl || (lastUpdateInfo && lastUpdateInfo.downloadUrl) || '';
    const name = assetName || (lastUpdateInfo && lastUpdateInfo.assetName) || '';
    const ver = version || (lastUpdateInfo && lastUpdateInfo.latestVersion) || '';
    const r = await updater.downloadUpdate({
      downloadUrl: url,
      assetName: name,
      version: ver,
      dataDir: engine.dataDir,
      fetchFn: appFetch,
      onProgress: (p) => {
        if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('update:progress', p);
      },
    });
    downloadedUpdateFile = r.file;
    activityLog && activityLog.add('ok', 'system', `⬇️ 已下载新版安装包（v${ver || '最新'}），准备启动一键升级`, r.file);
    return r;
  });
  h('update:install', async (filePath = '') => {
    const rawTarget = String(filePath || downloadedUpdateFile || '').trim();
    const updatesRoot = path.resolve(engine.dataDir, 'updates');
    const target = rawTarget ? path.resolve(rawTarget) : '';
    if (!target || !target.startsWith(updatesRoot + path.sep) || !/\.(?:exe|dmg|AppImage|deb)$/i.test(target) || !fs.existsSync(target)) {
      throw new Error('安装包路径校验失败，请先通过「一键下载新版」获取官方安装包');
    }
    const errStr = await shell.openPath(target);
    if (errStr) throw new Error('启动安装程序失败：' + errStr);
    activityLog && activityLog.add('info', 'system', process.platform === 'darwin'
      ? '已挂载新版 DMG 磁盘映像，请将 ClipHive 拖入 Applications 应用程序文件夹覆盖安装（你的账号与数据会完整保留）'
      : '正在启动新版安装程序并安全退出旧版（你的所有账号、Key 与项目配置均会完整保留）…');
    // Windows 退出旧进程避免文件占用；macOS 保持短暂缓冲让 Finder 打开 DMG 后提示拖入替换
    setTimeout(() => {
      if (process.platform === 'win32') {
        try { chromeEngine && chromeEngine.closeAll(); multiLauncher.cleanupAll(); engine && engine.stop(); api && api.close(); } catch { /* ignore */ }
        app.exit(0);
      }
    }, 900);
    return { ok: true };
  });
}

let realDriver;
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWin && !mainWin.isDestroyed()) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.focus();
    }
  });
  app.on('web-contents-created', (_e, contents) => {
    // WebView 挂载安全加固：严禁任何 webview 注入 preload、开启 nodeIntegration 或加载非 http(s) 协议
    contents.on('will-attach-webview', (event, webPreferences, params) => {
      delete webPreferences.preload;
      delete webPreferences.preloadURL;
      webPreferences.nodeIntegration = false;
      webPreferences.contextIsolation = true;
      webPreferences.sandbox = true;
      if (params && params.src && !/^https?:\/\//i.test(String(params.src))) {
        event.preventDefault();
      }
    });
    if (contents.getType() === 'webview') {
      const ses = contents.session;
      if (ses && !ses.__cliphiveWebviewUa) {
        ses.__cliphiveWebviewUa = true;
        ses.setUserAgent(buildCleanChromeUserAgent(ses.getUserAgent(), process.versions.chrome));
      }
      if (ses && engine && engine.state.settings.allowSystemNetwork !== false) {
        ses.setProxy({ mode: 'system' }).catch(() => {});
      }
      // 在线队长网页支持 Chrome 同款快捷键：F5 / Ctrl+R 刷新，Ctrl+Shift+R 强制清缓存刷新
      contents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown') return;
        const key = String(input.key || '').toLowerCase();
        const mod = process.platform === 'darwin' ? input.meta : input.control;
        if (key === 'f5' || (mod && key === 'r')) {
          event.preventDefault();
          if (input.shift) contents.reloadIgnoringCache();
          else contents.reload();
        }
      });
    }
    // 全局原生右键菜单（在线队长 ChatGPT/Gemini/Muse/Claude、队员窗口、软件输入框均支持右键复制粘贴、刷新、强刷清缓存、前进后退）
    contents.on('context-menu', (_ev, params) => {
      try {
        const isMainUi = Boolean(mainWin && !mainWin.isDestroyed() && contents.id === mainWin.webContents.id);
        const tpl = [];
        if (params.isEditable) {
          tpl.push(
            { label: '撤销', role: 'undo', enabled: params.editFlags.canUndo },
            { label: '重做', role: 'redo', enabled: params.editFlags.canRedo },
            { type: 'separator' },
            { label: '剪切', role: 'cut', enabled: params.editFlags.canCut },
            { label: '复制', role: 'copy', enabled: params.editFlags.canCopy },
            { label: '粘贴', role: 'paste', enabled: params.editFlags.canPaste },
            { label: '全选', role: 'selectAll', enabled: params.editFlags.canSelectAll },
          );
        } else if (params.selectionText && String(params.selectionText).trim()) {
          tpl.push({ label: '复制选中文字', role: 'copy' });
        }
        if (params.linkURL && /^https?:\/\//i.test(params.linkURL)) {
          if (tpl.length) tpl.push({ type: 'separator' });
          tpl.push(
            { label: '复制链接地址', click: () => clipboard.writeText(params.linkURL) },
            { label: '在外部浏览器打开', click: () => shell.openExternal(params.linkURL).catch(() => {}) },
          );
        }
        if (params.mediaType === 'image' && params.srcURL) {
          if (tpl.length) tpl.push({ type: 'separator' });
          tpl.push(
            { label: '复制图片', click: () => contents.copyImageAt(params.x, params.y) },
            { label: '复制图片链接', click: () => clipboard.writeText(params.srcURL) },
          );
        }
        if (!isMainUi) {
          if (tpl.length) tpl.push({ type: 'separator' });
          const nav = contents.navigationHistory;
          const canBack = nav ? nav.canGoBack() : (typeof contents.canGoBack === 'function' ? contents.canGoBack() : false);
          const canFwd = nav ? nav.canGoForward() : (typeof contents.canGoForward === 'function' ? contents.canGoForward() : false);
          tpl.push(
            { label: '🔄 刷新页面', click: () => contents.reload() },
            { label: '⚡ 强制刷新（清缓存 / 卡死急救）', click: () => contents.reloadIgnoringCache() },
            { type: 'separator' },
            { label: '← 后退', enabled: canBack, click: () => (nav ? nav.goBack() : contents.goBack()) },
            { label: '→ 前进', enabled: canFwd, click: () => (nav ? nav.goForward() : contents.goForward()) },
            {
              label: '📋 复制当前网址',
              click: () => {
                const u = contents.getURL();
                if (u) clipboard.writeText(u);
              },
            },
          );
        }
        if (tpl.length) {
          Menu.buildFromTemplate(tpl).popup({ window: BrowserWindow.fromWebContents(contents) || mainWin || undefined });
        }
      } catch { /* ignore */ }
    });
  });
  app.whenReady().then(() => {
    const dataDir = path.join(app.getPath('userData'), 'data');
    ffmpegMgr.setRuntimeDataDir(dataDir);
    selectorMgr.setRuntimeDataDir(dataDir);
    activityLog = new ActivityLog({
      dir: dataDir,
      onEntry: (e) => mainWin && !mainWin.isDestroyed() && mainWin.webContents.send('log:entry', e),
    });
    chromeEngine = new ChromeEngineManager({
      dataDir,
      getScreenInfo: () => ({
        workArea: screen.getPrimaryDisplay().workArea,
        allDisplays: screen.getAllDisplays(),
      }),
      appFetch,
      log: activityLog,
    });
    // 主动异常聚合器：把 12 秒内的突发告警合并为一份清晰战况主动推送给队长应变（防刷屏）
    let incidentBuf = [];
    let incidentTimer = null;
    const flushIncidents = () => {
      incidentTimer = null;
      if (!incidentBuf.length || !mainWin || mainWin.isDestroyed()) { incidentBuf = []; return; }
      const batch = incidentBuf.splice(0);
      const poolsLine = engine.quotas().map((p) => `${p.name}(${p.platform}):可用${p.usable}/${p.accounts} 剩${p.credits}${p.quotaUnit}`).join(' | ');
      const gLock = engine.state.settings.lockedPlatform || '';
      const lockAdvice = gLock
        ? `🔒 老板当前已开启平台硬锁（仅限 ${byId(gLock)?.name || gLock}），严禁私自调用 reassign_pool 转去其他平台！请直接向老板汇报现场情况并等待恢复或指示。`
        : `请队长根据以上现场情况判断：如需将未锁死平台的积压任务转移到其他有额度的健康池，直接下达 reassign_pool 指令；不要随意停用账号（系统已有自动冷却保护）；如无需干预请简明告知。`;
      const text = [
        `【ClipHive 实时监控 · 主动突发上报 (${new Date().toLocaleTimeString('zh-CN', { hour12: false })})】`,
        ...batch.map((x) => `- ${x.message}`),
        `当前各池健康状态：${poolsLine}`,
        lockAdvice,
      ].join('\n');
      mainWin.webContents.send('alert:incident', { at: Date.now(), items: batch, text });
    };

    engine = new Engine({
      dataDir,
      driver: demoDriver,
      log: activityLog,
      onChange: (s) => mainWin && !mainWin.isDestroyed() && mainWin.webContents.send('state', s),
      onIncident: (inc) => {
        incidentBuf.push(inc);
        if (!incidentTimer) incidentTimer = setTimeout(flushIncidents, 12000);
      },
      visualQcFn: async ({ stage = 'video', imageFile = '', videoFile = '', startFrameFile = '', anchorImage = '', anchorImages = [], gridImage = '', prompt = '', characterProfile = '', qcCriteria = '', voiceover = '', hasAnchor = false }) => {
        const c = engine.state.settings.llm;
        if (!c || !c.key) throw new Error('尚未配置 Google / 视觉 API Key');
        const res = await llm.visualQcCheck({
          key: dec(c.key),
          base: c.base,
          model: c.model,
          stage,
          imageFile,
          videoFile,
          startFrameFile,
          anchorImage,
          anchorImages,
          gridImage,
          prompt,
          characterProfile,
          qcCriteria,
          voiceover,
          hasAnchor,
          fetchFn: appFetch,
        });
        // 绝不把临时救急的 flash-lite 永久写回覆盖用户的主模型
        if (res.usedModel && res.usedModel !== c.model && !/lite/i.test(res.usedModel)) { c.model = res.usedModel; engine.save(); }
        if (res.usedBase && res.usedBase !== c.base && /^AQ\./.test(dec(c.key))) { c.base = res.usedBase; engine.save(); }
        return res;
      },
      rewritePromptFn: async ({ originalPrompt, feedback, stage, qcCriteria, mode }) => {
        const c = engine.state.settings.llm;
        if (!c || !c.key) return null;
        const res = await llm.rewritePromptForRevision({
          key: dec(c.key),
          base: c.base,
          model: c.model,
          originalPrompt,
          feedback,
          stage,
          qcCriteria,
          mode,
          fetchFn: appFetch,
        });
        if (res.usedModel && res.usedModel !== c.model) { c.model = res.usedModel; engine.save(); }
        return res;
      },
      onFinalVideo: async (prj) => {
        const g = engine.state.settings.gdrive;
        if (!g || !g.folderId) return null;
        let cred = null;
        if (g.mode === 'oauth' && g.clientId && g.secretEnc && g.refreshTokenEnc) {
          cred = { mode: 'oauth', client_id: g.clientId, client_secret: dec(g.secretEnc), refresh_token: dec(g.refreshTokenEnc), token_uri: g.tokenUri || undefined };
        } else if (g.keyEnc && g.email) {
          cred = { mode: 'service_account', client_email: g.email, private_key: dec(g.keyEnc), project_id: g.projectId || '', token_uri: g.tokenUri || undefined };
        }
        if (!cred) return null;
        const up = await gdrive.uploadFileToDrive({
          credential: cred,
          folderId: g.folderId,
          filePath: prj.finalFile,
          fileName: path.basename(prj.finalFile),
          fetchFn: appFetch,
        });
        // 若该项目来自 Google 任务表，自动智能分列回写「状态 / 成品链接 / 质检结果」单元格
        if (up && up.ok && prj.sheetUrl && prj.sheetRowIndex !== undefined && prj.sheetRowIndex >= 0) {
          const shots = Array.isArray(prj.shots) ? prj.shots : [];
          const ar = (engine.state.settings.aspectRatio || '9:16') === '16:9' ? '16:9横屏' : '9:16竖屏';
          const aiScores = shots.map((sh) => Number(sh.aiQc && sh.aiQc.score)).filter((n) => Number.isFinite(n) && n > 0);
          const aiNote = shots.map((sh) => sh.aiQc && sh.aiQc.reason).filter(Boolean).slice(-1)[0] || '';
          const qcText = aiScores.length
            ? `质检合格：${ar}·${shots.length}镜，AI审片均分${(aiScores.reduce((a, b) => a + b, 0) / aiScores.length).toFixed(1)}/10${aiNote ? `（${String(aiNote).replace(/\s+/g, ' ').slice(0, 48)}）` : ''}`
            : `质检合格：${ar}·${shots.length || 1}镜，审核通过`;
          gdrive.writeBackSheetCompletion({
            credential: cred,
            sheetUrl: prj.sheetUrl,
            rowIndex: prj.sheetRowIndex,
            statusValue: '已完成',
            linkValue: up.webViewLink || '',
            qcValue: qcText,
            fetchFn: appFetch,
          }).then((r) => {
            activityLog && activityLog.add('ok', 'cloud', `已自动精准回写任务表：${r.range}`);
          }).catch((se) => {
            activityLog && activityLog.error('cloud', `成片已上云，但自动回写表格失败`, se.message || se);
          });
        }
        return up;
      },
    });
    // 注入 AI 视觉找按钮终极兜底引擎（仅当常规 DOM 选择器失效时按需触发，平时 0 消耗）
    visionLocator.setVisionLocatorFn(async ({ imageBase64, mimeType, targetDescription }) => {
      const c = engine.state.settings.llm;
      if (!c || !c.key) return { found: false, reason: '未配置 Gemini 视觉 Key' };
      const res = await llm.locateUiElementByVision({
        key: dec(c.key),
        base: c.base,
        model: c.model,
        imageBase64,
        mimeType,
        targetDescription,
        fetchFn: appFetch,
      });
      if (res && res.found) {
        activityLog && activityLog.add('info', 'system', `🧠 AI 视觉兜底已识别到按钮位置（${res.reason || targetDescription.slice(0, 28)}）`);
      }
      return res;
    });

    realDriver = makeRealDriver(adapters, openAccountWindow, {
      ensureFfmpegFn: () => ffmpegMgr.ensureFfmpeg(dataDir, appFetch, { arch: getEffectiveArch() }),
      onWindowRelease: (account, win) => {
        if (win && win.isChromeEngine && !win.isDestroyed()) {
          win.scheduleIdleClose(90000, () => isProfileBusy(account));
        }
      },
      alignSubtitlesFn: async ({ audioFile, text, duration }) => {
        const c = engine.state.settings.llm;
        if (!c || !c.key) return null;
        return llm.alignSubtitlesWithAudio({
          key: dec(c.key),
          base: c.base,
          model: c.model,
          audioFile,
          text,
          duration,
          fetchFn: appFetch,
        });
      },
    });
    if (engine.state.settings.mode === 'real') engine.driver = realDriver;
    engine.start();
    api = startApi(engine, 8765, appFetch);
    setupIpc();
    createMainWindow();
    const engInfo = chromeEngine.getEngineInfo(engine.state.settings);
    const engLabel = engInfo.active === 'chrome' ? `正版 ${engInfo.chromeName}（独立隔离）` : '内置浏览器引擎';
    activityLog.add('ok', 'system', `ClipHive 影巢 v${pkg.version || '1.0.0'} 已启动（${engine.state.settings.mode === 'real' ? '真实网页模式' : '演示模式'} · 浏览器引擎：${engLabel} · 已载入 ${engine.state.accounts.length} 个队员账号、${engine.state.projects.length} 个项目${engine.paused ? '；检测到上次未完成任务，已默认暂停派单，点顶部「▶ 继续开工」即可恢复' : ''}）`);
    if (isRunningUnderRosetta()) {
      activityLog.add('warn', 'system', '⚠️ 检测到当前在 Apple Silicon (M 系列芯片) 上运行了 Intel x64 版本（经 Rosetta 2 转译会导致登录打字偏卡）。点顶部「检查更新 / 一键更新」将自动为你下载原生 arm64 高速版！');
    }
    // 启动 3 秒后静默热更新云端抗改版规则 selectors.json（仅 ~2KB，免重装软件即可响应平台改版）
    setTimeout(() => {
      const repo = updater.normalizeRepo(engine.state.settings.updateRepo || pkg.updateRepo || updater.DEFAULT_REPO);
      selectorMgr.syncRemoteSelectors({ repo, dataDir, fetchFn: appFetch }).catch(() => {});
    }, 3200);
    // 新电脑免配置保障：若系统与私有目录均未检测到 FFmpeg，启动 3 秒后静默后台下载官方校验版单文件 FFmpeg，保证拼片/尾帧/反推开箱即用
    setTimeout(() => {
      if (!ffmpegMgr.findFfmpeg(dataDir).path) {
        activityLog && activityLog.add('info', 'system', '检测到本机尚未安装 FFmpeg，正在后台静默配置内置视频处理引擎（仅首次需要，不影响当前操作）…');
        ffmpegMgr.installPrivateFfmpeg(dataDir, appFetch, { arch: getEffectiveArch() })
          .then((r) => {
            if (r && !r.alreadyInstalled) {
              activityLog && activityLog.add('ok', 'system', `✅ 内置视频处理引擎 FFmpeg 已自动就绪（${r.sizeMB} MB），多镜头拼片、尾帧续写与爆款反推已全部激活`);
            }
          })
          .catch((e) => {
            activityLog && activityLog.add('warn', 'system', `后台配置 FFmpeg 暂未完成（${e.message || e}），将在首次拼片时自动重试`);
          });
      }
    }, 3000);
    // 启动 10 秒后静默自动保洁：清理孤儿账号残留目录 + 超 7 天旧日志 + 超 3 天旧安装包 + 膨胀超 200MB 的非活跃浏览器纯缓存（100% 保留所有登录态）
    setTimeout(() => {
      try {
        const stale = storageHygiene.pruneStaleAppFiles({ dataDir });
        const { activePartitions, activeChromeKeys } = getActiveStorageLocks();
        const bClean = storageHygiene.cleanBrowserCaches({
          userDataDir: app.getPath('userData'),
          dataDir,
          accounts: engine.state.accounts,
          partitionForAccount,
          profileKeyForAccount,
          activePartitions,
          activeChromeKeys,
          onlyOverMB: 200,
        });
        const freedMB = Number(((stale.freedBytes + bClean.freedBytes) / (1024 * 1024)).toFixed(1));
        if (freedMB >= 5 || bClean.removedOrphans > 0) {
          activityLog && activityLog.add('info', 'system', `🧹 启动自动保洁：已静默清理冗余浏览器与临时缓存，释放 ${freedMB} MB 磁盘空间${bClean.removedOrphans > 0 ? `（含 ${bClean.removedOrphans} 个已删账号孤儿目录）` : ''}，所有账号登录态完整保留`);
        }
      } catch { /* ignore */ }
    }, 10000);
    // 启动 6 秒后在后台静默检查一次软件更新（有新版则在顶部亮起「一键更新」胶囊，无新版零打扰）
    setTimeout(() => {
      const repo = updater.normalizeRepo(engine.state.settings.updateRepo || pkg.updateRepo || updater.DEFAULT_REPO);
      updater.checkForUpdate({
        currentVersion: pkg.version || '1.0.0',
        repo,
        arch: getEffectiveArch(),
        runningUnderARM64Translation: isRunningUnderRosetta(),
        fetchFn: appFetch,
      })
        .then((res) => {
          lastUpdateInfo = res;
          if (res.hasUpdate && mainWin && !mainWin.isDestroyed()) {
            mainWin.webContents.send('update:status', res);
            activityLog && activityLog.add('ok', 'system', `✨ 检测到 ClipHive 新版本 v${res.latestVersion}，点顶部「一键更新」即可自动升级`);
          }
        })
        .catch(() => { /* 无网络或仓库未公开时静默忽略，绝不打扰用户 */ });
    }, 6000);
  });
}
app.on('window-all-closed', () => { if (chromeEngine) chromeEngine.closeAll().catch(() => {}); multiLauncher.cleanupAll(); engine && engine.stop(); api && api.close(); app.quit(); });
