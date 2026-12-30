const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { MuseWebPage } = require('./museWebPage');
const selectorMgr = require('../selectorManager');
const visionLocator = require('../visionLocator');
const ffmpegMgr = require('../ffmpegManager');
const { assertSafePublicHttpUrl } = require('../socialExtractor');

// Google Vids (https://vids.new -> docs.google.com/videos/.../edit) 真实网页适配器
// 基于实测 Wiz GM3 DOM 选择器：
// - 右侧栏入口: #content-library-rail-video-generation-element
// - 侧边面板: .appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarWideSideSheet
// - 模式标签: [role="tab"].collapsiblePromptBoxTabButton (0: 建立/Create, 1: 編輯/Edit, 2: 動畫/Animate, 3: 增補/Extend)
// - 提示词框: div[contenteditable="true"].promptTextAreaPromptRichTextInputInternal
// - 素材上传触发: button.videoGenCreationViewFileInputsInputSelectButton -> 弹出 .flixStashPopoverInputSelectMenuButton + input[type="file"]
// - 生成设置按钮: button.appsDocsAiGenerativeaiVideoUiSidebarWizVideogencreationviewMenubuttonsMenubuttonGenerationSettingsButton
// - 剩余秒数图标: button.appsDocsAiGenerativeaiVideoUiSidebarWizVideogencreationviewMenubuttonsMenubuttonQuotaInfoIconButton (aria-label="還剩 490 秒")
// - 提交生成按钮: button.collapsiblePromptBoxGenerateButton
// - 备选导出菜单: #docs-file-menu -> 下載/下载/Download -> MP4 (.mp4)

const VIDS_NEW = 'https://vids.new';

