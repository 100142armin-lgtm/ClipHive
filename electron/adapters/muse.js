const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { MuseWebPage } = require('./museWebPage');
const ffmpegMgr = require('../ffmpegManager');
const { assertSafePublicHttpUrl } = require('../socialExtractor');

// Muse (https://muse.ai) 真实网页适配器
// 选择器与用量解析参考开源项目 new-muse / muse2api (MIT License)

const MUSE = {
  origin: 'https://muse.ai',
  home: 'https://muse.ai/',
  newThread: 'https://muse.ai/thread/new',
};

const SEL = {
  textarea: 'textarea',
  hydration: '[data-hatch-shell-hydration-state]',
  composerOverlay: '[data-testid="hatch-composer-placeholder-overlay"]',
  fileInput: 'input[type="file"]',
  stop: '[data-testid="hatch-composer-stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止"]',
  attachment: '[data-testid^="hatch-chat-attachment-presentation-"]',
  agentMedia: 'div[class*="hatch-agent-bubble-bg"] img, div[class*="hatch-agent-bubble-bg"] video',
  agentBubble: 'div[class*="hatch-agent-bubble-bg"]',
  userBubbleExclude: 'form, [class*=chat-user-bubble], [class*="group/msg"]',
  settingsDock: '[data-testid="hatch-dock-more"]',
  menuItem: '[role=menuitem]',
  dialog: '[role=dialog],[aria-modal=true]',
  loginInput: 'input[aria-label="Mobile number or email"], input[type="password"]',
  uploadMark: 'data-cliphive-upload',
};

