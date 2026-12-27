// 全 8 平台统一多账号防风控加固引擎（纯逻辑，零外部依赖，可单元测试）
// 1) 纯净桌面 Chrome User-Agent & Sec-CH-UA 清洗（零 Electron / ClipHive 标识泄露）
// 2) 同 IP 桶归一化 & 同 Google 邮箱跨产品并发桶归一化
// 3) 账号固定窗口尺寸微差（按账号 ID 确定性微调，稳定不跳变）
// 4) 拟人操作随机停顿、指针微偏移、分段输入节流 & 同 IP 错峰冷却（5~12s）
// 5) 全平台通用人机验证特征库（Cloudflare Turnstile / hCaptcha / reCAPTCHA / 字节滑块 / 谷歌异常流量）
// 6) Chromium WebRTC 防真实 IP 泄露参数 & 隐私权限拒绝白名单

const { GOOGLE_SHARED_PLATFORMS } = require('./platforms');

const WEBRTC_LEAK_GUARD_SWITCH = ['force-webrtc-ip-handling-policy', 'disable_non_proxied_udp'];

/** 自动拒绝可能用于跨账号硬件指纹关联的敏感浏览器权限 */
const BLOCKED_FINGERPRINT_PERMISSIONS = new Set([
  'geolocation',
  'usb',
  'hid',
  'serial',
  'midi',
  'midiSysex',
  'bluetooth',
  'idle-detection',
  'window-management',
]);

