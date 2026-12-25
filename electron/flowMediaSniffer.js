const fs = require('fs');
const path = require('path');

/**
 * Google Flow 成片直链嗅探器（借鉴 FlowCue 的接口级拦截思路，但改用 CDP Network 事件，
 * 不改写页面 fetch/XHR，不受 Trusted Types 影响）。
 *
 * 用途：UI 下载按钮找不到 / 点不动 / 下载事件没触发时，直接用带完整签名的
 * flow-content.google 直链兜底下载成片，彻底摆脱 Flow 前端改版的影响。
 */

/** 深度反转义 BoQ / JSON 转义文本（\\u003d、\\u0026、\\/ 等） */
function unescapeBoQ(text) {
  if (typeof text !== 'string' || !text) return '';
  let res = text;
  for (let i = 0; i < 3; i++) {
    res = res
      .replace(/\\+u002f/gi, '/')
      .replace(/\\+u0026/gi, '&')
      .replace(/\\+u003d/gi, '=')
      .replace(/\\+u0022/gi, '"')
      .replace(/\\+u003c/gi, '<')
      .replace(/\\+u003e/gi, '>')
      .replace(/\\+\//g, '/')
      .replace(/\\+"/g, '"');
  }
  return res;
}

/** 官方展示页 / 公共样例素材，绝不当成用户成片 */
function isStaticShowcaseAsset(url) {
  if (!url || typeof url !== 'string') return true;
  const u = url.toLowerCase();
  return u.includes('/website/flow/')
    || u.includes('/flow_camera/')
    || u.includes('/showcase/')
    || u.includes('gstatic.com')
    || u.includes('recaptcha')
    || /(?:^|\/)(?:left|right|center|high)\.mp4/.test(u);
}

/** flow-content.google 直链必须带完整 CDN 签名（Expires + Signature），否则下下来会是一段 XML 报错 */
function isCompleteSignedFlowUrl(url) {
  try {
    const p = new URL(url);
    if (p.hostname !== 'flow-content.google') return false;
    return Boolean(p.searchParams.get('Expires')) && Boolean(p.searchParams.get('Signature'));
  } catch {
    return false;
  }
}

/** 识别一条网络请求/响应是否为可下载的成片：返回 'video' | 'image' | '' */
function classifyFlowMediaUrl(url, mimeType = '') {
  if (!url || typeof url !== 'string') return '';
  if (isStaticShowcaseAsset(url)) return '';
  let p;
  try { p = new URL(url); } catch { return ''; }
  const mime = String(mimeType || '').toLowerCase();
  if (p.hostname === 'flow-content.google') {
    if (!isCompleteSignedFlowUrl(url)) return '';
    if (p.pathname.startsWith('/video/')) return 'video';
    if (p.pathname.startsWith('/image/')) return 'image';
    return '';
  }
  // 其它 Google 媒体域名：必须响应 MIME 明确是视频才算
  if (/^video\//.test(mime) && /(?:^|\.)(?:googleusercontent\.com|googlevideo\.com|storage\.googleapis\.com)$/.test(p.hostname)) {
    return 'video';
  }
  return '';
}

/** 用不含查询签名的 host+path 作为去重键（同一素材每次请求签名都不同） */
function mediaKey(url) {
  try {
    const p = new URL(url);
    return `${p.hostname}${p.pathname}`;
  } catch {
    return String(url);
  }
}

class FlowMediaSniffer {
  /** @param page MuseWebPage 实例（需有 cdp() 方法与 wc.debugger） */
  constructor(page) {
    this.page = page;
    this.seen = new Map(); // key -> { url, kind, at }
    this.baseline = new Set();
    this.started = false;
    this._onMsg = (_ev, method, params) => {
      try {
        if (method === 'Network.responseReceived' && params && params.response) {
          this.consider(params.response.url, params.response.mimeType);
        } else if (method === 'Network.requestWillBeSent' && params && params.request) {
          this.consider(params.request.url, '');
        }
      } catch { /* ignore */ }
    };
  }

  async start() {
    if (this.started) return;
    try {
      await this.page.cdp('Network.enable');
      this.page.wc.debugger.on('message', this._onMsg);
      this.started = true;
    } catch { /* 嗅探失败不影响主流程 */ }
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    try { this.page.wc.debugger.removeListener('message', this._onMsg); } catch { /* ignore */ }
    try { this.page.cdp('Network.disable').catch(() => {}); } catch { /* ignore */ }
  }

  consider(url, mimeType = '', now = Date.now()) {
    const kind = classifyFlowMediaUrl(url, mimeType);
    if (!kind) return false;
    const key = mediaKey(url);
    const prev = this.seen.get(key);
    // 同一素材保留最新签名的 URL，首次出现时间保持不变
    this.seen.set(key, { url, kind, at: prev ? prev.at : now, key });
    return true;
  }

  /** 提交生成前调用：把此刻之前已出现的素材全部标记为「旧素材」 */
  markBaseline() {
    this.baseline = new Set(this.seen.keys());
  }

  /** 取最新一条「提交后才首次出现」的成片直链 */
  latest(kind = 'video', sinceMs = 0) {
    let best = null;
    for (const [key, v] of this.seen.entries()) {
      if (v.kind !== kind || this.baseline.has(key) || v.at < sinceMs) continue;
      if (!best || v.at >= best.at) best = v;
    }
    return best ? best.url : '';
  }
}

/** 直链下载落盘（带真实 Referer 防 CDN 403，且校验完整性拒绝 XML/HTML 报错页与空文件） */
async function downloadDirect({ url, destFile, fetchFn = fetch, minBytes = 20000, referer = 'https://flow.google.com/' }) {
  if (!url || !/^https:\/\//i.test(url)) throw new Error('直链地址无效');
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  const headers = {};
  if (referer) {
    headers.Referer = referer;
    try { headers.Origin = new URL(referer).origin; } catch { /* ignore */ }
  }
  const r = await fetchFn(url, { headers, credentials: 'include' });
  if (!r || !r.ok) throw new Error(`直链下载失败 (HTTP ${r ? r.status : 'unknown'})`);
  const ct = String((r.headers && r.headers.get ? r.headers.get('content-type') : '') || '').toLowerCase();
  if (/text\/|xml|json|html/.test(ct)) throw new Error('直链返回的不是媒体文件（签名可能已过期）');
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < minBytes) throw new Error(`直链文件异常偏小（${buf.length} 字节）`);
  const tmp = destFile + '.downloading';
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, destFile);
  return destFile;
}

module.exports = {
  unescapeBoQ,
  isStaticShowcaseAsset,
  isCompleteSignedFlowUrl,
  classifyFlowMediaUrl,
  mediaKey,
  FlowMediaSniffer,
  downloadDirect,
};
