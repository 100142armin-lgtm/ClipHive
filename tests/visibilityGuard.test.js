const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { VISIBILITY_GUARD_SOURCE, installVisibilityGuard } = require('../electron/visibilityGuard');

function makeSandbox() {
  class Document {}
  class Window {}
  const added = [];
  Document.prototype.addEventListener = function (type) { added.push(`doc:${type}`); };
  Window.prototype.addEventListener = function (type) { added.push(`win:${type}`); };
  const doc = new Document();
  const ctx = {
    Document, Window, document: doc, added,
    performance: { now: () => Date.now() },
    setTimeout, clearTimeout,
    requestAnimationFrame: () => 1, // 模拟后台被节流：原生 rAF 永不触发
    cancelAnimationFrame: () => {},
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  return ctx;
}

test('可见性守卫：页面始终认为自己可见且有焦点，并屏蔽切后台事件', () => {
  const ctx = makeSandbox();
  vm.runInContext(VISIBILITY_GUARD_SOURCE, ctx);
  assert.equal(ctx.document.hidden, false);
  assert.equal(ctx.document.visibilityState, 'visible');
  assert.equal(ctx.document.hasFocus(), true);
  ctx.document.addEventListener('visibilitychange', () => {});
  ctx.document.addEventListener('click', () => {});
  assert.ok(!ctx.added.includes('doc:visibilitychange'), 'visibilitychange 应被屏蔽');
  assert.ok(ctx.added.includes('doc:click'), '普通事件不受影响');
});

test('可见性守卫：原生 rAF 被节流时 45ms 定时器兜底执行回调，且重复注入不叠加', async () => {
  const ctx = makeSandbox();
  vm.runInContext(VISIBILITY_GUARD_SOURCE, ctx);
  const wrapped = ctx.requestAnimationFrame;
  vm.runInContext(VISIBILITY_GUARD_SOURCE, ctx); // 幂等
  assert.equal(ctx.requestAnimationFrame, wrapped);
  const ts = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('rAF 兜底未触发')), 800);
    ctx.requestAnimationFrame((v) => { clearTimeout(t); resolve(v); });
  });
  assert.equal(typeof ts, 'number');
  // cancel 后不应再执行
  let fired = false;
  const id = ctx.requestAnimationFrame(() => { fired = true; });
  ctx.cancelAnimationFrame(id);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(fired, false);
});

test('installVisibilityGuard 同时注册新文档脚本并立即补注入当前页面', async () => {
  const calls = [];
  const ok = await installVisibilityGuard(async (method, params) => { calls.push({ method, params }); });
  assert.equal(ok, true);
  assert.deepEqual(calls.map((c) => c.method), ['Page.addScriptToEvaluateOnNewDocument', 'Runtime.evaluate']);
  assert.equal(calls[0].params.source, VISIBILITY_GUARD_SOURCE);
  // 守卫源码绝不能篡改 Object.prototype（Google Vids 有原型密封检测）
  assert.ok(!/Object\.prototype/.test(VISIBILITY_GUARD_SOURCE));
});