const TEXT = {
  quota: /out of credits|usage limit|limit reached|token limit|weekly limit (?:reached|hit)|you've reached your|once the limit resets|limit resets|额度不足|积分不足|达到[^\n]{0,16}上限|已达[^\n]{0,16}上限|达上限|额度(?:已|仍)?满|额度用完|视频生成(?:数量|额度)[^\n]{0,10}(?:上限|已满|仍满)|近\s*7\s*天[^\n]{0,20}(?:上限|已满|仍满)/i,
  policyRefusal: /\bpolic(?:y|ies)\b|guideline|\bviolat|inappropriate|harmful|sexually|explicit content|blocked by (?:the )?(?:image|video|media|content)?\s*(?:tool'?s?\s*)?safety\s*(?:check|filter|system)|safety\s*(?:check|filter|system)\b|content\s*(?:filter|moderation)|cannot\s+(?:generate|create)\s+(?:this|that)\s+(?:image|video)|违规|不符合政策|无法生成此类|安全审核|安全检查|内容过滤/i,
  providerError: /\bupstream\b|\bINTERNAL\b|bad gateway|gateway time-?out|service (?:is |was )?(?:temporarily |currently )?(?:unavailable|down|overloaded)|\boverloaded\b|internal (?:server )?error|something went wrong|服务(?:暂时)?不可用|内部错误/i,
  mediaReport: /\.(?:webp|png|jpe?g|mp4|webm)\b|imagine_media|deliverable|generated\s+.*(?:image|video)|artifact|here(?:'|’)s your (?:video|clip|image)|your (?:video|clip) is ready|视频已生成|这是你的视频|做好了|已生成|生成完成/i,
  mediaOffer: /want me to (?:animate|bring (?:it|this) to life|turn (?:it|this) into)|\banimate (?:it|this)\b/i,
  removeAttachment: 'remove\\s*attachment|移除附件|删除附件',
  send: '发送|send',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 判定是否为 Muse 吉祥物/思考头像加载动画（1:1 方形且 <= 5.5 秒，或超小方形动画） */
function isLikelyMascotVideo(meta) {
  if (!meta || !meta.width || !meta.height) return false;
  const maxDim = Math.max(meta.width, meta.height);
  const ratioDiff = Math.abs(meta.width - meta.height) / maxDim;
  const isSquare = ratioDiff < 0.08;
  return isSquare && (meta.duration <= 5.5 || maxDim <= 320);
}

/** 用 ffprobe / 内置 ffmpeg 探测已下载视频的真实宽高与时长（零黑框，无系统 ffprobe 时自动回退内置 ffmpeg） */
function probeVideoMeta(file, ffprobeBin = '') {
  const probeViaFfmpeg = () => new Promise((resolve) => {
    try {
      const p = spawn(ffmpegMgr.getFfmpegBin(), ['-hide_banner', '-i', file], { windowsHide: true });
      let err = '';
      p.stderr.on('data', (c) => { if (err.length < 16000) err += c; });
      p.on('error', () => resolve(null));
      p.on('close', () => resolve(ffmpegMgr.parseFfmpegProbeStderr(err)));
    } catch { resolve(null); }
  });
  const exe = ffprobeBin || ffmpegMgr.getFfprobeBin();
  if (!exe) return probeViaFfmpeg();
  return new Promise((resolve) => {
    try {
      const p = spawn(exe, ['-v', 'error', '-show_entries', 'stream=width,height,codec_type:format=duration', '-of', 'json', file], { windowsHide: true });
      let out = '';
      p.stdout.on('data', (c) => (out += c));
      p.on('error', () => probeViaFfmpeg().then(resolve));
      p.on('close', (code) => {
        if (code !== 0) return probeViaFfmpeg().then(resolve);
        try {
          const j = JSON.parse(out);
          const v = (j.streams || []).find((s) => s.codec_type === 'video' && s.width > 0 && s.height > 0);
          const dur = Number(j.format && j.format.duration) || 0;
          resolve(v ? { width: v.width, height: v.height, duration: dur } : null);
        } catch { probeViaFfmpeg().then(resolve); }
      });
    } catch { probeViaFfmpeg().then(resolve); }
  });
}

/** 解析 Muse 词元数量（如 "5B tokens left" / "剩余 8.5 亿个词元" / "500 万"） */
function parseTokenAmount(label) {
  if (typeof label !== 'string') return null;
  const m = /(\d+(?:[.,]\d+)*)\s*([kmbt]\b|[万萬亿億])?/i.exec(label.normalize('NFKC'));
  if (!m) return null;
  const raw = m[1];
  const unit = (m[2] || '').toLowerCase();
  const num = /^\d{1,3}(?:,\d{3})+$/.test(raw) ? Number(raw.replace(/,/g, '')) : Number(raw.replace(',', '.'));
  if (!Number.isFinite(num) || num < 0) return null;
  const mult = unit === 'k' ? 1e3 : unit === 'm' ? 1e6 : unit === 'b' ? 1e9 : unit === 't' ? 1e12 : (unit === '万' || unit === '萬') ? 1e4 : (unit === '亿' || unit === '億') ? 1e8 : 1;
  return Math.round(num * mult);
}

/** 解析 Muse 设置 -> 使用情况弹窗文本（兼容英文与简/繁体中文） */
function parseQuotaText(text, now = Date.now()) {
  let lines = String(text || '').normalize('NFKC').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const usageHeaders = ['usage', '使用情况', '使用情況', '用量'];
  const langHeaders = ['language', '语言', '語言', 'appearance', '外观', '外觀'];
  const start = lines.findIndex((l) => usageHeaders.includes(l.toLowerCase()));
  if (start >= 0) lines = lines.slice(start + 1);
  const end = lines.findIndex((l) => langHeaders.includes(l.toLowerCase()));
  if (end >= 0) lines = lines.slice(0, end);

  const parts = lines.flatMap((l) => l.split(/\s*[·•|]\s*/)).filter(Boolean);
  const plan = parts.find((l) => /\b(?:free|plus|pro|max|team|enterprise)\s*plan\b|免费版|免費版|专业版|專業版|高级版/i.test(l)) || '';
  const extraAt = parts.findIndex((l) => /additional\s+(?:usage|tokens?)|extra\s+(?:usage|tokens?)|额外的使用额度|額外的使用額度|额外额度|额外词元/i.test(l));
  const weekly = extraAt >= 0 ? parts.slice(0, extraAt) : parts;
  const weeklyText = weekly.join('\n');

  const resetM =
    /(?:resets?\s+(?:on\s+)?|renews?\s+(?:on\s+)?)([a-z]{3,9}\.?\s+\d{1,2}(?:,?\s*\d{4})?|\d{1,2}\s+[a-z]{3,9}\.?)/i.exec(weeklyText) ||
    /(?:重置时间|重置時間|将于|將於|重置于|重置於)[：:\s]*(\d{1,2}\s*月\s*\d{1,2}\s*[日号號]?|\d{4}[/-]\d{1,2}[/-]\d{1,2})/i.exec(weeklyText);
  const resetsOn = resetM ? resetM[1].trim() : '';

  const findPct = (arr) => {
    for (const l of arr) {
      const m = /(\d{1,3})\s*%\s*(?:used|已用)?/i.exec(l) || /(?:已使用|已用)\s*(\d{1,3})\s*%/i.exec(l);
      if (m) {
        const v = Number(m[1]);
        if (Number.isFinite(v) && v >= 0 && v <= 100) return v;
      }
    }
    return null;
  };

  const usedPercent = findPct(weekly);
  let additional = null;
  if (extraAt >= 0) {
    const rest = parts.slice(extraAt + 1);
    const stopIdx = rest.findIndex((l) => /^(?:upgrade|manage subscription|buy (?:more|additional)|升级|升級|购买|購買)/i.test(l));
    const extraLines = [parts[extraAt], ...(stopIdx >= 0 ? rest.slice(0, stopIdx) : rest)];
    const extraText = extraLines.join('\n');
    const leftM =
      /([\d.,]+\s*[KMBT]?\s*tokens?\s*left)/i.exec(extraText) ||
      /((?:剩余|剩餘)\s*[\d.,]+\s*[KMBT万萬亿億]?\s*(?:个|個)?\s*(?:词元|詞元|代币|代幣|积分|積分|tokens?)?)/i.exec(extraText);
    const expiryM = /(never\s+expires?|(?:从|從|永)?不(?:过|過)期)/i.exec(extraText);
    const leftLabel = leftM ? leftM[1].trim() : '';
    additional = {
      usedPercent: findPct(extraLines),
      remainingLabel: leftLabel,
      remainingApprox: leftLabel ? parseTokenAmount(leftLabel) : null,
      expiryLabel: expiryM ? expiryM[1].trim() : '',
    };
  }

  // 计算调度器可用的等效剩余分数（0-100）：如果周额度已满但有额外词元，仍保留可用分数 50
  let credits = 0;
  if (usedPercent !== null) {
    credits = Math.max(0, 100 - usedPercent);
    const hasExtra = additional && ((additional.remainingApprox !== null && additional.remainingApprox > 0) || (additional.usedPercent !== null && additional.usedPercent < 100));
    if (credits === 0 && hasExtra) credits = 50;
  }

  return { plan, usedPercent, resetsOn, additional, credits, readAt: now };
}

function buildMusePrompt(stage, shot, aspectRatio = '9:16') {
  const isPortrait = aspectRatio !== '16:9';
  const ratioRule = isPortrait
    ? 'Strict 9:16 vertical portrait aspect ratio (tall phone frame, do NOT output horizontal 16:9 landscape).'
    : 'Strict 16:9 horizontal widescreen aspect ratio.';
  if (stage === 'image') {
    const base = shot.imagePrompt || shot.videoPrompt || '';
    const withRatio = /9:16|16:9|vertical|portrait|landscape/i.test(base) ? base : `${base}. ${ratioRule}`;
    return shot.sourceImage
      ? `Edit the attached image: ${withRatio}`
      : `Generate an image: ${withRatio}`;
  }
  const p = shot.videoPrompt || shot.imagePrompt || '';
  const pWithRatio = /9:16|16:9|vertical|portrait|landscape/i.test(p) ? p : `${p}. ${ratioRule}`;
  const hasDual = Boolean(shot.useTailFrame && shot.sourceImage && shot.anchorImage && shot.anchorImage !== shot.sourceImage && fs.existsSync(shot.anchorImage));
  if (hasDual) {
    return `Animate into a seamless continuation short video. Use the FIRST attached image as the exact starting frame, and strictly preserve the exact same character face, hair, clothing, and identity shown in the SECOND reference anchor image: ${pWithRatio}`;
  }
  return shot.sourceImage
    ? `Animate the attached image into a short video, using it as the first frame: ${pWithRatio}`
    : `Generate a short video: ${pWithRatio}`;
}

async function waitReady(page, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = await page.eval(`(() => {
      const ta = document.querySelector(${JSON.stringify(SEL.textarea)});
      const h = document.querySelector(${JSON.stringify(SEL.hydration)});
      const body = document.body ? document.body.innerText : '';
      return {
        ready: document.readyState === 'complete' && !!ta && !ta.disabled && (!h || h.getAttribute('data-hatch-shell-hydration-state') === 'hydrated') && !body.includes('Connecting...'),
        login: !ta && (!!document.querySelector(${JSON.stringify(SEL.loginInput)}) || /log in or create an account|sign in|登录/i.test(body.slice(0, 1200))),
      };
    })()`).catch(() => ({ ready: false, login: false }));
    if (st.ready) return 'ready';
    if (st.login) return 'login';
    await sleep(600);
  }
  return 'timeout';
}

async function checkSession(win) {
  const page = new MuseWebPage(win.webContents);
  if (!page.url().startsWith(MUSE.origin)) {
    await page.load(MUSE.newThread, 45000);
  }
  const st = await waitReady(page, 20000);
  if (st === 'ready') return { loggedIn: true };
  // 尝试识别单账号“记住我”页面并自动点一次“Log in”（绝不碰表单/验证码）
  const resumed = await page.eval(`(() => {
    const visible = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
    const hasForm = Array.from(document.querySelectorAll('input[type="password"], input[type="email"], input[autocomplete="one-time-code"]')).some(visible);
    if (hasForm) return false;
    const btn = Array.from(document.querySelectorAll('button,[role=button]')).find((b) => visible(b) && !b.disabled && !b.closest('header,nav') && /^(log in|登录|登入)$/i.test(String(b.innerText || '').trim()));
    if (btn) { btn.click(); return true; }
    return false;
  })()`).catch(() => false);
  if (resumed) {
    const st2 = await waitReady(page, 25000);
    if (st2 === 'ready') return { loggedIn: true };
  }
  return { loggedIn: false };
}

async function readQuota(win) {
  const page = new MuseWebPage(win.webContents);
  const sess = await checkSession(win);
  if (!sess.loggedIn) throw new Error('LOGIN_EXPIRED');

  const clickByLabel = async (script) => {
    const pt = await page.eval(script);
    if (!pt) return false;
    await page.clickAt(pt.x, pt.y);
    return true;
  };

  try {
    await page.pressEscape().catch(() => {});
    await sleep(250);
    const openedDock = await clickByLabel(`(() => {
      const visible = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
      const labels = ['Settings', 'More', '设置', '設定', '更多', 'Account', '账号'];
      const b = Array.from(document.querySelectorAll(${JSON.stringify(SEL.settingsDock)})).find(visible)
        || Array.from(document.querySelectorAll('button,[role=button]')).find((e) => visible(e) && labels.includes((e.getAttribute('aria-label') || '').trim()));
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`);
    if (!openedDock) throw new Error('未找到 Muse 设置入口按钮');
    await sleep(600);

    await clickByLabel(`(() => {
      const visible = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
      const labels = ['Settings', 'Usage', '设置', '設定', '使用情况', '用量'];
      const exact = (e) => labels.includes((e.textContent || '').trim());
      const b = Array.from(document.querySelectorAll(${JSON.stringify(SEL.menuItem)})).find((e) => visible(e) && (exact(e) || Array.from(e.querySelectorAll('span,div')).some(exact)))
        || Array.from(document.querySelectorAll('[role=menu] button,[role=menu] span,[role=menu] div')).find((e) => visible(e) && exact(e));
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`);

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const txt = await page.eval(`(() => {
        const visible = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
        const d = Array.from(document.querySelectorAll(${JSON.stringify(SEL.dialog)})).find(visible);
        return d ? (d.innerText || '') : '';
      })()`).catch(() => '');
      const parsed = parseQuotaText(txt);
      if (parsed.usedPercent !== null) {
        await sleep(600);
        const txt2 = await page.eval(`(() => {
          const visible = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
          const d = Array.from(document.querySelectorAll(${JSON.stringify(SEL.dialog)})).find(visible);
          return d ? (d.innerText || '') : '';
        })()`).catch(() => '');
        const parsed2 = parseQuotaText(txt2);
        const finalQ = parsed2.usedPercent !== null ? parsed2 : parsed;
        // 趁设置弹窗开着，顺手提取 Muse 账号真实头像与昵称（同时扫描弹窗与侧边栏账户区，排除对话正文 AI 生成图）
        const prof = await page.eval(`(() => {
          let displayName = '';
          const avatarUrls = [];
          const visible = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
          const dlg = Array.from(document.querySelectorAll(${JSON.stringify(SEL.dialog)})).find(visible);
          const scanRoots = [dlg, document.querySelector('nav, aside, [data-testid="hatch-dock-more"]'), document.body].filter(Boolean);
          for (const root of scanRoots) {
            for (const i of Array.from(root.querySelectorAll('img'))) {
              if (i.closest && i.closest('div[class*="hatch-agent-bubble-bg"], article')) continue;
              const r = i.getBoundingClientRect();
              const s = i.currentSrc || i.src || '';
              if (r.width >= 18 && r.width <= 120 && Math.abs(r.width - r.height) <= 16 && /^https?:|^data:image\\//i.test(s) && !/^data:image\\/svg/i.test(s) && !/logo|favicon|emoji|mascot/i.test(s + ' ' + (i.alt || ''))) {
                if (!avatarUrls.includes(s)) avatarUrls.push(s);
              }
            }
          }
          const lines = ((dlg && dlg.innerText) || '').split(/\\r?\\n/).map((l) => l.trim()).filter(Boolean);
          const emailIdx = lines.findIndex((l) => /@/.test(l));
          if (emailIdx > 0 && lines[emailIdx - 1].length >= 2 && lines[emailIdx - 1].length <= 32 && !/设置|setting|account|账号|账户|使用情况|usage|profile/i.test(lines[emailIdx - 1])) {
            displayName = lines[emailIdx - 1];
          }
          return { displayName, avatarUrl: avatarUrls[0] || '', avatarUrls };
        })()`).catch(() => null);
        if (prof && (prof.displayName || prof.avatarUrl || (prof.avatarUrls && prof.avatarUrls.length))) finalQ._profile = prof;
        return finalQ;
      }
      await sleep(300);
    }
    throw new Error('未能读取到 Muse 使用情况百分比');
  } finally {
    await page.pressEscape().catch(() => {});
  }
}

async function downloadFromPage(page, url, destFile) {
  const cleanUrl = String(url || '').trim();
  if (!/^blob:/i.test(cleanUrl)) assertSafePublicHttpUrl(cleanUrl);
  const res = await page.eval(`(async (u) => {
    const c = new AbortController();
    const tm = setTimeout(() => c.abort(), 180000);
    try {
      const r = await fetch(u, { signal: c.signal, credentials: 'include' });
      if (!r.ok) return { ok: false, err: 'HTTP ' + r.status };
      const ct = (r.headers.get('content-type') || '').toLowerCase();
      if (/text\\/|html|json|xml/.test(ct)) return { ok: false, err: 'invalid content-type ' + ct };
      const b = await r.blob();
      if (b.size > 150 * 1024 * 1024) return { ok: false, err: 'file too large' };
      const a = new Uint8Array(await b.arrayBuffer());
      let s = '';
      for (let i = 0; i < a.length; i += 65536) s += String.fromCharCode.apply(null, a.subarray(i, i + 65536));
      return { ok: true, mime: b.type || '', size: b.size, b64: btoa(s) };
    } catch (e) { return { ok: false, err: String(e) }; } finally { clearTimeout(tm); }
  })(${JSON.stringify(cleanUrl)})`, 185000);
  if (!res || !res.ok || !res.b64) throw new Error((res && res.err) || '下载媒体失败');
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  fs.writeFileSync(destFile, Buffer.from(res.b64, 'base64'));
  return destFile;
}

async function generate({ win, account, stage, shot, dataDir, aspectRatio = '9:16', onStep = () => {}, isCancelled = () => false }) {
  const page = new MuseWebPage(win.webContents);
  const markStep = (t) => { try { onStep(t); } catch { /* ignore */ } };

  markStep('1/5 打开 Muse 对话');
  await page.load(MUSE.newThread, 45000);
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
  const readyState = await waitReady(page, 45000);
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
  if (readyState === 'login') return { ok: false, code: 'LOGIN_EXPIRED', message: 'Muse 登录态已失效，请重新登录' };
  if (readyState !== 'ready') return { ok: false, code: 'ERROR', message: 'Muse 对话页面加载超时' };

  // 1. 如有参考首帧图（云盘原图或上一段尾帧图），通过 CDP 精准注入到输入框对应的 file input（尾帧续写时同时附带人物锚点原图实现双图锁脸！）
  if (shot.sourceImage && fs.existsSync(shot.sourceImage)) {
    markStep('2/5 上传参考原图');
    const uploadFiles = [shot.sourceImage];
    if (shot.useTailFrame && shot.anchorImage && shot.anchorImage !== shot.sourceImage && fs.existsSync(shot.anchorImage)) {
      uploadFiles.push(shot.anchorImage);
    }
    const marked = await page.eval(`(() => {
      document.querySelectorAll('[${SEL.uploadMark}]').forEach((e) => e.removeAttribute('${SEL.uploadMark}'));
      const inputs = Array.from(document.querySelectorAll(${JSON.stringify(SEL.fileInput)}));
      if (!inputs.length) return false;
      let input = null;
      const start = document.querySelector(${JSON.stringify(SEL.composerOverlay)}) || document.querySelector(${JSON.stringify(SEL.textarea)});
      for (let e = start, i = 0; e && i < 8 && !input; i++, e = e.parentElement) input = inputs.find((x) => e.contains(x)) || null;
      if (!input) input = inputs[0];
      if (!input) return false;
      input.setAttribute('${SEL.uploadMark}', '1');
      return true;
    })()`);
    if (!marked) return { ok: false, code: 'ERROR', message: '未找到 Muse 图片上传控件' };
    const okSet = await page.setFiles(`[${SEL.uploadMark}="1"]`, uploadFiles);
    if (!okSet) return { ok: false, code: 'ERROR', message: '上传参考图失败' };

    const upEnd = Date.now() + 20000;
    let uploaded = false;
    while (Date.now() < upEnd) {
      uploaded = await page.eval(`(() => {
        const rx = new RegExp(${JSON.stringify(TEXT.removeAttachment)}, 'i');
        if (Array.from(document.querySelectorAll('button[aria-label]')).some((b) => rx.test(b.getAttribute('aria-label') || ''))) return true;
        let e = document.querySelector(${JSON.stringify(SEL.textarea)});
        for (let i = 0; e && i < 4; i++) { e = e.parentElement; if (e && e.querySelector('img, video')) return true; }
        return false;
      })()`).catch(() => false);
      if (uploaded) break;
      await sleep(500);
    }
    if (!uploaded) return { ok: false, code: 'ERROR', message: '参考图上传未确认，请检查网络' };
  }

  // 记录发送前页面上已存在的所有 <video>/<img> 链接作为黑名单（彻底排除 Muse 自带的吉祥物/加载动画视频！）
  const baselineSrcs = await page.eval(`(() => {
    const out = [];
    document.querySelectorAll('video, img').forEach((el) => {
      const s = el.currentSrc || el.src || ((el.querySelector && el.querySelector('source') || {}).src) || '';
      if (s) out.push(s);
    });
    return out;
  })()`).catch(() => []);

  // 2. 写入指令并点击发送
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
  markStep('3/5 写入提示词并提交');
  const promptText = buildMusePrompt(stage, shot, aspectRatio);
  const focused = await page.click(SEL.textarea);
  if (!focused) return { ok: false, code: 'ERROR', message: '无法聚焦 Muse 输入框' };
  await page.insertText(promptText);
  await sleep(400);
  const insertedLen = await page.eval(`((txt) => {
    const el = document.querySelector(${JSON.stringify(SEL.textarea)});
    if (!el) return 0;
    const cur = (el.value !== undefined ? el.value : el.innerText || '').trim();
    if (cur.length > 0) return cur.length;
    el.focus();
    try { document.execCommand('insertText', false, txt); } catch {}
    return (el.value !== undefined ? el.value : el.innerText || '').trim().length;
  })(${JSON.stringify(promptText)})`).catch(() => 0);
  if (!insertedLen && promptText.trim()) return { ok: false, code: 'ERROR', message: 'Muse 输入框未能写入文本，已中止避免空等' };

  const sendReady = await page.eval(`(() => {
    const rx = new RegExp(${JSON.stringify(TEXT.send)}, 'i');
    document.querySelectorAll('[data-cliphive-send]').forEach((e) => e.removeAttribute('data-cliphive-send'));
    const isSend = (x) => x.offsetParent !== null && (rx.test(x.getAttribute('aria-label') || '') || rx.test(x.getAttribute('data-testid') || '') || /^\\s*send\\s*$/i.test(x.innerText || ''));
    let b = null;
    for (let e = document.querySelector(${JSON.stringify(SEL.textarea)}), i = 0; e && i < 8 && !b; i++, e = e.parentElement) b = Array.from(e.querySelectorAll('button,[role=button]')).find(isSend) || null;
    if (!b) b = Array.from(document.querySelectorAll('button,[role=button]')).find(isSend) || null;
    if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
    b.setAttribute('data-cliphive-send', '1');
    return true;
  })()`);
  if (!sendReady) return { ok: false, code: 'ERROR', message: '未找到可用的发送按钮' };
  await page.click('[data-cliphive-send="1"]');
  const sentAt = Date.now();
  let sawActivity = false;
  let mascotSnap1 = false;
  let mascotSnap2 = false;
  markStep('4/5 等待 Muse 生成');

  // 3. 轮询等待生成结果（视频最长 6 分钟，图片最长 2 分钟）
  const timeoutMs = stage === 'video' ? 6 * 60 * 1000 : 2 * 60 * 1000;
  const deadline = Date.now() + timeoutMs;
  let quietPolls = 0;

  const snapMascotVideos = async () => {
    const earlySrcs = await page.eval(`(() => {
      const out = [];
      document.querySelectorAll('video').forEach((v) => {
        const s = v.currentSrc || v.src || ((v.querySelector('source') || {}).src) || '';
        if (s) out.push(s);
      });
      return out;
    })()`).catch(() => []);
    for (const s of earlySrcs) if (!baselineSrcs.includes(s)) baselineSrcs.push(s);
  };

  while (Date.now() < deadline) {
    await sleep(2500);
    if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已被删除或取消，立即停止等待' };
    const elapsedMs = Date.now() - sentAt;
    const elapsedSec = Math.floor(elapsedMs / 1000);
    if (elapsedSec > 0 && elapsedSec % 10 < 3) markStep(`4/5 等待 Muse 生成 (${elapsedSec}s)`);
    // 发送后 4.5 秒与 9 秒两次拉黑页面刚挂载的 Muse 思考/加载头像视频（真实 AI 视频不可能 10 秒内出片）
    if (stage === 'video' && !mascotSnap1 && elapsedMs >= 4500) { mascotSnap1 = true; await snapMascotVideos(); }
    if (stage === 'video' && !mascotSnap2 && elapsedMs >= 9000) { mascotSnap2 = true; await snapMascotVideos(); }
    if (stage === 'video' && elapsedMs < 12000) continue;
    // 滚动到底部以触发虚拟列表加载
    await page.eval(`(() => {
      const els = Array.from(document.querySelectorAll('*')).filter((e) => { const s = getComputedStyle(e); return (s.overflowY === 'auto' || s.overflowY === 'scroll') && e.scrollHeight > e.clientHeight + 100; });
      els.sort((a, b) => b.scrollHeight - a.scrollHeight);
      if (els[0]) els[0].scrollTop = els[0].scrollHeight;
    })()`).catch(() => {});

    const snap = await page.eval(`((baseSrcs) => {
      const stop = !!document.querySelector(${JSON.stringify(SEL.stop)});
      const bubbles = Array.from(document.querySelectorAll(${JSON.stringify(SEL.agentBubble)}));
      const lastText = bubbles.length ? (bubbles[bubbles.length - 1].innerText || '').trim() : '';
      const media = [];
      let pendingVideoCard = null;
      const seen = new Set(baseSrcs || []);
      const BAD_SRC = /avatar|emoji|mascot|loader|loading|thinking|spinner|splash|intro|idle|character-idle|hatch-avatar|orb|plush|companion/i;
      const add = (el, tid, strictAttachment) => {
        if (!el || seen.has(el) || el.closest(${JSON.stringify(SEL.userBubbleExclude)})) return;
        seen.add(el);
        const v = el.tagName === 'VIDEO' ? el : el.querySelector('video');
        const img = el.tagName === 'IMG' ? el : el.querySelector('img');
        const link = el.tagName === 'A' ? el : (el.querySelector ? el.querySelector('a[href*=".mp4"], a[href*=".webm"], a[download]') : null);
        const vSrc = (v ? (v.currentSrc || v.src || ((v.querySelector('source') || {}).src) || '') : '') || (link ? link.href || '' : '');
        const iSrc = img ? (img.currentSrc || img.src || '') : '';
        const isVid = /video/i.test(tid || '') || !!v || (link && /\\.(?:mp4|webm)|download/i.test(link.href || '') || (link && link.hasAttribute('download')));
        if (isVid) {
          if (vSrc && BAD_SRC.test(vSrc)) return;
          if (v && v.readyState < 1 && vSrc && !stop) { try { v.load(); } catch {} }
          // 非附件卡片内的视频：正在生成中一律跳过；静音循环无控条的方形/短视频/小头像一律跳过
          if (!strictAttachment) {
            if (stop) return;
            if (v) {
              const r = v.getBoundingClientRect();
              const dur = Number.isFinite(v.duration) ? v.duration : 0;
              const maxDim = Math.max(v.videoWidth || 0, v.videoHeight || 0);
              const isSquare = maxDim > 0 && Math.abs(v.videoWidth - v.videoHeight) / maxDim < 0.08;
              if (r.width > 0 && r.height > 0 && (r.width < 120 || r.height < 120)) return;
              if (isSquare && (dur === 0 || dur <= 5.5 || maxDim <= 320)) return;
              if (v.loop && v.muted && !v.controls && (dur === 0 || dur <= 5.5)) return;
            }
          }
          if (!vSrc) {
            const r = el.getBoundingClientRect();
            if (r.width > 40 && r.height > 40) pendingVideoCard = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            return;
          }
          if (seen.has(vSrc)) return;
          seen.add(vSrc);
          media.push({ isVid: true, src: vSrc, fromAttachment: !!strictAttachment });
          return;
        }
        if (!iSrc || seen.has(iSrc) || BAD_SRC.test(iSrc)) return;
        seen.add(iSrc);
        media.push({ isVid: false, src: iSrc, fromAttachment: !!strictAttachment });
      };
      // 1. 优先扫描正式附件卡片与回复气泡内媒体
      document.querySelectorAll(${JSON.stringify(SEL.attachment)}).forEach((a) => add(a, a.getAttribute('data-testid') || '', true));
      document.querySelectorAll(${JSON.stringify(SEL.agentMedia)}).forEach((m) => { const s = m.currentSrc || m.src || ((m.querySelector && m.querySelector('source') || {}).src) || ''; if (s && !BAD_SRC.test(s)) add(m.parentElement || m, 'agent-media', false); });
      // 2. 仅在弹窗播放器或主对话区下载链接中兜底（绝不扫描侧边栏/顶栏的 Muse 头像视频）
      document.querySelectorAll('[role="dialog"] video, main a[href*=".mp4"], main a[href*=".webm"], main a[download]').forEach((v) => {
        const s = v.currentSrc || v.src || ((v.querySelector && v.querySelector('source') || {}).src) || v.href || '';
        if (s && !BAD_SRC.test(s)) add(v, 'dialog-video', false);
      });
      // 若生成已结束且尚未抓到视频，尝试定位最后一条回复气泡内可点击的视频封面卡片（触发播放器挂载）
      if (!stop && !media.some((m) => m.isVid) && !pendingVideoCard && bubbles.length) {
        const lastB = bubbles[bubbles.length - 1];
        const card = lastB.querySelector('[data-testid*="video"], [data-testid*="attachment"], [data-testid*="media"], [data-testid*="artifact"], button img, div[role="button"] img');
        if (card) {
          const r = card.getBoundingClientRect();
          if (r.width > 50 && r.height > 50) pendingVideoCard = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        }
      }
      return { stop, lastText, media, pendingVideoCard };
    })(${JSON.stringify(baselineSrcs)})`).catch(() => ({ stop: true, lastText: '', media: [], pendingVideoCard: null }));

    const vids = snap.media.filter((m) => (stage === 'video' ? m.isVid : !m.isVid));
    const target = vids.filter((m) => m.fromAttachment).pop() || vids.pop();
    if (target && target.src) {
      markStep('5/5 正在下载成片');
      const ext = stage === 'video' ? '.mp4' : '.png';
      const safeId = String(shot.id || 'shot').replace(/[^a-zA-Z0-9_-]/g, '_');
      const safeStage = String(stage || 'video').replace(/[^a-zA-Z0-9_-]/g, '_');
      const outFile = path.join(dataDir, 'assets', `${safeId}_${safeStage}_${Date.now()}${ext}`);
      await downloadFromPage(page, target.src, outFile);
      // 关键防线：下载后立刻用 ffprobe 校验，若是 Muse 4秒方形头像动画，拉黑该链接并继续等待真实视频，绝不提前结束！
      if (stage === 'video') {
        const meta = await probeVideoMeta(outFile);
        if (isLikelyMascotVideo(meta)) {
          try { fs.unlinkSync(outFile); } catch { /* ignore */ }
          if (!baselineSrcs.includes(target.src)) baselineSrcs.push(target.src);
          continue;
        }
      }
      return { ok: true, file: outFile };
    }

    if (snap.stop || snap.lastText || snap.pendingVideoCard) sawActivity = true;

    // 若 Muse 已渲染出视频卡片封面但尚未挂载 <video> 播放器，点击封面触发播放器加载视频流
    if (stage === 'video' && snap.pendingVideoCard && !snap.stop) {
      await page.clickAt(snap.pendingVideoCard.x, snap.pendingVideoCard.y).catch(() => {});
      await sleep(1500);
    }

    if (snap.lastText) {
      if (TEXT.quota.test(snap.lastText)) return { ok: false, code: 'NO_CREDITS', message: 'Muse 账号本周额度已用尽' };
      if (!snap.stop) {
        quietPolls++;
        if (TEXT.policyRefusal.test(snap.lastText)) return { ok: false, code: 'POLICY_BLOCKED', message: 'Muse 内容安全审核拦截：' + snap.lastText.slice(0, 100) };
        if (TEXT.providerError.test(snap.lastText) && quietPolls >= 3) return { ok: false, code: 'ERROR', message: 'Muse 服务端报错：' + snap.lastText.slice(0, 100) };
        // 视频文字已声明生成完成或已出现视频卡片时，耐心等待视频流挂载（最多 40 轮 ≈ 100 秒）
        const maxQuiet = (stage === 'video' && (snap.pendingVideoCard || TEXT.mediaReport.test(snap.lastText) || TEXT.mediaOffer.test(snap.lastText))) ? 40 : 12;
        if (quietPolls >= maxQuiet) {
          return { ok: false, code: 'ERROR', message: 'Muse 回复结束但未产出媒体：' + snap.lastText.slice(0, 100) };
        }
      } else {
        quietPolls = 0;
      }
    } else if (!sawActivity && elapsedMs > 45000) {
      return { ok: false, code: 'ERROR', message: 'Muse 提交后 45 秒无任何响应（可能网络中断或页面卡死），已提前终止空等' };
    }
  }
  return { ok: false, code: 'ERROR', message: '等待 Muse 生成超时' };
}

module.exports = {
  platform: 'muse',
  MUSE,
  TEXT,
  parseTokenAmount,
  parseQuotaText,
  buildMusePrompt,
  isLikelyMascotVideo,
  checkSession,
  readQuota,
  generate,
};