/** 构造与当前真实 Chromium 内核版本一致的纯净桌面 Chrome UA（彻底移除 Electron/ 与 ClipHive/ 痕迹） */
function buildCleanChromeUserAgent(rawUa = '', chromeVersion = '', platform = process.platform) {
  const s = String(rawUa || '').trim();
  if (s) {
    const cleaned = s
      .replace(/\s+ClipHive\/[^\s]+/gi, '')
      .replace(/\s+Electron\/[^\s]+/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (/Chrome\/\d+/i.test(cleaned)) return cleaned;
  }
  const ver = String(chromeVersion || (process.versions && process.versions.chrome) || '136.0.0.0').trim();
  const osPart = platform === 'darwin'
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : 'Windows NT 10.0; Win64; x64';
  return `Mozilla/5.0 (${osPart}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver} Safari/537.36`;
}

/** 清洗 Sec-CH-UA 请求头中的 Electron / ClipHive 品牌标识，保留真实 Chromium/Chrome 版本段 */
function sanitizeSecChUa(headerVal = '') {
  const s = String(headerVal || '').trim();
  if (!s) return s;
  const parts = s.split(',').map((p) => p.trim()).filter((p) => p && !/Electron|ClipHive/i.test(p));
  return parts.join(', ');
}

/** 归一化账号出口 IP 桶：填写了独立代理的各自成桶（可并行），未填代理的全部归为共用系统网络桶（同平台强制错峰串行） */
function normalizeIpBucket(acc) {
  const raw = String((acc && acc.proxy) || '').trim().toLowerCase();
  if (!raw) return 'system_shared';
  return `proxy:${raw.replace(/\/+$/, '')}`;
}

/** 归一化共享 Google 账号的身份桶：同一谷歌邮箱跨 Flow / Vids / Gemini 强制串行错峰，避免单谷歌号同时并发打爆风控 */
function normalizeGoogleIdentityBucket(acc) {
  if (!acc || !GOOGLE_SHARED_PLATFORMS.includes(acc.platform)) return '';
  const em = String(acc.email || '').trim().toLowerCase();
  return em ? `google_email:${em}` : '';
}

/** 稳定哈希（FNV-1a 32-bit） */
function hashString(str) {
  let h = 2166136261;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** 按账号 ID 生成固定且自然的桌面窗口尺寸（1140~1340 × 760~880），多账号窗口不千篇一律且单号跨次启动保持一致 */
function getAccountViewportSize(accountId) {
  const h = hashString(accountId || 'default');
  const wSteps = 11; // 1140, 1160, ..., 1340
  const hSteps = 7;  // 760, 780, ..., 880
  const width = 1140 + (h % wSteps) * 20;
  const height = 760 + (Math.floor(h / wSteps) % hSteps) * 20;
  return { width, height };
}

/** 拟人操作随机停顿毫秒数（默认 450ms ~ 1350ms） */
function humanDelayMs(minMs = 450, maxMs = 1350, rng = Math.random) {
  const lo = Math.max(0, Number(minMs) || 0);
  const hi = Math.max(lo, Number(maxMs) || lo);
  const r = typeof rng === 'function' ? rng() : Math.random();
  return Math.round(lo + (hi - lo) * Math.max(0, Math.min(1, r)));
}

/** 同 IP 同平台 / 同谷歌号跨产品轮询错峰间隔（默认 5s ~ 12s 随机抖动，避免 1 秒内换号硬撞风控） */
function sameIpStaggerMs(minMs = 5000, maxMs = 12000, rng = Math.random) {
  return humanDelayMs(minMs, maxMs, rng);
}

const humanSleep = (minMs = 450, maxMs = 1350) =>
  new Promise((resolve) => setTimeout(resolve, humanDelayMs(minMs, maxMs)));

/** 通用人机验证特征文本检测（覆盖全 8 平台：Cloudflare / hCaptcha / reCAPTCHA / 字节滑块 / 谷歌安全核验） */
const UNIVERSAL_CHALLENGE_RE = /verify you are human|confirm you are human|confirm you'?re not a robot|just a moment|checking your browser|unusual traffic|verify it'?s you|security verification|slide to verify|drag the slider|complete the puzzle|确认您是真人|确认您不是机器人|请完成安全验证|拖动滑块|滑动拼图|异常流量|验证您的身份|人机身份验证/i;

function isChallengeText(text = '') {
  return UNIVERSAL_CHALLENGE_RE.test(String(text || ''));
}

/** 注入页面执行的全平台只读人机验证探测脚本（绝不尝试绕过或点击验证，只读识别并立刻停手） */
const CHALLENGE_PROBE_SCRIPT = `(() => {
  try {
    const selectors = [
      'iframe[src*="challenges.cloudflare.com"]',
      '#cf-turnstile',
      'input[name="cf-turnstile-response"]',
      'iframe[src*="hcaptcha.com"]',
      'iframe[src*="google.com/recaptcha"]',
      '#captcha-form',
      '[id*="secsdk-captcha" i]',
      '[class*="captcha_verify" i]',
      '[class*="captcha-verify" i]',
      '[class*="verify-bar" i]'
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) {
        const r = el.getBoundingClientRect();
        if (r.width > 10 && r.height > 10) return { detected: true, kind: sel };
      }
    }
    const title = String(document.title || '');
    const body = (document.body ? document.body.innerText : '').slice(0, 1500);
    if (/just a moment|attention required|verify you are human|confirm you are human|unusual traffic|verify it'?s you|slide to verify|确认您是真人|请完成安全验证|拖动滑块|异常流量|验证您的身份/i.test(title + '\\n' + body)) {
      return { detected: true, kind: 'text_challenge' };
    }
    return { detected: false, kind: '' };
  } catch {
    return { detected: false, kind: '' };
  }
})()`;

/** 统计某个平台池内共享同一 IP 桶的启用账号峰值（用于 UI 风险提示，全 8 平台一视同仁） */
function getPlatformSharedIpStats(accounts = [], platformId = '') {
  const counts = new Map();
  for (const a of accounts) {
    if (!a || a.platform !== platformId || !a.enabled) continue;
    const b = normalizeIpBucket(a);
    counts.set(b, (counts.get(b) || 0) + 1);
  }
  let maxSameIp = 0;
  let sharedSystemCount = counts.get('system_shared') || 0;
  for (const n of counts.values()) if (n > maxSameIp) maxSameIp = n;
  return { maxSameIp, sharedSystemCount, distinctBuckets: counts.size };
}

module.exports = {
  WEBRTC_LEAK_GUARD_SWITCH,
  BLOCKED_FINGERPRINT_PERMISSIONS,
  UNIVERSAL_CHALLENGE_RE,
  CHALLENGE_PROBE_SCRIPT,
  buildCleanChromeUserAgent,
  sanitizeSecChUa,
  normalizeIpBucket,
  normalizeGoogleIdentityBucket,
  getAccountViewportSize,
  humanDelayMs,
  sameIpStaggerMs,
  humanSleep,
  isChallengeText,
  getPlatformSharedIpStats,
};
