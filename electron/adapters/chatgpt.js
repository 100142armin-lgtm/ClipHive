// ChatGPT (https://chatgpt.com/) 真实网页适配器（支持普通免费号 + Plus/Team/Pro 付费号高质量生图）
// 精准识别免费号每日生图上限与 Cloudflare 人机验证（遇验证立即停手防封）
const fs = require('fs');
const path = require('path');
const { MuseWebPage } = require('./museWebPage');
const { assertSafePublicHttpUrl } = require('../socialExtractor');
const { humanSleep } = require('../antiRisk');

const CHATGPT = {
  origin: 'https://chatgpt.com',
  home: 'https://chatgpt.com/',
};

// 基于 https://chatgpt.com/ 实地 DOM 采集 + 已登录态 React 编辑器双模校准
const SEL = {
  editor: '#prompt-textarea, textarea#mobile-composer-prompt, [data-mobile-composer-prompt], textarea[name="prompt"], div.ProseMirror[contenteditable="true"]',
  uploadTrigger: 'button[data-testid="composer-plus-btn"], button[aria-label*="添加文件"], button[aria-label*="Attach" i], button[data-octane-native-image-menu-trigger]',
  fileInput: '#octane-mobile-composer-photos-input, #octane-mobile-composer-files-input, input[type="file"]',
  sendBtn: 'button[data-testid="send-button"], button[type="submit"][data-composer-submit], button[aria-label="发送消息"], button[aria-label*="Send" i]',
  stopBtn: 'button[data-testid="stop-button"], button[aria-label*="停止生成"], button[aria-label*="Stop" i]',
};

const QUOTA_EXHAUSTED_RE = /reached your (?:free plan |daily )?image (?:generation |creation )?limit|reached the maximum number of images|limit for creating images|reset in \d+|try again after|upgrade to plus.*image|you'?ve hit the free plan limit|已达到.*(?:图像|图片).*(?:生成|创建)?上限|免费套餐.*上限|图片生成次数已用完|今日.*生图.*上限|升级到\s*Plus/i;
const RATE_LIMIT_RE = /too many requests|slow down|requests in \d+ hour|请求过于频繁|稍后再试|并发上限/i;
const CHALLENGE_RE = /verify you are human|just a moment|checking your browser|confirm you are human|unusual activity|确认您是真人|请稍候.*安全验证|人机身份验证/i;
const REFUSAL_RE = /violates? our content polic|against our (?:content )?policies|can't generate (?:that|this) image|unable to create (?:that|this) image|无法生成该图像|不符合.*内容政策/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 解析 ChatGPT 页面中的免费/付费生图额度状态 */
function parseChatGptQuota(text, now = Date.now()) {
  const s = String(text || '').normalize('NFKC');
  if (QUOTA_EXHAUSTED_RE.test(s)) {
    return { remainingCredits: 0, credits: 0, remainingLabel: '今日生图额度已达上限（自动休眠）', readAt: now };
  }
  const isPaid = /\b(?:ChatGPT\s*(?:Plus|Pro|Team|Enterprise)|Plus|Pro)\b/i.test(s) && !/upgrade to plus|升级到\s*plus/i.test(s);
  return {
    remainingCredits: null,
    credits: isPaid ? 40 : 3,
    remainingLabel: isPaid ? '付费号已在线（高额度生图）' : '普通号已在线（每日免费生图）',
    readAt: now,
  };
}

/** 构造 ChatGPT 生图提示词（直接触发 GPT Image 高清生图，严格锁定 9:16 或 16:9 画幅） */
function buildChatGptPrompt(shot, aspectRatio = '9:16') {
  const raw = String(shot.imagePrompt || shot.videoPrompt || shot.voiceover || '').trim();
  const ratioDesc = aspectRatio === '16:9' ? 'horizontal 16:9 widescreen' : 'vertical 9:16 portrait';
  const hasRatio = /\b(?:9:16|16:9)\b/i.test(raw);
  const hasImgVerb = /^(?:generate|create|draw|render)\s+(?:a\s+)?.*(?:image|photo|picture|portrait|frame)|生成图片|画一张/i.test(raw);
  const prefix = hasImgVerb ? '' : `Create a single photorealistic ${ratioDesc} image: `;
  const suffix = hasRatio ? '' : ` Strict aspect ratio ${aspectRatio}, single frame, no collage, no split screen, no watermarks.`;
  return `${prefix}${raw}${suffix}`.trim();
}