const SEL = {
  railBtn: '#content-library-rail-video-generation-element',
  sidePanel: '.appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarWideSideSheet',
  galleryBtn: '.appsDocsAiGenerativeaiVideoUiSidebarWizVideogensidebarShowInspirationGalleryButton',
  tabBtn: '[role="tab"].collapsiblePromptBoxTabButton',
  promptBox: 'div[contenteditable="true"].promptTextAreaPromptRichTextInputInternal',
  uploadTrigger: 'button.videoGenCreationViewFileInputsInputSelectButton',
  uploadPopoverBtn: 'button.flixStashPopoverInputSelectMenuButton',
  uploadWrapper: '.videoGenCreationViewImageSelectTooltipAnchorWrapper',
  settingsBtn: 'button.appsDocsAiGenerativeaiVideoUiSidebarWizVideogencreationviewMenubuttonsMenubuttonGenerationSettingsButton',
  settingsDialog: '.appsDocsAiGenerativeaiVideoUiSidebarWizVideogencreationviewMenubuttonsMenubuttonMenu',
  quotaBtn: 'button.appsDocsAiGenerativeaiVideoUiSidebarWizVideogencreationviewMenubuttonsMenubuttonQuotaInfoIconButton',
  generateBtn: 'button.collapsiblePromptBoxGenerateButton',
  fileMenu: '#docs-file-menu',
  uploadMark: 'data-cliphive-vids-upload',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 解析 Google Vids 剩余秒数文案（兼容简繁英：如 "還剩 490 秒" / "还剩 490 秒" / "490 seconds left" / "490s remaining"） */
function parseVidsQuotaLabel(label, now = Date.now()) {
  const s = String(label || '').normalize('NFKC').trim();
  const m =
    /(?:還剩|还剩|剩余|剩餘)\s*(\d+)\s*(?:秒|s\b)/i.exec(s) ||
    /(\d+)\s*(?:seconds?|secs?|s)\s*(?:left|remaining)/i.exec(s) ||
    /(\d+)\s*(?:clips?|videos?|條|条)\s*(?:left|remaining|剩)/i.exec(s) ||
    /(\d+)/.exec(s);
  if (!m) return { remainingSec: null, credits: 0, label: s, readAt: now };
  const val = Number(m[1]);
  const remainingSec = Number.isFinite(val) && val >= 0 ? val : null;
  return {
    plan: 'Google Vids (Omni)',
    remainingSec,
    remainingLabel: `${remainingSec} 秒`,
    // 统一映射为 credits（以秒为单位，生成 1 条 10 秒视频耗 10）
    credits: remainingSec ?? 0,
    usedPercent: remainingSec !== null ? Math.max(0, Math.min(100, Math.round(((500 - Math.min(500, remainingSec)) / 500) * 100))) : null,
    additional: remainingSec !== null ? { usedPercent: null, remainingLabel: `剩余 ${remainingSec} 秒`, remainingApprox: remainingSec, expiryLabel: '月初重置' } : null,
    readAt: now,
  };
}

/** 等待 Google Vids 编辑器加载完成（自动处理 Google 選擇帳戶页，识别是否跳到了 Google 登录页） */
async function waitEditorReady(page, timeoutMs = 45000, email = '') {
  const deadline = Date.now() + timeoutMs;
  let chooserTries = 0;
  while (Date.now() < deadline) {
    const u = page.url();
    if (/accounts\.google\.com/i.test(u)) {
      if (chooserTries < 2) {
        chooserTries++;
        if (/SignOutOptions/i.test(u)) {
          await page.load('https://vids.new', 30000).catch(() => {});
          await sleep(1200);
          continue;
        }
        const alreadySignedInChooser = await page.eval(`(() => {
          const hasInput = !!document.querySelector('input[type="email"], input[type="password"], input#identifierId');
          if (hasInput) return false;
          const txt = (document.body && document.body.innerText) || '';
          return /(?:管理您的\\s*Google\\s*(?:账号|帳戶)|Manage your Google Account)/i.test(txt)
            && /(?:退出|登出|Sign out)/i.test(txt);
        })()`).catch(() => false);
        if (alreadySignedInChooser) {
          await page.load('https://vids.new', 30000).catch(() => {});
          await sleep(1200);
          continue;
        }
        const pt = await page.eval(`((targetEmail) => {
          const want = String(targetEmail || '').trim().toLowerCase();
          const cards = Array.from(document.querySelectorAll('[data-identifier], [data-email], li[role="link"], div[role="link"], div[data-authuser]'));
          const pick = (want && cards.find((el) => (el.getAttribute('data-identifier') || el.getAttribute('data-email') || el.innerText || '').toLowerCase().includes(want)))
            || cards.find((el) => /@[a-z0-9.-]+\\.[a-z]{2,}/i.test(el.innerText || ''));
          if (!pick) return null;
          const r = pick.getBoundingClientRect();
          return r.width > 20 && r.height > 20 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
        })(${JSON.stringify(email)})`).catch(() => null);
        if (pt) {
          await page.clickAt(pt.x, pt.y).catch(() => {});
          await sleep(2500);
          continue;
        }
      }
      if (/accounts\.google\.com\/(?:v3\/)?signin|ServiceLogin/i.test(u)) return 'login';
    }
    const st = await page.eval(`(() => {
      const rail = document.querySelector(${JSON.stringify(SEL.railBtn)})
        || Array.from(document.querySelectorAll('button, [role="button"]')).find((b) => /AI\\s*(?:影片|短片|视频|video)|veo|generate\\s*video/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-tooltip') || '') + ' ' + (b.innerText || '')));
      const panel = document.querySelector(${JSON.stringify(SEL.sidePanel)});
      const loginForm = document.querySelector('input[type="email"], input[type="password"], input#identifierId');
      return {
        ready: !!(rail || panel),
        login: !rail && !panel && !!loginForm,
      };
    })()`).catch(() => ({ ready: false, login: false }));
    if (st.ready) return 'ready';
    if (st.login) return 'login';
    await sleep(700);
  }
  return 'timeout';
}

/** 匹配 Google Vids 画幅选项文案（兼容繁简英与带比例括号，如「直向 (9:16)」「竖屏 9:16」「Portrait」「9:16」） */
function matchVidsAspectLabel(label, aspectRatio = '9:16') {
  const s = String(label || '').normalize('NFKC').replace(/[✓✔]/g, '').replace(/\s+/g, ' ').trim();
  if (!s) return false;
  const wantPortrait = aspectRatio === '9:16';
  const portraitRe = /直向|直式|竖向|豎向|纵向|縱向|竖屏|豎屏|portrait|vertical|9\s*[:：]\s*16/i;
  const landscapeRe = /橫向|横向|橫式|横式|横屏|橫屏|landscape|horizontal|16\s*[:：]\s*9/i;
  if (wantPortrait) return portraitRe.test(s) && !landscapeRe.test(s);
  return landscapeRe.test(s) && !portraitRe.test(s);
}

/** 自动处理 Google Vids 新号首次「智能功能 / Gemini」开启弹窗 + 新建文档「讓我們開始創作吧」引导弹窗，避免遮挡右侧 AI 面板 */
async function dismissWelcomeModal(page, aspectRatio = '9:16') {
  for (let i = 0; i < 6; i++) {
    const step = await page.eval(`((portrait) => {
      const dlgs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"], .modal-dialog')).filter((d) => {
        const r = d.getBoundingClientRect();
        return r.width > 240 && r.height > 140;
      });

      // 0. 新谷歌号首次进入 Google Vids 时弹出的「如需使用 Gemini，请在 Google Workspace 中开启智能功能」弹窗：必须点「开启 / Turn on」才能解锁 AI 影片面板！
      const smartRe = /如需使用\\s*Gemini|开启智能功能|開啟智慧功能|智能功能|智慧功能|smart\\s*features|Gemini\\s*for\\s*Workspace|使用您的(?:数据|資料)/i;
      const enableRe = /^(?:开启|開啟|启用|啟用|打开|打開|允许|允許|接受|同意|确认|確認|保存|儲存|继续|繼續|下一步|知道了|完成|turn\\s*on|enable|allow|accept|continue|next|save|got\\s*it|done)$/i;
      const smartDlg = dlgs.find((d) => smartRe.test(d.innerText || ''));
      const smartScope = smartDlg || (smartRe.test((document.body && document.body.innerText) || '') ? document : null);
      if (smartScope) {
        const enableBtns = Array.from(smartScope.querySelectorAll('button, [role="button"]')).filter((b) => {
          const r = b.getBoundingClientRect();
          const t = (b.innerText || b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
          return r.width > 20 && r.height > 16 && r.top > 120 && enableRe.test(t);
        });
        // 若存在多个按钮，优先选靠右下角的主确认按钮（例如「不用了」「开启」里的「开启」）
        enableBtns.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return (rb.left + rb.top) - (ra.left + ra.top);
        });
        if (enableBtns[0]) {
          const r = enableBtns[0].getBoundingClientRect();
          return { kind: 'smart_enable', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        }
      }

      const dlg = dlgs.find((d) => /開始創作|开始创作|开始创建|開始創建|製作\\s*AI|制作\\s*AI|空白影片|空白视频|start creating|create.*video|blank video/i.test(d.innerText || ''));
      if (!dlg) return null;

      // 1. 先选好 直向(9:16) 或 橫向(16:9)（兼容带括号比例或多行文本，如「直向 9:16」「Portrait (9:16)」）
      const pRe = /直向|直式|竖向|豎向|纵向|縱向|竖屏|豎屏|portrait|vertical|9\\s*[:：]\\s*16/i;
      const lRe = /橫向|横向|橫式|横式|横屏|橫屏|landscape|horizontal|16\\s*[:：]\\s*9/i;
      const matchRatio = (txt) => (portrait ? (pRe.test(txt) && !lRe.test(txt)) : (lRe.test(txt) && !pRe.test(txt)));
      const ratioBtn = Array.from(dlg.querySelectorAll('button, [role="button"], [role="radio"], [role="option"], [role="tab"]')).find((b) => {
        const r = b.getBoundingClientRect();
        if (r.width <= 20 || r.height <= 16 || r.width > 320) return false;
        const txt = ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')).replace(/[✓✔]/g, '').replace(/\\s+/g, ' ').trim();
        return txt.length <= 40 && matchRatio(txt);
      });
      const isSelected = (el) => Boolean(
        el.getAttribute('aria-checked') === 'true'
        || el.getAttribute('aria-pressed') === 'true'
        || el.getAttribute('aria-selected') === 'true'
        || /[✓✔]/.test(el.innerText || '')
      );
      if (ratioBtn && !isSelected(ratioBtn)) {
        const r = ratioBtn.getBoundingClientRect();
        return { kind: 'ratio', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      }

      // 2. 优先点「製作 AI 影片 / 制作 AI 视频 / Create AI video」卡片（一步直达 AI 短片面板！优先选按钮与最内层卡片）
      const aiCardRe = /製作\\s*AI\\s*影片|制作\\s*AI\\s*视频|create\\s*(?:an\\s*)?ai\\s*video/i;
      const aiExclRe = /編輯影片|编辑视频|虛擬化身|虚拟化身|虚拟形象|虛擬形象|avatar/i;
      const aiCards = Array.from(dlg.querySelectorAll('button, [role="button"], a, div')).filter((el) => {
        const r = el.getBoundingClientRect();
        const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
        return r.width > 80 && r.width < 420 && r.height > 50 && r.height < 340 && t.length <= 160 && aiCardRe.test(t) && !aiExclRe.test(t);
      });
      aiCards.sort((a, b) => {
        const aBtn = (a.tagName === 'BUTTON' || a.getAttribute('role') === 'button') ? 0 : 1;
        const bBtn = (b.tagName === 'BUTTON' || b.getAttribute('role') === 'button') ? 0 : 1;
        if (aBtn !== bBtn) return aBtn - bBtn;
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return (ra.width * ra.height) - (rb.width * rb.height);
      });
      const aiCard = aiCards[0] || null;
      if (aiCard) {
        const r = aiCard.getBoundingClientRect();
        return { kind: 'ai_card', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      }

      // 3. 备选：点右上角关闭 ✕ 或「空白影片」
      const closeBtn = Array.from(dlg.querySelectorAll('button, [role="button"]')).find((b) => {
        const r = b.getBoundingClientRect();
        const al = (b.getAttribute('aria-label') || b.getAttribute('data-tooltip') || b.innerText || '').trim();
        return r.width > 12 && r.height > 12 && (/close|關閉|关闭|取消|✕|×/i.test(al) || /空白影片|空白视频|blank/i.test(al));
      });
      if (closeBtn) {
        const r = closeBtn.getBoundingClientRect();
        return { kind: 'close', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      }
      return { kind: 'esc' };
    })(${JSON.stringify(aspectRatio === '9:16')})`).catch(() => null);

    if (!step) break;
    if (step.kind === 'esc') {
      await page.pressEscape().catch(() => {});
    } else {
      await page.clickAt(step.x, step.y);
    }
    await sleep(step.kind === 'smart_enable' ? 2200 : 900);
    if (step.kind === 'ai_card' || step.kind === 'close') break;
  }
}

/** 确保右侧「AI 短片」侧边栏打开（自动先关欢迎弹窗，再耐心等待 Wiz 懒加载完毕并点击） */
async function ensureAiSidebarOpen(page, aspectRatio = '9:16') {
  await dismissWelcomeModal(page, aspectRatio);
  for (let attempt = 0; attempt < 15; attempt++) {
    if (attempt === 2 || attempt === 6) await dismissWelcomeModal(page, aspectRatio);
    const info = await page.eval(`(() => {
      // 若欢迎引导弹窗或智能功能弹窗仍挡在前景，先返回未就绪让外层关掉弹窗，绝不隔着遮罩盲点侧栏按钮！
      const blockingDlg = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')).find((d) => {
        const r = d.getBoundingClientRect();
        return r.width > 260 && r.height > 160 && /開始創作|开始创作|开始创建|開始創建|智能功能|智慧功能|start creating|smart\\s*features/i.test(d.innerText || '');
      });
      if (blockingDlg) return { open: false, blocked: true, pt: null };
      const panel = document.querySelector(${JSON.stringify(SEL.sidePanel)})
        || document.querySelector(${JSON.stringify(SEL.promptBox)});
      if (panel && panel.getBoundingClientRect().width > 50) return { open: true };
      const btn = document.querySelector(${JSON.stringify(SEL.railBtn)})
        || Array.from(document.querySelectorAll('button, [role="button"]')).find((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 12 && r.height > 12 && /AI\\s*(?:影片|短片|视频|video)|veo|generate\\s*video/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-tooltip') || '') + ' ' + (b.innerText || ''));
        });
      if (!btn) return { open: false, pt: null };
      const r = btn.getBoundingClientRect();
      return { open: false, pt: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } };
    })()`).catch(() => ({ open: false, pt: null }));
    if (info.blocked) {
      await dismissWelcomeModal(page, aspectRatio);
      continue;
    }
    if (info.open) return true;
    if (info.pt) {
      await page.clickAt(info.pt.x, info.pt.y);
      await sleep(1000);
    } else {
      await sleep(1000);
    }
  }
  const finalCheck = await page.eval(`(() => {
    const p = document.querySelector(${JSON.stringify(SEL.sidePanel)}) || document.querySelector(${JSON.stringify(SEL.promptBox)});
    return !!(p && p.getBoundingClientRect().width > 50);
  })()`).catch(() => false);
  return finalCheck;
}

/** 关闭灵感范例库，避免范例视频干扰结果识别 */
async function hideInspirationGallery(page) {
  const pt = await page.eval(`(() => {
    const b = document.querySelector(${JSON.stringify(SEL.galleryBtn)});
    if (!b || b.getAttribute('aria-pressed') !== 'true') return null;
    const r = b.getBoundingClientRect();
    return r.width > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
  })()`).catch(() => null);
  if (pt) {
    await page.clickAt(pt.x, pt.y);
    await sleep(400);
  }
}

async function checkSession(win) {
  const page = new MuseWebPage(win.webContents);
  if (!/docs\.google\.com\/videos\//i.test(page.url())) {
    await page.load(VIDS_NEW, 45000);
  }
  const st = await waitEditorReady(page, 25000);
  return { loggedIn: st === 'ready' };
}

/** 通过 Google Vids 顶部「檔案 -> 影片大小 / 頁面設定」把画布切换为目标比例（9:16 直向 / 16:9 横向），确保文档画布与 Veo 侧栏同步对齐 */
async function ensureCanvasAspectRatio(page, aspectRatio = '9:16') {
  const wantPortrait = aspectRatio === '9:16';
  try {
    // 先检查画布自身是否已经处于目标方向，避免重复开关菜单
    const alreadyOk = await page.eval(`((portrait) => {
      const stage = document.querySelector('.punch-viewer-svgpage-svgcontainer, .sketchy-page-content, [class*="canvas" i] svg, #workspace svg');
      if (!stage) return false;
      const r = stage.getBoundingClientRect();
      if (r.width < 80 || r.height < 80) return false;
      return portrait ? (r.height > r.width * 1.15) : (r.width > r.height * 1.15);
    })(${JSON.stringify(wantPortrait)})`).catch(() => false);
    if (alreadyOk) return true;

    const filePt = await page.eval(`(() => {
      const b = document.querySelector(${JSON.stringify(SEL.fileMenu)});
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return r.width > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
    })()`).catch(() => null);
    if (!filePt) return false;
    await page.clickAt(filePt.x, filePt.y);
    await sleep(450);

    const sizePt = await page.eval(`(() => {
      const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
      const hit = items.find((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && /(?:影片大小|视频大小|影片尺寸|视频尺寸|頁面設定|页面设置|video\\s*size|page\\s*setup|aspect\\s*ratio)/i.test((e.innerText || '') + ' ' + (e.getAttribute('aria-label') || ''));
      });
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`).catch(() => null);
    if (!sizePt) {
      await page.pressEscape().catch(() => {});
      return false;
    }
    await page.clickAt(sizePt.x, sizePt.y);
    await sleep(600);

    // 可能是二级子菜单（直向 9:16），也可能是弹窗下拉框（頁面設定）
    const pickOpt = await page.eval(`((portrait) => {
      const pRe = /直向|直式|竖向|豎向|纵向|縱向|竖屏|豎屏|portrait|vertical|9\\s*[:：]\\s*16/i;
      const lRe = /橫向|横向|橫式|横式|横屏|橫屏|landscape|horizontal|16\\s*[:：]\\s*9/i;
      const ok = (t) => (portrait ? (pRe.test(t) && !lRe.test(t)) : (lRe.test(t) && !pRe.test(t)));
      const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], [role="radio"], [role="dialog"] button'));
      const hit = items.find((e) => {
        const r = e.getBoundingClientRect();
        if (r.width <= 12 || r.height <= 12) return false;
        const txt = ((e.innerText || '') + ' ' + (e.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').trim();
        return txt.length <= 50 && ok(txt);
      });
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })(${JSON.stringify(wantPortrait)})`).catch(() => null);
    if (pickOpt) {
      await page.clickAt(pickOpt.x, pickOpt.y);
      await sleep(500);
      // 若是弹窗则点「套用 / 应用 / Apply / 確定」
      const applyPt = await page.eval(`(() => {
        const dlg = document.querySelector('[role="dialog"]');
        if (!dlg) return null;
        const b = Array.from(dlg.querySelectorAll('button')).find((el) => /^(?:套用|应用|確定|确定|apply|ok)$/i.test((el.innerText || '').trim()));
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return r.width > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
      })()`).catch(() => null);
      if (applyPt) {
        await page.clickAt(applyPt.x, applyPt.y);
        await sleep(500);
      }
      return true;
    }
    await page.pressEscape().catch(() => {});
  } catch {
    await page.pressEscape().catch(() => {});
  }
  return false;
}

/** 查找 Google Vids 右侧 AI 面板的「生成设定」多候选按钮（skipDirectQuota=true 时必返回真实设置按钮坐标，绝不被剩余秒数标签短路跳过！） */
async function findSettingsCandidates(page, waitMs = 7000, { skipDirectQuota = false } = {}) {
  const rules = selectorMgr.getPlatformRules('vids');
  const sideSel = rules.sidePanel || SEL.sidePanel;
  const setSel = rules.settingsBtn || SEL.settingsBtn;
  const quotaSel = rules.quotaBtn || SEL.quotaBtn;
  const strictReSrc = '生成設定|生成设置|generation\\s*settings|video\\s*settings|影片設定|视频设置';
  const broadReSrc = rules.settingsLabelRegex || '生成設定|生成设置|generation\\s*settings|video\\s*settings|影片設定|视频设置|設定|设置|settings|選項|选项|tune';
  const quotaReSrc = rules.quotaLabelRegex || '(?:還剩|还剩|剩余|剩餘)\\s*\\d+\\s*秒|\\d+\\s*(?:seconds?|secs?|s)\\s*(?:left|remaining)';
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const res = await page.eval(`((sideSel, setSel, quotaSel, strictReSrc, broadReSrc, quotaReSrc, skipQuota) => {
      const safeRe = (src, fb) => { try { return new RegExp(src, 'i'); } catch { return new RegExp(fb, 'i'); } };
      const qRe = safeRe(quotaReSrc, '(?:還剩|还剩|剩余|剩餘)\\\\s*\\\\d+\\\\s*秒|\\\\d+\\\\s*(?:seconds?|secs?|s)\\\\s*(?:left|remaining)');
      const sRe = safeRe(strictReSrc, '生成設定|生成设置|generation\\\\s*settings');
      const bRe = safeRe(broadReSrc, '生成設定|生成设置|設定|设置|settings|tune');
      const panel = document.querySelector(sideSel) || document.body;
      if (!skipQuota) {
        const qb = document.querySelector(quotaSel);
        if (qb) {
          const al = (qb.getAttribute('aria-label') || qb.getAttribute('data-tooltip') || qb.innerText || '').trim();
          if (qRe.test(al)) return { directLabel: al, pts: [] };
        }
        const directTip = Array.from(panel.querySelectorAll('[aria-label], [data-tooltip]')).find((n) =>
          qRe.test((n.getAttribute('aria-label') || '') + ' ' + (n.getAttribute('data-tooltip') || ''))
        );
        if (directTip) {
          return { directLabel: (directTip.getAttribute('aria-label') || directTip.getAttribute('data-tooltip') || '').trim(), pts: [] };
        }
      }
      const pts = [];
      const seen = new Set();
      const pushEl = (el) => {
        if (!el) return;
        const r = el.getBoundingClientRect();
        if (r.width <= 12 || r.height <= 12) return;
        if (panel === document.body && r.left < window.innerWidth * 0.45) return;
        const x = Math.round(r.left + r.width / 2);
        const y = Math.round(r.top + r.height / 2);
        const key = Math.round(x / 10) + ':' + Math.round(y / 10);
        if (seen.has(key)) return;
        seen.add(key);
        pts.push({ x, y });
      };
      // 第一顺位：精确类名；第二顺位：明确含「生成設定/Generation settings」；第三顺位：右侧栏简写「設定/tune」
      pushEl(document.querySelector(setSel));
      const allBtns = Array.from(panel.querySelectorAll('button, [role="button"]'));
      for (const b of allBtns) {
        const lb = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-tooltip') || '') + ' ' + (b.innerText || '')).replace(/\\s+/g, ' ').trim();
        if (sRe.test(lb)) pushEl(b);
      }
      for (const b of allBtns) {
        const lb = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-tooltip') || '') + ' ' + (b.innerText || '')).replace(/\\s+/g, ' ').trim();
        if (bRe.test(lb)) pushEl(b);
      }
      if (pts.length) return { directLabel: '', pts };
      return null;
    })(${JSON.stringify(sideSel)}, ${JSON.stringify(setSel)}, ${JSON.stringify(quotaSel)}, ${JSON.stringify(strictReSrc)}, ${JSON.stringify(broadReSrc)}, ${JSON.stringify(quotaReSrc)}, ${JSON.stringify(!!skipDirectQuota)})`).catch(() => null);
    if (res) return res;
    await sleep(450);
  }
  return null;
}

