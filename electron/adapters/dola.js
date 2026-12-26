// Dola / Seedance (https://www.dola.com/chat/) 真实网页适配器
// 额度与异常关键词参考开源项目 NewEra-NewHumans / dola-pool (MIT License)
const fs = require('fs');
const path = require('path');
const { MuseWebPage } = require('./museWebPage');
const { assertSafePublicHttpUrl } = require('../socialExtractor');

const DOLA = {
  origin: 'https://www.dola.com',
  chat: 'https://www.dola.com/chat/',
};

const SEL = {
  editor: 'div[data-testid="chat_input_input"] div.tiptap.ProseMirror[contenteditable="true"]',
  uploadBtn: 'button[data-testid="upload_file_button"]',
  videoSkillBtn: 'button[data-testid="skill_bar_button_17"]',
  cookieNoticeBtn: 'button[data-testid="cookie_banner_notice"]',
  loginMarkers: 'div[data-testid="login_content"], button[data-testid="to_login_button"], div[data-testid="not_login_about_us"]',
};

const QUOTA_REM_RE = /(?:今日剩余|剩余|还剩)\s*(\d+)\s*个?(?:视频生成)?(?:额度|次数)?|残り\s*(\d+)\s*(?:ポイント|回)|remaining[^\d]{0,16}(\d+)\s*(?:points?|credits?)/i;
const QUOTA_EXHAUSTED_RE = /今日额度已用完|视频生成额度不足|额度已耗尽|额度不够|免费数量用完|免费次数用完|免费额度用完|免费额度已用完|额度已用完|生成次数已经达到上限|明天再来免费生成|今日免费.*用完|今日.*(?:次数|额度).*上限|本日の(?:動画)?(?:生成)?上限|の上限に到達しました|quota[^\n]{0,20}(?:exhausted|insufficient|reached)|out of credits|daily[^\n]{0,24}(?:limit|quota)[^\n]{0,24}(?:reached|exceeded|used up)/i;
const RATE_LIMIT_RE = /操作太频繁|请求过于频繁|发送太快|休息一下|稍后再试|太忙了|系统繁忙|当前使用人数过多|并发上限|too\s+many\s+requests|rate\s+limit/i;
const REFUSAL_RE = /不符合|违规|无法生成此类|policy|guideline|inappropriate|cannot generate/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 解析 Dola 页面中的每日剩余额度或耗尽提示 */
function parseDolaQuota(text, now = Date.now()) {
  const s = String(text || '').normalize('NFKC');
  if (QUOTA_EXHAUSTED_RE.test(s)) {
    return { remainingCredits: 0, credits: 0, remainingLabel: '今日额度已用完', readAt: now };
  }
  const m = s.match(QUOTA_REM_RE);
  if (m) {
    const val = Number(m[1] || m[2] || m[3]);
    if (Number.isFinite(val) && val >= 0) {
      return { remainingCredits: val, credits: val, remainingLabel: `今日剩余 ${val} 次`, readAt: now };
    }
  }
  return { remainingCredits: null, credits: 10, remainingLabel: '已在线（默认每日额度）', readAt: now };
}

function buildDolaPrompt(shot, aspectRatio = '9:16') {
  const p = (shot.videoPrompt || shot.imagePrompt || shot.voiceover || '').trim();
  const hasZh = /[\u4e00-\u9fa5]/.test(p);
  const ratioHint = aspectRatio === '16:9' ? '16:9' : '9:16';
  if (hasZh) return `生成视频：${p}（画面比例 ${ratioHint}）`;
  return `Generate video (${ratioHint}): ${p}`;
}

/** 自动关闭 Dola 首次打开时的「下载电脑版」推广弹窗与 Cookie 提示条 */
async function dismissDolaBanners(page) {
  await page.eval(`((cookieSel) => {
    const ck = document.querySelector(cookieSel);
    if (ck) { try { ck.click(); } catch {} }
    for (const dlg of Array.from(document.querySelectorAll('[role="dialog"]'))) {
      if (dlg.querySelector('[data-testid="login_content"]')) continue;
      const t = (dlg.innerText || '');
      if (/下载电脑版|download.*desktop/i.test(t)) {
        const closeBtn = dlg.querySelector('button[aria-label*="close" i], button[aria-label*="关闭"], button[class*="close" i]');
        if (closeBtn) { try { closeBtn.click(); } catch {} }
      }
    }
  })(${JSON.stringify(SEL.cookieNoticeBtn)})`).catch(() => {});
}

async function waitReady(page, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await dismissDolaBanners(page);
    const st = await page.eval(`((edSel, loginSel) => {
      const vis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 8 && r.height > 8 && getComputedStyle(el).visibility !== 'hidden';
      };
      const hasLoginWall = Array.from(document.querySelectorAll(loginSel)).some(vis)
        || Array.from(document.querySelectorAll('button, a')).some((b) => vis(b) && /^(?:log in|sign in|登录|登入)$/i.test((b.innerText || '').trim()));
      const input = document.querySelector(edSel) || document.querySelector('textarea, div[contenteditable="true"][role="textbox"], div[contenteditable="true"]');
      return {
        ready: document.readyState === 'complete' && !!input && !hasLoginWall,
        login: document.readyState === 'complete' && hasLoginWall,
      };
    })(${JSON.stringify(SEL.editor)}, ${JSON.stringify(SEL.loginMarkers)})`).catch(() => ({ ready: false, login: false }));
    if (st.ready) return 'ready';
    if (st.login) return 'login';
    await sleep(700);
  }
  return 'timeout';
}

