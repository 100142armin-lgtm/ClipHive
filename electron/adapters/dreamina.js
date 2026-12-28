const fs = require('fs');
const path = require('path');
const { MuseWebPage } = require('./museWebPage');
const visionLocator = require('../visionLocator');
const { assertSafePublicHttpUrl } = require('../socialExtractor');

// Dreamina（即梦国际版 · https://dreamina.capcut.com）真实网页适配器
// 支持：Seedream 生图 + Seedance 生视频（首帧图上传、9:16 竖屏锁定、无水印下载、同源直链兜底、AI 视觉找按钮兜底）

const DREAMINA = {
  origin: 'https://dreamina.capcut.com',
  home: 'https://dreamina.capcut.com/ai-tool/home',
  imageGen: 'https://dreamina.capcut.com/ai-tool/generate/?type=image',
  videoGen: 'https://dreamina.capcut.com/ai-tool/generate/?type=video',
};

const SEL = {
  promptEditor: 'div.tiptap.ProseMirror[contenteditable="true"][role="textbox"]',
  submitBtn: 'button[data-testid="dreamina.generator.submit"]',
  refUpload: '[class*="reference-upload"], [data-content-generator-references="true"] [role="button"]',
  ratioGroup: '.lv-popover-content [role="radiogroup"][class*="aspect-ratio-radio-group"]',
  loginMarkers: '[class*="login-button-wrapper"], [class*="project-login-prompt"]',
};

const QUOTA_EXHAUSTED_RE = /insufficient\s*credits|out\s*of\s*credits|not\s*enough\s*credits|积分不足|積分不足|余额不足|餘額不足|点数不足|點數不足/i;
const POLICY_RE = /violat(?:e|es|ion)|community\s*guidelines?|content\s*policy|unsafe|prohibited|sensitive|违规|違規|不符合规范|不符合規範|审核未通过|審核未通過/i;
const RATE_LIMIT_RE = /too\s*many\s*requests|rate\s*limit|try\s*again\s*later|server\s*busy|请求过于频繁|操作太频繁|系统繁忙/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 解析 Dreamina（即梦国际版）页面剩余积分（兼容英文 / 简繁中文） */
function parseDreaminaQuota(text, headerCredits = null, now = Date.now()) {
  const s = String(text || '').normalize('NFKC');
  if (QUOTA_EXHAUSTED_RE.test(s) && (headerCredits === null || Number(headerCredits) <= 0)) {
    return {
      plan: 'Dreamina',
      credits: 0,
      remainingCredits: 0,
      remainingLabel: '0 积分（额度不足）',
      additional: { usedPercent: null, remainingLabel: '0 积分', remainingApprox: 0, expiryLabel: '每日/会员周期刷新' },
      readAt: now,
    };
  }
  let val = Number.isFinite(Number(headerCredits)) && headerCredits !== null ? Number(headerCredits) : null;
  if (val === null) {
    const m =
      /(?:credits?|积分|積分|点数|點數)\s*[：:\s]*(\d+(?:,\d{3})*)/i.exec(s) ||
      /(\d+(?:,\d{3})*)\s*(?:credits?|积分|積分|点数|點數)/i.exec(s);
    if (m) {
      const n = Number(m[1].replace(/,/g, ''));
      if (Number.isFinite(n) && n >= 0 && n <= 10000000) val = n;
    }
  }
  const planM = /\b(Ultra|Pro|Standard|Basic|Premium|Plus|Free)\b/i.exec(s);
  const plan = planM ? `Dreamina (${planM[1]})` : 'Dreamina';
  if (val !== null) {
    return {
      plan,
      credits: val,
      remainingCredits: val,
      remainingLabel: `${val} 积分`,
      usedPercent: null,
      additional: { usedPercent: null, remainingLabel: `${val} 积分`, remainingApprox: val, expiryLabel: '每日/会员周期刷新' },
      readAt: now,
    };
  }
  return {
    plan,
    credits: 120,
    remainingCredits: null,
    remainingLabel: '已在线（未识别精确积分）',
    usedPercent: null,
    readAt: now,
  };
}