async function findSettingsButton(page, waitMs = 5000, opt = {}) {
  const res = await findSettingsCandidates(page, waitMs, opt);
  if (!res) return null;
  if (!opt.skipDirectQuota && res.directLabel) return { directLabel: res.directLabel };
  return res.pts && res.pts.length ? res.pts[0] : null;
}

/** 读取 Google Vids 真实剩余秒数额度（三保险：零点击直读 + 多候选依次点击防点偏 + AI 视觉定位兜底） */
async function readQuota(win) {
  const page = new MuseWebPage(win.webContents);
  if (!/docs\.google\.com\/videos\//i.test(page.url())) {
    await page.load(VIDS_NEW, 45000);
  }
  const st = await waitEditorReady(page, 30000);
  if (st === 'login') throw new Error('LOGIN_EXPIRED');
  if (st !== 'ready') throw new Error('Google Vids 编辑器加载超时');

  const opened = await ensureAiSidebarOpen(page, '9:16');
  if (!opened) throw new Error('未能打开 Google Vids 右侧 AI 短片面板');
  await selectModeTab(page, false).catch(() => {});

  const readPopupQuota = async (waitMs = 3500) => {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await sleep(320);
      const label = await page.eval(`(() => {
        const qb = document.querySelector(${JSON.stringify(SEL.quotaBtn)});
        if (qb) {
          const al = qb.getAttribute('aria-label') || qb.getAttribute('data-tooltip') || qb.innerText || '';
          if (al.trim()) return al.trim();
        }
        const roots = [
          document.querySelector(${JSON.stringify(SEL.settingsDialog)}),
          ...Array.from(document.querySelectorAll('[role="dialog"], [role="menu"], [role="listbox"]')),
          document.querySelector(${JSON.stringify(SEL.sidePanel)}),
        ].filter(Boolean);
        for (const root of roots) {
          const tipNode = Array.from(root.querySelectorAll('[aria-label], [data-tooltip]')).find((n) =>
            /(?:還剩|还剩|剩余|剩餘)\\s*\\d+\\s*秒|\\d+\\s*(?:seconds?|secs?|s)\\s*(?:left|remaining)|\\d+\\s*(?:clips?|videos?|條|条)\\s*(?:left|remaining|剩)/i.test((n.getAttribute('aria-label') || '') + ' ' + (n.getAttribute('data-tooltip') || ''))
          );
          if (tipNode) {
            return (tipNode.getAttribute('aria-label') || tipNode.getAttribute('data-tooltip') || '').trim();
          }
          const txt = root.innerText || '';
          const m = /(?:還剩|还剩|剩余|剩餘)\\s*\\d+\\s*秒|\\d+\\s*(?:seconds?|secs?|s)\\s*(?:left|remaining)|\\d+\\s*(?:clips?|videos?|條|条)\\s*(?:left|remaining|剩)/i.exec(txt);
          if (m) return m[0];
        }
        return '';
      })()`).catch(() => '');
      if (label) {
        const parsed = parseVidsQuotaLabel(label);
        if (parsed.remainingSec !== null) return parsed;
      }
    }
    return null;
  };

  try {
    const found = await findSettingsCandidates(page, 7000);
    if (found && found.directLabel) {
      const direct = parseVidsQuotaLabel(found.directLabel);
      if (direct.remainingSec !== null) return direct;
    }
    const pts = (found && found.pts) ? [...found.pts] : [];
    for (const pt of pts.slice(0, 4)) {
      await page.pressEscape().catch(() => {});
      await sleep(220);
      await page.clickAt(pt.x, pt.y);
      const parsed = await readPopupQuota(3600);
      if (parsed) return parsed;
    }
    // 终极兜底：请 Gemini 视觉识别右侧 AI 短片面板里的「生成设置 / 滑块」按钮
    await page.pressEscape().catch(() => {});
    const vPt = await visionLocator.locateButtonInWindow(
      win,
      'The Generation Settings (生成設定 / sliders / tune) icon button next to the Generate button inside the right-hand Google Vids AI Video sidebar'
    );
    if (vPt) {
      await page.clickAt(vPt.x, vPt.y);
      const parsed = await readPopupQuota(4500);
      if (parsed) return parsed;
    }
    const diag = await page.eval(`(() => {
      const dlgs = Array.from(document.querySelectorAll('[role="dialog"], [role="menu"]')).map((e) => (e.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120)).filter(Boolean).slice(0, 2);
      return dlgs.length ? '弹窗=[' + dlgs.join(' ; ') + ']' : '';
    })()`).catch(() => '');
    throw new Error(`未能从生成设定中读取到剩余秒数${diag ? ' · ' + diag : ''}`);
  } finally {
    await page.pressEscape().catch(() => {});
  }
}

