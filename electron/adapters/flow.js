const fs = require('fs');
const path = require('path');
const { MuseWebPage } = require('./museWebPage');
const { FlowMediaSniffer, downloadDirect } = require('../flowMediaSniffer');
const selectorMgr = require('../selectorManager');
const visionLocator = require('../visionLocator');

// Google Flow (https://flow.google.com) 真实网页适配器
// 基于实测 Angular + ProseMirror DOM 选择器：
// - 首页引导跳过: .walkthrough-dialog button.walkthrough-action-button ("Skip")
// - 专案标签与新建: [role="tab"] ("專案"/"Projects") -> a[href^="/project/"] 或 button.projects-grid-new-project-button
// - 额度读取: flow-header-user-icon div.header-user-button -> flow-account-panel span.credits-count & span.refresh-daily-label
// - 关闭代理模式: flow-agent-mode-switch button.switch (确保 aria-pressed="false")
// - 生成设置: button.settings-trigger-button -> flow-prompt-box-settings (模式: 影片/圖片, 影片類型: 影格, 顯示比例: 9:16/16:9, 生成數量: x 1)
// - 首帧上传: flow-ingredient-bar div.frame-trigger button.empty-chip ("開始") -> flow-add-menu-popover-content button.sidebar-upload-btn -> body > input[type="file"]
// - 提示词输入: flow-base-prompt-box div.ProseMirror[contenteditable="true"]
// - 提交按钮: flow-generate-icon-button button.generate-icon-button[type="submit"]
// - 结果与下载: flow-video-tile / flow-image-tile + flow-batch-info .batch-toolbar button[flowhotbarbutton] (下载按钮)

const FLOW_HOME = 'https://flow.google.com/';

const SEL = {
  walkthroughBtn: '.walkthrough-dialog button.walkthrough-action-button',
  projectLink: 'a.project-thumbnail-container[href*="/project/"], a[href*="/project/"]',
  newProjectBtn: 'button.projects-grid-new-project-button',
  projectPage: 'flow-project-page',
  userBtn: 'flow-header-user-icon div.header-user-button[role="button"]',
  accountPanel: 'flow-account-panel',
  creditsCount: 'flow-account-panel span.credits-count, .credits-row span.credits-count',
  refreshLabel: 'flow-account-panel span.refresh-daily-label, .credits-row span.refresh-daily-label',
  tierBadge: 'flow-account-panel span.account-badge',
  agentSwitch: 'flow-agent-mode-switch button.switch',
  settingsBtn: 'button.settings-trigger-button',
  settingsOverlay: 'flow-prompt-box-settings',
  frameStartChip: 'flow-ingredient-bar div.frame-trigger button.empty-chip',
  addMenuBtn: 'button.add-menu-trigger',
  addMenuPopover: 'flow-add-menu-popover-content',
  uploadMediaBtn: 'flow-add-menu-popover-content button.sidebar-upload-btn, button.sidebar-upload-btn',
  addToPromptBtn: 'flow-add-menu-detail-pane button.detail-add-to-prompt-btn, button.detail-add-to-prompt-btn',
  closeAddMenuBtn: 'flow-add-menu-popover-content button.header-close-btn',
  promptEditor: 'flow-base-prompt-box div.ProseMirror[contenteditable="true"]',
  generateBtn: 'flow-generate-icon-button button.generate-icon-button[type="submit"], button.generate-icon-button[type="submit"]',
  uploadMark: 'data-cliphive-flow-upload',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 解析 Google Flow 点数文本（如 "1,050 點 Google Flow 點數" / "50 Google Flow credits" / "180 点"） */
function parseFlowCreditsText(countText, resetText = '', tierText = '', now = Date.now()) {
  const s = String(countText || '').normalize('NFKC').trim();
  const m = /(\d+(?:,\d{3})*)/.exec(s);
  if (!m) return { credits: null, plan: tierText || 'Google Flow', resetsOn: '', readAt: now };
  const val = Number(m[1].replace(/,/g, ''));
  const credits = Number.isFinite(val) && val >= 0 ? val : null;
  const rClean = String(resetText || '').replace(/^(?:重設時間|重置时间|resets?\s*(?:at|on)?)[：:\s]*/i, '').trim();
  return {
    plan: tierText ? `Google Flow (${tierText.trim()})` : 'Google Flow',
    credits: credits ?? 0,
    remainingCredits: credits,
    resetsOn: rClean,
    usedPercent: null,
    additional: credits !== null ? { usedPercent: null, remainingLabel: `${credits} 点`, remainingApprox: credits, expiryLabel: rClean || '每日/周期刷新' } : null,
    readAt: now,
  };
}

/** 跳过首页或项目页的新手引导弹窗 */
async function dismissWalkthrough(page) {
  for (let i = 0; i < 3; i++) {
    const pt = await page.eval(`(() => {
      const btns = Array.from(document.querySelectorAll(${JSON.stringify(SEL.walkthroughBtn)}));
      const skip = btns.find((b) => /skip|略過|跳过|got it|知道了|完成/i.test((b.innerText || '').trim())) || btns[btns.length - 1];
      if (!skip) return null;
      const r = skip.getBoundingClientRect();
      return r.width > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
    })()`).catch(() => null);
    if (!pt) break;
    await page.clickAt(pt.x, pt.y);
    await sleep(450);
  }
}

/** 进入项目后关闭右侧 flow-agent-panel 与底部 Flow 代理开关，确保切回标准视频/图片创作栏 */
async function switchToStandardComposer(page) {
  for (let i = 0; i < 4; i++) {
    const act = await page.eval(`(() => {
      // 1. 若右侧代理聊天侧栏开着，先点它的「關閉 / Close」按钮
      const panel = document.querySelector('flow-agent-panel');
      if (panel && panel.getBoundingClientRect().width > 40) {
        const closeBtn = Array.from(panel.querySelectorAll('button')).find((b) => {
          const al = (b.getAttribute('aria-label') || b.getAttribute('mattooltip') || b.innerText || '').trim();
          const r = b.getBoundingClientRect();
          return r.width > 12 && r.height > 12 && /^(?:關閉|关闭|close)$/i.test(al);
        });
        if (closeBtn) {
          closeBtn.scrollIntoView({ block: 'center' });
          const r = closeBtn.getBoundingClientRect();
          return { kind: 'close_panel', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        }
      }
      // 2. 若底部「Flow 代理」开关是按下的，点一下切回标准生成模式（此时才會出现「設定觸發條件」按鈕）
      const sw = document.querySelector(${JSON.stringify(SEL.agentSwitch)})
        || Array.from(document.querySelectorAll('button')).find((b) => /Flow\\s*代理|Flow\\s*agent/i.test((b.getAttribute('aria-label') || b.innerText || '').trim()));
      if (sw && sw.getAttribute('aria-pressed') === 'true') {
        sw.scrollIntoView({ block: 'center' });
        const r = sw.getBoundingClientRect();
        if (r.width > 0) return { kind: 'unpress_agent', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      }
      // 3. 已见到标准设置触发按钮，说明切换彻底完成
      const setBtn = document.querySelector(${JSON.stringify(SEL.settingsBtn)});
      if (setBtn && setBtn.getBoundingClientRect().width > 0) return { kind: 'done' };
      return null;
    })()`).catch(() => null);

    if (!act || act.kind === 'done') return true;
    await page.clickAt(act.x, act.y);
    await sleep(650);
  }
  return true;
}

/** 按账号隔离每个 Flow 队员的独立专案网址，杜绝双号同片时 B 账号误开 A 账号私人 /project/ 链接被踢到 Google 选择账号页 */
function flowAccountKey(account, email = '') {
  const k = String((account && (account.id || account.email)) || email || '').trim().toLowerCase();
  return k || 'default';
}
function getFlowProjectUrl(project, accountKey) {
  if (!project || !accountKey) return '';
  const map = project.flowProjectUrls && typeof project.flowProjectUrls === 'object' ? project.flowProjectUrls : null;
  const u = map ? map[accountKey] : '';
  return u && /\/project\/[0-9a-f-]{8,}/i.test(u) ? String(u) : '';
}
function setFlowProjectUrl(project, accountKey, url) {
  if (!project || !accountKey || !url || !/\/project\/[0-9a-f-]{8,}/i.test(url)) return;
  if (!project.flowProjectUrls || typeof project.flowProjectUrls !== 'object') project.flowProjectUrls = {};
  project.flowProjectUrls[accountKey] = String(url).split('?')[0];
}
function clearFlowProjectUrl(project, accountKey) {
  if (!project) return;
  if (project.flowProjectUrls && accountKey) delete project.flowProjectUrls[accountKey];
  if (project.flowProjectUrl) delete project.flowProjectUrl;
}

/** 自动处理 Google「選擇帳戶 / AccountChooser / SignOutOptions」页：自动点对应邮箱卡片或拉回 Flow 主页，绝不卡死超时 */
async function handleGoogleAccountChooser(page, email = '', homeUrl = FLOW_HOME) {
  const u = page.url();
  if (!/accounts\.google\.com/i.test(u)) return false;
  const safeHome = /\/project\//i.test(homeUrl) ? FLOW_HOME : (homeUrl || FLOW_HOME);
  if (/SignOutOptions/i.test(u)) {
    await page.load(safeHome, 30000).catch(() => {});
    await sleep(1200);
    return true;
  }
  // 即使 URL 不是 /SignOutOptions，若页面显示「管理您的 Google 账号/帳戶 + 退出/登出」且无密码框，说明本号已在线，直接拉回 Flow 主页
  const isAlreadySignedInChooser = await page.eval(`(() => {
    const hasInput = !!document.querySelector('input[type="email"], input[type="password"], input#identifierId');
    if (hasInput) return false;
    const txt = (document.body && document.body.innerText) || '';
    return /(?:管理您的\\s*Google\\s*(?:账号|帳戶)|Manage your Google Account)/i.test(txt)
      && /(?:退出|登出|Sign out)/i.test(txt);
  })()`).catch(() => false);
  if (isAlreadySignedInChooser) {
    await page.load(safeHome, 30000).catch(() => {});
    await sleep(1200);
    return true;
  }
  if (/AccountChooser|oauthchooseaccount/i.test(u) || !/signin\/(?:v2|identifier|challenge)|ServiceLogin/i.test(u)) {
    const pt = await page.eval(`((targetEmail) => {
      const want = String(targetEmail || '').trim().toLowerCase();
      const cards = Array.from(document.querySelectorAll('[data-identifier], [data-email], li[role="link"], div[role="link"], div[data-authuser]'));
      const pick = (want && cards.find((el) => {
        const id = (el.getAttribute('data-identifier') || el.getAttribute('data-email') || el.innerText || '').toLowerCase();
        return id.includes(want);
      })) || cards.find((el) => /@[a-z0-9.-]+\\.[a-z]{2,}/i.test(el.innerText || ''));
      if (!pick) return null;
      const r = pick.getBoundingClientRect();
      return r.width > 20 && r.height > 20 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
    })(${JSON.stringify(email)})`).catch(() => null);
    if (pt) {
      await page.clickAt(pt.x, pt.y).catch(() => {});
      await sleep(2500);
      // 若点完邮箱卡片仍停在 accounts.google.com 且无登录输入框，直接拉回 Flow 主页
      if (/accounts\.google\.com/i.test(page.url())) {
        const stillNoInput = await page.eval(`!document.querySelector('input[type="email"], input[type="password"], input#identifierId')`).catch(() => false);
        if (stillNoInput) {
          await page.load(safeHome, 30000).catch(() => {});
          await sleep(1200);
        }
      }
      return true;
    }
    const hasLoginInput = await page.eval(`!!document.querySelector('input[type="email"], input[type="password"], input#identifierId')`).catch(() => false);
    if (!hasLoginInput) {
      await page.load(safeHome, 30000).catch(() => {});
      await sleep(1200);
      return true;
    }
  }
  return false;
}

/** 解析账号配置的 Flow 专属专案（支持直达链接 https://flow.google.com/project/<uuid> 或专案名称关键字） */
function parseFlowProjectSpec(raw) {
  const s = String(raw || '').trim();
  if (!s) return { kind: 'none' };
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (u.protocol === 'https:' && /^(?:flow\.google\.com|labs\.google)$/i.test(u.hostname) && /\/project\/[0-9a-f-]{8,}/i.test(u.pathname)) {
        return { kind: 'url', url: `${u.origin}${u.pathname}` };
      }
    } catch { /* fallback to name */ }
  }
  return { kind: 'name', name: s };
}

