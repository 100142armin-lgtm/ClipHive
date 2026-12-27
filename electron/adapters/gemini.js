// Google Gemini (https://gemini.google.com/app) 真实网页适配器（生图主力池 + Pro 可选 Veo 生视频）
// 同邮箱与 Google Flow / Google Vids 共享浏览器登录态（1 登 3 通），独立记账与风控防抖
const fs = require('fs');
const path = require('path');
const { MuseWebPage } = require('./museWebPage');
const { assertSafePublicHttpUrl } = require('../socialExtractor');
const { humanSleep } = require('../antiRisk');

const GEMINI = {
  origin: 'https://gemini.google.com',
  app: 'https://gemini.google.com/app',
};

// 基于 https://gemini.google.com/app 实地 DOM 采集校准的选择器
const SEL = {
  editor: 'rich-textarea div.ql-editor[role="textbox"][contenteditable="true"], [role="textbox"][contenteditable="true"]',
  uploadTrigger: 'simplified-input-menu button[aria-label*="上传"], simplified-input-menu button[aria-label*="Upload" i], gem-icon-button[fonticon="plus"] button, button[aria-label*="Add files" i]',
  sendBtn: 'button.send-button, button[aria-label*="发送"], button[aria-label*="Send" i], button[data-test-id="send-button"], .send-button-container button',
  signedOutMarkers: 'top-bar-actions .signed-out-buttons, [data-test-id="signed-out-disclaimer"]',
};

const QUOTA_EXHAUSTED_RE = /reached your (?:daily )?(?:image|video)?\s*(?:generation )?limit|limit for generating (?:images|videos)|can't generate more (?:images|videos)|temporarily unable to generate|try again tomorrow|已达到.*(?:生成|创建)?上限|今日.*(?:图片|视频|生图).*(?:上限|用完)|暂时无法生成更多|明日再试/i;
const RATE_LIMIT_RE = /too many requests|something went wrong.*try again|high demand|请求过于频繁|系统繁忙|稍后再试/i;
const CHALLENGE_RE = /unusual traffic|verify it'?s you|confirm you'?re not a robot|reCAPTCHA|异常流量|验证您的身份|确认您不是机器人/i;
const REFUSAL_RE = /can't generate (?:that|this|an) image|unable to create (?:that|this) image|violates? our (?:policy|guidelines)|无法生成此类图片|无法为您生成该图片|不符合安全政策/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 解析 Gemini 页面中的配额状态与超限提示 */
function parseGeminiQuota(text, now = Date.now()) {
  const s = String(text || '').normalize('NFKC');
  if (QUOTA_EXHAUSTED_RE.test(s)) {
    return { remainingCredits: 0, credits: 0, remainingLabel: '今日生图额度已达上限', readAt: now };
  }
  const isPro = /Gemini\s*(?:Advanced|Pro|Ultra)|Google\s*AI\s*(?:Pro|Ultra)/i.test(s);
  return {
    remainingCredits: null,
    credits: isPro ? 50 : 20,
    remainingLabel: isPro ? 'Google AI Pro/Ultra 已在线' : '已在线（每日免费生图池）',
    readAt: now,
  };
}

/** 构造 Gemini 生图 / 生视频指令（确保直接触发原生 Imagen / Nano Banana 绘图并锁定画幅） */
function buildGeminiPrompt(shot, stage = 'image', aspectRatio = '9:16') {
  const raw = String((stage === 'image' ? (shot.imagePrompt || shot.videoPrompt) : (shot.videoPrompt || shot.imagePrompt)) || shot.voiceover || '').trim();
  const ratioDesc = aspectRatio === '16:9' ? 'horizontal 16:9 widescreen' : 'vertical 9:16 portrait';
  const hasRatio = /\b(?:9:16|16:9)\b/i.test(raw);
  if (stage === 'video') {
    const prefix = /^(?:generate|create)\s+(?:a\s+)?.*video|生成视频/i.test(raw) ? '' : `Generate a ${ratioDesc} cinematic video: `;
    return `${prefix}${raw}${hasRatio ? '' : ` (aspect ratio ${aspectRatio})`}`.trim();
  }
  const hasImgVerb = /^(?:generate|create|draw|render)\s+(?:a\s+)?.*(?:image|photo|picture|portrait|frame)|生成图片|画一张/i.test(raw);
  const prefix = hasImgVerb ? '' : `Generate a single photorealistic ${ratioDesc} image: `;
  const suffix = hasRatio ? '' : ` Vertical/aspect ratio strictly ${aspectRatio}, single frame, no collage, no watermark.`;
  return `${prefix}${raw}${suffix}`.trim();
}