/** 切换 AI 短片子标签（hasImage=true 选「動畫/Animate」，否则选「建立/Create」） */
async function selectModeTab(page, wantAnimate) {
  const pt = await page.eval(`((wantAnim) => {
    const tabs = Array.from(document.querySelectorAll(${JSON.stringify(SEL.tabBtn)}));
    if (!tabs.length) return null;
    const re = wantAnim ? /動畫|动画|animate/i : /建立|创建|create/i;
    const target = tabs.find((t) => re.test((t.getAttribute('aria-label') || '') + ' ' + (t.innerText || ''))) || tabs[wantAnim ? 2 : 0];
    if (!target || target.getAttribute('aria-selected') === 'true') return null;
    const r = target.getBoundingClientRect();
    return r.width > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
  })(${JSON.stringify(!!wantAnimate)})`);
  if (pt) {
    await page.clickAt(pt.x, pt.y);
    await sleep(500);
  }
}

/** 在生成设置中选择画幅比例（9:16 直式 vs 16:9 横式）并确保数量为 ×1（省额度）
 *  已彻底修复原版被剩余秒数标签短路跳过的问题，支持单选按钮、分段切换及二级下拉菜单，并带 AI 视觉兜底 */
async function configureGenerationSettings(win, page, aspectRatio = '9:16', durationSec = 8) {
  let pt = await findSettingsButton(page, 5000, { skipDirectQuota: true });
  if ((!pt || pt.x === undefined) && win) {
    pt = await visionLocator.locateButtonInWindow(
      win,
      'The Generation Settings (生成設定 / sliders / tune) icon button inside the right-hand Google Vids AI Video sidebar'
    ).catch(() => null);
  }
  if (!pt || pt.x === undefined) return false;
  await page.clickAt(pt.x, pt.y);
  await sleep(650);

  const wantPortrait = aspectRatio === '9:16';
  const inspect = await page.eval(`((portrait, dur) => {
    const dlgs = [
      document.querySelector(${JSON.stringify(SEL.settingsDialog)}),
      ...Array.from(document.querySelectorAll('[role="dialog"], [role="menu"], [role="listbox"]')),
    ].filter((d) => d && d.getBoundingClientRect().width > 80);
    const dlg = dlgs[0] || document.querySelector(${JSON.stringify(SEL.sidePanel)});
    if (!dlg) return { clicks: [], dropdownPt: null, matchedRatio: false };
    const clicks = [];
    const addPt = (el) => {
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) clicks.push({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) });
    };
    const isChecked = (el) => Boolean(
      el.getAttribute('aria-checked') === 'true'
      || el.getAttribute('aria-pressed') === 'true'
      || el.getAttribute('aria-selected') === 'true'
    );
    const pRe = /直向|直式|竖向|豎向|纵向|縱向|竖屏|豎屏|portrait|vertical|9\\s*[:：]\\s*16/i;
    const lRe = /橫向|横向|橫式|横式|横屏|橫屏|landscape|horizontal|16\\s*[:：]\\s*9/i;
    const matchWant = (t) => (portrait ? (pRe.test(t) && !lRe.test(t)) : (lRe.test(t) && !pRe.test(t)));

    // 1. 直接匹配弹窗内的画幅单选/按钮/菜单项
    const controls = Array.from(dlg.querySelectorAll('[role="radio"], [role="menuitemradio"], [role="option"], [role="tab"], button, [role="button"]'));
    const rBtn = controls.find((b) => {
      const r = b.getBoundingClientRect();
      if (r.width <= 16 || r.height <= 14 || r.width > 320) return false;
      const lb = ((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || '')).replace(/[✓✔]/g, '').replace(/\\s+/g, ' ').trim();
      return lb.length <= 40 && matchWant(lb);
    });
    let matchedRatio = false;
    let dropdownPt = null;
    if (rBtn) {
      matchedRatio = true;
      if (!isChecked(rBtn)) addPt(rBtn);
    } else {
      // 1b. 若是下拉选择器（当前显示「橫向 / 16:9 / 長寬比 / Aspect ratio」），先点开下拉菜单
      const combo = Array.from(dlg.querySelectorAll('[role="combobox"], [aria-haspopup="listbox"], [aria-haspopup="menu"], select, button')).find((b) => {
        const r = b.getBoundingClientRect();
        if (r.width <= 20 || r.height <= 16) return false;
        const lb = ((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || '')).replace(/\\s+/g, ' ').trim();
        return /長寬比|长宽比|寬高比|宽高比|顯示比例|显示比例|aspect\\s*ratio|16\\s*[:：]\\s*9|9\\s*[:：]\\s*16|橫向|横向|landscape/i.test(lb);
      });
      if (combo) {
        const r = combo.getBoundingClientRect();
        dropdownPt = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      }
    }

    // 2. 变化版本数量固定 ×1，绝不浪费免费秒数
    const x1 = controls.find((b) => /^(?:1\\s*個|1\\s*个|1\\s*variation|×1|x1|1)$/i.test(((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || '')).replace(/\\s+/g, ' ').trim()));
    if (x1 && !isChecked(x1)) addPt(x1);

    // 3. 时长滑块（3~15 秒）
    const slider = dlg.querySelector('input[type="range"], [role="slider"]');
    if (slider && slider.tagName === 'INPUT') {
      const target = Math.max(3, Math.min(15, Number(dur) || 8));
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      if (setter) setter.call(slider, String(target)); else slider.value = String(target);
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      slider.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return { clicks, dropdownPt, matchedRatio };
  })(${JSON.stringify(wantPortrait)}, ${JSON.stringify(durationSec)})`).catch(() => ({ clicks: [], dropdownPt: null, matchedRatio: false }));

  for (const c of (inspect.clicks || [])) {
    await page.clickAt(c.x, c.y);
    await sleep(300);
  }

  // 若画幅藏在二级下拉菜单中，点开后选择目标比例
  let switchedRatio = Boolean(inspect.matchedRatio);
  if (!switchedRatio && inspect.dropdownPt) {
    await page.clickAt(inspect.dropdownPt.x, inspect.dropdownPt.y);
    await sleep(450);
    const optPt = await page.eval(`((portrait) => {
      const pRe = /直向|直式|竖向|豎向|纵向|縱向|竖屏|豎屏|portrait|vertical|9\\s*[:：]\\s*16/i;
      const lRe = /橫向|横向|橫式|横式|横屏|橫屏|landscape|horizontal|16\\s*[:：]\\s*9/i;
      const ok = (t) => (portrait ? (pRe.test(t) && !lRe.test(t)) : (lRe.test(t) && !pRe.test(t)));
      const items = Array.from(document.querySelectorAll('[role="option"], [role="menuitem"], [role="menuitemradio"], li'));
      const hit = items.find((e) => {
        const r = e.getBoundingClientRect();
        if (r.width <= 12 || r.height <= 12) return false;
        const txt = ((e.innerText || '') + ' ' + (e.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').trim();
        return txt.length <= 50 && ok(txt);
      });
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })(${JSON.stringify(wantPortrait)})`).catch(() => null);
    if (optPt) {
      await page.clickAt(optPt.x, optPt.y);
      await sleep(300);
      switchedRatio = true;
    }
  }

  await page.pressEscape().catch(() => {});
  await sleep(300);
  return switchedRatio;
}

