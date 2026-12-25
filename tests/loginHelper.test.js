const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { overlayScript, detectLoggedInScript } = require('../electron/loginHelper');

function runDetect(platform, { href, selectors = {}, visibleEls = [], bodyText = '' }) {
  const u = new URL(href);
  const makeEl = (spec = {}) => ({
    getBoundingClientRect: () => ({ width: spec.w ?? 120, height: spec.h ?? 36 }),
    getAttribute: (k) => (spec.attrs && spec.attrs[k]) || '',
    innerText: spec.text || '',
  });
  const ctx = {
    location: { href, hostname: u.hostname, pathname: u.pathname },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    document: {
      body: { innerText: bodyText },
      getElementById: () => null,
      querySelector: (sel) => (selectors[sel] ? makeEl(selectors[sel]) : null),
      querySelectorAll: (sel) => {
        const hits = [];
        for (const el of visibleEls) {
          if (el.match && sel.includes(el.match)) hits.push(makeEl(el));
        }
        return hits;
      },
    },
  };
  return vm.runInNewContext(detectLoggedInScript(platform), ctx);
}

test('detectLoggedInScript：Google 登录页/密码表单绝不误判已登录；Muse/Flow/Vids 登录后精准识别', () => {
  const gAuth = runDetect('flow', { href: 'https://accounts.google.com/v3/signin/identifier' });
  assert.equal(gAuth.loggedIn, false);
  assert.equal(gAuth.reason, 'auth_host');

  const museLogin = runDetect('muse', {
    href: 'https://muse.ai/',
    bodyText: 'Log in or create an account',
  });
  assert.equal(museLogin.loggedIn, false);

  const museReady = runDetect('muse', {
    href: 'https://muse.ai/thread/123',
    selectors: { '[data-testid="hatch-dock-more"]': { w: 40, h: 40 } },
  });
  assert.equal(museReady.loggedIn, true);
  assert.equal(museReady.reason, 'muse_ready');

  const flowReady = runDetect('flow', {
    href: 'https://flow.google.com/project/abc',
    selectors: { 'flow-header-user-icon': { w: 36, h: 36 } },
  });
  assert.equal(flowReady.loggedIn, true);
  assert.equal(flowReady.reason, 'flow_ready');

  const vidsReady = runDetect('vids', {
    href: 'https://docs.google.com/videos/d/123/edit',
    selectors: { '#docs-titlebar-container, [role="application"]': { w: 800, h: 600 } },
  });
  assert.equal(vidsReady.loggedIn, true);
  assert.equal(vidsReady.reason, 'vids_ready');
});

test('overlayScript：包含自动识别提示与已上线绿色切换逻辑', () => {
  const s1 = overlayScript({ platformName: 'Muse AI', email: 'a@b.com', loggedIn: false });
  assert.match(s1, /__hive_done_btn/);
  assert.match(s1, /自动检测上线/);
  const s2 = overlayScript({ platformName: 'Muse AI', email: 'a@b.com', loggedIn: true });
  assert.match(s2, /已自动识别登录成功/);
});