/** 检测 Cloudflare Turnstile 或 OpenAI 人机验证 */
function detectChatGptChallenge(text, hasChallengeEl = false) {
  return Boolean(hasChallengeEl || CHALLENGE_RE.test(String(text || '')));
}

async function waitReady(page, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = await page.eval(`((edSel) => {
      const vis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 8 && r.height > 8 && getComputedStyle(el).visibility !== 'hidden';
      };
      const hasChallengeEl = !!document.querySelector('iframe[src*="challenges.cloudflare.com"], #cf-turnstile, input[name="cf-turnstile-response"]');
      const bodyTxt = (document.body ? document.body.innerText : '').slice(0, 1200);
      if (hasChallengeEl || /verify you are human|just a moment|确认您是真人/i.test(bodyTxt)) {
        return { ready: false, login: false, challenge: true };
      }
      const hasAuthBtn = Array.from(document.querySelectorAll('[data-testid="login-button"], [data-testid="signup-button"]')).some(vis)
        || Array.from(document.querySelectorAll('button, a')).some((b) => vis(b) && /^(?:log in|sign in|sign up|登录|登入|免费注册|注册)$/i.test((b.innerText || '').replace(/\\s+/g, ' ').trim()));
      const editor = Array.from(document.querySelectorAll(edSel)).find(vis);
      return {
        ready: document.readyState === 'complete' && !!editor && !hasAuthBtn,
        login: document.readyState === 'complete' && hasAuthBtn,
        challenge: false,
      };
    })(${JSON.stringify(SEL.editor)})`).catch(() => ({ ready: false, login: false, challenge: false }));
    if (st.challenge) return 'challenge';
    if (st.ready) return 'ready';
    if (st.login) return 'login';
    await sleep(700);
  }
  return 'timeout';
}

async function readQuota(win) {
  const page = new MuseWebPage(win.webContents);
  if (!page.url().startsWith(CHATGPT.origin)) await page.load(CHATGPT.home, 45000);
  const st = await waitReady(page, 25000);
  if (st === 'challenge') throw new Error('CAPTCHA');
  if (st === 'login') throw new Error('LOGIN_EXPIRED');
  const txt = await page.eval(`document.body ? document.body.innerText : ''`).catch(() => '');
  return parseChatGptQuota(txt);
}