/** 检测文件头部真实魔数是否为 Google Vids 稳定支持的标准 JPEG / PNG（拦截伪装成 .png/.jpg 的 WebP 字节流） */
function isStandardJpegOrPng(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return false;
    const ext = path.extname(filePath).toLowerCase();
    if (!['.jpg', '.jpeg', '.png'].includes(ext)) return false;
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(12);
    const n = fs.readSync(fd, buf, 0, 12, 0);
    fs.closeSync(fd);
    if (n < 8) return false;
    const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
      && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
    return isJpeg || isPng;
  } catch {
    return false;
  }
}

/** 传图给 Google Vids 前自动把 .webp / 伪装后缀图片转为标准 .jpg，杜绝 Vids 报「無效或系統不支援」 */
function normalizeVidsImage(imagePath) {
  if (!imagePath || !fs.existsSync(imagePath)) return imagePath;
  if (isStandardJpegOrPng(imagePath)) return imagePath;
  const parsed = path.parse(imagePath);
  const outJpg = path.join(parsed.dir, `${parsed.name}_vids.jpg`);
  // 1. 优先用 Electron nativeImage 毫秒级转标准 JPEG
  try {
    const electron = require('electron');
    if (electron && electron.nativeImage && typeof electron.nativeImage.createFromPath === 'function') {
      const img = electron.nativeImage.createFromPath(imagePath);
      if (img && !img.isEmpty()) {
        const jpg = img.toJPEG(94);
        if (jpg && jpg.length > 500) {
          fs.writeFileSync(outJpg, jpg);
          return outJpg;
        }
      }
    }
  } catch { /* fallback to ffmpeg */ }
  // 2. 备选 FFmpeg 转标准 JPEG（兼容 WebP / AVIF / 任意图片流）
  try {
    const ff = ffmpegMgr.getFfmpegBin();
    const r = spawnSync(ff, ['-y', '-i', imagePath, '-frames:v', '1', '-q:v', '2', outJpg], { windowsHide: true, timeout: 15000 });
    if (r.status === 0 && fs.existsSync(outJpg) && fs.statSync(outJpg).size > 500) {
      return outJpg;
    }
  } catch { /* fallback to original */ }
  return imagePath;
}