/** 拼装 Dreamina 提示词（保留高电影质感英文词与画幅约束） */
function buildDreaminaPrompt(stage, shot, aspectRatio = '9:16') {
  const raw = stage === 'image'
    ? (shot.imagePrompt || shot.videoPrompt || shot.voiceover || '')
    : (shot.videoPrompt || shot.imagePrompt || shot.voiceover || '');
  const p = String(raw || '').trim();
  if (!p) return '';
  if (/9:16|16:9|vertical|portrait|landscape/i.test(p)) return p;
  return aspectRatio === '16:9' ? `${p}. Horizontal 16:9 widescreen framing.` : `${p}. Vertical 9:16 portrait framing.`;
}

/** 等待 Dreamina 创作页加载完成并识别是否掉登录 */
async function waitReady(page, stage = 'video', timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let triedNav = false;
  while (Date.now() < deadline) {
    const u = page.url();
    if (/\/login|passport\.|accounts\.google\.com\/(?:v3\/)?signin|ServiceLogin/i.test(u)) {
      return 'login';
    }
    const st = await page.eval(`(() => {
      const vis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 8 && r.height > 8;
      };
      const hasLoginGate = Array.from(document.querySelectorAll(${JSON.stringify(SEL.loginMarkers)})).some(vis)
        || Array.from(document.querySelectorAll('button, a, div[role="button"]')).some((b) => vis(b) && /^(?:sign in|log in|sign up|登录|登入|登入\\s*免費點數|登入開始創作|登录\\/注册)$/i.test((b.innerText || '').replace(/\\s+/g, ' ').trim()));
      const input = document.querySelector(${JSON.stringify(SEL.promptEditor)})
        || Array.from(document.querySelectorAll('textarea, div[contenteditable="true"][role="textbox"], div[contenteditable="true"]')).find((el) => {
          if (!vis(el)) return false;
          const r = el.getBoundingClientRect();
          return r.width >= 140 && r.height >= 24;
        });
      return {
        ready: document.readyState === 'complete' && !!input && !hasLoginGate,
        login: document.readyState === 'complete' && hasLoginGate,
        onHome: /\\/ai-tool\\/home/i.test(location.pathname),
      };
    })()`).catch(() => ({ ready: false, login: false, onHome: false }));

    if (st.ready) return 'ready';
    if (st.login) return 'login';
    if (st.onHome && !triedNav && Date.now() > deadline - timeoutMs + 3000) {
      triedNav = true;
      await page.load(stage === 'image' ? DREAMINA.imageGen : DREAMINA.videoGen, 30000).catch(() => {});
    }
    await sleep(750);
  }
  return 'timeout';
}

