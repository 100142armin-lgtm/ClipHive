const fs = require('fs');
const path = require('path');
const { execFile, spawnSync } = require('child_process');

const YTDLP_RELEASE_URL = process.platform === 'win32'
  ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
  : process.platform === 'darwin'
    ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos'
    : 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp';

function getPrivateYtdlpPath(dataDir) {
  return path.join(dataDir, 'bin', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
}

/** 查找可用的 yt-dlp（优先软件私有 bin/yt-dlp.exe，其次系统 PATH） */
function findYtdlpBinary(dataDir) {
  const priv = getPrivateYtdlpPath(dataDir);
  if (fs.existsSync(priv) && fs.statSync(priv).size > 500 * 1024) {
    return { installed: true, source: 'builtin', path: priv };
  }
  try {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['yt-dlp'], { encoding: 'utf8', timeout: 3000 });
    if (r.status === 0 && r.stdout.trim()) {
      return { installed: true, source: 'system', path: r.stdout.trim().split(/\r?\n/)[0].trim() };
    }
  } catch { /* ignore */ }
  return { installed: false, source: 'none', path: priv };
}

const MAX_MEDIA_BYTES = 150 * 1024 * 1024;
const ALLOWED_MEDIA_EXT_RE = /\.(?:mp4|mov|webm|mkv|m4v|png|jpe?g|webp)$/i;

/** 严格拦截非 http(s) 协议与本机回环/内网保留地址（防 SSRF 探测本机服务或云元数据接口） */
function isPrivateOrLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h === '::1' || h === '0.0.0.0') return true;
  if (/^fe80:|^fc|^fd/i.test(h) || /^::ffff:(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.)/i.test(h)) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