/** 上传本地首帧图片到 Google Vids（上传前自动转标准 JPG；支持 FileChooser 静默注入 + 弹窗「上傳」按钮 + 隐藏 input[type="file"] 三重兜底） */
async function uploadReferenceImage(page, imagePath) {
  const uploadPath = normalizeVidsImage(imagePath);
  const trigPt = await page.eval(`(() => {
    const panel = document.querySelector(${JSON.stringify(SEL.sidePanel)}) || document;
    const b = panel.querySelector(${JSON.stringify(SEL.uploadTrigger)})
      || Array.from(panel.querySelectorAll('button, [role="button"]')).find((x) => {
        const r = x.getBoundingClientRect();
        return r.width > 12 && r.height > 12 && /(?:加入圖片|添加图片|新增圖片|上傳圖片|上传图片|add\\s*image|upload|insert\\s*image)/i.test((x.getAttribute('aria-label') || '') + ' ' + (x.getAttribute('data-tooltip') || '') + ' ' + (x.innerText || ''));
      });
    if (!b) return null;
    b.scrollIntoView({ block: 'center' });
    const r = b.getBoundingClientRect();
    return r.width > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
  })()`);
  if (!trigPt) throw new Error('未找到 Google Vids「加入圖片/素材」按钮');

  // 路径 1：部分版本点击触发按钮即直接弹系统文件选择器，先用 CDP FileChooser 拦截 1.5 秒
  let injected = await page.uploadViaFileChooser(() => page.clickAt(trigPt.x, trigPt.y), [uploadPath], 1500);

  // 路径 2：弹出二级菜单（「上傳 / 從電腦上傳 / Upload」）时，用 CDP FileChooser 静默点「上傳」按钮
  if (!injected) {
    const end = Date.now() + 6000;
    let localBtnPt = null;
    let markedInput = false;
    while (Date.now() < end && !localBtnPt && !markedInput) {
      await sleep(300);
      const probe = await page.eval(`(() => {
        document.querySelectorAll('[${SEL.uploadMark}]').forEach((e) => e.removeAttribute('${SEL.uploadMark}'));
        const candidates = [
          ...Array.from(document.querySelectorAll(${JSON.stringify(SEL.uploadPopoverBtn)})),
          ...Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"], [role="dialog"] button, .goog-menu [role="menuitem"], .VfPpkd-xl07Ob [role="menuitem"]')),
        ];
        const localBtn = candidates.find((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 12 && r.height > 12 && /(?:上傳|上传|電腦|电脑|upload|computer|device)/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || ''));
        });
        if (localBtn) {
          const sibInput = localBtn.parentElement && localBtn.parentElement.querySelector('input[type="file"]');
          if (sibInput) {
            sibInput.setAttribute('${SEL.uploadMark}', '1');
            return { marked: true };
          }
          const r = localBtn.getBoundingClientRect();
          return { btn: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } };
        }
        const wrappers = Array.from(document.querySelectorAll(${JSON.stringify(SEL.uploadWrapper)}));
        for (let i = wrappers.length - 1; i >= 0; i--) {
          const inp = wrappers[i].querySelector('input[type="file"]');
          if (inp) { inp.setAttribute('${SEL.uploadMark}', '1'); return { marked: true }; }
        }
        const all = Array.from(document.querySelectorAll('input[type="file"]'));
        if (all.length) {
          all[all.length - 1].setAttribute('${SEL.uploadMark}', '1');
          return { marked: true };
        }
        return {};
      })()`).catch(() => ({}));
      if (probe.marked) markedInput = true;
      else if (probe.btn) localBtnPt = probe.btn;
    }

    if (markedInput) {
      injected = await page.setFiles(`[${SEL.uploadMark}="1"]`, [uploadPath]);
    } else if (localBtnPt) {
      injected = await page.uploadViaFileChooser(() => page.clickAt(localBtnPt.x, localBtnPt.y), [uploadPath], 6000);
      if (!injected) {
        // 点击「上傳」后可能延迟挂载了 input[type="file"]，兜底再扫一次 DOM
        await sleep(500);
        const lateMark = await page.eval(`(() => {
          document.querySelectorAll('[${SEL.uploadMark}]').forEach((e) => e.removeAttribute('${SEL.uploadMark}'));
          const all = Array.from(document.querySelectorAll('input[type="file"]'));
          const inp = all[all.length - 1];
          if (!inp) return false;
          inp.setAttribute('${SEL.uploadMark}', '1');
          return true;
        })()`).catch(() => false);
        if (lateMark) injected = await page.setFiles(`[${SEL.uploadMark}="1"]`, [uploadPath]);
      }
    }
  }
  if (!injected) throw new Error('未找到 Google Vids 本地图片上传控件');

  // 等待缩略图出现在输入区内（同时监听 Vids 的「無效或系統不支援」拒图提示，立即精准报错）
  const confirmEnd = Date.now() + 20000;
  while (Date.now() < confirmEnd) {
    await sleep(500);
    const st = await page.eval(`(() => {
      const bodyTxt = (document.body ? document.body.innerText : '').slice(0, 6000);
      const rejected = /(?:無效或系統不支援|无效或系统不支持|請試試其他圖片|请试试其他图片|invalid\\s+or\\s+unsupported|try\\s+another\\s+image|unsupported\\s+(?:file|image))/i.test(bodyTxt);
      if (rejected) return { rejected: true };
      const panel = document.querySelector(${JSON.stringify(SEL.sidePanel)});
      if (!panel) return { attached: false };
      const hasRemove = Array.from(panel.querySelectorAll('button')).some((b) => /移除|刪除|删除|remove|delete/i.test(b.getAttribute('aria-label') || ''));
      const imgs = Array.from(panel.querySelectorAll('img')).filter((i) => i.getBoundingClientRect().width > 24 && (i.src.startsWith('blob:') || i.src.startsWith('data:') || i.src.includes('googleusercontent')));
      return { attached: hasRemove || imgs.length > 0 };
    })()`).catch(() => ({ attached: false }));
    if (st && st.rejected) {
      throw new Error('Google Vids 拒绝了该参考图（格式不支持或图片异常，已尝试自动转码仍被拒，请更换清晰的 JPG/PNG 原图）');
    }
    if (st && st.attached) return true;
  }
  return true;
}