async function readQuota(win) {
  const page = new MuseWebPage(win.webContents);
  if (!page.url().startsWith(DOLA.origin)) await page.load(DOLA.chat, 45000);
  const st = await waitReady(page, 25000);
  if (st === 'login') throw new Error('LOGIN_EXPIRED');
  const txt = await page.eval(`document.body ? document.body.innerText : ''`).catch(() => '');
  return parseDolaQuota(txt);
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
      for (let i = 0; i < a.length; i += 32768) s += String.fromCharCode.apply(null, a.subarray(i, i + 32768));
      return { ok: true, size: b.size, b64: btoa(s) };
    } catch (e) { return { ok: false, err: String(e) }; } finally { clearTimeout(tm); }
  })(${JSON.stringify(cleanUrl)})`, 185000);
  if (!res || !res.ok || !res.b64) throw new Error((res && res.err) || '下载 Dola 视频失败');
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  fs.writeFileSync(destFile, Buffer.from(res.b64, 'base64'));
  return destFile;
}

async function generate({ win, stage, shot, dataDir, aspectRatio = '9:16', onStep = () => {}, isCancelled = () => false }) {
  const page = new MuseWebPage(win.webContents);
  const markStep = (t) => { try { onStep(t); } catch { /* ignore */ } };

  markStep('1/5 打开 Dola 页面');
  await page.load(DOLA.chat, 45000);
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
  const st = await waitReady(page, 45000);
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
  if (st === 'login') return { ok: false, code: 'LOGIN_EXPIRED', message: 'Dola 登录态已失效，请重新登录' };
  if (st !== 'ready') return { ok: false, code: 'ERROR', message: 'Dola 聊天页面加载超时' };

  // 记录发送前已有视频 URL 与正文基线
  const baseInfo = await page.eval(`(() => {
    const out = [];
    document.querySelectorAll('video').forEach((v) => {
      const s = v.currentSrc || v.src || ((v.querySelector('source') || {}).src) || '';
      if (s) out.push(s);
    });
    return { srcs: out, bodyLen: (document.body ? document.body.innerText : '').length };
  })()`).catch(() => ({ srcs: [], bodyLen: 0 }));
  const baselineSrcs = baseInfo.srcs || [];

  // 0. 视频阶段优先点击底部「视频生成」技能按钮（data-testid="skill_bar_button_17"），直切 Seedance 视频模式
  if (stage === 'video') {
    const skillPt = await page.eval(`((sel) => {
      const b = document.querySelector(sel)
        || Array.from(document.querySelectorAll('button')).find((x) => /^(?:视频生成|video\\s*generation)$/i.test((x.innerText || '').trim()));
      if (!b || b.disabled) return null;
      const r = b.getBoundingClientRect();
      return r.width > 16 && r.height > 14 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
    })(${JSON.stringify(SEL.videoSkillBtn)})`).catch(() => null);
    if (skillPt) {
      await page.clickAt(skillPt.x, skillPt.y).catch(() => {});
      await sleep(500);
    }
  }

  // 1. 如有首帧参考图，优先通过实测的 button[data-testid="upload_file_button"] + CDP FileChooser 静默上传（零系统弹窗！）
  if (shot.sourceImage && fs.existsSync(shot.sourceImage)) {
    markStep('2/5 上传参考原图');
    const marked = await page.eval(`(() => {
      document.querySelectorAll('[data-cliphive-dola-up]').forEach((e) => e.removeAttribute('data-cliphive-dola-up'));
      const inp = Array.from(document.querySelectorAll('input[type="file"]')).find((x) => !x.disabled);
      if (!inp) return false;
      inp.setAttribute('data-cliphive-dola-up', '1');
      return true;
    })()`).catch(() => false);
    if (marked) {
      await page.setFiles('[data-cliphive-dola-up="1"]', [shot.sourceImage]);
      await sleep(2500);
    } else {
      const upPt = await page.eval(`((sel) => {
        const b = document.querySelector(sel);
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return r.width > 14 && r.height > 14 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
      })(${JSON.stringify(SEL.uploadBtn)})`).catch(() => null);
      if (upPt) {
        const viaChooser = await page.uploadViaFileChooser(() => page.clickAt(upPt.x, upPt.y), [shot.sourceImage], 5000);
        if (viaChooser) await sleep(2500);
      }
    }
  }
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };

  // 2. 聚焦实测 Tiptap ProseMirror 输入框写入视频指令并发送
  markStep('3/5 写入提示词并提交');
  const promptText = buildDolaPrompt(shot, aspectRatio);
  const focused = await page.eval(`((edSel) => {
    const el = document.querySelector(edSel) || document.querySelector('textarea, div[contenteditable="true"][role="textbox"], div[contenteditable="true"]');
    if (!el) return null;
    el.focus();
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + Math.min(60, r.width / 2)), y: Math.round(r.y + r.height / 2) };
  })(${JSON.stringify(SEL.editor)})`);
  if (!focused) return { ok: false, code: 'ERROR', message: '未找到 Dola 输入框' };
  await page.clickAt(focused.x, focused.y);
  await page.insertText(promptText);
  await sleep(400);
  const insertedLen = await page.eval(`((edSel, txt) => {
    const el = document.querySelector(edSel) || document.querySelector('textarea, div[contenteditable="true"][role="textbox"], div[contenteditable="true"]');
    if (!el) return 0;
    const cur = (el.value !== undefined ? el.value : el.innerText || '').trim();
    if (cur.length > 0) return cur.length;
    el.focus();
    try { document.execCommand('insertText', false, txt); } catch {}
    return (el.value !== undefined ? el.value : el.innerText || '').trim().length;
  })(${JSON.stringify(SEL.editor)}, ${JSON.stringify(promptText)})`).catch(() => 0);
  if (!insertedLen && promptText.trim()) return { ok: false, code: 'ERROR', message: 'Dola 输入框未能写入文本，已中止避免空等' };

  const sent = await page.eval(`(() => {
    const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 16 && r.height > 16 && !b.disabled && b.getAttribute('aria-disabled') !== 'true';
    });
    const sendBtn = btns.find((b) => /send|发送|傳送|submit/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-testid') || '') + ' ' + (b.innerText || '')));
    if (sendBtn) { sendBtn.click(); return true; }
    return false;
  })()`);
  if (!sent) {
    // 回车兜底发送
    await win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
    await win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
  }

  // 3. 轮询等待视频产出（最长 6 分钟）
  markStep('4/5 等待 Dola 渲染');
  const submitAt = Date.now();
  let sawActivity = false;
  const deadline = submitAt + 6 * 60 * 1000;
  while (Date.now() < deadline) {
    await sleep(3000);
    if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已被删除或取消，立即停止等待' };
    const elapsedSec = Math.floor((Date.now() - submitAt) / 1000);
    if (elapsedSec > 0 && elapsedSec % 9 < 3) markStep(`4/5 等待 Dola 渲染 (${elapsedSec}s)`);

    const snap = await page.eval(`((base, origLen) => {
      const seen = new Set(base || []);
      const vids = [];
      document.querySelectorAll('video').forEach((v) => {
        const s = v.currentSrc || v.src || ((v.querySelector('source') || {}).src) || '';
        if (s && !seen.has(s) && !/avatar|icon|loading|spinner/i.test(s)) vids.push(s);
      });
      document.querySelectorAll('a[download], a[href*=".mp4"]').forEach((a) => {
        if (a.href && !seen.has(a.href)) vids.push(a.href);
      });
      const fullTxt = document.body ? document.body.innerText : '';
      const loading = !!document.querySelector('[role="progressbar"], [aria-label*="stop" i], [aria-label*="停止"]') || fullTxt.length > origLen + 20;
      return { vids, tail: fullTxt.slice(-1500), loading };
    })(${JSON.stringify(baselineSrcs)}, ${Number(baseInfo.bodyLen) || 0})`).catch(() => ({ vids: [], tail: '', loading: false }));

    if (snap.loading) sawActivity = true;
    if (snap.vids && snap.vids.length) {
      markStep('5/5 正在下载成片');
      const safeId = String(shot.id || 'shot').replace(/[^a-zA-Z0-9_-]/g, '_');
      const safeStage = String(stage || 'video').replace(/[^a-zA-Z0-9_-]/g, '_');
      const outFile = path.join(dataDir, 'assets', `${safeId}_${safeStage}_${Date.now()}.mp4`);
      await downloadFromPage(page, snap.vids[snap.vids.length - 1], outFile);
      return { ok: true, file: outFile };
    }
    if (snap.tail) {
      if (QUOTA_EXHAUSTED_RE.test(snap.tail)) return { ok: false, code: 'NO_CREDITS', message: 'Dola 今日视频生成额度已用完' };
      if (RATE_LIMIT_RE.test(snap.tail)) return { ok: false, code: 'ERROR', message: 'Dola 请求太频繁，稍后自动重试' };
      if (REFUSAL_RE.test(snap.tail)) return { ok: false, code: 'POLICY_BLOCKED', message: 'Dola 内容安全审核拦截该提示词' };
    }
    if (!sawActivity && Date.now() - submitAt > 45000) {
      return { ok: false, code: 'ERROR', message: 'Dola 提交后 45 秒无任何响应，已提前终止空等' };
    }
  }
  return { ok: false, code: 'ERROR', message: '等待 Dola 生成视频超时' };
}

module.exports = {
  platform: 'dola',
  DOLA,
  SEL,
  parseDolaQuota,
  buildDolaPrompt,
  readQuota,
  generate,
};
