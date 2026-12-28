const fs = require('fs');
const path = require('path');
const { MuseWebPage } = require('./museWebPage');
const visionLocator = require('../visionLocator');
const { assertSafePublicHttpUrl } = require('../socialExtractor');

// Vidu (https://www.vidu.com/) 真实网页适配器（已基于官网实测 DOM 校准）
// 实测路由：
// - 图生视频: https://www.vidu.com/create/img2video (main textarea + 1 hidden input[type="file"])
// - 文生视频: https://www.vidu.com/create/text2video (main textarea + Aspect Ratio combobox)
// - 参考图生图: https://www.vidu.com/create/reference2image ([data-testid="prompt-text-editor"] + input[type="file"] + Aspect Ratio)
// - 文生图: https://www.vidu.com/create/text2image (main textarea + Aspect Ratio combobox)
// 关键 SPA 特性：切换页面后旧面板会隐藏留在 DOM 中，所有选择器必须严格过滤到当前可见面板！

const VIDU = {
  origin: 'https://www.vidu.com',
  home: 'https://www.vidu.com/',
  img2video: 'https://www.vidu.com/create/img2video',
  text2video: 'https://www.vidu.com/create/text2video',
  ref2image: 'https://www.vidu.com/create/reference2image',
  text2image: 'https://www.vidu.com/create/text2image',
};

const SEL = {
  submitBtn: 'button[data-testid="form-submit-button"]',
  richEditor: '[data-testid="prompt-text-editor"], div.tiptap.ProseMirror[contenteditable="true"]',
  modelBtn: 'button[role="combobox"]#model-selection',
  headerSignIn: 'header button, [role="banner"] button, header a, [role="banner"] a',
};

const QUOTA_EXHAUSTED_RE = /insufficient\s*credits|out\s*of\s*credits|not\s*enough\s*credits|积分不足|積分不足|余额不足|点数不足/i;
const POLICY_RE = /violat(?:e|es|ion)|community\s*guidelines?|content\s*policy|unsafe|prohibited|sensitive|moderation|违规|違規|不符合规范|审核未通过/i;
const RATE_LIMIT_RE = /too\s*many\s*requests|rate\s*limit|try\s*again\s*later|server\s*busy|请求过于频繁|操作太频繁|系统繁忙/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 按当前任务阶段与是否有参考图选择最精准的 Vidu 官方路由 */
function selectViduRoute(stage, hasImage) {
  if (stage === 'image') return hasImage ? VIDU.ref2image : VIDU.text2image;
  return hasImage ? VIDU.img2video : VIDU.text2video;
}

/** 解析 Vidu 页面剩余积分（兼容英文 / 简繁中文） */
function parseViduQuota(text, headerCredits = null, now = Date.now()) {
  const s = String(text || '').normalize('NFKC');
  if (QUOTA_EXHAUSTED_RE.test(s) && (headerCredits === null || Number(headerCredits) <= 0)) {
    return {
      plan: 'Vidu',
      credits: 0,
      remainingCredits: 0,
      remainingLabel: '0 积分（额度不足）',
      additional: { usedPercent: null, remainingLabel: '0 积分', remainingApprox: 0, expiryLabel: '周期刷新' },
      readAt: now,
    };
  }
  let val = Number.isFinite(Number(headerCredits)) && headerCredits !== null ? Number(headerCredits) : null;
  if (val === null) {
    const m =
      /(?:credits?|积分|積分)\s*[：:\s]*(\d+(?:,\d{3})*)/i.exec(s) ||
      /(\d+(?:,\d{3})*)\s*(?:credits?|积分|積分)/i.exec(s);
    if (m) {
      const n = Number(m[1].replace(/,/g, ''));
      if (Number.isFinite(n) && n >= 0 && n <= 10000000) val = n;
    }
  }
  const planM = /\b(Ultimate|Premium|Pro|Standard|Free)\b/i.exec(s);
  const plan = planM ? `Vidu (${planM[1]})` : 'Vidu';
  if (val !== null) {
    return {
      plan,
      credits: val,
      remainingCredits: val,
      remainingLabel: `${val} 积分`,
      usedPercent: null,
      additional: { usedPercent: null, remainingLabel: `${val} 积分`, remainingApprox: val, expiryLabel: '周期刷新' },
      readAt: now,
    };
  }
  return {
    plan,
    credits: 20,
    remainingCredits: null,
    remainingLabel: '已在线（未识别精确积分）',
    usedPercent: null,
    readAt: now,
  };
}