/** 方式 A：直接从侧边栏新生成的 <video> 节点拉取字节落盘（含公网 SSRF 校验、非媒体拦截与 150MB 上限） */
async function tryDirectVideoFetch(page, src, destFile) {
  const cleanUrl = String(src || '').trim();
  if (!cleanUrl) return null;
  if (!/^blob:/i.test(cleanUrl)) {
    try { assertSafePublicHttpUrl(cleanUrl); } catch { return null; }
  }
  const res = await page.eval(`(async (u) => {
    try {
      const r = await fetch(u, { credentials: 'include' });
      if (!r.ok) return { ok: false, err: 'HTTP ' + r.status };
      const ct = (r.headers.get('content-type') || '').toLowerCase();
      if (/text\\/|html|json|xml/.test(ct)) return { ok: false, err: 'invalid content-type ' + ct };
      const b = await r.blob();
      if (b.size < 10000 || b.size > 150 * 1024 * 1024) return { ok: false, err: 'size out of bounds' };
      const a = new Uint8Array(await b.arrayBuffer());
      let s = '';
      for (let i = 0; i < a.length; i += 65536) s += String.fromCharCode.apply(null, a.subarray(i, i + 65536));
      return { ok: true, size: b.size, b64: btoa(s) };
    } catch (e) { return { ok: false, err: String(e) }; }
  })(${JSON.stringify(cleanUrl)})`, 120000).catch(() => ({ ok: false }));
  if (res && res.ok && res.b64) {
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    fs.writeFileSync(destFile, Buffer.from(res.b64, 'base64'));
    return destFile;
  }
  return null;
}

/** 方式 B（官方兜底）：点击生成的短片插入场景 -> 点击「檔案 -> 下載 -> MP4 影片 (.mp4)」并由 Electron session 拦截保存 */
async function exportViaFileMenu(win, page, destFile) {
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  const ses = win.webContents.session;

  return new Promise(async (resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      ses.removeListener('will-download', onDownload);
      reject(new Error('Google Vids 导出 MP4 超时'));
    }, 180000);

    let downloadStarted = false;
    function onDownload(_event, item) {
      if (item.getSavePath && item.getSavePath()) return;
      if (downloadStarted || settled) {
        try { item.cancel(); } catch { /* ignore */ }
        return;
      }
      downloadStarted = true;
      item.setSavePath(destFile);
      item.once('done', (_e, state) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        removeDlListener();
        if (state === 'completed' && fs.existsSync(destFile)) resolve(destFile);
        else reject(new Error('MP4 下载中断：' + state));
      });
    }
    ses.on('will-download', onDownload);
    const removeDlListener = () => setTimeout(() => { try { ses.removeListener('will-download', onDownload); } catch { /* ignore */ } }, 2000);

    try {
      // 1. 打开左上角「檔案 / 文件 / File」
      const filePt = await page.eval(`(() => {
        const b = document.querySelector(${JSON.stringify(SEL.fileMenu)});
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`);
      if (!filePt) throw new Error('未找到左上角「檔案」菜单');
      await page.clickAt(filePt.x, filePt.y);
      await sleep(500);

      // 2. 悬停/点击「下載 / 下载 / Download」子菜单
      const dlPt = await page.eval(`(() => {
        const items = Array.from(document.querySelectorAll('[role="menuitem"].goog-submenu, [role="menuitem"]'));
        const dl = items.find((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 0 && /^(?:下載|下载|download)/i.test((e.innerText || '').trim());
        });
        if (!dl) return null;
        const r = dl.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`);
      if (!dlPt) throw new Error('未找到「下載」子菜单');
      await page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dlPt.x, y: dlPt.y });
      await page.clickAt(dlPt.x, dlPt.y);
      await sleep(600);

      // 3. 点击「MP4 影片 (.mp4)」
      const mp4Pt = await page.eval(`(() => {
        const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
        const m = items.find((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 0 && /\\.mp4|MP4/i.test((e.innerText || '') + ' ' + (e.getAttribute('aria-label') || ''));
        });
        if (!m) return null;
        const r = m.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`);
      if (!mp4Pt) throw new Error('未找到「MP4 (.mp4)」下载项');
      await page.clickAt(mp4Pt.x, mp4Pt.y);
    } catch (e) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        removeDlListener();
        reject(e);
      }
    }
  });
}