function assertSafePublicHttpUrl(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl || '').trim()); } catch { throw new Error('请输入有效的 http/https 链接'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('仅支持 http/https 协议链接');
  if (isPrivateOrLoopbackHost(u.hostname)) throw new Error('出于安全限制，不允许抓取本机或内网地址');
  return u.toString();
}

/** 将 Electron session.resolveProxy 返回的字符串（如 "PROXY 127.0.0.1:7890; DIRECT" / "SOCKS5 127.0.0.1:7891"）转为 yt-dlp 可用的 --proxy 地址 */
function parseElectronProxyString(raw) {
  const s = String(raw || '').trim();
  if (!s || /^DIRECT$/i.test(s)) return '';
  const validateProxy = (cand) => {
    try {
      const u = new URL(cand);
      if (['http:', 'https:', 'socks4:', 'socks5:', 'socks5h:'].includes(u.protocol) && u.hostname && (u.pathname === '/' || u.pathname === '')) {
        return u.toString().replace(/\/$/, '');
      }
    } catch { /* ignore */ }
    return '';
  };
  for (const part of s.split(';')) {
    const p = part.trim();
    const mProxy = /^(?:PROXY|HTTP|HTTPS)\s+([^\s;]+)$/i.exec(p);
    if (mProxy) {
      const raw = mProxy[1];
      const ok = validateProxy(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
      if (ok) return ok;
    }
    const mSocks5 = /^SOCKS5?\s+([^\s;]+)$/i.exec(p);
    if (mSocks5) {
      const raw = mSocks5[1];
      const ok = validateProxy(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `socks5://${raw}`);
      if (ok) return ok;
    }
  }
  return '';
}

async function resolveSystemProxyForUrl(session, url, allowSystemNetwork = true) {
  if (!allowSystemNetwork) return '';
  try {
    if (session && session.defaultSession && typeof session.defaultSession.resolveProxy === 'function') {
      const raw = await Promise.race([
        session.defaultSession.resolveProxy(url),
        new Promise((r) => setTimeout(() => r(''), 2000)),
      ]);
      const parsed = parseElectronProxyString(raw);
      if (parsed) return parsed;
    }
  } catch { /* fallback to env */ }
  const envProxy = String(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '').trim();
  return /^https?:\/\/|^socks/i.test(envProxy) ? envProxy : '';
}

/** 带严格超时的 fetch，防止任意外链卡死 3~4 分钟 */
async function fetchWithTimeout(fetchFn, url, opts = {}, timeoutMs = 15000) {
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  try {
    const call = fetchFn(url, ac ? { ...opts, signal: ac.signal } : opts);
    return await Promise.race([
      call,
      new Promise((_, rej) => {
        timer = setTimeout(() => {
          try { if (ac) ac.abort(); } catch { /* ignore */ }
          rej(new Error('请求超时'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 一键下载官方单文件 yt-dlp 到软件私有 bin/ 目录（不污染系统，从此免外部软件直抓 1000+ 社交平台爆款视频） */
async function installPrivateYtdlp(dataDir, fetchFn = fetch) {
  const target = getPrivateYtdlpPath(dataDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const r = await fetchWithTimeout(fetchFn, YTDLP_RELEASE_URL, {}, 45000);
  if (!r.ok) throw new Error(`下载内置解析引擎失败 (HTTP ${r.status})，请检查网络代理是否正常`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 1024 * 1024) throw new Error('下载的文件不完整，请重试');
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, buf);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(tmp, 0o755); } catch { /* ignore */ }
  }
  fs.renameSync(tmp, target);
  return { ok: true, path: target, sizeMB: Number((buf.length / (1024 * 1024)).toFixed(1)) };
}

function runYtdlp(binPath, rawUrl, outFile, { proxyUrl = '', ffmpegPath = '' } = {}) {
  return new Promise((resolve) => {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    // 有 FFmpeg 时支持 DASH/HLS 音画自动合流为标准 MP4（Facebook Reel / YouTube / TikTok 常见分段流）
    const fmt = ffmpegPath
      ? 'best[ext=mp4][filesize<80M]/bv*[ext=mp4][filesize<80M]+ba[ext=m4a]/best[ext=mp4]/b'
      : 'best[ext=mp4][filesize<60M]/best[ext=mp4]/b[ext=mp4]/b';
    const args = [
      '-f', fmt,
      '--no-playlist',
      '--no-warnings',
      '--socket-timeout', '15',
      '--retries', '1',
      ...(ffmpegPath ? ['--ffmpeg-location', path.dirname(ffmpegPath), '--merge-output-format', 'mp4'] : []),
      ...(proxyUrl ? ['--proxy', proxyUrl] : []),
      '-o', outFile,
      '--',
      rawUrl,
    ];
    execFile(binPath, args, { timeout: 45000, windowsHide: true }, (err, _stdout, stderr) => {
      if (!err && fs.existsSync(outFile) && fs.statSync(outFile).size > 2000) {
        return resolve({ ok: true, file: outFile });
      }
      // yt-dlp 有时会补加扩展名，扫一下同前缀文件
      const dir = path.dirname(outFile);
      const base = path.basename(outFile);
      try {
        const hit = fs.readdirSync(dir).find((n) => n.startsWith(base) && !n.endsWith('.part') && !n.endsWith('.ytdl'));
        if (hit) {
          const full = path.join(dir, hit);
          if (fs.statSync(full).size > 2000) return resolve({ ok: true, file: full });
        }
      } catch { /* ignore */ }
      try { if (fs.existsSync(outFile)) fs.unlinkSync(outFile); } catch { /* ignore */ }
      resolve({ ok: false, error: String(stderr || (err && err.message) || 'yt-dlp 解析失败').slice(0, 220) });
    });
  });
}

/** 隐藏 Electron Chromium 媒体流嗅探兜底：无需任何外部软件，直接监听真实视频流响应并拉取 */
async function sniffVideoViaBrowser({ url, outFile, BrowserWindow, session, allowSystemNetwork = true }) {
  if (!BrowserWindow || !session) return { ok: false, error: '无浏览器环境' };
  const ses = session.fromPartition('persist:reverse_browser');
  if (allowSystemNetwork) {
    await ses.setProxy({ mode: 'system' }).catch(() => {});
  }
  const win = new BrowserWindow({
    width: 1024,
    height: 760,
    show: false,
    webPreferences: { session: ses, contextIsolation: true, sandbox: true },
  });
  win.webContents.setAudioMuted(true);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (ev, nextUrl) => {
    try { assertSafePublicHttpUrl(nextUrl); } catch { ev.preventDefault(); }
  });

  const candidates = [];
  const onResp = (details) => {
    const u = String(details.url || '');
    const ctHeader = details.responseHeaders && (details.responseHeaders['content-type'] || details.responseHeaders['Content-Type']);
    const ct = Array.isArray(ctHeader) ? String(ctHeader[0] || '') : String(ctHeader || '');
    if ((/video\/(mp4|webm|quicktime)/i.test(ct) || /\.(mp4|webm)(\?|$)/i.test(u)) && !/bytestart=|range=/i.test(u)) {
      if (!candidates.includes(u)) candidates.push(u);
    }
  };
  ses.webRequest.onResponseStarted(onResp);

  try {
    await Promise.race([
      win.loadURL(url).catch(() => {}),
      new Promise((r) => setTimeout(r, 12000)),
    ]);
    // 等待网页渲染并触发播放器加载视频流
    const end = Date.now() + 7500;
    while (Date.now() < end && candidates.length === 0) {
      await new Promise((r) => setTimeout(r, 750));
      const domSrc = await win.webContents.executeJavaScript(`(() => {
        const v = Array.from(document.querySelectorAll('video')).find((x) => (x.currentSrc || x.src || '').startsWith('http'));
        if (v) return v.currentSrc || v.src || '';
        const s = document.querySelector('video source[src^="http"]');
        return s ? s.src : '';
      })()`).catch(() => '');
      if (domSrc && !candidates.includes(domSrc)) candidates.push(domSrc);
    }

    for (const mediaUrl of candidates.slice(0, 3)) {
      try {
        const safeMediaUrl = assertSafePublicHttpUrl(mediaUrl);
        const r = await fetchWithTimeout((u, o) => ses.fetch(u, o), safeMediaUrl, { headers: { Referer: url } }, 22000);
        if (!r || !r.ok) continue;
        const ct = String(r.headers.get('content-type') || '');
        if (/text\/html/i.test(ct)) continue;
        const cl = Number(r.headers.get('content-length') || 0);
        if (cl > MAX_MEDIA_BYTES) continue;
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > 25000 && buf.length <= MAX_MEDIA_BYTES) {
          fs.mkdirSync(path.dirname(outFile), { recursive: true });
          fs.writeFileSync(outFile, buf);
          return { ok: true, file: outFile };
        }
      } catch { /* try next candidate */ }
    }
    return { ok: false, error: '未在网页中嗅探到直接可下载的视频流' };
  } finally {
    try { ses.webRequest.onResponseStarted(null); } catch { /* ignore */ }
    try { if (!win.isDestroyed()) win.destroy(); } catch { /* ignore */ }
  }
}

/**
 * 第 4 层终极兜底：静默抓不到（如需要登录/手动点击播放的 Facebook/TikTok/IG 链接）时，
 * 自动弹出内置抓取小窗，用户登录一次或点一下播放（或触发页面下载），软件自动把视频下载到本地并无缝继续反推！
 */
async function interactiveDownloadViaBrowser({ url, outFile, BrowserWindow, session, allowSystemNetwork = true, onStep = () => {} }) {
  if (!BrowserWindow || !session) return { ok: false, error: '无浏览器环境' };
  const ses = session.fromPartition('persist:reverse_browser');
  if (allowSystemNetwork) {
    await ses.setProxy({ mode: 'system' }).catch(() => {});
  }
  onStep('4/4 静默抓取受限，已自动弹出内置下载窗：请登录或点播放视频，软件会自动下载到本地继续反推…');
  const win = new BrowserWindow({
    width: 980,
    height: 760,
    show: true,
    title: 'ClipHive 自动下载爆款视频（登录或点播放后自动抓取到本地并关闭）',
    webPreferences: { session: ses, contextIsolation: true, sandbox: true },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (ev, nextUrl) => {
    try { assertSafePublicHttpUrl(nextUrl); } catch { ev.preventDefault(); }
  });

  const candidates = [];
  let settled = false;
  let downloadedPath = '';

  const onResp = (details) => {
    const u = String(details.url || '');
    const ctHeader = details.responseHeaders && (details.responseHeaders['content-type'] || details.responseHeaders['Content-Type']);
    const ct = Array.isArray(ctHeader) ? String(ctHeader[0] || '') : String(ctHeader || '');
    if ((/video\/(mp4|webm|quicktime)/i.test(ct) || /\.(mp4|webm)(\?|$)/i.test(u)) && !/bytestart=|range=/i.test(u)) {
      if (!candidates.includes(u)) candidates.push(u);
    }
  };
  const onDownload = (_ev, item) => {
    try {
      const fn = String(item.getFilename() || 'video.mp4');
      const rawExt = path.extname(fn).toLowerCase();
      // 严禁恶意网站诱导下载 .exe/.bat/.ps1 等可执行文件，仅放行安全音视频/图片后缀且限 150MB
      if ((rawExt && !ALLOWED_MEDIA_EXT_RE.test(rawExt)) || (item.getTotalBytes && item.getTotalBytes() > MAX_MEDIA_BYTES)) {
        try { item.cancel(); } catch { /* ignore */ }
        return;
      }
      const ext = ALLOWED_MEDIA_EXT_RE.test(rawExt) ? rawExt : '.mp4';
      const saveTo = outFile.replace(/\.mp4$/i, ext);
      fs.mkdirSync(path.dirname(saveTo), { recursive: true });
      item.setSavePath(saveTo);
      item.once('done', (_e, state) => {
        if (state === 'completed' && fs.existsSync(saveTo)) {
          const sz = fs.statSync(saveTo).size;
          if (sz > 20000 && sz <= MAX_MEDIA_BYTES) downloadedPath = saveTo;
          else { try { fs.unlinkSync(saveTo); } catch { /* ignore */ } }
        }
      });
    } catch { /* ignore */ }
  };
  ses.webRequest.onResponseStarted(onResp);
  ses.on('will-download', onDownload);

  // 顶部浮动提示条（让用户一眼知道只需登录或点播放即可自动接管）
  win.webContents.on('dom-ready', () => {
    win.webContents.executeJavaScript(`(() => {
      if (document.getElementById('__hive_rev_tip')) return;
      const d = document.createElement('div');
      d.id = '__hive_rev_tip';
      d.style.cssText = 'position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:2147483647;background:rgba(15,23,42,.92);color:#fff;padding:8px 14px;border-radius:99px;font:600 13px/1.4 system-ui;box-shadow:0 6px 24px rgba(0,0,0,.35);pointer-events:none;';
      d.textContent = '✨ ClipHive 自动抓片中：若需登录请先登录，或点一下视频播放，抓到后会自动下载到本地并关闭本窗口';
      document.documentElement.appendChild(d);
    })()`).catch(() => {});
  });

  try {
    win.loadURL(url).catch(() => {});
    const deadline = Date.now() + 90000;
    const tried = new Set();
    while (!settled && Date.now() < deadline && !win.isDestroyed()) {
      await new Promise((r) => setTimeout(r, 1200));
      if (downloadedPath && fs.existsSync(downloadedPath)) {
        settled = true;
        return { ok: true, file: downloadedPath };
      }
      if (!win.isDestroyed()) {
        const domSrc = await win.webContents.executeJavaScript(`(() => {
          const v = Array.from(document.querySelectorAll('video')).find((x) => (x.currentSrc || x.src || '').startsWith('http'));
          if (v) return v.currentSrc || v.src || '';
          const s = document.querySelector('video source[src^="http"]');
          return s ? s.src : '';
        })()`).catch(() => '');
        if (domSrc && !candidates.includes(domSrc)) candidates.push(domSrc);
      }
      for (const mediaUrl of candidates) {
        if (tried.has(mediaUrl)) continue;
        tried.add(mediaUrl);
        try {
          const safeMediaUrl = assertSafePublicHttpUrl(mediaUrl);
          onStep('4/4 已捕获到真实视频流，正在自动下载到本地…');
          const r = await fetchWithTimeout((u, o) => ses.fetch(u, o), safeMediaUrl, { headers: { Referer: url } }, 25000);
          if (!r || !r.ok) continue;
          const ct = String(r.headers.get('content-type') || '');
          if (/text\/html/i.test(ct)) continue;
          const cl = Number(r.headers.get('content-length') || 0);
          if (cl > MAX_MEDIA_BYTES) continue;
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length > 25000 && buf.length <= MAX_MEDIA_BYTES) {
            fs.mkdirSync(path.dirname(outFile), { recursive: true });
            fs.writeFileSync(outFile, buf);
            settled = true;
            return { ok: true, file: outFile };
          }
        } catch { /* try next */ }
      }
    }
    return { ok: false, error: win.isDestroyed() ? '已手动关闭抓取窗口' : '等待弹窗播放捕获超时（90秒）' };
  } finally {
    try { ses.webRequest.onResponseStarted(null); } catch { /* ignore */ }
    try { ses.removeListener('will-download', onDownload); } catch { /* ignore */ }
    try { if (!win.isDestroyed()) win.destroy(); } catch { /* ignore */ }
  }
}

/** 从公开网页 HTML 中提取直链视频（如 Facebook browser_native_hd_url / og:video） */
function extractHtmlVideoUrl(html) {
  const s = String(html || '');
  const decodeEsc = (u) => String(u || '').replace(/\\u0026/gi, '&').replace(/\\\//g, '/').replace(/&amp;/gi, '&');
  const m = s.match(/"(?:browser_native_hd_url|browser_native_sd_url|playable_url_quality_hd|playable_url)"\s*:\s*"(https?:[^"]+)"/i)
    || s.match(/<meta[^>]+property=["']og:video(?::secure_url)?["'][^>]+content=["'](https?:[^"']+)["']/i);
  return m && m[1] ? decodeEsc(m[1]) : '';
}

/**
 * 四层全自动在线视频/图片提取器（全部自动下载到本地后送入 AI 反推）：
 * 1. 直链 / Google 云盘 / 公开 HTML 视频直链（12 秒快测）
 * 2. 内置 yt-dlp 解析引擎（自动继承系统 VPN 代理 + FFmpeg 音画合流，秒下 Facebook/TikTok/YouTube/IG）
 * 3. 内置隐藏 Chromium 媒体流嗅探（复用已登录会话 Cookie）
 * 4. 终极兜底：自动弹出内置抓取窗，用户登录或点播放即自动下载到本地并无缝接力反推！
 */
async function fetchMediaFromUrl({
  rawUrl,
  dataDir,
  fetchFn = fetch,
  BrowserWindow = null,
  session = null,
  allowSystemNetwork = true,
  ffmpegPath = '',
  allowInteractiveFallback = true,
  onStep = () => {},
}) {
  const url = String(rawUrl || '').trim();
  const gdMatch = url.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:[^#\s]*&)?id=)([a-zA-Z0-9_-]{15,})/i);
  const dlUrl = assertSafePublicHttpUrl(gdMatch ? `https://drive.google.com/uc?export=download&confirm=t&id=${gdMatch[1]}` : url);

  const baseOut = path.join(dataDir, 'assets', `rev_dl_${Date.now()}`);
  fs.mkdirSync(path.dirname(baseOut), { recursive: true });

  // 第 1 层：直接请求（Google 云盘 / 直链 mp4/jpg / 公开 HTML 提取，限 12 秒防卡死）
  onStep('1/4 正在高速探测链接直链（12秒内自动切换下一通道）…');
  const r = await fetchWithTimeout(fetchFn, dlUrl, {}, 12000).catch(() => null);
  if (r && r.ok) {
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    const cl = Number(r.headers.get('content-length') || 0);
    if (!/text\/html/i.test(ct) && cl <= MAX_MEDIA_BYTES) {
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length >= 1500 && buf.length <= MAX_MEDIA_BYTES) {
        const extFromCt = /video\/webm/.test(ct) ? '.webm' : /video\/quicktime/.test(ct) ? '.mov' : /video\//.test(ct) ? '.mp4' : /image\/png/.test(ct) ? '.png' : /image\/webp/.test(ct) ? '.webp' : /image\//.test(ct) ? '.jpg' : '';
        const extFromUrl = (url.split('?')[0].match(/\.(mp4|mov|webm|mkv|png|jpe?g|webp)$/i) || [])[0] || '';
        const outFile = baseOut + (extFromCt || extFromUrl || '.mp4');
        fs.writeFileSync(outFile, buf);
        return { ok: true, file: outFile, method: 'direct' };
      }
    } else if (/text\/html/i.test(ct)) {
      const html = await r.text().catch(() => '');
      const directVid = extractHtmlVideoUrl(html);
      if (directVid) {
        onStep('1/4 已提取到直链视频，正在下载到本地…');
        const safeDirectVid = (() => { try { return assertSafePublicHttpUrl(directVid); } catch { return ''; } })();
        const vr = safeDirectVid ? await fetchWithTimeout(fetchFn, safeDirectVid, {}, 25000).catch(() => null) : null;
        if (vr && vr.ok && !/text\/html/i.test(String(vr.headers.get('content-type') || '')) && Number(vr.headers.get('content-length') || 0) <= MAX_MEDIA_BYTES) {
          const buf = Buffer.from(await vr.arrayBuffer());
          if (buf.length > 15000 && buf.length <= MAX_MEDIA_BYTES) {
            const outFile = baseOut + '.mp4';
            fs.writeFileSync(outFile, buf);
            return { ok: true, file: outFile, method: 'html_extract' };
          }
        }
      }
    }
  }

  // 第 2 层：内置 yt-dlp 解析引擎（自动继承系统 VPN 代理 + FFmpeg 自动合流下载到本地 MP4）
  const yt = findYtdlpBinary(dataDir);
  if (yt.installed) {
    const proxyUrl = await resolveSystemProxyForUrl(session, url, allowSystemNetwork);
    onStep(`2/4 正在用内置解析引擎下载到本地 MP4${proxyUrl ? '（已自动接入系统代理）' : ''}…`);
    const yRes = await runYtdlp(yt.path, url, baseOut + '.mp4', { proxyUrl, ffmpegPath });
    if (yRes.ok) return { ok: true, file: yRes.file, method: 'yt-dlp' };
  }

  // 第 3 层：内置隐藏 Chromium 媒体流嗅探（下载到本地 MP4）
  if (BrowserWindow && session) {
    onStep('3/4 正在用内置隐藏浏览器嗅探视频流并下载到本地…');
    const sniff = await sniffVideoViaBrowser({ url, outFile: baseOut + '.mp4', BrowserWindow, session, allowSystemNetwork });
    if (sniff.ok) return { ok: true, file: sniff.file, method: 'browser_sniff' };
  }

  // 第 4 层：自动弹出内置下载窗，让用户登录一次或点播放后自动下载到本地并继续反推！
  if (allowInteractiveFallback && BrowserWindow && session) {
    const inter = await interactiveDownloadViaBrowser({ url, outFile: baseOut + '.mp4', BrowserWindow, session, allowSystemNetwork, onStep });
    if (inter.ok) return { ok: true, file: inter.file, method: 'interactive_download' };
  }

  if (!yt.installed) {
    throw new Error('该社交平台视频启用了分段加密，请点上方「⚡ 一键启用内置社媒解析引擎」（约 10 秒，免装任何外部软件），启用后即可直接粘贴 Facebook / TikTok / YouTube / Instagram 链接一键提词！');
  }
  throw new Error('未能从该链接下载到视频（可能链接已失效或受隐私保护），可手动保存 MP4 后点「选择本地视频」直接反推');
}

module.exports = {
  getPrivateYtdlpPath,
  findYtdlpBinary,
  installPrivateYtdlp,
  parseElectronProxyString,
  assertSafePublicHttpUrl,
  extractHtmlVideoUrl,
  fetchMediaFromUrl,
};