/** 检测 Gemini 页面是否出现谷歌人机/身份验证 */
function detectGeminiChallenge(text) {
  return CHALLENGE_RE.test(String(text || ''));
}

async function waitReady(page, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = await page.eval(`((edSel, outSel) => {
      const vis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 8 && r.height > 8 && getComputedStyle(el).visibility !== 'hidden';
      };
      const bodyTxt = (document.body ? document.body.innerText : '').slice(0, 1800);
      const isChallenge = /unusual traffic|verify it'?s you|confirm you'?re not a robot|异常流量|验证您的身份/i.test(bodyTxt)
        || !!document.querySelector('iframe[src*="recaptcha"], #captcha-form');
      if (isChallenge) return { ready: false, login: false, challenge: true };
      const signedOut = Array.from(document.querySelectorAll(outSel)).some(vis)
        || Array.from(document.querySelectorAll('button, a')).some((b) => vis(b) && /^(?:sign in|log in|登录|登入)$/i.test((b.innerText || '').trim()));
      const editor = Array.from(document.querySelectorAll(edSel)).find(vis);
      return {
        ready: document.readyState === 'complete' && !!editor && !signedOut,
        login: document.readyState === 'complete' && signedOut,
        challenge: false,
      };
    })(${JSON.stringify(SEL.editor)}, ${JSON.stringify(SEL.signedOutMarkers)})`).catch(() => ({ ready: false, login: false, challenge: false }));
    if (st.challenge) return 'challenge';
    if (st.ready) return 'ready';
    if (st.login) return 'login';
    await sleep(700);
  }
  return 'timeout';
}