async function generate({ win, account, stage, shot, dataDir, aspectRatio = '9:16', onStep = () => {}, isCancelled = () => false }) {
  const markStep = (t) => { try { onStep(t); } catch { /* ignore */ } };
  if (stage === 'image') {
    return { ok: false, code: 'ERROR', message: 'Google Vids 仅用于直接生成视频（请取消勾选“先出分镜图”或使用定稿表格原图模式）' };
  }
  const page = new MuseWebPage(win.webContents);
  markStep('1/6 打开 Vids 编辑器');
  // 每次新建一个干净的空白影片项目，方便直接插入并导出单段 MP4
  await page.load(VIDS_NEW, 45000);
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
  const st = await waitEditorReady(page, 45000, account && account.email ? account.email : '');
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
  if (st === 'login') return { ok: false, code: 'LOGIN_EXPIRED', message: 'Google Vids 登录态失效，请重新登录' };
  if (st !== 'ready') return { ok: false, code: 'ERROR', message: 'Google Vids 编辑器加载超时' };

  markStep('2/6 配置画幅与时长');
  const opened = await ensureAiSidebarOpen(page, aspectRatio);
  if (!opened) return { ok: false, code: 'ERROR', message: '无法打开 Google Vids 右侧 AI 短片面板' };

  // 双保险切画幅：① 先通过「檔案 -> 影片大小」把 Vids 画布设为目标比例（9:16/16:9）；② 再打开 AI 侧栏「生成設定」精准点选比例与 ×1
  await ensureCanvasAspectRatio(page, aspectRatio).catch(() => {});
  await hideInspirationGallery(page);

  const hasImage = !!(shot.sourceImage && fs.existsSync(shot.sourceImage));
  await selectModeTab(page, hasImage);

  const durNum = parseInt(String(shot.duration || '8'), 10) || 8;
  await configureGenerationSettings(win, page, aspectRatio, durNum);

  if (hasImage) {
    markStep('3/6 上传首帧原图');
    try {
      await uploadReferenceImage(page, shot.sourceImage);
    } catch (e) {
      return { ok: false, code: 'ERROR', message: '上传首帧图失败：' + String(e.message || e) };
    }
  }
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };

  // 记录生成前侧边栏已有的 video src 基线
  const baselineSrcs = await page.eval(`(() => {
    const p = document.querySelector(${JSON.stringify(SEL.sidePanel)}) || document;
    return Array.from(p.querySelectorAll('video')).map((v) => v.currentSrc || v.src || '').filter(Boolean);
  })()`).catch(() => []);

  markStep('4/6 写入提示词并提交');
  // 聚焦 contenteditable 提示词输入框并写入提示词
  const promptPt = await page.eval(`(() => {
    const panel = document.querySelector(${JSON.stringify(SEL.sidePanel)}) || document;
    const boxes = Array.from(panel.querySelectorAll(${JSON.stringify(SEL.promptBox)}));
    const box = boxes.find((b) => b.getBoundingClientRect().width > 40);
    if (!box) return null;
    box.focus();
    box.innerText = '';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    const r = box.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(24, r.height / 2)) };
  })()`);
  if (!promptPt) return { ok: false, code: 'ERROR', message: '未找到 Google Vids 提示词输入框' };
  await page.clickAt(promptPt.x, promptPt.y);
  await sleep(200);
  const promptText = shot.videoPrompt || shot.voiceover || '';
  await page.insertText(promptText);
  await sleep(450);
  const insertedLen = await page.eval(`((txt) => {
    const panel = document.querySelector(${JSON.stringify(SEL.sidePanel)}) || document;
    const box = Array.from(panel.querySelectorAll(${JSON.stringify(SEL.promptBox)})).find((b) => b.getBoundingClientRect().width > 40);
    if (!box) return 0;
    const cur = (box.innerText || '').trim();
    if (cur.length > 0) return cur.length;
    box.focus();
    try { document.execCommand('insertText', false, txt); } catch {}
    return (box.innerText || '').trim().length;
  })(${JSON.stringify(promptText)})`).catch(() => 0);
  if (!insertedLen && promptText.trim()) return { ok: false, code: 'ERROR', message: 'Google Vids 输入框未能写入文本，已中止避免空等' };

  const findVidsGenBtn = () => page.eval(`(() => {
    const panel = document.querySelector(${JSON.stringify(SEL.sidePanel)}) || document;
    const btn = panel.querySelector(${JSON.stringify(SEL.generateBtn)});
    if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return null;
    const r = btn.getBoundingClientRect();
    return r.width > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
  })()`);
  const genPt = await findVidsGenBtn();
  if (!genPt) return { ok: false, code: 'ERROR', message: 'Google Vids「生成」按钮不可点击（可能额度已耗尽或提示词未生效）' };
  await page.clickAt(genPt.x, genPt.y);

  markStep('5/6 等待 Vids 渲染出片');
  let submitAt = Date.now();
  let sawLoading = false;
  let retriedSubmit = false;
  // 轮询等待新视频在侧边栏产出（最长 5 分钟）
  const deadline = submitAt + 5 * 60 * 1000;
  while (Date.now() < deadline) {
    await sleep(3000);
    if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已被删除或取消，立即停止等待' };
    const elapsedSec = Math.floor((Date.now() - submitAt) / 1000);
    if (elapsedSec > 0 && elapsedSec % 9 < 3) markStep(`5/6 等待 Vids 渲染 (${elapsedSec}s)`);

    const snap = await page.eval(`((base) => {
      const panel = document.querySelector(${JSON.stringify(SEL.sidePanel)});
      if (!panel) return { err: '', newVid: null, loading: false };
      // 精准剔除提示词输入框自身文字与常驻免责声明（防止英文提示词里出现 "safety" / "policy" 或页脚 "可能會出錯" 误报失败！）
      const editorTexts = Array.from(panel.querySelectorAll('textarea, input, [contenteditable="true"], [role="textbox"]'))
        .map((el) => (el.value !== undefined ? String(el.value || '') : String(el.innerText || '')).trim())
        .filter((s) => s.length >= 6);
      const rawLines = (panel.innerText || '').split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
      const uiLines = rawLines.filter((line) => {
        if (/Gemini\\s*版\\s*Workspace\\s*可能會出錯|Gemini\\s*in\\s*Workspace\\s*can\\s*make\\s*mistakes|可能會出錯，請查核|請查核重要資訊/i.test(line)) return false;
        if (editorTexts.some((et) => et.includes(line) || (line.length > 24 && et.includes(line.slice(0, 24))))) return false;
        return true;
      });
      const txt = uiLines.join('\\n');
      if (/額度已滿|额度已满|已達上限|已达上限|quota exceeded|limit reached|out of|還剩\\s*0\\s*秒|还剩\\s*0\\s*秒/i.test(txt)) {
        return { quotaExhausted: true };
      }
      const errRe = /無法生成|无法生成|無法建立|无法创建|違反|违反|政策|policy|violat|safety|something went wrong|發生錯誤|发生错误|unable to generate|can't generate|cannot generate|無效|无效|不支援|不支持/i;
      const matchedErr = uiLines.filter((line) => errRe.test(line));
      if (matchedErr.length) {
        return { refused: matchedErr.join(' | ').slice(0, 220) };
      }
      const btn = panel.querySelector(${JSON.stringify(SEL.generateBtn)});
      const loading = !!panel.querySelector('[role="progressbar"], [aria-busy="true"], .docs-material-spinner, mat-progress-spinner')
        || /產生中|生成中|正在生成|generating|creating/i.test(txt)
        || !!(btn && (btn.disabled || btn.getAttribute('aria-disabled') === 'true'));
      const vids = Array.from(panel.querySelectorAll('video'));
      for (const v of vids) {
        const src = v.currentSrc || v.src || ((v.querySelector('source') || {}).src) || '';
        if (src && !base.includes(src)) {
          const r = v.getBoundingClientRect();
          return { newVid: { src, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width }, loading };
        }
      }
      return { newVid: null, loading };
    })(${JSON.stringify(baselineSrcs)})`).catch(() => ({ newVid: null, loading: false }));

    if (snap.loading) sawLoading = true;
    if (snap.quotaExhausted) return { ok: false, code: 'NO_CREDITS', message: '该 Google Vids 账号免费秒数已耗尽，自动切换池内下一账号' };
    if (snap.refused) {
      const isPolicy = /違反|违反|政策|policy|violat|safety/i.test(snap.refused);
      return {
        ok: false,
        code: isPolicy ? 'POLICY_BLOCKED' : 'ERROR',
        message: (isPolicy ? 'Google Vids 内容安全审核拦截：' : 'Google Vids 提示无法生成：') + snap.refused,
      };
    }

    if (snap.newVid && snap.newVid.src) {
      markStep('6/6 正在下载成片');
      const safeId = String(shot.id || 'shot').replace(/[^a-zA-Z0-9_-]/g, '_');
      const outFile = path.join(dataDir, 'assets', `${safeId}_video_${Date.now()}.mp4`);
      // 优先直接拉取新生成视频流，秒速保存
      const direct = await tryDirectVideoFetch(page, snap.newVid.src, outFile);
      if (direct) return { ok: true, file: direct };

      // 备选：点击该视频卡片插入空白场景，再走「檔案 -> 下載 -> MP4」官方导出
      if (snap.newVid.w > 0) {
        await page.clickAt(snap.newVid.x, snap.newVid.y);
        await sleep(2500);
      }
      try {
        const exported = await exportViaFileMenu(win, page, outFile);
        return { ok: true, file: exported };
      } catch (e) {
        return { ok: false, code: 'ERROR', message: '下载 Google Vids MP4 失败：' + String(e.message || e) };
      }
    }

    // 45 秒空转快败守卫
    if (!sawLoading && Date.now() - submitAt > 45000) {
      if (!retriedSubmit) {
        retriedSubmit = true;
        const retryPt = await findVidsGenBtn().catch(() => null);
        if (retryPt) {
          await page.clickAt(retryPt.x, retryPt.y);
          submitAt = Date.now();
          continue;
        }
      }
      return { ok: false, code: 'ERROR', message: 'Google Vids 提交后 45 秒未进入渲染队列，已提前终止空等' };
    }
  }

  return { ok: false, code: 'ERROR', message: '等待 Google Vids 生成视频超时（5分钟）' };
}

module.exports = {
  platform: 'vids',
  SEL,
  parseVidsQuotaLabel,
  matchVidsAspectLabel,
  isStandardJpegOrPng,
  normalizeVidsImage,
  checkSession,
  readQuota,
  generate,
};
