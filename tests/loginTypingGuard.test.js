const test = require('node:test');
const assert = require('node:assert/strict');
const { autofillScript, overlayScript, detectLoggedInScript, TYPING_GUARD_SNIPPET } = require('../electron/loginHelper');

test('登录窗口防卡顿：自动填表/登录探测脚本语法合法，且内置打字守卫（用户打字或输入法组词时自动退让）', () => {
  const fill = autofillScript({ email: 'a@b.com', password: 'pw', totpCode: '123456', remainSec: 20, force: false });
  const fillForce = autofillScript({ email: 'a@b.com', password: 'pw', totpCode: '', remainSec: 0, force: true });
  assert.doesNotThrow(() => new Function(fill));
  assert.doesNotThrow(() => new Function(fillForce));
  assert.ok(fill.includes('__hiveLastKey') && fill.includes('compositionstart'));
  assert.ok(fill.includes('__hiveTyping()'));

  for (const plat of ['muse', 'flow', 'vids', 'gemini', 'chatgpt', 'dreamina', 'dola', 'vidu']) {
    const s = detectLoggedInScript(plat);
    assert.doesNotThrow(() => new Function(s), `${plat} 探测脚本语法`);
    assert.ok(s.includes("reason: 'typing'"));
  }
  // 关窗兜底探测忽略打字守卫，确保关窗瞬间不漏识别
  const closeProbe = detectLoggedInScript('flow', { ignoreTyping: true });
  assert.doesNotThrow(() => new Function(closeProbe));
  assert.ok(closeProbe.includes('if (false && __hiveTyping())'));
  assert.ok(detectLoggedInScript('flow').includes('if (true && __hiveTyping())'));

  const ov = overlayScript({ platformName: 'Google Flow', email: 'a@b.com', hasTotp: true, hasPassword: true, loggedIn: false });
  assert.doesNotThrow(() => new Function(ov));
  assert.ok(typeof TYPING_GUARD_SNIPPET === 'string' && TYPING_GUARD_SNIPPET.includes('__hiveTypingGuard'));
});

test('打字守卫运行时行为：仅真实用户按键触发让路，脚本合成 input 事件不误触发，3 秒后恢复正常', () => {
  const vm = require('node:vm');
  const listeners = {};
  const ctx = { addEventListener: (t, fn) => { listeners[t] = fn; } };
  vm.createContext(ctx);
  const typing = vm.runInContext(`(() => { ${TYPING_GUARD_SNIPPET}; return __hiveTyping; })()`, ctx);
  assert.equal(typing(), false);
  // 模拟 autofillScript 触发的合成 input 事件（isTrusted: false）不应误触发打字退让
  listeners.input({ isTrusted: false });
  assert.equal(typing(), false);
  // 真实用户按键立即触发打字退让
  listeners.keydown({ isTrusted: true });
  assert.equal(typing(), true);
  ctx.__hiveLastKey = Date.now() - 4000;
  assert.equal(typing(), false);
});

test('autofillScript 单页双输入框回归：同页存在邮箱与密码框时可一次性双填，用户手打时绝不覆盖', () => {
  const vm = require('node:vm');
  const makeInput = (type) => ({
    tagName: 'INPUT',
    type,
    value: '',
    disabled: false,
    readOnly: false,
    offsetParent: {},
    dataset: {},
    focused: false,
    focus() { this.focused = true; ctx.document.activeElement = this; },
    dispatchEvent(ev) { if (listeners[ev.type]) listeners[ev.type](ev); },
  });
  const listeners = {};
  const emailEl = makeInput('email');
  const pwdEl = makeInput('password');
  const ctx = {
    addEventListener: (t, fn) => { listeners[t] = fn; },
    HTMLInputElement: { prototype: {} },
    Event: class FakeEvent { constructor(type) { this.type = type; this.isTrusted = false; } },
    document: {
      activeElement: null,
      getElementById: () => null,
      querySelectorAll: (sel) => (sel.includes('password') ? [pwdEl] : sel.includes('email') ? [emailEl] : []),
    },
  };
  vm.createContext(ctx);
  vm.runInContext(autofillScript({ email: 'u@test.com', password: 'secret', force: false }), ctx);
  assert.equal(emailEl.value, 'u@test.com', '同页邮箱框应正常填入');
  assert.equal(pwdEl.value, 'secret', '同页密码框应一并填入，不被邮箱框抢走或误判打字');
  assert.equal(ctx.__hiveLastKey, 0, '自动填表派发的合成事件不应污染用户打字时间戳');

  // 用户手动清空并在邮箱框打字时，脚本必须完全退让
  emailEl.value = 'typing@';
  emailEl.dataset = {};
  ctx.document.activeElement = emailEl;
  listeners.keydown({ isTrusted: true });
  vm.runInContext(autofillScript({ email: 'other@test.com', password: 'other', force: false }), ctx);
  assert.equal(emailEl.value, 'typing@', '用户正在输入时绝不覆盖其输入内容');
});
