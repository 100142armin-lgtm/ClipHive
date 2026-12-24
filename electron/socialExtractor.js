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

/** 一键下载官方单文件 yt-dlp 到软件私有 bin/ 目录（不污染系统，从此免外部软件直抓 1000+ 社交平台爆款视频） */
async function installPrivateYtdlp(dataDir, fetchFn = fetch) {
  const target = getPrivateYtdlpPath(dataDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const r = await fetchFn(YTDLP_RELEASE_URL);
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

function runYtdlp(binPath, rawUrl, outFile) {
  return new Promise((resolve) => {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    // 优先拉单个带音轨的 mp4（无需合并），其次任意最佳 mp4/b
    const args = [
      '-f', 'best[ext=mp4][filesize<60M]/best[ext=mp4]/b[ext=mp4]/b',
      '--no-playlist',
      '--no-warnings',
      '--socket-timeout', '20',
      '-o', outFile,
      '--',
      rawUrl,
    ];
    execFile(binPath, args, { timeout: 65000 }, (err, _stdout, stderr) => {
      if (!err && fs.existsSync(outFile) && fs.statSync(outFile).size > 2000) {
        return resolve({ ok: true, file: outFile });
      }
      // yt-dlp 有时会补加扩展名，扫一下同前缀文件
      const dir = path.dirname(outFile);
      const base = path.basename(outFile);
      try {
        const hit = fs.readdirSync(dir).find((n) => n.startsWith(base) && !n.endsWith('.part'));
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
      new Promise((r) => setTimeout(r, 15000)),
    ]);
    // 等待网页渲染并触发播放器加载视频流
    const end = Date.now() + 9000;
    while (Date.now() < end && candidates.length === 0) {
      await new Promise((r) => setTimeout(r, 800));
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
        const r = await ses.fetch(mediaUrl, { headers: { Referer: url } });
        if (!r.ok) continue;
        const ct = String(r.headers.get('content-type') || '');
        if (/text\/html/i.test(ct)) continue;
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > 25000) {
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

/** 从公开网页 HTML 中提取直链视频（如 Facebook browser_native_hd_url / og:video） */
function extractHtmlVideoUrl(html) {
  const s = String(html || '');
  const decodeEsc = (u) => String(u || '').replace(/\\u0026/gi, '&').replace(/\\\//g, '/').replace(/&amp;/gi, '&');
  const m = s.match(/"(?:browser_native_hd_url|browser_native_sd_url|playable_url_quality_hd|playable_url)"\s*:\s*"(https?:[^"]+)"/i)
    || s.match(/<meta[^>]+property=["']og:video(?::secure_url)?["'][^>]+content=["'](https?:[^"']+)["']/i);
  return m && m[1] ? decodeEsc(m[1]) : '';
}

/**
 * 三层全自动在线视频/图片提取器：
 * 1. 直链 / Google 云盘 / 公开 HTML 视频直链（1 秒）
 * 2. 内置 yt-dlp 解析引擎（支持 Facebook Reel / TikTok / YouTube / Instagram / X / B站 等 1000+ 平台）
 * 3. 内置隐藏 Chromium 媒体流嗅探（无需安装任何外部软件兜底）
 */
async function fetchMediaFromUrl({ rawUrl, dataDir, fetchFn = fetch, BrowserWindow = null, session = null, allowSystemNetwork = true }) {
  const url = String(rawUrl || '').trim();
  const gdMatch = url.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:[^#\s]*&)?id=)([a-zA-Z0-9_-]{15,})/i);
  const dlUrl = gdMatch ? `https://drive.google.com/uc?export=download&confirm=t&id=${gdMatch[1]}` : url;
  if (!/^https?:\/\//i.test(dlUrl)) throw new Error('请输入有效的 http/https 链接');

  const baseOut = path.join(dataDir, 'assets', `rev_dl_${Date.now()}`);
  fs.mkdirSync(path.dirname(baseOut), { recursive: true });

  // 第 1 层：直接请求（Google 云盘 / 直链 mp4/jpg / 公开 HTML 提取）
  const r = await fetchFn(dlUrl).catch(() => null);
  if (r && r.ok) {
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    if (!/text\/html/i.test(ct)) {
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length >= 1500) {
        const extFromCt = /video\/webm/.test(ct) ? '.webm' : /video\/quicktime/.test(ct) ? '.mov' : /video\//.test(ct) ? '.mp4' : /image\/png/.test(ct) ? '.png' : /image\/webp/.test(ct) ? '.webp' : /image\//.test(ct) ? '.jpg' : '';
        const extFromUrl = (url.split('?')[0].match(/\.(mp4|mov|webm|mkv|png|jpe?g|webp)$/i) || [])[0] || '';
        const outFile = baseOut + (extFromCt || extFromUrl || '.mp4');
        fs.writeFileSync(outFile, buf);
        return { ok: true, file: outFile, method: 'direct' };
      }
    } else {
      const html = await r.text().catch(() => '');
      const directVid = extractHtmlVideoUrl(html);
      if (directVid) {
        const vr = await fetchFn(directVid).catch(() => null);
        if (vr && vr.ok && !/text\/html/i.test(String(vr.headers.get('content-type') || ''))) {
          const buf = Buffer.from(await vr.arrayBuffer());
          if (buf.length > 15000) {
            const outFile = baseOut + '.mp4';
            fs.writeFileSync(outFile, buf);
            return { ok: true, file: outFile, method: 'html_extract' };
          }
        }
      }
    }
  }

  // 第 2 层：内置 yt-dlp 解析引擎（若已一键安装或系统已有，直接拿下 Facebook / YouTube / TikTok / Instagram）
  const yt = findYtdlpBinary(dataDir);
  if (yt.installed) {
    const yRes = await runYtdlp(yt.path, url, baseOut + '.mp4');
    if (yRes.ok) return { ok: true, file: yRes.file, method: 'yt-dlp' };
  }

  // 第 3 层：内置隐藏 Chromium 媒体流嗅探
  const sniff = await sniffVideoViaBrowser({ url, outFile: baseOut + '.mp4', BrowserWindow, session, allowSystemNetwork });
  if (sniff.ok) return { ok: true, file: sniff.file, method: 'browser_sniff' };

  if (!yt.installed) {
    throw new Error('该社交平台视频启用了分段加密，请点上方「⚡ 一键启用内置社媒解析引擎」（约 10 秒，免装任何外部软件），启用后即可直接粘贴 Facebook / TikTok / YouTube / Instagram 链接一键提词！');
  }
  throw new Error('未能从该链接抓取到视频（可能需要登录权限或链接已失效），可尝试先下载到本地后再选入');
}

module.exports = {
  getPrivateYtdlpPath,
  findYtdlpBinary,
  installPrivateYtdlp,
  extractHtmlVideoUrl,
  fetchMediaFromUrl,
};