/** 拼装 Vidu 提示词并保留 9:16 / 16:9 画幅约束 */
function buildViduPrompt(stage, shot, aspectRatio = '9:16') {
  const raw = stage === 'image'
    ? (shot.imagePrompt || shot.videoPrompt || shot.voiceover || '')
    : (shot.videoPrompt || shot.imagePrompt || shot.voiceover || '');
  const p = String(raw || '').trim();
  if (!p) return '';
  if (/9:16|16:9|vertical|portrait|landscape/i.test(p)) return p;
  return aspectRatio === '16:9' ? `${p}. Horizontal 16:9 widescreen framing.` : `${p}. Vertical 9:16 portrait framing.`;
}

/** 等待 Vidu 创作页加载完成，并严格基于顶栏 Sign in 按钮识别未登录访客态 */
async function waitReady(page, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const u = page.url();
    if (/\/login|\/signin|accounts\.google\.com\/(?:v3\/)?signin|ServiceLogin/i.test(u)) {
      return 'login';
    }
    const st = await page.eval(`((selRich, selSignIn, selSubmit) => {
      const vis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 8 && r.height > 8 && getComputedStyle(el).visibility !== 'hidden';
      };
      const hasSignIn = Array.from(document.querySelectorAll(selSignIn)).some((b) =>
        vis(b) && /^(?:sign in|log in|登录|登入|登录\\/注册)$/i.test((b.innerText || '').replace(/\\s+/g, ' ').trim())
      );
      const hasEditor = Array.from(document.querySelectorAll('main textarea, ' + selRich)).some(vis);
      const hasSubmit = Array.from(document.querySelectorAll(selSubmit)).some(vis);
      return {
        ready: document.readyState === 'complete' && (hasEditor || hasSubmit) && !hasSignIn,
        login: document.readyState === 'complete' && hasSignIn,
      };
    })(${JSON.stringify(SEL.richEditor)}, ${JSON.stringify(SEL.headerSignIn)}, ${JSON.stringify(SEL.submitBtn)})`).catch(() => ({ ready: false, login: false }));

    if (st.ready) return 'ready';
    if (st.login) return 'login';
    await sleep(700);
  }
  return 'timeout';
}

/** 读取 Vidu 账户剩余积分 */
async function readQuota(win) {
  const page = new MuseWebPage(win.webContents);
  if (!/vidu\.(?:com|cn)/i.test(page.url()) || !/\/create\//i.test(page.url())) {
    await page.load(VIDU.text2video, 45000).catch(() => {});
  }
  const st = await waitReady(page, 25000);
  if (st === 'login') throw new Error('LOGIN_EXPIRED');

  const raw = await page.eval(`(() => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 4 && r.height > 4;
    };
    let headerNum = null;
    const cands = Array.from(document.querySelectorAll('header button, header a, header span, [role="banner"] button, [role="banner"] span, [class*="credit" i]')).filter(vis);
    for (const el of cands) {
      const r = el.getBoundingClientRect();
      if (r.top > 140) continue;
      const t = (el.innerText || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
      const m = /^(\\d+(?:,\\d{3})*)(?:\\s*(?:credits?|积分|積分))?$/i.exec(t) || /(?:credits?|积分|積分)[：:\\s]*(\\d+(?:,\\d{3})*)/i.exec(t);
      if (m) {
        const n = Number(m[1].replace(/,/g, ''));
        if (Number.isFinite(n) && n >= 0 && n <= 10000000) {
          headerNum = n;
          break;
        }
      }
    }
    return {
      headerNum,
      bodyText: (document.body ? document.body.innerText : '').slice(0, 6000),
    };
  })()`).catch(() => ({ headerNum: null, bodyText: '' }));

  return parseViduQuota(raw.bodyText, raw.headerNum);
}