async function readQuota(win) {
  const page = new MuseWebPage(win.webContents);
  if (!page.url().startsWith(GEMINI.origin)) await page.load(GEMINI.app, 45000);
  const st = await waitReady(page, 25000);
  if (st === 'challenge') throw new Error('CAPTCHA');
  if (st === 'login') throw new Error('LOGIN_EXPIRED');
  const txt = await page.eval(`document.body ? document.body.innerText : ''`).catch(() => '');
  return parseGeminiQuota(txt);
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
      return { ok: true, size: b.size, ct, b64: btoa(s) };
    } catch (e) { return { ok: false, err: String(e) }; } finally { clearTimeout(tm); }
  })(${JSON.stringify(cleanUrl)})`, 185000);
  if (!res || !res.ok || !res.b64) throw new Error((res && res.err) || '下载 Gemini 成品失败');
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  fs.writeFileSync(destFile, Buffer.from(res.b64, 'base64'));
  return destFile;
}

async function generate({ win, account, stage = 'image', shot, dataDir, aspectRatio = '9:16', onStep = () => {}, isCancelled = () => false }) {
  if (stage === 'video' && !(account && account.geminiAllowVideo)) {
    return { ok: false, code: 'ERROR', message: 'Gemini 池默认仅用于生图（如需用 Pro/Ultra 账号生视频，请在账号管理中开启「允许 Gemini 生视频」）' };
  }
  const page = new MuseWebPage(win.webContents);
  const markStep = (t) => { try { onStep(t); } catch { /* ignore */ } };

  markStep('1/5 打开 Gemini 页面');
  await page.load(GEMINI.app, 45000);
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
  const st = await waitReady(page, 45000);
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
  if (st === 'challenge') return { ok: false, code: 'CAPTCHA', message: 'Gemini 触发谷歌身份/人机验证，已立即暂停该号保护防封，请点「打开窗口」手动验证' };
  if (st === 'login') return { ok: false, code: 'LOGIN_EXPIRED', message: 'Gemini 登录态已失效，请重新登录（同邮箱 Flow/Vids 也会同步恢复）' };
  if (st !== 'ready') return { ok: false, code: 'ERROR', message: 'Gemini 页面加载超时' };

  await humanSleep(500, 1100);

  // 记录发送前已有图片/视频 URL 基线，防止误抓历史图或用户头像
  const baseInfo = await page.eval(`(() => {
    const imgs = [];
    document.querySelectorAll('img').forEach((im) => {
      const s = im.currentSrc || im.src || '';
      if (s) imgs.push(s);
    });
    const vids = [];
    document.querySelectorAll('video').forEach((v) => {
      const s = v.currentSrc || v.src || ((v.querySelector('source') || {}).src) || '';
      if (s) vids.push(s);
    });
    return { imgs, vids, bodyLen: (document.body ? document.body.innerText : '').length };
  })()`).catch(() => ({ imgs: [], vids: [], bodyLen: 0 }));

  // 1. 如有参考原图（以图锁图垫图），先静默上传
  if (shot.sourceImage && fs.existsSync(shot.sourceImage)) {
    markStep('2/5 上传参考原图');
    const marked = await page.eval(`(() => {
      document.querySelectorAll('[data-cliphive-gem-up]').forEach((e) => e.removeAttribute('data-cliphive-gem-up'));
      const inp = Array.from(document.querySelectorAll('input[type="file"]')).find((x) => !x.disabled);
      if (!inp) return false;
      inp.setAttribute('data-cliphive-gem-up', '1');
      return true;
    })()`).catch(() => false);
    let uploaded = false;
    if (marked) {
      uploaded = await page.setFiles('[data-cliphive-gem-up="1"]', [shot.sourceImage]).catch(() => false);
    }
    if (!uploaded) {
      // 点击实测的 + 「上传和工具」按钮，再在菜单里用 FileChooser 静默点「上传文件」
      const plusPt = await page.eval(`((sel) => {
        const b = Array.from(document.querySelectorAll(sel)).find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 12 && r.height > 12 && getComputedStyle(el).visibility !== 'hidden';
        });
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })(${JSON.stringify(SEL.uploadTrigger)})`).catch(() => null);
      if (plusPt) {
        await page.clickAt(plusPt.x, plusPt.y).catch(() => {});
        await humanSleep(450, 850);
        const menuPt = await page.eval(`(() => {
          const items = Array.from(document.querySelectorAll('[role="menuitem"], button'));
          const hit = items.find((el) => {
            const r = el.getBoundingClientRect();
            if (r.width < 20 || r.height < 14) return false;
            return /上传文件|上传图片|upload\\s*file|upload\\s*image|从设备上传/i.test((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || ''));
          });
          if (!hit) return null;
          const r = hit.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`).catch(() => null);
        if (menuPt) {
          uploaded = await page.uploadViaFileChooser(() => page.clickAt(menuPt.x, menuPt.y), [shot.sourceImage], 6000).catch(() => false);
        }
      }
    }
    if (uploaded) await humanSleep(2000, 3200);
  }
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };

  // 2. 聚焦实测的 rich-textarea div.ql-editor 写入提示词并拟人停顿后发送
  markStep('3/5 写入提示词并提交');
  const promptText = buildGeminiPrompt(shot, stage, aspectRatio);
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
  if (!focused) return { ok: false, code: 'ERROR', message: '未找到 Gemini 输入框' };

  await page.clickAt(focused.x, focused.y);
  await humanSleep(350, 750);
  await page.insertText(promptText);
  await humanSleep(500, 1000);

  const insertedLen = await page.eval(`((edSel, txt) => {
    const el = Array.from(document.querySelectorAll(edSel)).find((e) => e.getBoundingClientRect().width > 20);
    if (!el) return 0;
    const cur = (el.innerText || el.textContent || '').trim();
    if (cur.length > 0) return cur.length;
    el.focus();
    try { document.execCommand('insertText', false, txt); } catch {}
    return (el.innerText || el.textContent || '').trim().length;
  })(${JSON.stringify(SEL.editor)}, ${JSON.stringify(promptText)})`).catch(() => 0);
  if (!insertedLen && promptText.trim()) {
    return { ok: false, code: 'ERROR', message: 'Gemini 输入框未能写入提示词，已中止避免空等' };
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

  // 3. 轮询等待 Gemini 生成成品图（或 Pro Veo 视频）
  markStep(stage === 'video' ? '4/5 等待 Gemini 渲染视频' : '4/5 等待 Gemini 生成高清图');
  const submitAt = Date.now();
  let sawActivity = false;
  const maxWaitMs = stage === 'video' ? 6 * 60 * 1000 : 3 * 60 * 1000;
  const deadline = submitAt + maxWaitMs;

  while (Date.now() < deadline) {
    await sleep(2800);
    if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已被删除或取消，立即停止等待' };
    const elapsedSec = Math.floor((Date.now() - submitAt) / 1000);
    if (elapsedSec > 0 && elapsedSec % 9 < 3) markStep(`4/5 等待 Gemini 生成 (${elapsedSec}s)`);

    const snap = await page.eval(`((baseImgs, baseVids, origLen, wantVideo) => {
      const seenI = new Set(baseImgs || []);
      const seenV = new Set(baseVids || []);
      const vids = [];
      const imgs = [];
      if (wantVideo) {
        document.querySelectorAll('model-response video, video').forEach((v) => {
          const s = v.currentSrc || v.src || ((v.querySelector('source') || {}).src) || '';
          if (s && !seenV.has(s) && !/avatar|icon|loading|spinner/i.test(s)) vids.push(s);
        });
      }
      const imgNodes = document.querySelectorAll('generated-image img, single-image img, model-response img, [data-test-id*="image"] img, img[src*="gg-dl"], img[src*="googleusercontent.com"]');
      imgNodes.forEach((im) => {
        const s = im.currentSrc || im.src || '';
        if (!s || seenI.has(s)) return;
        if (/avatar|profile|favicon|gstatic\\.com\\/.*(?:icon|badge|ring|halo)|googleusercontent\\.com\\/(?:a|ogw)\\//i.test(s)) return;
        const w = im.naturalWidth || im.width || 0;
        const h = im.naturalHeight || im.height || 0;
        if (w >= 256 && h >= 256) imgs.push({ src: s, w, h });
      });
      const fullTxt = document.body ? document.body.innerText : '';
      const loading = Boolean(
        document.querySelector('button[aria-label*="停止"], button[aria-label*="Stop" i], [role="progressbar"], .loading-indicator, mat-progress-bar')
        || fullTxt.length > origLen + 15
      );
      return { imgs, vids, tail: fullTxt.slice(-1600), loading };
    })(${JSON.stringify(baseInfo.imgs || [])}, ${JSON.stringify(baseInfo.vids || [])}, ${Number(baseInfo.bodyLen) || 0}, ${stage === 'video'})`).catch(() => ({ imgs: [], vids: [], tail: '', loading: false }));

    if (snap.loading) sawActivity = true;

    if (snap.tail && detectGeminiChallenge(snap.tail)) {
      return { ok: false, code: 'CAPTCHA', message: 'Gemini 生成过程中触发人机验证，已立即暂停保护账号' };
    }

    if (stage === 'video' && snap.vids && snap.vids.length) {
      markStep('5/5 正在下载成片');
      const safeId = String(shot.id || 'shot').replace(/[^a-zA-Z0-9_-]/g, '_');
      const outFile = path.join(dataDir, 'assets', `${safeId}_video_${Date.now()}.mp4`);
      await downloadFromPage(page, snap.vids[snap.vids.length - 1], outFile);
      return { ok: true, file: outFile };
    }

    if (stage === 'image' && snap.imgs && snap.imgs.length) {
      // 等 1.5s 确保高清大图加载完成
      await sleep(1500);
      markStep('5/5 正在下载高清图');
      const best = snap.imgs[snap.imgs.length - 1];
      const safeId = String(shot.id || 'shot').replace(/[^a-zA-Z0-9_-]/g, '_');
      const outFile = path.join(dataDir, 'assets', `${safeId}_image_${Date.now()}.png`);
      await downloadFromPage(page, best.src, outFile);
      return { ok: true, file: outFile };
    }

    if (snap.tail) {
      if (QUOTA_EXHAUSTED_RE.test(snap.tail)) return { ok: false, code: 'NO_CREDITS', message: 'Gemini 今日生图/生成额度已达上限，已休眠换号' };
      if (REFUSAL_RE.test(snap.tail)) return { ok: false, code: 'POLICY_BLOCKED', message: 'Gemini 内容安全审核拒绝生成该画面' };
      if (RATE_LIMIT_RE.test(snap.tail) && !snap.loading) return { ok: false, code: 'ERROR', message: 'Gemini 临时限流或响应异常，稍后自动换号重试' };
    }

    if (!sawActivity && Date.now() - submitAt > 45000) {
      return { ok: false, code: 'ERROR', message: 'Gemini 提交后 45 秒无响应，已提前终止空等' };
    }
  }
  return { ok: false, code: 'ERROR', message: '等待 Gemini 生成结果超时' };
}

module.exports = {
  platform: 'gemini',
  GEMINI,
  SEL,
  parseGeminiQuota,
  buildGeminiPrompt,
  detectGeminiChallenge,
  readQuota,
  generate,
};
