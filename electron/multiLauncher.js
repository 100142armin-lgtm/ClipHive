const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// 原生一键多开无痕浏览器启动器（参考 incognito-multi-launcher 设计）
// 特点：调用本机真实 Chrome / Edge / Brave + 独立临时 --user-data-dir + --incognito + 九宫格排布 + 关闭自动删除临时数据

const PRESETS = [
  { id: 'muse', name: 'Muse AI 注册/登录', url: 'https://muse.ai/' },
  { id: 'google_signup', name: 'Google 新号注册（Flow/Vids/Gemini 三合一通用）', url: 'https://accounts.google.com/signup' },
  { id: 'flow', name: 'Google Flow', url: 'https://flow.google.com/' },
  { id: 'vids', name: 'Google Vids', url: 'https://vids.new' },
  { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com/app' },
  { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' },
  { id: 'dreamina', name: 'Dreamina (即梦国际) 注册/登录', url: 'https://dreamina.capcut.com/ai-tool/home' },
  { id: 'dola', name: 'Dola (Seedance) 注册/登录', url: 'https://www.dola.com/chat/' },
  { id: 'vidu', name: 'Vidu 注册/登录', url: 'https://www.vidu.com/' },
];

const activeSessions = new Set();

/** 检测 Windows / macOS 本机已安装的 Chromium 系浏览器 */
function detectBrowsers() {
  if (process.platform === 'darwin') {
    const macSpecs = [
      { id: 'chrome', name: 'Google Chrome', paths: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')] },
      { id: 'edge', name: 'Microsoft Edge', paths: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'] },
      { id: 'brave', name: 'Brave', paths: ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'] },
    ];
    return macSpecs.map((b) => ({ id: b.id, name: b.name, exe: b.paths.find((p) => p && fs.existsSync(p)) })).filter((b) => b.exe);
  }
  const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
  const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || '';
  const specs = [
    {
      id: 'chrome',
      name: 'Google Chrome',
      paths: [
        path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        local && path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ],
    },
    {
      id: 'edge',
      name: 'Microsoft Edge',
      paths: [
        path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        local && path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ],
    },
    {
      id: 'brave',
      name: 'Brave',
      paths: [
        path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
        path.join(pf86, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
        local && path.join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      ],
    },
  ];
  const found = [];
  for (const b of specs) {
    const exe = b.paths.find((p) => p && fs.existsSync(p));
    if (exe) found.push({ id: b.id, name: b.name, exe });
  }
  return found;
}

/** 过滤合法的 http/https 网址，拒绝以 `-` 开头的字符串以防启动参数注入 */
function sanitizeUrls(urls) {
  const out = [];
  for (const raw of urls || []) {
    const s = String(raw || '').trim();
    if (!s || s.startsWith('-')) continue;
    if (/^https?:\/\/\S+$/i.test(s)) out.push(s);
  }
  return out;
}

/** 按主屏可用工作区计算网格/九宫格坐标（1~9 窗自动平铺，超出 9 窗微移叠放） */
function computeGrid(count, area = { x: 0, y: 0, width: 1920, height: 1040 }) {
  const n = Math.max(1, Math.min(18, Number(count) || 1));
  const cols = n === 1 ? 1 : n <= 4 ? 2 : 3;
  const rows = n <= 2 ? 1 : n <= 6 ? 2 : 3;
  const cellW = Math.max(320, Math.floor(area.width / cols));
  const cellH = Math.max(240, Math.floor(area.height / rows));
  const rects = [];
  for (let i = 0; i < n; i++) {
    const page = Math.floor(i / 9);
    const idx = i % 9;
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const offset = page * 28;
    const w = n === 1 ? Math.min(1180, area.width - 80) : cellW;
    const h = n === 1 ? Math.min(820, area.height - 60) : cellH;
    const x = n === 1 ? area.x + Math.floor((area.width - w) / 2) : area.x + col * cellW + offset;
    const y = n === 1 ? area.y + Math.floor((area.height - h) / 2) : area.y + row * cellH + offset;
    rects.push({ x, y, width: w, height: h });
  }
  return rects;
}

/** Chromium 默认缩放系数：zoomPct=80 -> log(0.8)/log(1.2) */
function chromeZoomLevel(zoomPct) {
  const z = Math.max(0.4, Math.min(1.5, (Number(zoomPct) || 80) / 100));
  return Math.log(z) / Math.log(1.2);
}

/** 一键多开独立无痕浏览器窗口 */
function launchMulti({ browserId, count = 2, urls = [], zoomPct = 80, proxies = [], workArea }) {
  const browsers = detectBrowsers();
  if (!browsers.length) throw new Error('未在电脑上检测到 Chrome / Edge / Brave 浏览器');
  const browser = browsers.find((b) => b.id === browserId) || browsers[0];
  const safeUrls = sanitizeUrls(urls);
  if (!safeUrls.length) throw new Error('请至少选择一个平台入口或输入合法的 http/https 网址');

  const n = Math.max(1, Math.min(9, Number(count) || 1));
  const rects = computeGrid(n, workArea);
  const cleanProxies = (proxies || []).map((p) => String(p || '').trim()).filter((p) => p && !p.startsWith('-'));
  const zoom = chromeZoomLevel(zoomPct);
  const launched = [];

  for (let i = 0; i < n; i++) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cliphive-incog-${i + 1}-`));
    const defDir = path.join(dir, 'Default');
    fs.mkdirSync(defDir, { recursive: true });
    // 写入默认页面缩放（与 incognito-multi-launcher 同原理）
    fs.writeFileSync(
      path.join(defDir, 'Preferences'),
      JSON.stringify({ partition: { default_zoom_level: { x: zoom } }, browser: { has_seen_welcome_page: true } }),
    );

    const r = rects[i];
    const args = [
      `--user-data-dir=${dir}`,
      '--incognito',
      '--no-first-run',
      '--no-default-browser-check',
      `--window-position=${r.x},${r.y}`,
      `--window-size=${r.width},${r.height}`,
    ];
    if (cleanProxies.length) {
      args.push(`--proxy-server=${cleanProxies[i % cleanProxies.length]}`);
    }
    args.push(...safeUrls);

    const proc = spawn(browser.exe, args, { detached: false, stdio: 'ignore' });
    const entry = { proc, dir };
    activeSessions.add(entry);
    const cleanup = () => {
      activeSessions.delete(entry);
      setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }, 1200);
    };
    proc.on('exit', cleanup);
    proc.on('error', cleanup);
    launched.push({ index: i + 1, pid: proc.pid, proxy: cleanProxies.length ? cleanProxies[i % cleanProxies.length] : '系统网络' });
  }

  return { ok: true, browser: browser.name, count: launched.length, launched };
}

function cleanupAll() {
  for (const s of [...activeSessions]) {
    try { s.proc.kill(); } catch { /* ignore */ }
    try { fs.rmSync(s.dir, { recursive: true, force: true }); } catch { /* ignore */ }
    activeSessions.delete(s);
  }
}

module.exports = { PRESETS, detectBrowsers, sanitizeUrls, computeGrid, chromeZoomLevel, launchMulti, cleanupAll };