/** 配置 Vidu 当前可见面板的画幅比例（9:16 / 16:9）与生成数量固定为 1（省积分） */
async function configureViduOptions(page, { aspectRatio = '9:16' }) {
  const want = aspectRatio === '16:9' ? '16:9' : '9:16';

  // 1. 仅操作当前可见面板的 Radix UI Aspect Ratio combobox
  const trig = await page.eval(`((target) => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 16 && r.height > 14 && getComputedStyle(el).visibility !== 'hidden';
    };
    const combos = Array.from(document.querySelectorAll('button[role="combobox"]')).filter(vis);
    const ratioBtn = combos.find((b) => /^(?:16:9|9:16|1:1|4:3|3:4)$/.test((b.innerText || '').trim()));
    if (!ratioBtn) return null;
    if ((ratioBtn.innerText || '').trim() === target) return { done: true };
    ratioBtn.scrollIntoView({ block: 'center' });
    const r = ratioBtn.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })(${JSON.stringify(want)})`).catch(() => null);

  if (trig && !trig.done) {
    await page.clickAt(trig.x, trig.y).catch(() => {});
    await sleep(420);
    const optPt = await page.eval(`((target) => {
      const opts = Array.from(document.querySelectorAll('[role="listbox"] [role="option"]')).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 16 && r.height > 14 && (el.innerText || '').trim() === target;
      });
      const pick = opts[opts.length - 1];
      if (!pick) return null;
      const r = pick.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })(${JSON.stringify(want)})`).catch(() => null);
    if (optPt) {
      await page.clickAt(optPt.x, optPt.y).catch(() => {});
      await sleep(320);
    } else {
      await page.pressEscape().catch(() => {});
    }
  }

  // 2. 生成数量 Amount 固定设为 1，避免默认出 2~4 条浪费积分
  const amtPt = await page.eval(`(() => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 10 && r.height > 10 && getComputedStyle(el).visibility !== 'hidden';
    };
    const groups = Array.from(document.querySelectorAll('[role="radiogroup"]')).filter(vis);
    for (const g of groups) {
      const items = Array.from(g.querySelectorAll('label, button, [role="radio"]')).filter(vis);
      const texts = items.map((x) => (x.innerText || '').trim());
      if (texts.includes('1') && texts.includes('2') && texts.length <= 4) {
        const one = items.find((x) => (x.innerText || '').trim() === '1');
        if (one) {
          const r = one.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        }
      }
    }
    return null;
  })()`).catch(() => null);
  if (amtPt) {
    await page.clickAt(amtPt.x, amtPt.y).catch(() => {});
    await sleep(250);
  }
}

/** 仅向当前可见面板内的 input[type="file"] 静默注入首帧/参考图 */
async function uploadViduImage(page, imagePath) {
  const marked = await page.eval(`(() => {
    document.querySelectorAll('[data-cliphive-vidu-up]').forEach((e) => e.removeAttribute('data-cliphive-vidu-up'));
    const inputs = Array.from(document.querySelectorAll('input[type="file"]')).filter((inp) => !inp.disabled);
    // 关键：Vidu SPA 保留隐藏旧面板，必须找祖先容器可见的 file input！
    const isAncestorVisible = (el) => {
      let cur = el.parentElement;
      for (let i = 0; cur && i < 6; i++, cur = cur.parentElement) {
        const r = cur.getBoundingClientRect();
        if (r.width >= 30 && r.height >= 30 && getComputedStyle(cur).visibility !== 'hidden') return true;
      }
      return false;
    };
    const visInputs = inputs.filter(isAncestorVisible);
    const pick = visInputs.find((x) => !/audio/i.test(x.accept || '')) || visInputs[0] || inputs[inputs.length - 1];
    if (!pick) return false;
    pick.setAttribute('data-cliphive-vidu-up', '1');
    return true;
  })()`).catch(() => false);

  if (marked) {
    const ok = await page.setFiles('[data-cliphive-vidu-up="1"]', [imagePath]);
    if (ok) {
      await sleep(2200);
      return true;
    }
  }
  return false;
}