/** 读取 Dreamina 账户剩余积分 */
async function readQuota(win) {
  const page = new MuseWebPage(win.webContents);
  if (!/dreamina\.capcut\.com/i.test(page.url())) {
    await page.load(DREAMINA.videoGen, 45000).catch(() => {});
  }
  const st = await waitReady(page, 'video', 25000);
  if (st === 'login') throw new Error('LOGIN_EXPIRED');

  const raw = await page.eval(`(() => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 4 && r.height > 4;
    };
    let headerNum = null;
    // 优先在顶部栏 / 侧边栏查找积分数字芯片（含 credit / point / 积分 class 或紧邻金币/闪电图标的数字）
    const creditEls = Array.from(document.querySelectorAll('[class*="credit" i], [class*="point" i], [class*="balance" i], [data-testid*="credit" i], header button, header a, nav button, aside button')).filter(vis);
    for (const el of creditEls) {
      const r = el.getBoundingClientRect();
      if (r.top > 220 && r.left > 280) continue;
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

  return parseDreaminaQuota(raw.bodyText, raw.headerNum);
}

/** 尝试在 Dreamina 底部工具栏里设置 9:16 / 16:9 画幅比例（基于实测 .lv-popover-content aspect-ratio-radio-group） */
async function selectAspectRatio(page, aspectRatio = '9:16') {
  const want = aspectRatio === '16:9' ? '16:9' : '9:16';
  const trig = await page.eval(`((target) => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 16 && r.height > 14;
    };
    const btns = Array.from(document.querySelectorAll('button[class*="toolbar-button"], button, [role="button"], [role="combobox"]')).filter(vis);
    const already = btns.find((b) => {
      const r = b.getBoundingClientRect();
      const t = (b.innerText || '').replace(/\\s+/g, ' ').trim();
      return r.top > window.innerHeight * 0.45 && t.includes(target);
    });
    if (already) return { done: true };
    const ratioTrigger = btns.find((b) => {
      const r = b.getBoundingClientRect();
      const t = (b.innerText || b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
      return r.top > window.innerHeight * 0.45 && /(?:16:9|9:16|21:9|4:3|3:4|1:1|自動比例|自动比例|aspect|ratio|比例|画幅|畫幅|720P|1080P|1\\.5K|2K|4K)/i.test(t);
    });
    if (!ratioTrigger) return null;
    const r = ratioTrigger.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })(${JSON.stringify(want)})`).catch(() => null);

  if (!trig || trig.done) return;
  await page.clickAt(trig.x, trig.y).catch(() => {});
  await sleep(480);

  const optPt = await page.eval(`((target, grpSel) => {
    const grp = document.querySelector(grpSel);
    const pool = grp
      ? Array.from(grp.querySelectorAll('label.lv-radio, [role="radio"], button'))
      : Array.from(document.querySelectorAll('.lv-popover-content label.lv-radio, [role="option"], [role="menuitem"], [role="radio"], button'));
    const match = pool.find((el) => {
      const r = el.getBoundingClientRect();
      if (r.width < 16 || r.height < 14) return false;
      const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
      return t === target || (t.length <= 20 && t.includes(target));
    });
    if (!match) return null;
    const r = match.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })(${JSON.stringify(want)}, ${JSON.stringify(SEL.ratioGroup)})`).catch(() => null);

  if (optPt) {
    await page.clickAt(optPt.x, optPt.y).catch(() => {});
    await sleep(380);
  }
  await page.pressEscape().catch(() => {});
  await sleep(200);
}

/** 上传参考图 / 首帧图（CDP FileChooser 静默拦截实测 [class*="reference-upload"] + input[type="file"] 直注双保险） */
async function uploadReferenceImage(page, imagePath) {
  // 1. 若页面中已挂载 file input，直接 CDP setFiles（零弹窗！）
  const marked = await page.eval(`(() => {
    document.querySelectorAll('[data-cliphive-dr-up]').forEach((e) => e.removeAttribute('data-cliphive-dr-up'));
    const inputs = Array.from(document.querySelectorAll('input[type="file"]')).filter((x) => !x.disabled);
    const imgInp = inputs.find((x) => /image|png|jpg|jpeg|webp/i.test(x.accept || '')) || inputs[0];
    if (!imgInp) return false;
    imgInp.setAttribute('data-cliphive-dr-up', '1');
    return true;
  })()`).catch(() => false);

  if (marked) {
    const ok = await page.setFiles('[data-cliphive-dr-up="1"]', [imagePath]);
    if (ok) {
      await sleep(1800);
      return true;
    }
  }

  // 2. 点击实测的左侧参考图上传槽位 [class*="reference-upload"] 并用 CDP FileChooser 静默注入
  const upPt = await page.eval(`((refSel) => {
    const direct = Array.from(document.querySelectorAll(refSel)).find((el) => {
      const r = el.getBoundingClientRect();
      return r.width >= 24 && r.height >= 24;
    });
    const pick = direct || Array.from(document.querySelectorAll('button, [role="button"], div')).find((el) => {
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.height < 20 || r.width > 240 || r.top < window.innerHeight * 0.4) return false;
      const t = ((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '')).replace(/\\s+/g, ' ').trim();
      return /(?:first\\s*frame|start\\s*frame|reference|upload|參考|参考|首帧|首幀|上传|上傳)/i.test(t);
    });
    if (!pick) return null;
    pick.scrollIntoView({ block: 'center' });
    const r = pick.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })(${JSON.stringify(SEL.refUpload)})`).catch(() => null);

  if (!upPt) return false;
  const viaChooser = await page.uploadViaFileChooser(() => page.clickAt(upPt.x, upPt.y), [imagePath], 5000);
  if (viaChooser) {
    await sleep(1800);
    return true;
  }
  return false;
}

/** 同源上下文拉取媒体直链落盘（兼容带 Cookie/防盗链的无水印成片，拦截私网/回环 SSRF） */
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
    throw new Error((res && res.err) || '下载 Dreamina 产物失败');
  }
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  fs.writeFileSync(destFile, Buffer.from(res.b64, 'base64'));
  return destFile;
}

async function generate({ win, stage, shot, dataDir, aspectRatio = '9:16', onStep = () => {}, isCancelled = () => false }) {
  const page = new MuseWebPage(win.webContents);
  const markStep = (t) => { try { onStep(t); } catch { /* ignore */ } };

  const targetUrl = stage === 'image' ? DREAMINA.imageGen : DREAMINA.videoGen;
  markStep(stage === 'image' ? '1/6 打开 Dreamina 生图工作台' : '1/6 打开 Dreamina 生视频工作台');
  if (!page.url().startsWith(targetUrl)) {
    await page.load(targetUrl, 45000).catch(() => {});
  }
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
  const st = await waitReady(page, stage, 45000);
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
  if (st === 'login') return { ok: false, code: 'LOGIN_EXPIRED', message: 'Dreamina 登录态已失效，请重新登录' };
  if (st !== 'ready') return { ok: false, code: 'ERROR', message: 'Dreamina 创作页面加载超时，请打开窗口确认是否需要过验证或登录' };

  markStep('2/6 配置 9:16 画幅');
  await selectAspectRatio(page, aspectRatio);

  // 上传首帧图 / 参考图
  const hasImage = !!(shot.sourceImage && fs.existsSync(shot.sourceImage));
  if (hasImage) {
    markStep(stage === 'image' ? '3/6 上传参考定妆图' : '3/6 上传首帧原图');
    const upOk = await uploadReferenceImage(page, shot.sourceImage);
    if (!upOk && stage === 'video') {
      return { ok: false, code: 'ERROR', message: 'Dreamina 首帧图上传未找到槽位（可打开 Dreamina 窗口查看页面是否改版）' };
    }
  }

  // 记录提交前页面上所有已有视频/图片链接作为基线（绝不把旧作品误当成新成片！）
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

  // 写入提示词（实测为 Tiptap ProseMirror 富文本输入框）
  markStep('4/6 写入提示词并提交');
  const promptText = buildDreaminaPrompt(stage, shot, aspectRatio);
  const editorPt = await page.eval(`((edSel) => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 140 && r.height >= 24;
    };
    const ed = document.querySelector(edSel)
      || Array.from(document.querySelectorAll('textarea, div[contenteditable="true"][role="textbox"], div[contenteditable="true"]')).find(vis);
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
  })(${JSON.stringify(SEL.promptEditor)})`).catch(() => null);
  if (!editorPt) return { ok: false, code: 'ERROR', message: '未找到 Dreamina 提示词输入框' };
  await page.clickAt(editorPt.x, editorPt.y);
  await sleep(200);
  await page.insertText(promptText);
  await sleep(450);

  // 点击实测纯图标圆形提交按钮 button[data-testid="dreamina.generator.submit"]（全语言通用 + AI 视觉兜底）
  let genPt = await page.eval(`((subSel) => {
    const direct = document.querySelector(subSel);
    if (direct && !direct.disabled && !direct.classList.contains('lv-btn-disabled') && direct.getAttribute('aria-disabled') !== 'true') {
      direct.scrollIntoView({ block: 'center' });
      const r = direct.getBoundingClientRect();
      if (r.width > 16 && r.height > 16) return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    }
    const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter((b) => {
      const r = b.getBoundingClientRect();
      if (r.width < 24 || r.height < 22) return false;
      if (b.disabled || b.classList.contains('lv-btn-disabled') || b.getAttribute('aria-disabled') === 'true') return false;
      const t = ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').trim();
      return /^(?:generate|create|生成|產生|立即生成|开始生成|開始生成)(?:\\s*\\d+)?$/i.test(t);
    });
    btns.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
    const pick = btns[0];
    if (!pick) return null;
    pick.scrollIntoView({ block: 'center' });
    const r = pick.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })(${JSON.stringify(SEL.submitBtn)})`).catch(() => null);

  if (!genPt) {
    genPt = await visionLocator.locateButtonInWindow(
      win,
      'The primary Generate / 生成 submit button next to the prompt input box in Dreamina'
    );
  }
  if (!genPt) return { ok: false, code: 'ERROR', message: '未找到可用的 Dreamina「生成 / Generate」按钮（可能积分不足或按钮已改版）' };
  await page.clickAt(genPt.x, genPt.y);

  // 监听网络直链与页面新媒体元素
  markStep('5/6 等待 Dreamina 渲染出片');
  const submitAt = Date.now();
  const timeoutMs = stage === 'video' ? 6 * 60 * 1000 : 2.5 * 60 * 1000;
  const deadline = submitAt + timeoutMs;

  while (Date.now() < deadline) {
    await sleep(3000);
    if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
    const elapsedSec = Math.floor((Date.now() - submitAt) / 1000);
    if (elapsedSec > 0 && elapsedSec % 9 < 3) {
      markStep(`5/6 等待 Dreamina 渲染 (${elapsedSec}s)`);
    }

    const snap = await page.eval(`((wantVideo, baseList) => {
      const base = new Set(baseList);
      const alerts = Array.from(document.querySelectorAll('[role="alert"], [class*="toast" i], [class*="message" i], [class*="error" i]'))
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

    const errPool = `${snap.alertTxt || ''} ${snap.bodyTop || ''}`;
    if (QUOTA_EXHAUSTED_RE.test(snap.alertTxt || '')) {
      return { ok: false, code: 'NO_CREDITS', message: '该 Dreamina 账号积分不足，自动切换本池下一账号' };
    }
    if (POLICY_RE.test(snap.alertTxt || '')) {
      return { ok: false, code: 'POLICY_BLOCKED', message: `Dreamina 内容安全审核拦截：${snap.alertTxt.slice(0, 140)}` };
    }
    if (RATE_LIMIT_RE.test(snap.alertTxt || '')) {
      return { ok: false, code: 'ERROR', message: `Dreamina 频控限流：${snap.alertTxt.slice(0, 120)}` };
    }

    if (snap.foundUrl && (stage !== 'video' || Date.now() - submitAt >= 12000)) {
      markStep('6/6 正在下载 Dreamina 高清成品');
      const ext = stage === 'video' ? '.mp4' : '.png';
      const safeId = String(shot.id || 'shot').replace(/[^a-zA-Z0-9_-]/g, '_');
      const safeStage = String(stage || 'video').replace(/[^a-zA-Z0-9_-]/g, '_');
      const outFile = path.join(dataDir, 'assets', `${safeId}_${safeStage}_${Date.now()}${ext}`);
      try {
        const saved = await downloadFromPage(page, snap.foundUrl, outFile, stage === 'video' ? 20000 : 5000);
        return { ok: true, file: saved };
      } catch (e) {
        return { ok: false, code: 'ERROR', message: '下载 Dreamina 产物失败：' + String(e.message || e) };
      }
    }
    if (QUOTA_EXHAUSTED_RE.test(errPool) && Date.now() - submitAt > 25000 && !snap.foundUrl) {
      return { ok: false, code: 'NO_CREDITS', message: '该 Dreamina 账号积分不足，自动切换本池下一账号' };
    }
  }

  return { ok: false, code: 'ERROR', message: '等待 Dreamina 生成超时（可打开窗口查看是否排队较久或需过人机验证）' };
}

module.exports = {
  platform: 'dreamina',
  DREAMINA,
  SEL,
  parseDreaminaQuota,
  buildDreaminaPrompt,
  readQuota,
  generate,
};