async function downloadFromPage(page, url, destFile) {
  const cleanUrl = String(url || '').trim();
  if (/^data:image\/(png|jpeg|jpg|webp);base64,/i.test(cleanUrl)) {
    const b64 = cleanUrl.slice(cleanUrl.indexOf(',') + 1);
    const buf = Buffer.from(b64, 'base64');
    if (buf.length > 150 * 1024 * 1024) throw new Error('file too large');
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    fs.writeFileSync(destFile, buf);
    return destFile;
  }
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
      for (let i = 0; i < a.length; i += 32768) s += String.fromCharCode.apply(null, a.subarray(i, i + 32768));
      return { ok: true, size: b.size, b64: btoa(s) };
    } catch (e) { return { ok: false, err: String(e) }; } finally { clearTimeout(tm); }
  })(${JSON.stringify(cleanUrl)})`, 185000);
  if (!res || !res.ok || !res.b64) throw new Error((res && res.err) || '下载 ChatGPT 图片失败');
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  fs.writeFileSync(destFile, Buffer.from(res.b64, 'base64'));
  return destFile;
}

async function generate({ win, stage = 'image', shot, dataDir, aspectRatio = '9:16', onStep = () => {}, isCancelled = () => false }) {
  if (stage !== 'image') {
    return { ok: false, code: 'ERROR', message: 'ChatGPT 池仅支持高质量生图，视频阶段请交由 Flow / Muse / Vids / Dreamina / Dola / Vidu 执行' };
  }
  const page = new MuseWebPage(win.webContents);
  const markStep = (t) => { try { onStep(t); } catch { /* ignore */ } };

  markStep('1/5 打开 ChatGPT 页面');
  await page.load(CHATGPT.home, 45000);
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
  const st = await waitReady(page, 45000);
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
  if (st === 'challenge') return { ok: false, code: 'CAPTCHA', message: 'ChatGPT 触发 Cloudflare 人机验证，已立即停手防封，请点「打开窗口」手动点一下验证' };
  if (st === 'login') return { ok: false, code: 'LOGIN_EXPIRED', message: 'ChatGPT 登录态已失效，请重新登录（免费号与付费号均支持）' };
  if (st !== 'ready') return { ok: false, code: 'ERROR', message: 'ChatGPT 页面加载超时' };

  await humanSleep(550, 1200);

  // 记录发送前的图片与正文基线
  const baseInfo = await page.eval(`(() => {
    const imgs = [];
    document.querySelectorAll('img').forEach((im) => {
      const s = im.currentSrc || im.src || '';
      if (s) imgs.push(s);
    });
    return { imgs, bodyLen: (document.body ? document.body.innerText : '').length };
  })()`).catch(() => ({ imgs: [], bodyLen: 0 }));

  // 1. 如有首帧/定妆参考图，优先直接注入 hidden input[type="file"]，兜底走 + 按钮 FileChooser 静默上传
  if (shot.sourceImage && fs.existsSync(shot.sourceImage)) {
    markStep('2/5 上传参考原图');
    const marked = await page.eval(`((sel) => {
      document.querySelectorAll('[data-cliphive-gpt-up]').forEach((e) => e.removeAttribute('data-cliphive-gpt-up'));
      const inp = Array.from(document.querySelectorAll(sel)).find((x) => !x.disabled);
      if (!inp) return false;
      inp.setAttribute('data-cliphive-gpt-up', '1');
      return true;
    })(${JSON.stringify(SEL.fileInput)})`).catch(() => false);
    let uploaded = false;
    if (marked) {
      uploaded = await page.setFiles('[data-cliphive-gpt-up="1"]', [shot.sourceImage]).catch(() => false);
    }
    if (!uploaded) {
      const upPt = await page.eval(`((sel) => {
        const b = Array.from(document.querySelectorAll(sel)).find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 14 && r.height > 14;
        });
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })(${JSON.stringify(SEL.uploadTrigger)})`).catch(() => null);
      if (upPt) {
        uploaded = await page.uploadViaFileChooser(() => page.clickAt(upPt.x, upPt.y), [shot.sourceImage], 5000).catch(() => false);
      }
    }
    if (uploaded) await humanSleep(2200, 3500);
  }
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };

  // 2. 聚焦实测的输入框写入提示词（拟人停顿后再点发送）
  markStep('3/5 写入提示词并提交');
  const promptText = buildChatGptPrompt(shot, aspectRatio);
  const focused = await page.eval(`((edSel) => {
    const el = Array.from(document.querySelectorAll(edSel)).find((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 20 && r.height > 14;
    });
    if (!el) return null;
    el.focus();
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + Math.min(72, r.width / 2)), y: Math.round(r.y + r.height / 2) };
  })(${JSON.stringify(SEL.editor)})`);
  if (!focused) return { ok: false, code: 'ERROR', message: '未找到 ChatGPT 输入框' };

  await page.clickAt(focused.x, focused.y);
  await humanSleep(400, 850);
  await page.insertText(promptText);
  await humanSleep(550, 1150);

  const insertedLen = await page.eval(`((edSel, txt) => {
    const el = Array.from(document.querySelectorAll(edSel)).find((e) => e.getBoundingClientRect().width > 20);
    if (!el) return 0;
    const cur = (el.value !== undefined ? el.value : el.innerText || '').trim();
    if (cur.length > 0) return cur.length;
    el.focus();
    if (el.tagName === 'TEXTAREA') {
      const d = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
      if (d && d.set) d.set.call(el, txt); else el.value = txt;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      try { document.execCommand('insertText', false, txt); } catch {}
    }
    return (el.value !== undefined ? el.value : el.innerText || '').trim().length;
  })(${JSON.stringify(SEL.editor)}, ${JSON.stringify(promptText)})`).catch(() => 0);
  if (!insertedLen && promptText.trim()) {
    return { ok: false, code: 'ERROR', message: 'ChatGPT 输入框未能写入提示词，已中止避免空等' };
  }

  const sent = await page.eval(`((btnSel) => {
    const btn = Array.from(document.querySelectorAll(btnSel)).find((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 16 && r.height > 16 && !b.disabled && b.getAttribute('aria-disabled') !== 'true';
    });
    if (btn) { btn.click(); return true; }
    return false;
  })(${JSON.stringify(SEL.sendBtn)})`).catch(() => false);
  if (!sent) {
    await win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
    await win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
  }

  // 3. 轮询等待 GPT Image 生成完毕（GPT Image 通常需 25~90 秒，最长等 4 分钟）
  markStep('4/5 等待 ChatGPT 绘图中');
  const submitAt = Date.now();
  let sawActivity = false;
  let stableImgSrc = '';
  let stableSince = 0;
  const deadline = submitAt + 4 * 60 * 1000;

  while (Date.now() < deadline) {
    await sleep(3000);
    if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已被删除或取消，立即停止等待' };
    const elapsedSec = Math.floor((Date.now() - submitAt) / 1000);
    if (elapsedSec > 0 && elapsedSec % 9 < 3) markStep(`4/5 等待 ChatGPT 绘图 (${elapsedSec}s)`);

    const snap = await page.eval(`((baseImgs, origLen, stopSel) => {
      const seenI = new Set(baseImgs || []);
      const hasChallengeEl = !!document.querySelector('iframe[src*="challenges.cloudflare.com"], #cf-turnstile, input[name="cf-turnstile-response"]');
      const generating = Boolean(
        document.querySelector(stopSel)
        || /creating image|getting started|正在创建图像|正在生成图片/i.test((document.body ? document.body.innerText : '').slice(-600))
      );
      const imgs = [];
      const scopes = document.querySelectorAll('[data-message-author-role="assistant"] img, article[data-testid^="conversation-turn"] img');
      scopes.forEach((im) => {
        if (im.closest('[data-message-author-role="user"]')) return;
        const s = im.currentSrc || im.src || '';
        if (!s || seenI.has(s)) return;
        if (/avatar|favicon|profile|emoji/i.test(s)) return;
        const w = im.naturalWidth || im.width || 0;
        const h = im.naturalHeight || im.height || 0;
        if (w >= 256 && h >= 256) imgs.push({ src: s, w, h });
      });
      const fullTxt = document.body ? document.body.innerText : '';
      const active = generating || fullTxt.length > origLen + 20 || imgs.length > 0;
      return { imgs, generating, active, hasChallengeEl, tail: fullTxt.slice(-1600) };
    })(${JSON.stringify(baseInfo.imgs || [])}, ${Number(baseInfo.bodyLen) || 0}, ${JSON.stringify(SEL.stopBtn)})`).catch(() => ({ imgs: [], generating: false, active: false, hasChallengeEl: false, tail: '' }));

    if (snap.active) sawActivity = true;

    if (detectChatGptChallenge(snap.tail, snap.hasChallengeEl)) {
      return { ok: false, code: 'CAPTCHA', message: 'ChatGPT 触发人机验证，已立即停手防封，请点「打开窗口」手动通过验证' };
    }

    if (snap.imgs && snap.imgs.length) {
      const best = snap.imgs[snap.imgs.length - 1];
      // 等生成停止（GPT Image 会逐步渲染清晰度，避免抓到半成品模糊预览）
      if (!snap.generating) {
        markStep('5/5 正在下载高清图');
        const safeId = String(shot.id || 'shot').replace(/[^a-zA-Z0-9_-]/g, '_');
        const outFile = path.join(dataDir, 'assets', `${safeId}_image_${Date.now()}.png`);
        await downloadFromPage(page, best.src, outFile);
        return { ok: true, file: outFile };
      }
      if (best.src !== stableImgSrc) {
        stableImgSrc = best.src;
        stableSince = Date.now();
      } else if (Date.now() - stableSince > 25000) {
        // 已稳定 25 秒仍显示同一张大图，直接落盘
        markStep('5/5 正在下载高清图');
        const safeId = String(shot.id || 'shot').replace(/[^a-zA-Z0-9_-]/g, '_');
        const outFile = path.join(dataDir, 'assets', `${safeId}_image_${Date.now()}.png`);
        await downloadFromPage(page, best.src, outFile);
        return { ok: true, file: outFile };
      }
    }

    if (snap.tail && !snap.generating) {
      if (QUOTA_EXHAUSTED_RE.test(snap.tail)) return { ok: false, code: 'NO_CREDITS', message: 'ChatGPT 今日生图额度已达上限，已自动休眠换号' };
      if (REFUSAL_RE.test(snap.tail)) return { ok: false, code: 'POLICY_BLOCKED', message: 'ChatGPT 内容安全政策拦截该画面' };
      if (RATE_LIMIT_RE.test(snap.tail)) return { ok: false, code: 'ERROR', message: 'ChatGPT 请求频控，稍后自动换号重试' };
    }

    if (!sawActivity && Date.now() - submitAt > 45000) {
      return { ok: false, code: 'ERROR', message: 'ChatGPT 提交后 45 秒无响应，已提前终止空等' };
    }
  }
  return { ok: false, code: 'ERROR', message: '等待 ChatGPT 生图超时' };
}

module.exports = {
  platform: 'chatgpt',
  CHATGPT,
  SEL,
  parseChatGptQuota,
  buildChatGptPrompt,
  detectChatGptChallenge,
  readQuota,
  generate,
};