/** 同源下载 Vidu 生成的高清视频/图片（拦截私网/回环 SSRF） */
async function downloadFromPage(page, url, destFile, minBytes = 15000) {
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
      for (let i = 0; i < a.length; i += 32768) s += String.fromCharCode.apply(null, a.subarray(i, i + 32768));
      return { ok: true, size: b.size, b64: btoa(s) };
    } catch (e) { return { ok: false, err: String(e) }; } finally { clearTimeout(tm); }
  })(${JSON.stringify(url)})`, 185000);
  if (!res || !res.ok || !res.b64 || res.size < minBytes) {
    throw new Error((res && res.err) || '下载 Vidu 产物失败');
  }
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  fs.writeFileSync(destFile, Buffer.from(res.b64, 'base64'));
  return destFile;
}

async function generate({ win, stage, shot, dataDir, aspectRatio = '9:16', onStep = () => {}, isCancelled = () => false }) {
  const page = new MuseWebPage(win.webContents);
  const markStep = (t) => { try { onStep(t); } catch { /* ignore */ } };

  const hasImage = !!(shot.sourceImage && fs.existsSync(shot.sourceImage));
  const targetUrl = selectViduRoute(stage, hasImage);
  markStep(stage === 'image' ? '1/6 打开 Vidu 生图工作台' : (hasImage ? '1/6 打开 Vidu 图生视频工作台' : '1/6 打开 Vidu 文生视频工作台'));
  if (!page.url().startsWith(targetUrl)) {
    await page.load(targetUrl, 45000).catch(() => {});
  }
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
  const st = await waitReady(page, 45000);
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
  if (st === 'login') return { ok: false, code: 'LOGIN_EXPIRED', message: 'Vidu 登录态已失效，请重新登录' };
  if (st !== 'ready') return { ok: false, code: 'ERROR', message: 'Vidu 创作页面加载超时，请打开窗口确认是否需要登录或过验证' };

  markStep('2/6 配置画幅与数量×1');
  await configureViduOptions(page, { aspectRatio });

  if (hasImage) {
    markStep(stage === 'image' ? '3/6 上传参考定妆图' : '3/6 上传首帧原图');
    const upOk = await uploadViduImage(page, shot.sourceImage);
    if (!upOk && stage === 'video') {
      return { ok: false, code: 'ERROR', message: 'Vidu 首帧图上传失败（未检测到当前可见面板的上传控件）' };
    }
  }

  // 记录提交前页面已有媒体 URL 基线
  const baseline = await page.eval(`(() => {
    const srcs = [];
    document.querySelectorAll('video').forEach((v) => {
      const s = v.currentSrc || v.src || ((v.querySelector('source') || {}).src) || '';
      if (s) srcs.push(s);
    });
    document.querySelectorAll('img').forEach((im) => {
      const s = im.currentSrc || im.src || '';
      if (s && im.naturalWidth >= 200) srcs.push(s);
    });
    return { srcs };
  })()`).catch(() => ({ srcs: [] }));
  const baseSet = new Set(baseline.srcs || []);

  // 写入提示词（严格定位当前可见面板的 main textarea 或 [data-testid="prompt-text-editor"]）
  markStep('4/6 写入提示词并提交');
  const promptText = buildViduPrompt(stage, shot, aspectRatio);
  const editorPt = await page.eval(`((selRich) => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 120 && r.height >= 24 && getComputedStyle(el).visibility !== 'hidden';
    };
    const ed = Array.from(document.querySelectorAll(selRich)).find(vis)
      || Array.from(document.querySelectorAll('main textarea, textarea')).find(vis);
    if (!ed) return null;
    ed.scrollIntoView({ block: 'center' });
    ed.focus();
    if (ed.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) setter.call(ed, ''); else ed.value = '';
      ed.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      try {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(ed);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('delete', false);
      } catch {}
    }
    const r = ed.getBoundingClientRect();
    return { x: Math.round(r.left + Math.min(60, r.width / 2)), y: Math.round(r.top + r.height / 2) };
  })(${JSON.stringify(SEL.richEditor)})`).catch(() => null);
  if (!editorPt) return { ok: false, code: 'ERROR', message: '未找到 Vidu 当前可见面板的提示词输入框' };
  await page.clickAt(editorPt.x, editorPt.y);
  await sleep(200);
  await page.insertText(promptText);
  await sleep(450);

  // 点击当前可见的 button[data-testid="form-submit-button"]（AI 视觉兜底）
  let genPt = await page.eval(`((subSel) => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 24 && r.height > 20 && getComputedStyle(el).visibility !== 'hidden';
    };
    const pick = Array.from(document.querySelectorAll(subSel)).find((b) => vis(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
    if (!pick) return null;
    pick.scrollIntoView({ block: 'center' });
    const r = pick.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })(${JSON.stringify(SEL.submitBtn)})`).catch(() => null);

  if (!genPt) {
    genPt = await visionLocator.locateButtonInWindow(win, 'The primary Create / 生成 submit button in Vidu');
  }
  if (!genPt) return { ok: false, code: 'ERROR', message: 'Vidu「Create / 生成」按钮不可点击（可能积分不足或首帧尚未上传完成）' };
  await page.clickAt(genPt.x, genPt.y);

  markStep('5/6 等待 Vidu 渲染出片');
  const submitAt = Date.now();
  const timeoutMs = stage === 'video' ? 6 * 60 * 1000 : 2.5 * 60 * 1000;
  const deadline = submitAt + timeoutMs;

  while (Date.now() < deadline) {
    await sleep(3000);
    if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
    const elapsedSec = Math.floor((Date.now() - submitAt) / 1000);
    if (elapsedSec > 0 && elapsedSec % 9 < 3) {
      markStep(`5/6 等待 Vidu 渲染 (${elapsedSec}s)`);
    }

    const snap = await page.eval(`((wantVideo, baseList) => {
      const base = new Set(baseList);
      const alerts = Array.from(document.querySelectorAll('[role="alert"], [data-sonner-toast], [class*="toast" i], [class*="error" i]'))
        .map((e) => (e.innerText || '').trim())
        .filter((t) => t && t.length <= 220);
      const alertTxt = alerts.join(' | ');
      const bodyTop = (document.body ? document.body.innerText : '').slice(0, 3000);

      let foundUrl = '';
      if (wantVideo) {
        for (const v of Array.from(document.querySelectorAll('video'))) {
          const s = v.currentSrc || v.src || ((v.querySelector('source') || {}).src) || '';
          if (s && /^https?:|^blob:/i.test(s) && !base.has(s) && (v.readyState >= 1 || v.videoWidth > 64)) {
            foundUrl = s;
            break;
          }
        }
      } else {
        for (const im of Array.from(document.querySelectorAll('img'))) {
          const s = im.currentSrc || im.src || '';
          const r = im.getBoundingClientRect();
          if (s && /^https?:/i.test(s) && !base.has(s) && im.complete && im.naturalWidth >= 400 && r.width >= 100 && !/avatar|logo|icon|banner/i.test(s + ' ' + (im.alt || ''))) {
            foundUrl = s;
            break;
          }
        }
      }
      return { foundUrl, alertTxt, bodyTop };
    })(${JSON.stringify(stage === 'video')}, ${JSON.stringify(Array.from(baseSet))})`).catch(() => ({ foundUrl: '', alertTxt: '', bodyTop: '' }));

    if (QUOTA_EXHAUSTED_RE.test(snap.alertTxt || '')) {
      return { ok: false, code: 'NO_CREDITS', message: '该 Vidu 账号积分不足，自动切换本池下一账号' };
    }
    if (POLICY_RE.test(snap.alertTxt || '')) {
      return { ok: false, code: 'POLICY_BLOCKED', message: `Vidu 内容安全审核拦截：${snap.alertTxt.slice(0, 140)}` };
    }
    if (RATE_LIMIT_RE.test(snap.alertTxt || '')) {
      return { ok: false, code: 'ERROR', message: `Vidu 频控限流：${snap.alertTxt.slice(0, 120)}` };
    }

    if (snap.foundUrl && (stage !== 'video' || Date.now() - submitAt >= 12000)) {
      markStep('6/6 正在下载 Vidu 高清成品');
      const ext = stage === 'video' ? '.mp4' : '.png';
      const safeId = String(shot.id || 'shot').replace(/[^a-zA-Z0-9_-]/g, '_');
      const safeStage = String(stage || 'video').replace(/[^a-zA-Z0-9_-]/g, '_');
      const outFile = path.join(dataDir, 'assets', `${safeId}_${safeStage}_${Date.now()}${ext}`);
      try {
        const saved = await downloadFromPage(page, snap.foundUrl, outFile, stage === 'video' ? 20000 : 5000);
        return { ok: true, file: saved };
      } catch (e) {
        return { ok: false, code: 'ERROR', message: '下载 Vidu 产物失败：' + String(e.message || e) };
      }
    }
    if (QUOTA_EXHAUSTED_RE.test(snap.bodyTop || '') && Date.now() - submitAt > 25000 && !snap.foundUrl) {
      return { ok: false, code: 'NO_CREDITS', message: '该 Vidu 账号积分不足，自动切换本池下一账号' };
    }
  }

  return { ok: false, code: 'ERROR', message: '等待 Vidu 生成超时（可打开窗口查看是否排队较久或需过验证）' };
}

module.exports = {
  platform: 'vidu',
  VIDU,
  SEL,
  selectViduRoute,
  parseViduQuota,
  buildViduPrompt,
  readQuota,
  generate,
};