/** 精准匹配 Flow 模型下拉选项（严格区分 "Veo 3.1 - Lite" 与 "Veo 3.1 - Lite [Lower Priority]"） */
function matchFlowModelOption(target, options) {
  const norm = (v) => String(v || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const want = norm(target);
  if (!want || !Array.isArray(options) || !options.length) return -1;
  const wantLow = /lower\s*priority/i.test(want);
  const wantCore = want.replace(/\[?lower\s*priority\]?/gi, '').replace(/[^a-z0-9.]+/g, ' ').trim();

  // 1. 完全精确匹配
  const exactIdx = options.findIndex((o) => norm(o) === want);
  if (exactIdx >= 0) return exactIdx;

  // 2. 严格区分是否带 Lower Priority 后，再比对核心型号名
  const scored = [];
  for (let i = 0; i < options.length; i++) {
    const o = norm(options[i]);
    if (!o) continue;
    const oLow = /lower\s*priority/i.test(o);
    if (wantLow !== oLow) continue;
    const oCore = o.replace(/\[?lower\s*priority\]?/gi, '').replace(/[^a-z0-9.]+/g, ' ').trim();
    if (oCore === wantCore) return i;
    if (o.includes(want) || (wantCore && oCore.includes(wantCore))) {
      scored.push({ i, len: o.length });
    }
  }
  if (scored.length) {
    scored.sort((a, b) => a.len - b.len);
    return scored[0].i;
  }
  return -1;
}

/** 确保进入 Flow 的 /project/<uuid> 创作工作区（支持团队共用号固定专属专案名/链接，未指定时按账号隔离独立专案） */
async function ensureInProjectWorkspace(page, timeoutMs = 45000, { project = null, preferFresh = false, email = '', accountKey = '', pinnedProject = '' } = {}) {
  const acctKey = accountKey || flowAccountKey(null, email);
  const pinSpec = parseFlowProjectSpec(pinnedProject);
  let savedUrl = pinSpec.kind === 'url'
    ? pinSpec.url
    : (pinSpec.kind === 'name' ? '' : getFlowProjectUrl(project, acctKey));

  if (savedUrl) {
    if (!page.url().startsWith(savedUrl.split('?')[0])) {
      await page.load(savedUrl, 45000).catch(() => {});
    }
  } else if (pinSpec.kind === 'name') {
    // 团队共用号按固定专案名进入：若当前已在某个 /project/ 页，先核对顶栏专案标题是否已命中，不匹配再回首页精准查找
    let alreadyInPinned = false;
    if (/\/project\/[0-9a-f-]{8,}/i.test(page.url())) {
      alreadyInPinned = await page.eval(`((want) => {
        const w = String(want || '').trim().toLowerCase();
        if (!w) return false;
        const t = (document.title || '').toLowerCase();
        if (t.includes(w)) return true;
        const headerEls = Array.from(document.querySelectorAll('header, nav, [class*="header"], [class*="title"], input[aria-label*="專案"], input[aria-label*="项目"], input[aria-label*="project" i]'));
        return headerEls.some((el) => {
          const v = ((el.value !== undefined ? el.value : '') + ' ' + (el.innerText || '')).toLowerCase();
          return v.includes(w);
        });
      })(${JSON.stringify(pinSpec.name)})`).catch(() => false);
    }
    if (!alreadyInPinned && !/flow\.google\.com\/?(\?.*)?$/i.test(page.url())) {
      await page.load(FLOW_HOME, 45000).catch(() => {});
    }
  } else if (preferFresh) {
    // 品牌新短片项目：先回到 Flow 首页尝试点「新建專案」，拥有独立干净画布（失败则自动兜底进已有专案）
    if (!/flow\.google\.com\/?(\?.*)?$/i.test(page.url())) {
      await page.load(FLOW_HOME, 45000).catch(() => {});
    }
  } else if (!/flow\.google\.com|labs\.google/i.test(page.url())) {
    await page.load(FLOW_HOME, 45000);
  }
  const deadline = Date.now() + timeoutMs;
  let lastClickAt = 0;
  let triedNewCount = 0;
  let pinScrollTries = 0;

  let chooserTries = 0;
  while (Date.now() < deadline) {
    const u = page.url();
    if (/accounts\.google\.com/i.test(u)) {
      // 若是加载 savedUrl 后被踢到 Google 账号页，说明该专案链接无权访问或已失效，立即作废并切回 FLOW_HOME！
      if (savedUrl && pinSpec.kind !== 'url') {
        clearFlowProjectUrl(project, acctKey);
        savedUrl = '';
      }
      if (chooserTries < 3) {
        chooserTries++;
        const handled = await handleGoogleAccountChooser(page, email, FLOW_HOME);
        if (handled) continue;
      }
      if (/accounts\.google\.com\/(?:v3\/)?signin|ServiceLogin/i.test(u)) return 'login';
    }

    await dismissWalkthrough(page);

    const st = await page.eval(`(() => {
      const inPrj = !!document.querySelector(${JSON.stringify(SEL.projectPage)}) || /\\/project\\/[0-9a-f-]{8,}/i.test(location.pathname);
      const hasComposer = !!document.querySelector(${JSON.stringify(SEL.promptEditor)}) || !!document.querySelector('div.ProseMirror[contenteditable="true"], textarea[placeholder], div[contenteditable="true"][role="textbox"]');
      const hasAgentPanel = !!document.querySelector('flow-agent-panel');
      const hasAgentSwitch = !!document.querySelector(${JSON.stringify(SEL.agentSwitch)});
      const loginForm = document.querySelector('input[type="email"], input[type="password"], input#identifierId');
      const signInBtn = Array.from(document.querySelectorAll('a, button')).find((b) => /^(?:sign in|登入|登录|get started|create with flow)$/i.test((b.innerText || '').trim()));
      return {
        inPrj: inPrj && (hasComposer || hasAgentPanel || hasAgentSwitch),
        onHome: !inPrj && /flow\\.google\\.com|labs\\.google/i.test(location.hostname),
        login: !!loginForm || (!!signInBtn && !document.querySelector('flow-header-user-icon')),
      };
    })()`).catch(() => ({ inPrj: false, onHome: false, login: false }));

    if (st.login) return 'login';
    if (st.inPrj) {
      await switchToStandardComposer(page);
      if (pinSpec.kind === 'none' && project && /\/project\/[0-9a-f-]{8,}/i.test(page.url())) {
        setFlowProjectUrl(project, acctKey, page.url());
      }
      return 'ready';
    }

    if (st.onHome && pinSpec.kind === 'name' && Date.now() - lastClickAt > 2200) {
      // 团队共用号专属专案名称模式：严禁乱点同事的专案，精准按名称查找（自动向下滚最多 6 屏）
      const found = await page.eval(`((want) => {
        const w = String(want || '').trim().toLowerCase();
        const visPtOf = (el) => {
          if (!el) return null;
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          const r = el.getBoundingClientRect();
          if (r.width <= 4 || r.height <= 4) return null;
          const left = Math.max(4, r.left), right = Math.min(window.innerWidth - 4, r.right);
          const top = Math.max(4, r.top), bottom = Math.min(window.innerHeight - 4, r.bottom);
          if (right <= left || bottom <= top) return null;
          return { x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2) };
        };
        // 1. 先检查带 /project/ 的 <a> 卡片及其父容器文本
        const links = Array.from(document.querySelectorAll(${JSON.stringify(SEL.projectLink)}));
        for (const a of links) {
          const card = a.closest('flow-project-card, [class*="project-card"], [class*="project-item"], article, li') || a.parentElement || a;
          const txt = ((card.innerText || '') + ' ' + (a.getAttribute('aria-label') || '') + ' ' + (a.getAttribute('title') || '')).toLowerCase();
          if (txt.includes(w)) {
            const p = visPtOf(a);
            return { hit: true, href: a.href || '', ...(p || {}) };
          }
        }
        // 2. 再检查任意标题/文本节点并向上找到可点击项目卡片
        const textNodes = Array.from(document.querySelectorAll('h1, h2, h3, h4, span, div, p, a')).filter((el) => {
          const t = (el.innerText || '').trim();
          return t.length > 0 && t.length <= 160 && t.toLowerCase().includes(w);
        });
        for (const el of textNodes) {
          const card = el.closest('a[href*="/project/"], flow-project-card, [class*="project-card"], [class*="project-item"], [role="link"]');
          if (card) {
            const a = card.tagName === 'A' ? card : card.querySelector('a[href*="/project/"]');
            const target = a || card;
            const p = visPtOf(target);
            return { hit: true, href: (a && a.href) || '', ...(p || {}) };
          }
        }
        // 3. 若未在「專案 / Projects」标签页，尝试先切到专案页签
        const tabs = Array.from(document.querySelectorAll('[role="tab"], button'));
        const prjTab = tabs.find((t) => /^(?:grid_view\\s*)?(?:專案|专案|项目|projects?)$/i.test((t.innerText || '').trim()));
        if (prjTab && prjTab.getAttribute('aria-selected') !== 'true') {
          const p = visPtOf(prjTab);
          if (p) return { hit: false, tab: true, ...p };
        }
        // 4. 向下滚动列表查找更多专案
        const scrollers = [
          document.querySelector('cdk-virtual-scroll-viewport'),
          ...Array.from(document.querySelectorAll('main, [class*="projects"], [class*="scroll"]')),
          document.scrollingElement || document.documentElement,
        ].filter(Boolean);
        for (const sc of scrollers) {
          if (sc.scrollHeight > sc.clientHeight + 40) {
            const prev = sc.scrollTop;
            sc.scrollTop = Math.min(sc.scrollHeight, prev + Math.max(420, Math.round(sc.clientHeight * 0.8)));
            if (sc.scrollTop > prev + 10) return { hit: false, scrolled: true };
          }
        }
        return { hit: false, end: true };
      })(${JSON.stringify(pinSpec.name)})`).catch(() => ({ hit: false }));

      if (found && found.hit) {
        lastClickAt = Date.now();
        if (found.x && found.y) await page.clickAt(found.x, found.y).catch(() => {});
        await sleep(2200);
        if (found.href && !/\/project\//i.test(page.url())) {
          await page.load(found.href, 30000).catch(() => {});
        }
        continue;
      }
      if (found && found.tab && found.x && found.y) {
        await page.clickAt(found.x, found.y).catch(() => {});
        await sleep(1200);
        continue;
      }
      if (found && found.scrolled && pinScrollTries < 6) {
        pinScrollTries++;
        await sleep(900);
        continue;
      }
      if (found && found.end && pinScrollTries >= 2) {
        return 'project_not_found';
      }
      pinScrollTries++;
      await sleep(1200);
      continue;
    }

    if (st.onHome && pinSpec.kind === 'none' && Date.now() - lastClickAt > 3500) {
      // 1. 先把「新增專案」或项目卡片即时滚入视口中央（防止在隐藏 1120x800 窗口里 y=778 超出 768px 视口导致 CDP clickAt 被丢弃！）
      await page.eval(`((wantFresh, triedNew) => {
        const findNewEl = () => document.querySelector(${JSON.stringify(SEL.newProjectBtn)})
          || Array.from(document.querySelectorAll('button')).find((b) => /(?:新增專案|新建專案|新建项目|new\\s*project|\\+\\s*專案)/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
        const target = (wantFresh && triedNew < 2 ? findNewEl() : null)
          || document.querySelector(${JSON.stringify(SEL.projectLink)})
          || findNewEl();
        if (target) {
          target.scrollIntoView({ block: 'center', behavior: 'instant' });
          let p = target.parentElement;
          while (p && p !== document.body) {
            const s = getComputedStyle(p);
            if ((s.overflowY === 'auto' || s.overflowY === 'scroll') && p.scrollHeight > p.clientHeight + 20) {
              const pr = p.getBoundingClientRect();
              const tr = target.getBoundingClientRect();
              if (tr.bottom > pr.bottom || tr.top < pr.top) {
                p.scrollTop += (tr.top - pr.top) - Math.max(40, (pr.height - tr.height) / 2);
              }
            }
            p = p.parentElement;
          }
        }
      })(${JSON.stringify(!!preferFresh)}, ${triedNewCount})`).catch(() => {});
      await sleep(260);

      // 2. 测量可见交集中心坐标（确保 x/y 100% 落在 [0, innerWidth] x [0, innerHeight] 视口内！）
      const navRes = await page.eval(`((wantFresh, triedNew) => {
        const visPtOf = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          if (r.width <= 4 || r.height <= 4) return null;
          const left = Math.max(4, r.left);
          const right = Math.min(window.innerWidth - 4, r.right);
          const top = Math.max(4, r.top);
          const bottom = Math.min(window.innerHeight - 4, r.bottom);
          if (right <= left || bottom <= top) return null;
          return { x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2) };
        };
        const findNew = () => {
          const newBtn = document.querySelector(${JSON.stringify(SEL.newProjectBtn)})
            || Array.from(document.querySelectorAll('button')).find((b) => /(?:新增專案|新建專案|新建项目|new\\s*project|\\+\\s*專案)/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
          if (newBtn && !newBtn.disabled) {
            const p = visPtOf(newBtn);
            if (p) return { kind: 'new', ...p };
            newBtn.click();
            return { kind: 'new', domClicked: true };
          }
          return null;
        };
        if (wantFresh && triedNew < 2) {
          const nw = findNew();
          if (nw) return nw;
        }
        const link = document.querySelector(${JSON.stringify(SEL.projectLink)});
        if (link && link.getAttribute('href')) {
          const p = visPtOf(link);
          return { kind: 'link', href: link.href || '', ...(p || {}) };
        }
        // 兜底：若项目卡片不是 <a> 标签，直接点第一张项目卡片缩略图（「編輯專案名稱」按钮左侧）
        if (triedNew >= 2) {
          const editBtn = Array.from(document.querySelectorAll('button')).find((b) => /編輯專案名稱|编辑项目名称|rename/i.test(b.getAttribute('aria-label') || ''));
          if (editBtn) {
            const er = editBtn.getBoundingClientRect();
            if (er.width > 0 && er.left > 140) {
              const cx = Math.max(20, Math.round(er.left - 110));
              const cy = Math.min(window.innerHeight - 20, Math.max(20, Math.round(er.top + 45)));
              return { kind: 'card', x: cx, y: cy };
            }
          }
        }
        const tabs = Array.from(document.querySelectorAll('[role="tab"], button'));
        const prjTab = tabs.find((t) => /^(?:grid_view\\s*)?(?:專案|专案|项目|projects?)$/i.test((t.innerText || '').trim()));
        if (prjTab && prjTab.getAttribute('aria-selected') !== 'true') {
          const p = visPtOf(prjTab);
          if (p) return { kind: 'tab', ...p };
        }
        const nwFallback = findNew();
        if (nwFallback) return nwFallback;
        return null;
      })(${JSON.stringify(!!preferFresh)}, ${triedNewCount})`).catch(() => null);

      if (navRes) {
        if (navRes.kind === 'new') triedNewCount++;
        if (navRes.x && navRes.y) {
          await page.clickAt(navRes.x, navRes.y).catch(() => {});
        }
        if (navRes.kind === 'link' || navRes.kind === 'new') {
          lastClickAt = Date.now();
          await sleep(2200);
          // 若点击「新增專案」后仍在首页，补发原生 DOM click；若点击 <a> 仍在首页，直接 load(href)
          if (navRes.kind === 'new' && !navRes.domClicked && !/\/project\//i.test(page.url())) {
            await page.eval(`(() => {
              const b = document.querySelector(${JSON.stringify(SEL.newProjectBtn)})
                || Array.from(document.querySelectorAll('button')).find((x) => /(?:新增專案|新建專案|新建项目|new\\s*project|\\+\\s*專案)/i.test((x.innerText || x.getAttribute('aria-label') || '').trim()));
              if (b) b.click();
            })()`).catch(() => {});
            await sleep(1600);
          }
          if (navRes.kind === 'link' && navRes.href && !/\/project\//i.test(page.url())) {
            await page.load(navRes.href, 30000).catch(() => {});
          }
        } else {
          await sleep(1200);
        }
        continue;
      }
    }
    await sleep(800);
  }
  return 'timeout';
}

async function checkSession(win) {
  const page = new MuseWebPage(win.webContents);
  const st = await ensureInProjectWorkspace(page, 30000);
  return { loggedIn: st === 'ready' };
}

/** 读取 Google Flow 账户剩余点数（三保险：① 云端可热更精准「帳戶詳細資料」按钮 ② 多候选防点偏到 Google 通用切号窗 ③ AI 视觉找按钮兜底） */
async function readQuota(win) {
  const page = new MuseWebPage(win.webContents);
  const rules = selectorMgr.getPlatformRules('flow');
  const creditsSel = rules.creditsCount || SEL.creditsCount;
  const refreshSel = rules.refreshLabel || SEL.refreshLabel;
  const tierSel = rules.tierBadge || SEL.tierBadge;
  const acctSelectors = Array.isArray(rules.accountDetailSelectors) && rules.accountDetailSelectors.length
    ? rules.accountDetailSelectors
    : [
      'button[aria-label*="帳戶詳細資料"]',
      'button[aria-label*="账户详细信息"]',
      'button[aria-label*="Account details" i]',
      SEL.userBtn,
      'flow-header-user-icon button',
      'flow-header-user-icon [role="button"]',
      'flow-header-user-icon',
    ];

  if (!/flow\.google\.com|labs\.google/i.test(page.url())) {
    await page.load(FLOW_HOME, 45000);
  }

  const readOpenPanelCredits = async (waitMs = 4500) => {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      await sleep(320);
      const raw = await page.eval(`((cSel, rSel, tSel) => {
        const c = document.querySelector(cSel);
        if (c && (c.innerText || '').trim()) {
          const r = document.querySelector(rSel);
          const t = document.querySelector(tSel);
          return {
            countText: (c.innerText || '').trim(),
            resetText: r ? (r.innerText || '').trim() : '',
            tierText: t ? (t.innerText || '').trim() : '',
          };
        }
        const panels = Array.from(document.querySelectorAll('flow-account-panel, .cdk-overlay-pane, [role="dialog"], [role="menu"]')).filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 120 && r.height > 70;
        });
        for (const p of panels) {
          const txt = (p.innerText || '').trim();
          const cm = /(\\d+(?:,\\d{3})*)\\s*(?:點|点|credits?|Google\\s*Flow\\s*(?:點數|点数|credits?))/i.exec(txt)
            || /(?:剩餘|剩余|remaining|credits?)[：:\\s]*(\\d+(?:,\\d{3})*)/i.exec(txt);
          if (cm) {
            const rm = /(?:重設時間|重置时间|resets?\\s*(?:at|on)?)[：:\\s]*([^\\n]+)/i.exec(txt);
            const tm = /\\b(ULTRA|PRO|PLUS|FREE)\\b/i.exec(txt);
            return {
              countText: cm[1],
              resetText: rm ? rm[1].trim() : '',
              tierText: tm ? tm[1].toUpperCase() : '',
            };
          }
        }
        return null;
      })(${JSON.stringify(creditsSel)}, ${JSON.stringify(refreshSel)}, ${JSON.stringify(tierSel)})`).catch(() => null);
      if (raw && raw.countText) {
        const parsed = parseFlowCreditsText(raw.countText, raw.resetText, raw.tierText);
        if (parsed.remainingCredits !== null) return parsed;
      }
    }
    return null;
  };

  const closeOverlay = async () => {
    await page.pressEscape().catch(() => {});
    await page.eval(`(() => { const b = document.querySelector('.cdk-overlay-backdrop'); if (b) b.click(); })()`).catch(() => {});
    await sleep(260);
  };

  const waitEnd = Date.now() + 28000;
  let candidates = [];
  let retriedHome = false;
  let quotaChooserTries = 0;
  while (Date.now() < waitEnd) {
    if (/accounts\.google\.com/i.test(page.url())) {
      if (quotaChooserTries < 2) {
        quotaChooserTries++;
        const handled = await handleGoogleAccountChooser(page, '', FLOW_HOME);
        if (handled) continue;
      }
      if (/accounts\.google\.com\/(?:v3\/)?signin|ServiceLogin/i.test(page.url())) throw new Error('LOGIN_EXPIRED');
    }
    await dismissWalkthrough(page);
    const probe = await page.eval(`((sels) => {
      const pts = [];
      const seen = new Set();
      const isSignOutLink = (el) => {
        if (!el) return false;
        const a = el.tagName === 'A' ? el : (el.closest ? el.closest('a[href]') : null);
        const href = (a && a.getAttribute('href')) || '';
        return /accounts\\.google\\.com|SignOutOptions|AccountChooser|Logout/i.test(href);
      };
      const pushEl = (el, tag) => {
        if (!el || isSignOutLink(el)) return;
        const r = el.getBoundingClientRect();
        if (r.width < 16 || r.height < 16) return;
        const x = Math.round(r.left + r.width / 2);
        const y = Math.round(r.top + r.height / 2);
        const key = Math.round(x / 12) + ':' + Math.round(y / 12);
        if (seen.has(key)) return;
        seen.add(key);
        pts.push({ x, y, tag });
      };
      for (const sel of sels) {
        try {
          for (const el of document.querySelectorAll(sel)) pushEl(el, sel);
        } catch {}
      }
      // 仅作为末尾兜底，绝不点 Google 账号跳转链接（<a> SignOutOptions 会把窗口踢出 Flow！）
      for (const el of document.querySelectorAll('button[aria-label*="帳戶"], button[aria-label*="账户"], button[aria-label*="Account" i]')) {
        const r = el.getBoundingClientRect();
        if (r.top >= 0 && r.top < 140 && r.right > window.innerWidth - 360) pushEl(el, 'fallback-top-right');
      }
      const loginForm = document.querySelector('input[type="email"], input[type="password"], input#identifierId');
      const signInBtn = Array.from(document.querySelectorAll('a, button')).find((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 20 && /^(?:sign in|登入|登录)$/i.test((b.innerText || '').trim());
      });
      return { pts, login: !!loginForm || (!!signInBtn && pts.length === 0) };
    })(${JSON.stringify(acctSelectors)})`).catch(() => ({ pts: [], login: false }));
    if (probe.login) throw new Error('LOGIN_EXPIRED');
    if (probe.pts && probe.pts.length) { candidates = probe.pts; break; }
    if (!retriedHome && waitEnd - Date.now() < 16000) {
      retriedHome = true;
      await page.load(FLOW_HOME, 25000).catch(() => {});
    }
    await sleep(700);
  }

  try {
    // 1. 依次点击精准候选按钮（优先「帳戶詳細資料」/ flow-header-user-icon，若误触跳转至 accounts.google.com 立即拉回 Flow）
    for (const pt of candidates.slice(0, 4)) {
      await closeOverlay();
      await page.clickAt(pt.x, pt.y);
      const got = await readOpenPanelCredits(4200);
      if (got) return got;
      if (/accounts\.google\.com/i.test(page.url())) {
        await page.load(FLOW_HOME, 25000).catch(() => {});
        await sleep(1000);
      }
    }

    // 2. 终极兜底：常规规则未命中时，请 Gemini 视觉定位右上角「帳戶詳細資料 / 点数面板」图标
    await closeOverlay();
    const vPt = await visionLocator.locateButtonInWindow(
      win,
      'The top-right Google Flow account details / credits icon button (often labeled Account details / 帳戶詳細資料, located in the top-right header bar to inspect Flow credits balance)'
    );
    if (vPt) {
      await page.clickAt(vPt.x, vPt.y);
      const got = await readOpenPanelCredits(5000);
      if (got) return got;
      if (/accounts\.google\.com/i.test(page.url())) {
        await page.load(FLOW_HOME, 25000).catch(() => {});
      }
    }

    const diag = await page.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('button, [role="button"], a')).filter((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 12 && r.height > 12 && r.top >= 0 && r.top < 150;
      }).map((b) => (b.getAttribute('aria-label') || b.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean).slice(0, 12);
      const ov = Array.from(document.querySelectorAll('flow-account-panel, .cdk-overlay-pane, [role="dialog"]')).map((e) => (e.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120)).filter(Boolean).slice(0, 2);
      return '顶部按钮=[' + btns.join(' | ') + '] 浮层=[' + ov.join(' ; ') + ']';
    })()`).catch(() => '');
    throw new Error(`未能从账户面板读取到 Google Flow 点数${diag ? ' · ' + diag : ''}`);
  } finally {
    await closeOverlay();
  }
}

/** 配置 Flow 生成设置：图片/影片模式、影格(Frames)首帧模式、9:16/16:9 画幅、固定模型、4/6/8秒时长、固定 x 1 省积分 */
async function configureFlowSettings(page, { stage, hasImage, aspectRatio = '9:16', flowModel = '', duration = '' }) {
  const pt = await page.eval(`(() => {
    const b = document.querySelector(${JSON.stringify(SEL.settingsBtn)});
    if (!b) return null;
    b.scrollIntoView({ block: 'center' });
    const r = b.getBoundingClientRect();
    return r.width > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
  })()`).catch(() => null);
  if (!pt) return;
  await page.clickAt(pt.x, pt.y);
  await sleep(550);

  const clickRadio = async (reSource) => {
    const p = await page.eval(`((reStr) => {
      const ov = document.querySelector(${JSON.stringify(SEL.settingsOverlay)}) || document;
      const re = new RegExp(reStr, 'i');
      const radios = Array.from(ov.querySelectorAll('button[role="radio"], mat-button-toggle button, [role="radio"]'));
      const btn = radios.find((b) => {
        const labelEl = b.querySelector('.toggle-text, .mdc-button__label');
        const txt = (labelEl ? labelEl.innerText : b.innerText || '').trim();
        const aria = (b.getAttribute('aria-label') || '').trim();
        return re.test(txt) || (aria && re.test(aria));
      });
      if (!btn || btn.getAttribute('aria-checked') === 'true') return null;
      btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      return r.width > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
    })(${JSON.stringify(reSource)})`).catch(() => null);
    if (p) {
      await page.clickAt(p.x, p.y);
      await sleep(480);
    }
  };

  // 1. 切换「影片 / 圖片」（精准匹配 .toggle-text，避免 Material 图标词 videocam/image 干扰）
  await clickRadio(stage === 'image' ? '^(?:圖片|图片|image)$' : '^(?:影片|视频|video)$');
  await sleep(220);
  // 2. 视频模式下：有首帧图选「影格 / Frames」
  if (stage === 'video' && hasImage) {
    await clickRadio('(?:影格|帧|frames)');
    await sleep(180);
  }
  // 3. 视频模式下：若该账号配置了固定模型（如 "Veo 3.1 - Lite [Lower Priority]"），自动展开模型下拉并精准选中
  const wantModel = String(flowModel || '').trim();
  if (stage === 'video' && wantModel) {
    const trig = await page.eval(`(() => {
      const ov = document.querySelector(${JSON.stringify(SEL.settingsOverlay)}) || document;
      const cands = Array.from(ov.querySelectorAll('mat-select, [role="combobox"], button[aria-haspopup], button'));
      const btn = cands.find((el) => {
        if (el.getAttribute('role') === 'radio') return false;
        const txt = (el.innerText || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
        const r = el.getBoundingClientRect();
        return r.width > 90 && r.height > 20 && /(?:veo|omni|imagen|lower\\s*priority|fast|quality|lite)/i.test(txt);
      });
      if (!btn) return null;
      btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      return {
        text: (btn.innerText || '').replace(/\\s+/g, ' ').trim(),
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
      };
    })()`).catch(() => null);

    if (trig && matchFlowModelOption(wantModel, [trig.text]) < 0) {
      await page.clickAt(trig.x, trig.y);
      await sleep(450);
      const opts = await page.eval(`(() => {
        const nodes = Array.from(document.querySelectorAll('.cdk-overlay-pane [role="option"], .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane mat-option, .cdk-overlay-pane button')).filter((el) => {
          const r = el.getBoundingClientRect();
          const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
          return r.width > 60 && r.height > 18 && /(?:veo|omni|imagen|lower\\s*priority|fast|quality|lite)/i.test(t);
        });
        return nodes.map((el) => {
          const r = el.getBoundingClientRect();
          return {
            text: (el.innerText || '').replace(/\\s+/g, ' ').trim(),
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2),
          };
        });
      })()`).catch(() => []);
      const idx = matchFlowModelOption(wantModel, opts.map((o) => o.text));
      if (idx >= 0 && opts[idx]) {
        await page.clickAt(opts[idx].x, opts[idx].y);
        await sleep(450);
      } else {
        await page.pressEscape().catch(() => {});
        await sleep(220);
      }
    }
  }
  // 4. 视频模式下：若分镜指定了时长（4秒/6秒/8秒），顺手匹配面板里的时长选项
  if (stage === 'video' && duration) {
    const dm = /(\d+)/.exec(String(duration));
    if (dm) {
      const secNum = Number(dm[1]);
      const targetSec = secNum <= 5 ? 4 : secNum <= 7 ? 6 : 8;
      await clickRadio(`^${targetSec}\\s*(?:秒|s|sec)?$`);
    }
  }
  // 5. 画幅比例 9:16(直向/纵向/竖屏/Portrait) vs 16:9(橫向/横向/横屏/Landscape) — 兼容繁简英所有 Flow UI 文案
  const ratioRe = aspectRatio === '9:16'
    ? '(?:9\\s*[:：]\\s*16|直向|直式|纵向|縱向|竖向|豎向|竖屏|豎屏|portrait|vertical)'
    : '(?:16\\s*[:：]\\s*9|橫向|横向|橫式|横式|横屏|橫屏|landscape|horizontal)';
  await clickRadio(ratioRe);
  // 6. 生成数量强制设为 x 1（修复末尾空格导致匹配失败的 bug，直接省一半点数！）
  await clickRadio('^x\\s*1$');
  // 7. 再次复核画幅（防止切换模型/x1/影片模式后被 Flow 重置回默认 16:9 横版）
  await clickRadio(ratioRe);

  // 安全关闭设置浮层（用 Escape + backdrop，不点可能位移的旧坐标）
  await page.pressEscape().catch(() => {});
  await sleep(300);
  await page.eval(`(() => {
    if (document.querySelector(${JSON.stringify(SEL.settingsOverlay)})) {
      const b = document.querySelector('.cdk-overlay-backdrop');
      if (b) b.click();
    }
  })()`).catch(() => {});
  await sleep(300);
}

/** 清理 Flow 底部提示词栏上残留的上一单首/尾帧缩略图（防止纯文生视频误带上个项目的图，或新首帧找不到空槽位！） */
async function clearExistingFrames(page) {
  for (let i = 0; i < 4; i++) {
    const rmPt = await page.eval(`(() => {
      const bar = document.querySelector('flow-ingredient-bar');
      if (!bar) return null;
      const btns = Array.from(bar.querySelectorAll('button')).filter((b) => {
        if (b.classList.contains('empty-chip')) return false;
        const txt = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('mattooltip') || '') + ' ' + (b.innerText || '')).trim();
        return /(?:移除|刪除|删除|清除|remove|delete|clear|close|cancel)/i.test(txt);
      });
      const btn = btns[0];
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      btn.click();
      return { nativeClicked: true };
    })()`).catch(() => null);
    if (!rmPt) break;
    if (!rmPt.nativeClicked) await page.clickAt(rmPt.x, rmPt.y);
    await sleep(300);
  }
}

/** 在 Flow「影格」模式下点击「開始」首帧槽位并静默上传本地图片 */
async function uploadFirstFrame(page, imagePath) {
  const startPt = await page.eval(`(() => {
    const chips = Array.from(document.querySelectorAll(${JSON.stringify(SEL.frameStartChip)}));
    const btn = chips[0] || document.querySelector(${JSON.stringify(SEL.addMenuBtn)});
    if (!btn) return null;
    btn.scrollIntoView({ block: 'center' });
    const r = btn.getBoundingClientRect();
    return r.width > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
  })()`).catch(() => null);
  if (!startPt) throw new Error('未找到 Google Flow 首帧「開始」上传槽位');
  await page.clickAt(startPt.x, startPt.y);

  // 等待素材浮层出现并记录上传前已有的素材基线（防止抢点老图的「新增至提示詞」！）
  let uploadBtnPt = null;
  const end1 = Date.now() + 6000;
  while (Date.now() < end1) {
    await sleep(300);
    uploadBtnPt = await page.eval(`(() => {
      const b = document.querySelector(${JSON.stringify(SEL.uploadMediaBtn)});
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return r.width > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
    })()`).catch(() => null);
    if (uploadBtnPt) break;
  }
  if (!uploadBtnPt) throw new Error('未找到 Google Flow「上傳媒體」按钮');

  const beforeSnap = await page.eval(`(() => {
    const imgs = Array.from(document.querySelectorAll('flow-add-menu-popover-content img')).map((i) => i.src || '').filter(Boolean);
    const bar = document.querySelector('flow-ingredient-bar, flow-base-prompt-box');
    const barThumbs = bar ? bar.querySelectorAll('img, flow-ingredient-chip').length : 0;
    return { firstSrc: imgs[0] || '', count: imgs.length, barThumbs };
  })()`).catch(() => ({ firstSrc: '', count: 0, barThumbs: 0 }));

  // 优先用 CDP FileChooser 静默拦截并注入图片（绝不弹出 Windows「打开」文件窗口！）
  const injectedViaChooser = await page.uploadViaFileChooser(
    () => page.clickAt(uploadBtnPt.x, uploadBtnPt.y),
    [imagePath],
    5000
  );

  if (!injectedViaChooser) {
    let marked = false;
    const end2 = Date.now() + 4000;
    while (Date.now() < end2) {
      await sleep(250);
      marked = await page.eval(`(() => {
        document.querySelectorAll('[${SEL.uploadMark}]').forEach((e) => e.removeAttribute('${SEL.uploadMark}'));
        const inputs = Array.from(document.querySelectorAll('body > input[type="file"], input[type="file"]'));
        const inp = inputs[inputs.length - 1];
        if (!inp) return false;
        inp.setAttribute('${SEL.uploadMark}', '1');
        return true;
      })()`).catch(() => false);
      if (marked) break;
    }
    if (!marked) throw new Error('未检测到挂载的 input[type="file"]');
    const ok = await page.setFiles(`[${SEL.uploadMark}="1"]`, [imagePath]);
    if (!ok) throw new Error('CDP 注入首帧图片失败');
  }

  // 等待新图真正上传完成并附着到首帧槽（必须确认新图已出现或裁剪确认完成，绝不抢点老图的「新增至提示詞」！）
  const uploadStartedAt = Date.now();
  const end3 = uploadStartedAt + 35000;
  let clickedAddNew = false;
  while (Date.now() < end3) {
    await sleep(700);
    const elapsed = Date.now() - uploadStartedAt;
    const st = await page.eval(`((prev, elapsedMs, alreadyAdded) => {
      // 1. 优先处理裁剪确认弹窗（Save / Crop & Save / 儲存 / 確認）
      const cropBtn = Array.from(document.querySelectorAll('mat-dialog-container button, [role="dialog"] button')).find((b) => {
        const t = (b.innerText || '').trim();
        return !b.disabled && /^(?:save|crop|crop\\s*&\\s*save|儲存|保存|確認|确认|套用|完成)$/i.test(t);
      });
      if (cropBtn) {
        const r = cropBtn.getBoundingClientRect();
        if (r.width > 0) return { action: 'click_crop', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      }
      // 2. 检查首帧槽是否已经挂上新的缩略图（数量增加或 empty-chip 减少）
      const bar = document.querySelector('flow-ingredient-bar, flow-base-prompt-box');
      const curThumbs = bar ? bar.querySelectorAll('img, flow-ingredient-chip').length : 0;
      const emptyChips = bar ? bar.querySelectorAll('button.empty-chip').length : 2;
      const popOpen = !!document.querySelector(${JSON.stringify(SEL.addMenuPopover)});
      const hasNewThumb = curThumbs > prev.barThumbs || (emptyChips < 2 && curThumbs > 0);
      if (hasNewThumb && !popOpen) return { action: 'done' };
      if (hasNewThumb && popOpen) return { action: 'close' };

      // 3. 若浮层仍开着，确认列表里已经出现新上传的图片（或已切到「上傳的項目」且加载完），再点「新增至提示詞」
      if (popOpen && !alreadyAdded) {
        const uploading = !!document.querySelector('flow-add-menu-popover-content mat-progress-spinner, flow-add-menu-popover-content mat-progress-bar, flow-add-menu-popover-content [role="progressbar"]');
        if (uploading) return { action: 'wait' };
        const imgs = Array.from(document.querySelectorAll('flow-add-menu-popover-content img')).map((i) => i.src || '').filter(Boolean);
        const listChanged = imgs.length > prev.count || (imgs[0] && imgs[0] !== prev.firstSrc);
        if (listChanged && elapsedMs > 1800) {
          const addBtn = document.querySelector(${JSON.stringify(SEL.addToPromptBtn)});
          if (addBtn && !addBtn.disabled) {
            const r = addBtn.getBoundingClientRect();
            if (r.width > 0) return { action: 'click_add', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          }
        }
      }
      return { action: 'wait' };
    })(${JSON.stringify(beforeSnap)}, ${elapsed}, ${clickedAddNew})`).catch(() => ({ action: 'wait' }));

    if (st.action === 'done') return true;
    if (st.action === 'click_crop') {
      await page.clickAt(st.x, st.y);
      await sleep(900);
    } else if (st.action === 'click_add') {
      clickedAddNew = true;
      await page.clickAt(st.x, st.y);
      await sleep(900);
    } else if (st.action === 'close') {
      await page.eval(`(() => {
        const c = document.querySelector(${JSON.stringify(SEL.closeAddMenuBtn)}) || document.querySelector('.cdk-overlay-backdrop');
        if (c) c.click();
      })()`).catch(() => {});
      await sleep(300);
      return true;
    }
  }
  await page.pressEscape().catch(() => {});
  await page.eval(`(() => { const b = document.querySelector('.cdk-overlay-backdrop'); if (b) b.click(); })()`).catch(() => {});
  return true;
}

/** 点击最新批次/卡片的下载按钮并通过 Electron will-download 拦截保存（4重兜底：滚顶悬停 → 批次工具栏下載/原生click → 卡片「更多選項」菜單下載 → 二级清晰度菜单） */
async function downloadNewestTile(win, page, stage, destFile) {
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  const ses = win.webContents.session;

  return new Promise(async (resolve, reject) => {
    let settled = false;
    let downloadStarted = false;
    const cleanup = () => {
      clearTimeout(timer);
      // 延迟 3 秒再卸监听，顺手把 Flow 批次连发的多余第 2 个下载静默取消掉，绝不弹 Windows「保存」框
      setTimeout(() => { try { ses.removeListener('will-download', onDownload); } catch { /* ignore */ } }, 3000);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Google Flow 下载文件超时'));
    }, 120000);

    function onDownload(_event, item) {
      // 若已被另一条有效下载认领，不抢占；若当前已完成，取消 Flow 连发的多余下载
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
        cleanup();
        const actual = (item.getSavePath && item.getSavePath()) || destFile;
        if (state === 'completed' && fs.existsSync(actual)) resolve(actual);
        else reject(new Error('下载中断：' + state));
      });
    }
    ses.on('will-download', onDownload);

    const pickDownloadMenuItem = async () => {
      for (let i = 0; i < 4 && !settled && !downloadStarted; i++) {
        await sleep(450);
        const menuPt = await page.eval(`(() => {
          const items = Array.from(document.querySelectorAll('.mat-mdc-menu-panel [role="menuitem"], .cdk-overlay-pane [role="menuitem"]')).filter((e) => {
            const r = e.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          if (!items.length) return null;
          // 优先匹配清晰度子项（1080p / 720p / 原始 / MP4），其次匹配「下載 / Download」菜单项
          const best = items.find((e) => /1080|720|original|原圖|原始|mp4|影片/i.test(e.innerText || ''))
            || items.find((e) => /下載|下载|download/i.test(e.innerText || ''));
          if (!best) return null;
          const r = best.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`).catch(() => null);
        if (menuPt) {
          await page.clickAt(menuPt.x, menuPt.y);
          await sleep(600);
        } else {
          break;
        }
      }
    };

    try {
      // 1. 滚动媒体列表到最顶部，并悬停在最新的视频/图片卡片上以唤醒悬停工具栏
      const hoverPt = await page.eval(`((wantVideo) => {
        const vp = document.querySelector('cdk-virtual-scroll-viewport.tiles-container');
        if (vp) vp.scrollTop = 0;
        const top = document.querySelector('.batch-container') || document;
        const tile = top.querySelector(wantVideo ? 'flow-video-tile, flow-grid-tile-container' : 'flow-image-tile, flow-grid-tile-container') || top;
        if (tile && tile.scrollIntoView) tile.scrollIntoView({ block: 'center' });
        const r = tile.getBoundingClientRect ? tile.getBoundingClientRect() : { width: 0 };
        return r.width > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
      })(${JSON.stringify(stage === 'video')})`).catch(() => null);
      if (hoverPt) {
        await page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hoverPt.x, y: hoverPt.y }).catch(() => {});
        await sleep(500);
      }

      // 2. 尝试点击最新批次/卡片里的「下載 / Download」按钮（坐标点击或原生 .click() 兜底）
      const dlRes = await page.eval(`(() => {
        const batches = Array.from(document.querySelectorAll('.batch-container'));
        const top = batches[0] || document;
        const findBtn = (root) => {
          const direct = root.querySelector(
            'button[aria-label*="下載"], button[aria-label*="下载"], button[aria-label*="Download" i], ' +
            'flow-batch-info .batch-toolbar button[flowhotbarbutton]'
          );
          if (direct) return direct;
          return Array.from(root.querySelectorAll('button')).find((b) => {
            const txt = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('mattooltip') || '') + ' ' + (b.innerText || '')).trim();
            return /(?:下載|下载|download)/i.test(txt);
          }) || null;
        };
        const btn = findBtn(top) || findBtn(document);
        if (!btn) return { found: false };
        btn.scrollIntoView({ block: 'center' });
        const r = btn.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          return { found: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        }
        // 按钮在 DOM 中但悬停样式隐藏了宽高，直接原生触发 click()！
        btn.click();
        return { found: true, nativeClicked: true };
      })()`).catch(() => ({ found: false }));

      if (dlRes.found) {
        if (!dlRes.nativeClicked) await page.clickAt(dlRes.x, dlRes.y);
        await pickDownloadMenuItem();
      }

      // 3. 兜底路径：若上面还没触发下载，悬停卡片点「更多選項 (⋮)」菜单 → 点里面的「下載」
      if (!settled && !downloadStarted) {
        if (hoverPt) {
          await page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hoverPt.x, y: hoverPt.y }).catch(() => {});
          await sleep(450);
        }
        const morePt = await page.eval(`(() => {
          const top = document.querySelector('.batch-container') || document;
          const tile = top.querySelector('flow-grid-tile-container') || top;
          const btn = tile.querySelector('button[aria-label*="更多選項"], button[aria-label*="更多选项"], button[aria-label*="More options" i]')
            || Array.from(tile.querySelectorAll('button')).find((b) => /more_vert|更多/i.test((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')));
          if (!btn) return null;
          btn.scrollIntoView({ block: 'center' });
          const r = btn.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          btn.click();
          return { nativeClicked: true };
        })()`).catch(() => null);
        if (morePt) {
          if (!morePt.nativeClicked) await page.clickAt(morePt.x, morePt.y);
          await pickDownloadMenuItem();
        }
      }

      // 4. 最终检查：Google Flow 点击下载后常需 5~10 秒云端封装才发出下载流，耐心等待 15 秒避免误杀
      const waitStart = Date.now();
      while (!settled && !downloadStarted && Date.now() - waitStart < 15000) {
        await sleep(400);
      }
      if (!settled && !downloadStarted) {
        throw new Error('已找到最新生成卡片，但未能触发 Google Flow 下载事件（建议打开 Flow 窗口查看视频已生成）');
      }
    } catch (e) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(e);
      }
    }
  });
}

async function generate({ win, account, project = null, stage, shot, dataDir, aspectRatio = '9:16', onStep = () => {}, isCancelled = () => false }) {
  const page = new MuseWebPage(win.webContents);
  const markStep = (stepText) => {
    try { onStep(stepText); } catch { /* ignore */ }
  };

  const acctKey = flowAccountKey(account, account && account.email ? account.email : '');
  const pinnedProject = String((account && account.flowProject) || '').trim();
  const pinnedModel = String((account && account.flowModel) || '').trim();
  const wantFreshProject = Boolean(!pinnedProject && project && !getFlowProjectUrl(project, acctKey));
  markStep(pinnedProject ? `1/6 进入专属专案` : (wantFreshProject ? '1/6 创建独立干净专案' : '1/6 进入项目工作区'));
  const st = await ensureInProjectWorkspace(page, 45000, {
    project,
    preferFresh: wantFreshProject,
    email: account && account.email ? account.email : '',
    accountKey: acctKey,
    pinnedProject,
  });
  if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
  if (st === 'login') return { ok: false, code: 'LOGIN_EXPIRED', message: 'Google Flow 登录态已失效，请重新登录' };
  if (st === 'project_not_found') {
    return { ok: false, code: 'ERROR', message: `未在 Google Flow 首页找到名为「${pinnedProject}」的专属专案（为防串入同事画布已中止，请核对名称或直接在账号管理中粘贴该专案网页链接）` };
  }
  if (st !== 'ready') return { ok: false, code: 'ERROR', message: 'Google Flow 创作工作区加载超时（仍停留在首页，未进入 /project/ 工作区）' };

  markStep(pinnedModel && stage === 'video' ? `2/6 配置模型(${pinnedModel})/画幅/x1` : '2/6 配置影片/画幅/x1');
  const hasImage = !!(shot.sourceImage && fs.existsSync(shot.sourceImage));
  await configureFlowSettings(page, { stage, hasImage, aspectRatio, flowModel: pinnedModel, duration: shot.duration || '' });
  // 清理上一段残留的首/尾帧槽位，避免串图（如上个项目的小羊残留到圣诞老人新片里！）
  await clearExistingFrames(page);

  if (hasImage) {
    markStep(stage === 'image' ? '3/6 静默上传参考定妆图（以图锁图）' : '3/6 静默上传首帧原图');
    try {
      await uploadFirstFrame(page, shot.sourceImage);
    } catch (e) {
      // 视频阶段必须严格保证首帧图上传成功；生图阶段若平台未开放参考图槽位则优雅降级纯文生不卡死
      if (stage === 'video') {
        return { ok: false, code: 'ERROR', message: 'Google Flow 首帧图上传失败：' + String(e.message || e) };
      }
    }
  }

  // 开启 CDP 网络层直链嗅探器（双保险：按钮下载失败时直接通过带签名的 flow-content.google 直链落盘）
  const sniffer = new FlowMediaSniffer(page);
  await sniffer.start();
  try {
  // 记录提交前页面上所有旧视频/旧图的黑名单基线（使用与轮询完全一致的选择器，绝不把旧项目里已有的视频当成新片误下载！）
  const baseline = await page.eval(`(() => {
    const vp = document.querySelector('cdk-virtual-scroll-viewport.tiles-container');
    if (vp) vp.scrollTop = 0;
    const labels = [];
    const srcs = [];
    for (const c of document.querySelectorAll('flow-grid-tile-container')) {
      const lb = (c.getAttribute('aria-label') || '').trim();
      if (lb) labels.push(lb);
    }
    for (const t of document.querySelectorAll('flow-video-tile, flow-image-tile')) {
      const img = t.querySelector('img.thumbnail, img.fluid-media, img');
      const vid = t.querySelector('video');
      const s = (img && img.src) || (vid && (vid.currentSrc || vid.src)) || '';
      if (s) srcs.push(s);
    }
    return { labels, srcs, batchCount: document.querySelectorAll('.batch-container').length };
  })()`).catch(() => ({ labels: [], srcs: [], batchCount: 0 }));

  markStep('4/6 写入提示词并提交');
  // 聚焦 ProseMirror 输入框并清空旧文本（严禁碰 innerHTML，避免触发 Google Flow 的 TrustedHTML 安全拦截！）
  const editorPt = await page.eval(`(() => {
    try {
      const ed = document.querySelector(${JSON.stringify(SEL.promptEditor)})
        || document.querySelector('div.ProseMirror[contenteditable="true"], div[contenteditable="true"][role="textbox"]');
      if (!ed) return null;
      ed.scrollIntoView({ block: 'center' });
      ed.focus();
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(ed);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      try { document.execCommand('delete', false); } catch {}
      const r = ed.getBoundingClientRect();
      return r.width > 0 ? { x: Math.round(r.left + Math.min(60, r.width / 2)), y: Math.round(r.top + r.height / 2) } : null;
    } catch (e) {
      return { err: String(e && e.message || e) };
    }
  })()`);
  if (!editorPt || editorPt.err) return { ok: false, code: 'ERROR', message: editorPt?.err ? `聚焦 Flow 输入框失败：${editorPt.err}` : '未找到 Google Flow 底部提示词输入框' };
  await page.clickAt(editorPt.x, editorPt.y);
  await sleep(200);
  const promptText = stage === 'image' ? (shot.imagePrompt || shot.videoPrompt || '') : (shot.videoPrompt || shot.voiceover || '');
  await page.insertText(promptText);
  await sleep(450);
  // 校验 ProseMirror 是否真正写入文本，防止偶发失焦导致点生成按钮无效或提交空词
  const insertedLen = await page.eval(`((txt) => {
    const ed = document.querySelector(${JSON.stringify(SEL.promptEditor)})
      || document.querySelector('div.ProseMirror[contenteditable="true"], div[contenteditable="true"][role="textbox"]');
    if (!ed) return 0;
    const cur = (ed.innerText || '').trim();
    if (cur.length > 0) return cur.length;
    ed.focus();
    try { document.execCommand('insertText', false, txt); } catch {}
    return (ed.innerText || '').trim().length;
  })(${JSON.stringify(promptText)})`).catch(() => 0);
  if (!insertedLen && promptText.trim()) {
    return { ok: false, code: 'ERROR', message: 'Google Flow 提示词输入框未能写入文本，已中止避免空等' };
  }
  await sleep(300);

  // 点击「開始生成」按钮
  sniffer.markBaseline();
  const findGenBtn = () => page.eval(`(() => {
    try {
      const btn = document.querySelector(${JSON.stringify(SEL.generateBtn)})
        || Array.from(document.querySelectorAll('button')).find((b) => /開始生成|开始生成|generate/i.test((b.getAttribute('aria-label') || b.innerText || '').trim()));
      if (!btn || btn.disabled || btn.classList.contains('mat-mdc-button-disabled')) return null;
      btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      return r.width > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
    } catch (e) {
      return { err: String(e && e.message || e) };
    }
  })()`);
  const genPt = await findGenBtn();
  if (!genPt || genPt.err) return { ok: false, code: 'ERROR', message: genPt?.err ? `点击生成按钮失败：${genPt.err}` : 'Google Flow「開始生成」按钮不可点击（可能点数不足或提示词未写入）' };
  await page.clickAt(genPt.x, genPt.y);

  markStep('5/6 等待 Flow 渲染出片');
  let submitAt = Date.now();
  let sawLoading = false;
  let retriedSubmit = false;
  // 轮询等待顶部新批次生成完毕（视频最长 5 分钟，图片 2 分钟）
  const timeoutMs = stage === 'video' ? 5 * 60 * 1000 : 2 * 60 * 1000;
  const deadline = submitAt + timeoutMs;

  while (Date.now() < deadline) {
    await sleep(3000);
    if (isCancelled()) {
      return { ok: false, code: 'CANCELLED', message: '任务已被删除或取消，立即停止等待' };
    }
    // 防空等守卫：若页面意外跳回首页或登录页，立刻退出不白等 5 分钟！
    const curUrl = page.url();
    if (!curUrl) {
      return { ok: false, code: 'ERROR', message: 'Google Flow 窗口已关闭' };
    }
    if (/accounts\.google\.com\/(?:v3\/)?signin|ServiceLogin/i.test(curUrl)) {
      return { ok: false, code: 'LOGIN_EXPIRED', message: 'Google Flow 等待期间登录态失效，请重新登录' };
    }
    if (!/\/project\//i.test(curUrl)) {
      return { ok: false, code: 'ERROR', message: `Google Flow 意外离开项目页（当前位于 ${curUrl}），已中止空等并重拍` };
    }

    const snap = await page.eval(`((base, wantVideo) => {
      const vp = document.querySelector('cdk-virtual-scroll-viewport.tiles-container');
      if (vp) vp.scrollTop = 0;
      const bodyTxt = document.body ? document.body.innerText.slice(0, 4000) : '';
      if (/not enough credits|out of credits|點數不足|点数不足|額度不足/i.test(bodyTxt)) {
        return { noCredits: true };
      }
      // 1. 捕获平台 toast / alert 报错（如内容政策拦截、频控限流、生成失败）
      const alerts = Array.from(document.querySelectorAll('mat-snack-bar-container, simple-snack-bar, [role="alert"], .mdc-snackbar__label'))
        .map((e) => (e.innerText || '').trim())
        .filter(Boolean);
      const alertErr = alerts.find((t) => /(?:無法生成|无法生成|失敗|失败|錯誤|错误|違反|违反|政策|上限|太多|頻繁|频繁|policy|violat|failed|error|something went wrong|unable to generate|try again|too many|rate limit)/i.test(t)) || '';

      const ed = document.querySelector(${JSON.stringify(SEL.promptEditor)})
        || document.querySelector('div.ProseMirror[contenteditable="true"], div[contenteditable="true"][role="textbox"]');
      const editorHasText = !!(ed && (ed.innerText || '').trim().length > 8);

      const batches = document.querySelectorAll('.batch-container');
      const top = batches[0] || null;
      const batchGrew = batches.length > base.batchCount;
      const topTxt = top ? (top.innerText || '').slice(0, 800) : '';
      const anySpinner = !!(top && top.querySelector('mat-progress-spinner, mat-progress-bar, [role="progressbar"]'))
        || /\\b\\d{1,2}%\\b/.test(topTxt)
        || !!document.querySelector('flow-project-page mat-progress-spinner, flow-project-page [role="progressbar"]');

      // 2. 检测顶部新批次是否已直接变成「重試 / Failed」失败态（绝不再傻等 5 分钟！）
      const retryBtn = top && Array.from(top.querySelectorAll('button')).find((b) => /^(?:重試|重试|retry|try again)$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
      const topFailed = !anySpinner && (batchGrew || !editorHasText) && (
        !!retryBtn || /(?:無法生成|无法生成|生成失敗|生成失败|couldn't generate|failed to generate|violates?.*polic)/i.test(topTxt)
      );

      if (alertErr) return { flowError: alertErr, loading: anySpinner, editorHasText };
      if (topFailed) {
        const reason = topTxt.replace(/\\s+/g, ' ').slice(0, 140);
        return { flowError: reason || '平台卡片显示生成失败/需重试', loading: false, editorHasText };
      }

      if (!top) return { ready: false, loading: anySpinner, editorHasText };
      const tile = top.querySelector('flow-grid-tile-container');
      const mediaTile = top.querySelector(wantVideo ? 'flow-video-tile' : 'flow-image-tile');
      if (!mediaTile) return { ready: false, loading: anySpinner, editorHasText };
      const img = mediaTile.querySelector('img.thumbnail, img.fluid-media, img');
      const vid = mediaTile.querySelector('video');
      const curSrc = (img && img.src) || (vid && (vid.currentSrc || vid.src)) || '';
      const curLabel = tile ? (tile.getAttribute('aria-label') || '').trim() : '';
      // 严禁把提交前就已经在页面里的旧视频/旧图误判为新成片！
      if (curSrc && base.srcs.includes(curSrc)) return { ready: false, loading: anySpinner, editorHasText };
      if (!curSrc && curLabel && base.labels.includes(curLabel)) return { ready: false, loading: anySpinner, editorHasText };
      if (curLabel && base.labels.includes(curLabel) && !batchGrew) return { ready: false, loading: anySpinner, editorHasText };

      const dlBtn = top.querySelector('button[aria-label="下載"], button[aria-label="下载"], button[aria-label="Download"], flow-batch-info .batch-toolbar button[flowhotbarbutton]');
      const mediaLoaded = (img && img.complete && img.naturalWidth > 32) || (vid && (vid.readyState >= 1 || vid.videoWidth > 32));
      return { ready: !anySpinner && !!mediaLoaded && !!dlBtn && !dlBtn.disabled, loading: anySpinner, editorHasText, batchGrew };
    })(${JSON.stringify(baseline)}, ${JSON.stringify(stage === 'video')})`).catch(() => ({ ready: false, loading: false, editorHasText: false }));

    if (snap.noCredits) {
      return { ok: false, code: 'NO_CREDITS', message: '该 Google Flow 账号点数不足，自动切换本池下一账号' };
    }
    if (snap.loading || snap.batchGrew) sawLoading = true;
    const elapsedSec = Math.floor((Date.now() - submitAt) / 1000);
    if (elapsedSec > 0 && elapsedSec % 9 < 3) {
      markStep(`5/6 等待 Flow 渲染 (${elapsedSec}s)`);
    }
    if (snap.flowError) {
      const isPolicy = /(?:政策|違反|违反|安全|敏感|違規|违规|policy|violat|safety|guideline|prohibited|inappropriate|blocked)/i.test(snap.flowError);
      return {
        ok: false,
        code: isPolicy ? 'POLICY_BLOCKED' : 'ERROR',
        message: isPolicy ? `Google Flow 内容安全审核拦截：${snap.flowError}` : `Google Flow 拒绝或生成失败：${snap.flowError}`,
      };
    }
    // 真实视频渲染至少需要 12 秒，避免刚提交瞬间误判项目顶部已有老卡片
    const sniffedUrl = sniffer.latest(stage === 'video' ? 'video' : 'image', submitAt);
    const readyBySniffer = Boolean(sniffedUrl && !snap.loading && (stage !== 'video' || Date.now() - submitAt >= 18000));
    if ((snap.ready || readyBySniffer) && (stage !== 'video' || Date.now() - submitAt >= 12000)) {
      markStep('6/6 正在下载成片');
      const ext = stage === 'video' ? '.mp4' : '.png';
      const safeId = String(shot.id || 'shot').replace(/[^a-zA-Z0-9_-]/g, '_');
      const safeStage = String(stage || 'video').replace(/[^a-zA-Z0-9_-]/g, '_');
      const outFile = path.join(dataDir, 'assets', `${safeId}_${safeStage}_${Date.now()}${ext}`);
      let uiErr = null;
      if (snap.ready) {
        try {
          const saved = await downloadNewestTile(win, page, stage, outFile);
          return { ok: true, file: saved };
        } catch (e) {
          uiErr = e;
        }
      }
      // 第二顺位双保险：UI 按钮改版或触发失败时，0 秒自动切到 CDP 捕获的高清签名直链落盘（含页内同源 fetch 防 403）
      const directUrl = sniffer.latest(stage === 'video' ? 'video' : 'image', submitAt) || sniffedUrl;
      if (directUrl) {
        try {
          markStep('6/6 直链双保险下载成片');
          const minBytes = stage === 'video' ? 20000 : 1000;
          try {
            const saved = await downloadDirect({
              url: directUrl,
              destFile: outFile,
              fetchFn: (u, init) => win.webContents.session.fetch(u, init),
              minBytes,
              referer: 'https://flow.google.com/',
            });
            return { ok: true, file: saved };
          } catch (sErr) {
            // 若 session.fetch 遭防盗链 403，改用页面自身上下文 fetch(credentials:'include') 100% 同源拉取
            const b64 = await page.eval(`(async (u) => {
              const r = await fetch(u, { credentials: 'include' });
              if (!r.ok) return { err: 'HTTP ' + r.status };
              const ct = (r.headers.get('content-type') || '').toLowerCase();
              if (/text\\/|xml|json|html/.test(ct)) return { err: 'invalid content-type ' + ct };
              const ab = await r.arrayBuffer();
              if (ab.byteLength > 150 * 1024 * 1024) return { err: 'media too large ' + ab.byteLength };
              const bytes = new Uint8Array(ab);
              let bin = '';
              const chunk = 0x8000;
              for (let i = 0; i < bytes.length; i += chunk) {
                bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
              }
              return { b64: btoa(bin), size: bytes.length };
            })(${JSON.stringify(directUrl)})`, 60000).catch((e) => ({ err: String(e.message || e) }));
            if (b64 && b64.b64 && b64.size >= minBytes) {
              fs.mkdirSync(path.dirname(outFile), { recursive: true });
              fs.writeFileSync(outFile, Buffer.from(b64.b64, 'base64'));
              return { ok: true, file: outFile };
            }
            throw new Error(`${sErr.message || sErr}; pageFetch=${b64 && b64.err ? b64.err : 'failed'}`);
          }
        } catch (de) {
          return { ok: false, code: 'ERROR', message: `下载 Google Flow 产物失败（按钮：${uiErr ? uiErr.message : '未命中'}；直链：${de.message || de}）` };
        }
      }
      return { ok: false, code: 'ERROR', message: '下载 Google Flow 产物失败：' + String(uiErr ? uiErr.message : '未找到下载按钮或媒体直链') };
    }
    // 40 秒空转快败守卫：提交后 40 秒内既没出现进度条、也没新增批次、也没出片，绝不傻等 5 分钟！
    if (!sawLoading && Date.now() - submitAt > 40000) {
      if (snap.editorHasText && !retriedSubmit) {
        retriedSubmit = true;
        const retryPt = await findGenBtn().catch(() => null);
        if (retryPt && !retryPt.err) {
          await page.clickAt(retryPt.x, retryPt.y);
          submitAt = Date.now();
          continue;
        }
      }
      return { ok: false, code: 'ERROR', message: 'Google Flow 提交后 40 秒未进入渲染状态（可能触发平台内容审核/频控或首帧未就绪），已提前终止空等' };
    }
  }

  return { ok: false, code: 'ERROR', message: '等待 Google Flow 生成超时' };
  } finally {
    sniffer.stop();
  }
}

module.exports = {
  platform: 'flow',
  SEL,
  parseFlowCreditsText,
  flowAccountKey,
  getFlowProjectUrl,
  setFlowProjectUrl,
  clearFlowProjectUrl,
  parseFlowProjectSpec,
  matchFlowModelOption,
  checkSession,
  readQuota,
  generate,
};
