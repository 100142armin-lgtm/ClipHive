// 正版 Chrome 引擎（双引擎核心模块）：
// - 每个队员独立 --user-data-dir 隔离在 <dataDir>/chrome_profiles/<profileKey> 下，100% 不碰用户私人/工作 Chrome
// - 登录阶段（Pure Login）：以 100% 原生正版 Chrome 启动（零调试端口、零脚本注入、零改请求头），彻底通过谷歌安全校验
// - 干活/测额度阶段（CDP Worker）：接管同一个隔离资料夹，通过本地回环 CDP 提供与 Electron BrowserWindow/webContents 完全兼容的接口，全 8 平台适配器零改写直接复用
// - 仅关闭 ClipHive 自己拉起的子进程，绝不误伤用户私人 Chrome

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const multiLauncher = require('./multiLauncher');
const { GOOGLE_SHARED_PLATFORMS } = require('./platforms');
const { getAccountViewportSize, WEBRTC_LEAK_GUARD_SWITCH } = require('./antiRisk');
const { CdpClient, findFreePort, fetchJsonLoopback } = require('./cdpClient');
const { installVisibilityGuard } = require('./visibilityGuard');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 计算账号的独立 Chrome 资料夹键名（Google 系 Flow/Vids/Gemini 同邮箱共享 1 登 3 通，其余按平台+ID 完全隔离） */
function profileKeyForAccount(acc) {
  if (!acc) return 'unknown';
  if (GOOGLE_SHARED_PLATFORMS.includes(acc.platform) && acc.email) {
    const k = String(acc.email).trim().toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
    return `google_${k || 'default'}`;
  }
  const plat = String(acc.platform || 'acc').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const id = String(acc.id || '0').replace(/[^a-z0-9_-]/gi, '');
  return `${plat || 'acc'}_${id || '0'}`;
}

/** 安全解析资料夹绝对路径（严格防路径穿越，绝不离开 <dataDir>/chrome_profiles） */
function profileDirForAccount(dataDir, acc) {
  const root = path.resolve(dataDir, 'chrome_profiles');
  const key = profileKeyForAccount(acc);
  const dir = path.resolve(root, key);
  if (!dir.startsWith(root + path.sep)) {
    throw new Error('Chrome 资料夹路径校验失败');
  }
  return { root, key, dir };
}

/** 校验并清洗代理参数，防止命令行参数注入 */
function sanitizeProxyArg(raw) {
  const s = String(raw || '').trim();
  if (!s || s.startsWith('-') || /[\s"'`;&|<>]/.test(s)) return '';
  if (!/^(?:(?:https?|socks4a?|socks5h?):\/\/)?[a-z0-9._:@[\]-]+(?::\d{1,5})?$/i.test(s)) return '';
  return s;
}

/** 校验启动网址 */
function sanitizeHttpUrl(raw, fallback = 'about:blank') {
  const s = String(raw || '').trim();
  if (!s || s.startsWith('-')) return fallback;
  if (/^https?:\/\/\S+$/i.test(s)) return s;
  return fallback;
}

/** 计算全屏联合包围盒之外的 Windows 后台隐蔽坐标（既不在任何显示器内遮挡视野，也不触发最小化节流） */
function computeOffscreenPosition(allDisplays = [], vp = { width: 1200, height: 820 }) {
  if (Array.isArray(allDisplays) && allDisplays.length) {
    let maxX = 1920;
    let minY = 0;
    for (const d of allDisplays) {
      const b = (d && (d.bounds || d.workArea)) || null;
      if (!b) continue;
      if (b.x + b.width > maxX) maxX = b.x + b.width;
      if (b.y < minY) minY = b.y;
    }
    return { x: Math.round(maxX + 240), y: Math.round(minY + 40) };
  }
  return { x: Math.round(1920 + Math.max(240, vp.width * 0.25)), y: 40 };
}

/** 计算主屏居中坐标 */
function computeCenterPosition(workArea = { x: 0, y: 0, width: 1440, height: 900 }, vp = { width: 1200, height: 820 }) {
  const wa = workArea || { x: 0, y: 0, width: 1440, height: 900 };
  const w = Math.min(vp.width, Math.max(800, wa.width - 60));
  const h = Math.min(vp.height, Math.max(600, wa.height - 60));
  const x = Math.round(wa.x + Math.max(0, (wa.width - w) / 2));
  const y = Math.round(wa.y + Math.max(0, (wa.height - h) / 2));
  return { x, y, width: w, height: h };
}

/** 启动前清除 Chrome 异常退出标志，防止顶部弹出「要恢复页面吗？」气泡挡住网页按钮 */
function clearCrashExitState(profileDir) {
  try {
    const prefFile = path.join(profileDir, 'Default', 'Preferences');
    if (!fs.existsSync(prefFile)) return;
    const raw = fs.readFileSync(prefFile, 'utf8');
    const j = JSON.parse(raw);
    if (j && j.profile && (j.profile.exit_type === 'Crashed' || j.profile.exited_cleanly === false)) {
      j.profile.exit_type = 'Normal';
      j.profile.exited_cleanly = true;
      fs.writeFileSync(prefFile, JSON.stringify(j), 'utf8');
    }
  } catch { /* ignore */ }
}

/** 构造纯登录模式启动参数（零调试端口、零自动化标记、零注入，100% 原生正版 Chrome 过谷歌校验；附带 50MB 缓存封顶与禁重复下组件，防单号膨胀 300MB+） */
function buildPureLoginArgs({ profileDir, vp, pos, proxy = '', allowSystemNetwork = true, targetUrl = 'about:blank' }) {
  const args = [
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disk-cache-size=52428800',
    '--disable-component-update',
    `--${WEBRTC_LEAK_GUARD_SWITCH[0]}=${WEBRTC_LEAK_GUARD_SWITCH[1]}`,
    `--window-size=${vp.width},${vp.height}`,
    `--window-position=${pos.x},${pos.y}`,
  ];
  const cleanProxy = sanitizeProxyArg(proxy);
  if (cleanProxy) {
    args.push(`--proxy-server=${cleanProxy}`);
  } else if (allowSystemNetwork === false) {
    args.push('--no-proxy-server');
  }
  args.push(sanitizeHttpUrl(targetUrl, 'about:blank'));
  return args;
}

/** 构造干活/测额度 CDP 模式启动参数（同一隔离资料夹 + 本地回环调试端口 + 防后台降频 + 50MB 缓存封顶防膨胀） */
function buildWorkerArgs({ profileDir, port, vp, pos, proxy = '', allowSystemNetwork = true }) {
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disk-cache-size=52428800',
    '--disable-component-update',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion',
    `--${WEBRTC_LEAK_GUARD_SWITCH[0]}=${WEBRTC_LEAK_GUARD_SWITCH[1]}`,
    `--window-size=${vp.width},${vp.height}`,
    `--window-position=${pos.x},${pos.y}`,
  ];
  const cleanProxy = sanitizeProxyArg(proxy);
  if (cleanProxy) {
    args.push(`--proxy-server=${cleanProxy}`);
  } else if (allowSystemNetwork === false) {
    args.push('--no-proxy-server');
  }
  args.push('about:blank');
  return args;
}

/** 优雅关闭指定 PID 的 Chrome 进程（绝不误杀用户私人 Chrome） */
async function gracefulCloseProcess(proc, waitMs = 3000) {
  if (!proc || proc.exitCode !== null || proc.killed) return;
  const exited = new Promise((resolve) => {
    const done = () => resolve();
    proc.once('exit', done);
    setTimeout(done, waitMs);
  });
  try {
    if (process.platform === 'win32' && proc.pid) {
      // 不带 /F 的 taskkill 发送正常 WM_CLOSE，让 Chrome 完整落盘 Cookie 而不产生崩溃恢复弹窗
      spawn('taskkill', ['/PID', String(proc.pid)], { windowsHide: true, stdio: 'ignore' });
    } else {
      proc.kill('SIGTERM');
    }
  } catch { /* ignore */ }
  await exited;
  if (proc.exitCode === null) {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    await sleep(300);
  }
}

/** Electron DownloadItem 兼容对象（桥接 CDP Browser.downloadWillBegin / Browser.downloadProgress） */
class CdpDownloadItem extends EventEmitter {
  constructor({ guid, url, suggestedFilename, onCancel }) {
    super();
    this.guid = guid;
    this._url = url || '';
    this._filename = suggestedFilename || '';
    this._savePath = '';
    this._cancelled = false;
    this._onCancel = onCancel;
  }
  getSavePath() { return this._savePath; }
  setSavePath(p) { this._savePath = String(p || ''); }
  getFilename() { return this._filename; }
  getURL() { return this._url; }
  cancel() {
    if (this._cancelled) return;
    this._cancelled = true;
    try { this._onCancel && this._onCancel(this.guid); } catch { /* ignore */ }
  }
}

function moveFileSafe(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch {
    fs.copyFileSync(src, dest);
    try { fs.unlinkSync(src); } catch { /* ignore */ }
  }
}

async function moveFileWithRetryAsync(src, dest, maxAttempts = 5, delayMs = 150) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      moveFileSafe(src, dest);
      return true;
    } catch {
      if (attempt === maxAttempts - 1) return false;
      await sleep(delayMs);
    }
  }
  return false;
}

/** 将 keyCode 映射为 CDP Input.dispatchKeyEvent 参数（兼容 chatgpt/dola/gemini 的 Return 回车发送） */
function mapKeyInputEvent(ev = {}) {
  const rawType = String(ev.type || 'keyDown');
  const type = rawType === 'keyUp' ? 'keyUp' : 'keyDown';
  const code = String(ev.keyCode || 'Return');
  if (code === 'Return' || code === 'Enter') {
    return {
      type,
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      ...(type === 'keyDown' ? { text: '\r', unmodifiedText: '\r' } : {}),
    };
  }
  if (code === 'Escape' || code === 'Esc') {
    return { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
  }
  if (code === 'Tab') {
    return { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 };
  }
  if (code === 'Backspace') {
    return { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 };
  }
  return { type, key: code, code };
}

/** Electron BrowserWindow 兼容包装器：底层驱动真实本地 Chrome CDP，全 8 平台适配器零改动直跑 */
class ChromeBrowserWindow extends EventEmitter {
  constructor({ profileKey, proc, client, targetId, sessionId, windowId, tmpDlDir, vp, centerPos, offscreenPos, visible, appFetch, onClosed }) {
    super();
    this.isChromeEngine = true;
    this.profileKey = profileKey;
    this._proc = proc;
    this._client = client;
    this._targetId = targetId;
    this._sessionId = sessionId;
    this._windowId = windowId;
    this._tmpDlDir = tmpDlDir;
    this._vp = vp;
    this._centerPos = centerPos;
    this._offscreenPos = offscreenPos;
    this._visible = Boolean(visible);
    this._appFetch = appFetch || fetch;
    this._onClosed = onClosed;
    this._destroyed = false;
    this._url = 'about:blank';
    this._title = '';
    this._lastActiveAt = Date.now();
    this._idleTimer = null;
    this._downloads = new Map();

    const debuggerBus = new EventEmitter();
    debuggerBus.setMaxListeners(40);
    debuggerBus.attach = () => {};
    debuggerBus.detach = () => {};
    debuggerBus.sendCommand = (method, params = {}) => this._sendPage(method, params);

    const sessionBus = new EventEmitter();
    sessionBus.setMaxListeners(30);
    sessionBus.fetch = (url, init = {}) => this._sessionFetch(url, init);

    this.webContents = {
      isDestroyed: () => this.isDestroyed(),
      debugger: debuggerBus,
      session: sessionBus,
      getURL: () => (this.isDestroyed() ? '' : this._url),
      getTitle: () => (this.isDestroyed() ? '' : this._title),
      loadURL: (url) => this.loadURL(url),
      executeJavaScript: (code, userGesture = false) => this.executeJavaScript(code, userGesture),
      sendInputEvent: (ev) => this._sendPage('Input.dispatchKeyEvent', mapKeyInputEvent(ev)),
      capturePage: () => this.capturePage(),
    };

    this._bindEvents();
  }

  _bindEvents() {
    this._client.on('event', (method, params, sid) => {
      if (this._destroyed) return;
      // 浏览器级下载事件（Browser.downloadWillBegin / Browser.downloadProgress）
      if (method === 'Browser.downloadWillBegin') {
        const item = new CdpDownloadItem({
          guid: params.guid,
          url: params.url,
          suggestedFilename: params.suggestedFilename,
          onCancel: (guid) => {
            this._client.send('Browser.cancelDownload', { guid }).catch(() => {});
          },
        });
        this._downloads.set(params.guid, item);
        this.webContents.session.emit('will-download', {}, item);
        // 若适配器未认领（未调 setSavePath），静默取消防弹窗/防落盘垃圾
        if (!item.getSavePath() || item._cancelled) {
          item.cancel();
        }
        return;
      }
      if (method === 'Browser.downloadProgress') {
        const item = this._downloads.get(params.guid);
        if (!item) return;
        if (params.state === 'completed') {
          this._downloads.delete(params.guid);
          const src = path.join(this._tmpDlDir, params.guid);
          if (item._cancelled || !item.getSavePath()) {
            try { if (fs.existsSync(src)) fs.unlinkSync(src); } catch { /* ignore */ }
            item.emit('done', {}, 'cancelled');
            return;
          }
          if (!fs.existsSync(src)) {
            item.emit('done', {}, 'interrupted');
            return;
          }
          moveFileWithRetryAsync(src, item.getSavePath(), 5, 150)
            .then((ok) => item.emit('done', {}, ok ? 'completed' : 'interrupted'))
            .catch(() => item.emit('done', {}, 'interrupted'));
        } else if (params.state === 'canceled') {
          this._downloads.delete(params.guid);
          const src = path.join(this._tmpDlDir, params.guid);
          try { if (fs.existsSync(src)) fs.unlinkSync(src); } catch { /* ignore */ }
          item.emit('done', {}, 'cancelled');
        }
        return;
      }

      // 页面级事件
      if (sid && sid !== this._sessionId) return;
      if (method === 'Page.frameNavigated' && params.frame && !params.frame.parentId && params.frame.url) {
        this._url = params.frame.url;
      } else if (method === 'Page.navigatedWithinDocument' && params.url) {
        this._url = params.url;
      }
      this.webContents.debugger.emit('message', {}, method, params);
    });

    this._client.on('close', () => this._markDestroyed());
    if (this._proc) {
      this._proc.once('exit', () => this._markDestroyed());
    }
  }

  _sendPage(method, params = {}, timeoutMs = 30000) {
    if (this.isDestroyed()) return Promise.reject(new Error('Chrome 窗口已关闭'));
    this._lastActiveAt = Date.now();
    return this._client.send(method, params, this._sessionId, timeoutMs);
  }

  _sendBrowser(method, params = {}, timeoutMs = 15000) {
    if (this.isDestroyed()) return Promise.reject(new Error('Chrome 窗口已关闭'));
    this._lastActiveAt = Date.now();
    return this._client.send(method, params, '', timeoutMs);
  }

  isDestroyed() {
    return this._destroyed || !this._client.connected;
  }

  isVisible() {
    return !this.isDestroyed() && this._visible;
  }

  touchActivity() {
    this._lastActiveAt = Date.now();
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  scheduleIdleClose(delayMs = 90000, shouldKeepAlive = () => false) {
    if (this._idleTimer) clearTimeout(this._idleTimer);
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null;
      if (this.isDestroyed()) return;
      if (this._visible || shouldKeepAlive()) return;
      this.destroy().catch(() => {});
    }, Math.max(5000, Number(delayMs) || 90000));
  }

  async show() {
    if (this.isDestroyed()) return;
    this.touchActivity();
    this._visible = true;
    if (this._windowId != null) {
      await this._sendBrowser('Browser.setWindowBounds', {
        windowId: this._windowId,
        bounds: { windowState: 'normal' },
      }).catch(() => {});
      await this._sendBrowser('Browser.setWindowBounds', {
        windowId: this._windowId,
        bounds: {
          left: this._centerPos.x,
          top: this._centerPos.y,
          width: this._centerPos.width,
          height: this._centerPos.height,
        },
      }).catch(() => {});
    }
    await this._sendPage('Page.bringToFront').catch(() => {});
  }

  async focus() {
    return this.show();
  }

  async hide() {
    if (this.isDestroyed()) return;
    this._visible = false;
    if (this._windowId != null) {
      if (process.platform === 'darwin') {
        await this._sendBrowser('Browser.setWindowBounds', {
          windowId: this._windowId,
          bounds: { windowState: 'minimized' },
        }).catch(() => {});
      } else {
        await this._sendBrowser('Browser.setWindowBounds', {
          windowId: this._windowId,
          bounds: { windowState: 'normal' },
        }).catch(() => {});
        await this._sendBrowser('Browser.setWindowBounds', {
          windowId: this._windowId,
          bounds: {
            left: this._offscreenPos.x,
            top: this._offscreenPos.y,
            width: this._vp.width,
            height: this._vp.height,
          },
        }).catch(() => {});
      }
    }
  }

  async loadURL(url, timeoutMs = 40000) {
    if (this.isDestroyed()) throw new Error('Chrome 窗口已关闭');
    const safeUrl = sanitizeHttpUrl(url, 'about:blank');
    this._lastActiveAt = Date.now();

    return new Promise(async (resolve, reject) => {
      let settled = false;
      let domReadyTimer = null;
      const finish = async (err = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        if (domReadyTimer) clearTimeout(domReadyTimer);
        this.webContents.debugger.removeListener('message', onEv);
        if (err) return reject(err);
        try {
          const cur = await this.executeJavaScript('location.href', false).catch(() => '');
          if (cur) this._url = String(cur);
        } catch { /* ignore */ }
        resolve();
      };
      const onEv = (_ev, method) => {
        if (method === 'Page.loadEventFired') {
          finish(null);
        } else if (method === 'Page.domContentEventFired' && !domReadyTimer) {
          // 若外部资源极慢导致 loadEvent 迟迟不发，DOM 就绪后再宽限 6 秒自动放行
          domReadyTimer = setTimeout(() => finish(null), 6000);
        }
      };
      this.webContents.debugger.on('message', onEv);
      const hardTimer = setTimeout(() => finish(null), timeoutMs);

      try {
        const nav = await this._sendPage('Page.navigate', { url: safeUrl }, Math.min(timeoutMs, 30000));
        if (nav && nav.errorText && !/ERR_ABORTED/i.test(nav.errorText)) {
          return finish(new Error('页面导航失败：' + nav.errorText));
        }
        this._url = safeUrl;
        // 同 URL 锚点切换或 about:blank 不会触发新的 loadEventFired，直接放行
        if (safeUrl === 'about:blank' || (nav && !nav.loaderId)) finish(null);
      } catch (e) {
        finish(e);
      }
    });
  }

  async executeJavaScript(code, userGesture = false) {
    if (this.isDestroyed()) throw new Error('Chrome 窗口已关闭');
    const res = await this._sendPage('Runtime.evaluate', {
      expression: String(code || ''),
      returnByValue: true,
      awaitPromise: true,
      userGesture: Boolean(userGesture),
    }, 30000);
    if (res && res.exceptionDetails) {
      const ex = res.exceptionDetails.exception;
      const msg = (ex && (ex.description || ex.value)) || res.exceptionDetails.text || '页面脚本执行异常';
      throw new Error(String(msg));
    }
    return res && res.result ? res.result.value : undefined;
  }

  async capturePage() {
    const res = await this._sendPage('Page.captureScreenshot', { format: 'png' }, 15000);
    const b64 = (res && res.data) || '';
    return {
      toDataURL: () => `data:image/png;base64,${b64}`,
      toPNG: () => Buffer.from(b64, 'base64'),
    };
  }

  async _sessionFetch(url, init = {}) {
    const u = String(url || '').trim();
    if (!/^https?:\/\//i.test(u)) throw new Error('仅支持 http/https 请求');
    let cookieHeader = '';
    try {
      const cRes = await this._sendPage('Network.getCookies', { urls: [u] }, 10000);
      if (cRes && Array.isArray(cRes.cookies) && cRes.cookies.length) {
        cookieHeader = cRes.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      }
    } catch { /* ignore */ }
    const headers = { ...(init && init.headers ? init.headers : {}) };
    if (cookieHeader && !headers.Cookie && !headers.cookie) headers.Cookie = cookieHeader;
    if (this._url && /^https?:\/\//i.test(this._url) && !headers.Referer && !headers.referer) {
      headers.Referer = this._url;
    }
    return this._appFetch(u, { ...init, headers });
  }

  _markDestroyed() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._visible = false;
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
    for (const item of this._downloads.values()) {
      try { item.emit('done', {}, 'cancelled'); } catch { /* ignore */ }
    }
    this._downloads.clear();
    setTimeout(() => {
      try { if (this._tmpDlDir && fs.existsSync(this._tmpDlDir)) fs.rmSync(this._tmpDlDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }, 1500);
    this.emit('closed');
    try { this._onClosed && this._onClosed(this); } catch { /* ignore */ }
  }

  async destroy() {
    if (this._destroyed) return;
    const client = this._client;
    const proc = this._proc;
    try {
      if (client && client.connected) {
        await client.send('Browser.close', {}, '', 2500).catch(() => {});
      }
    } catch { /* ignore */ }
    try { client && client.close(); } catch { /* ignore */ }
    this._markDestroyed();
    if (proc && proc.exitCode === null) {
      await gracefulCloseProcess(proc, 2500);
    }
  }

  close() {
    return this.destroy();
  }
}

/** 正版 Chrome 双引擎管理器 */
class ChromeEngineManager {
  constructor({ dataDir, getScreenInfo = null, appFetch = null, log = null }) {
    this.dataDir = dataDir;
    this.getScreenInfo = getScreenInfo || (() => ({
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
      allDisplays: [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }],
    }));
    this.appFetch = appFetch || fetch;
    this.log = log || { add: () => {}, error: () => {} };
    this.workerSessions = new Map();     // profileKey -> ChromeBrowserWindow
    this.workerOpening = new Map();      // profileKey -> Promise<ChromeBrowserWindow>
    this.pureLoginSessions = new Map();  // profileKey -> { proc, accId, profileKey, startedAt }
  }

  /** 检测本机可用的正版 Chromium 系浏览器（优先 Google Chrome -> Edge -> Brave） */
  detectBrowsers() {
    return multiLauncher.detectBrowsers();
  }

  pickBrowser(preferredId = '') {
    const list = this.detectBrowsers();
    if (!list.length) return null;
    if (preferredId) {
      const hit = list.find((b) => b.id === preferredId);
      if (hit) return hit;
    }
    return list.find((b) => b.id === 'chrome') || list[0];
  }

  /** 判断某账号实际应走哪套引擎：单号手动覆盖 > 该号已登录归属引擎(sessionEngine) > 全局默认偏好；无 Chrome 时自动回退内置引擎 */
  resolveEngineForAccount(acc, settings = {}) {
    const detected = this.pickBrowser(settings.chromeBrowserId || '');
    const override = acc && ['chrome', 'builtin'].includes(acc.engineOverride) ? acc.engineOverride : '';
    const bound = acc && ['chrome', 'builtin'].includes(acc.sessionEngine) ? acc.sessionEngine : '';
    const wanted = override || bound || (settings.browserEngine === 'builtin' ? 'builtin' : 'chrome');
    if (wanted === 'chrome' && detected) return { engine: 'chrome', browser: detected };
    return { engine: 'builtin', browser: detected };
  }

  getEngineInfo(settings = {}) {
    const list = this.detectBrowsers();
    const picked = this.pickBrowser(settings.chromeBrowserId || '');
    const preferred = settings.browserEngine === 'builtin' ? 'builtin' : 'chrome';
    const active = preferred === 'chrome' && picked ? 'chrome' : 'builtin';
    return {
      detected: list.map(({ id, name, exe }) => ({ id, name, exe })),
      preferred,
      active,
      chromeAvailable: Boolean(picked),
      chromeName: picked ? picked.name : '',
      chromeId: picked ? picked.id : '',
      activeLoginKeys: Array.from(this.pureLoginSessions.keys()),
    };
  }

  isPureLoginOpen(acc) {
    const key = profileKeyForAccount(acc);
    const entry = this.pureLoginSessions.get(key);
    return Boolean(entry && entry.proc && entry.proc.exitCode === null);
  }

  getWorkerWindow(acc) {
    const key = profileKeyForAccount(acc);
    const win = this.workerSessions.get(key);
    return win && !win.isDestroyed() ? win : null;
  }

  /** 阶段 A：以 100% 纯净正版 Chrome 启动登录窗口（零调试端口、零脚本注入） */
  async launchPureLogin(acc, { targetUrl, allowSystemNetwork = true, preferredBrowserId = '', onExit = null } = {}) {
    const browser = this.pickBrowser(preferredBrowserId);
    if (!browser) throw new Error('未检测到本机 Chrome / Edge / Brave 浏览器');
    const { key, dir } = profileDirForAccount(this.dataDir, acc);
    fs.mkdirSync(dir, { recursive: true });

    // 若该资料夹已开着纯登录 Chrome，不重复拉起冲突进程
    const existingLogin = this.pureLoginSessions.get(key);
    if (existingLogin && existingLogin.proc && existingLogin.proc.exitCode === null) {
      return { ok: true, alreadyOpen: true, profileKey: key, browserName: browser.name };
    }

    // 若同资料夹有后台 CDP 干活 Chrome，先优雅关闭释放 SingletonLock
    const existingWorker = this.workerSessions.get(key);
    if (existingWorker && !existingWorker.isDestroyed()) {
      await existingWorker.destroy().catch(() => {});
      await sleep(500);
    }

    clearCrashExitState(dir);
    const { workArea } = this.getScreenInfo();
    const vp = getAccountViewportSize(acc.id);
    const pos = computeCenterPosition(workArea, vp);
    const args = buildPureLoginArgs({
      profileDir: dir,
      vp: { width: pos.width, height: pos.height },
      pos,
      proxy: acc.proxy || '',
      allowSystemNetwork,
      targetUrl,
    });

    const proc = spawn(browser.exe, args, { detached: false, stdio: 'ignore' });
    const entry = { proc, accId: acc.id, profileKey: key, browserName: browser.name, startedAt: Date.now() };
    this.pureLoginSessions.set(key, entry);

    const handleExit = (code) => {
      if (this.pureLoginSessions.get(key) === entry) {
        this.pureLoginSessions.delete(key);
      }
      if (typeof onExit === 'function') {
        try { onExit({ code, elapsedMs: Date.now() - entry.startedAt, profileKey: key }); } catch { /* ignore */ }
      }
    };
    proc.once('exit', handleExit);
    proc.once('error', () => handleExit(-1));

    return { ok: true, alreadyOpen: false, profileKey: key, browserName: browser.name, pid: proc.pid };
  }

  /** 主动关闭指定账号正在打开的纯登录 Chrome（例如用户在 ClipHive 点击「我已登录完成」） */
  async closePureLogin(acc) {
    const key = profileKeyForAccount(acc);
    const entry = this.pureLoginSessions.get(key);
    if (!entry) return false;
    await gracefulCloseProcess(entry.proc, 3500);
    this.pureLoginSessions.delete(key);
    return true;
  }

  /** 阶段 B：以本地回环 CDP 启动/复用同隔离资料夹的正版 Chrome，供全 8 平台干活与测额度 */
  async openWorkerWindow(acc, { show = false, allowSystemNetwork = true, preferredBrowserId = '' } = {}) {
    const browser = this.pickBrowser(preferredBrowserId);
    if (!browser) throw new Error('未检测到本机 Chrome / Edge / Brave 浏览器');
    const { key, dir } = profileDirForAccount(this.dataDir, acc);

    // 防止与用户手动打开的纯登录 Chrome 冲突
    const loginEntry = this.pureLoginSessions.get(key);
    if (loginEntry && loginEntry.proc && loginEntry.proc.exitCode === null) {
      throw new Error(`账号 ${acc.email} 的正版 Chrome 登录窗口正开着，请完成登录并关闭该 Chrome 窗口后再派单或测额度`);
    }

    // 已有存活的同资料夹干活窗口：直接复用
    const existing = this.workerSessions.get(key);
    if (existing && !existing.isDestroyed()) {
      existing.touchActivity();
      if (show) await existing.show();
      return existing;
    }

    // 并发防重入：同一 profileKey 正在启动中则共享同一个 Promise
    if (this.workerOpening.has(key)) {
      const w = await this.workerOpening.get(key);
      if (show && w && !w.isDestroyed()) await w.show();
      return w;
    }

    const openPromise = (async () => {
      fs.mkdirSync(dir, { recursive: true });
      clearCrashExitState(dir);

      const port = await findFreePort();
      const { workArea, allDisplays } = this.getScreenInfo();
      const vp = getAccountViewportSize(acc.id);
      const centerPos = computeCenterPosition(workArea, vp);
      const offscreenPos = computeOffscreenPosition(allDisplays, vp);
      const launchPos = show
        ? centerPos
        : (process.platform === 'darwin' ? centerPos : offscreenPos);

      const args = buildWorkerArgs({
        profileDir: dir,
        port,
        vp: { width: centerPos.width, height: centerPos.height },
        pos: launchPos,
        proxy: acc.proxy || '',
        allowSystemNetwork,
      });

      const proc = spawn(browser.exe, args, { detached: false, stdio: 'ignore' });
      let procExited = false;
      proc.once('exit', () => { procExited = true; });

      // 等待 Chrome 调试端口就绪（最长 16 秒）
      let ver = null;
      const deadline = Date.now() + 16000;
      while (Date.now() < deadline) {
        if (procExited) break;
        try {
          ver = await fetchJsonLoopback(port, '/json/version', 1200);
          if (ver && ver.webSocketDebuggerUrl) break;
        } catch { /* wait */ }
        await sleep(180);
      }
      if (!ver || !ver.webSocketDebuggerUrl) {
        await gracefulCloseProcess(proc, 1500);
        throw new Error(`启动正版 ${browser.name} 失败或调试端口超时（请确认没有其他进程占用该账号资料夹）`);
      }

      const client = new CdpClient();
      try {
        await client.connect(ver.webSocketDebuggerUrl, 10000);
        // 获取首个 page target（若无则新建）
        const targetsRes = await client.send('Target.getTargets');
        let pageTarget = (targetsRes.targetInfos || []).find((t) => t.type === 'page');
        if (!pageTarget) {
          const created = await client.send('Target.createTarget', { url: 'about:blank' });
          pageTarget = { targetId: created.targetId };
        }
        const targetId = pageTarget.targetId;
        const attached = await client.send('Target.attachToTarget', { targetId, flatten: true });
        const sessionId = attached.sessionId;
        const winInfo = await client.send('Browser.getWindowForTarget', { targetId }).catch(() => ({}));
        const windowId = winInfo && typeof winInfo.windowId === 'number' ? winInfo.windowId : null;

        // macOS 后台模式立刻最小化（防挡屏；配合启动防降频参数 + visibilityGuard 仍保持全速渲染）
        if (!show && process.platform === 'darwin' && windowId != null) {
          await client.send('Browser.setWindowBounds', {
            windowId,
            bounds: { windowState: 'minimized' },
          }).catch(() => {});
        }

        // 配置静默下载目录（绝不弹出系统保存对话框）
        const tmpDlDir = path.join(this.dataDir, 'tmp_downloads', `${key}_${Date.now()}`);
        fs.mkdirSync(tmpDlDir, { recursive: true });
        await client.send('Browser.setDownloadBehavior', {
          behavior: 'allowAndName',
          downloadPath: tmpDlDir,
          eventsEnabled: true,
        }).catch(() => {});

        // 启用页面核心 CDP 域 + 防后台冻结守卫 + 静默文件上传拦截
        await client.send('Page.enable', {}, sessionId).catch(() => {});
        await client.send('Runtime.enable', {}, sessionId).catch(() => {});
        await client.send('DOM.enable', {}, sessionId).catch(() => {});
        await client.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId).catch(() => {});
        await client.send('Page.setWebLifecycleState', { state: 'active' }, sessionId).catch(() => {});
        await client.send('Page.setInterceptFileChooserDialog', { enabled: true }, sessionId).catch(() => {});
        await installVisibilityGuard((m, p) => client.send(m, p, sessionId)).catch(() => {});

        const win = new ChromeBrowserWindow({
          profileKey: key,
          proc,
          client,
          targetId,
          sessionId,
          windowId,
          tmpDlDir,
          vp: { width: centerPos.width, height: centerPos.height },
          centerPos,
          offscreenPos,
          visible: show,
          appFetch: this.appFetch,
          onClosed: (closedWin) => {
            if (this.workerSessions.get(key) === closedWin) {
              this.workerSessions.delete(key);
            }
          },
        });
        this.workerSessions.set(key, win);
        return win;
      } catch (e) {
        try { client.close(); } catch { /* ignore */ }
        await gracefulCloseProcess(proc, 1500);
        throw e;
      }
    })();

    this.workerOpening.set(key, openPromise);
    try {
      return await openPromise;
    } finally {
      if (this.workerOpening.get(key) === openPromise) {
        this.workerOpening.delete(key);
      }
    }
  }

  /** 清除指定账号的正版 Chrome 独立资料夹缓存（不影响其他账号与私人 Chrome） */
  async clearProfileCache(acc) {
    const { key, dir } = profileDirForAccount(this.dataDir, acc);
    const w = this.workerSessions.get(key);
    if (w && !w.isDestroyed()) await w.destroy().catch(() => {});
    if (this.pureLoginSessions.has(key)) await this.closePureLogin(acc).catch(() => {});
    await sleep(400);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return { ok: true, profileKey: key };
  }

  /** 退出 ClipHive 时仅关闭 ClipHive 自己拉起的全部队员 Chrome 进程，绝不碰用户私人 Chrome */
  async closeAll() {
    const tasks = [];
    for (const w of [...this.workerSessions.values()]) {
      tasks.push(w.destroy().catch(() => {}));
    }
    this.workerSessions.clear();
    for (const entry of [...this.pureLoginSessions.values()]) {
      tasks.push(gracefulCloseProcess(entry.proc, 2000).catch(() => {}));
    }
    this.pureLoginSessions.clear();
    await Promise.allSettled(tasks);
  }
}

module.exports = {
  ChromeEngineManager,
  ChromeBrowserWindow,
  CdpDownloadItem,
  profileKeyForAccount,
  profileDirForAccount,
  sanitizeProxyArg,
  sanitizeHttpUrl,
  computeOffscreenPosition,
  computeCenterPosition,
  buildPureLoginArgs,
  buildWorkerArgs,
  clearCrashExitState,
  mapKeyInputEvent,
};
