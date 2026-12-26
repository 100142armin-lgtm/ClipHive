const test = require('node:test');
const assert = require('node:assert');
const flow = require('../electron/adapters/flow');

test('解析繁体中文 Google Flow 点数与重置时间（1,050 點 Google Flow 點數）', () => {
  const q = flow.parseFlowCreditsText('1,050 點 Google Flow 點數', '重設時間：1月12日晚上10:41', 'PRO', 1000);
  assert.equal(q.remainingCredits, 1050);
  assert.equal(q.credits, 1050);
  assert.equal(q.plan, 'Google Flow (PRO)');
  assert.equal(q.resetsOn, '1月12日晚上10:41');
});

test('解析英文与免费层 Google Flow 点数', () => {
  const q = flow.parseFlowCreditsText('50 Google Flow credits', 'Resets on Dec 22', 'FREE');
  assert.equal(q.remainingCredits, 50);
  assert.equal(q.credits, 50);
  assert.equal(q.resetsOn, 'Dec 22');
});

test('多 Flow 账号同项目按账号隔离私人专案 URL，杜绝跨账号串开被踢到选择账号页', () => {
  const project = { id: 'p1', flowProjectUrl: 'https://flow.google.com/project/legacy-shared-11111111' };
  const k1 = flow.flowAccountKey({ id: 'acc1', email: 'aschangji@gmail.com' });
  const k2 = flow.flowAccountKey({ id: 'acc2', email: 'annaanna713m@gmail.com' });

  // 忽略旧版共享 flowProjectUrl，两个账号各自为空，不会串开别人的私人专案
  assert.equal(flow.getFlowProjectUrl(project, k1), '');
  assert.equal(flow.getFlowProjectUrl(project, k2), '');

  flow.setFlowProjectUrl(project, k1, 'https://flow.google.com/project/aaaa1111-2222-3333?foo=1');
  assert.equal(flow.getFlowProjectUrl(project, k1), 'https://flow.google.com/project/aaaa1111-2222-3333');
  assert.equal(flow.getFlowProjectUrl(project, k2), '');

  flow.setFlowProjectUrl(project, k2, 'https://flow.google.com/project/bbbb9999-8888-7777');
  assert.equal(flow.getFlowProjectUrl(project, k2), 'https://flow.google.com/project/bbbb9999-8888-7777');
  assert.equal(flow.getFlowProjectUrl(project, k1), 'https://flow.google.com/project/aaaa1111-2222-3333');

  // 作废其中一个账号的链接不影响另一个账号
  flow.clearFlowProjectUrl(project, k2);
  assert.equal(flow.getFlowProjectUrl(project, k2), '');
  assert.equal(flow.getFlowProjectUrl(project, k1), 'https://flow.google.com/project/aaaa1111-2222-3333');
});

test('parseFlowProjectSpec 安全解析团队专属专案直链与专案名称（拦截非官方域名）', () => {
  assert.deepEqual(flow.parseFlowProjectSpec(''), { kind: 'none' });
  assert.deepEqual(
    flow.parseFlowProjectSpec('https://flow.google.com/project/0e411a22-3344-5566?tab=1'),
    { kind: 'url', url: 'https://flow.google.com/project/0e411a22-3344-5566' }
  );
  assert.deepEqual(
    flow.parseFlowProjectSpec('小王-2027天国'),
    { kind: 'name', name: '小王-2027天国' }
  );
  // 非 flow.google.com / labs.google 恶意链接绝不当作 url 跳转
  const bad = flow.parseFlowProjectSpec('https://evil.example.com/project/0e411a22-3344-5566');
  assert.equal(bad.kind, 'name');
});

test('matchFlowModelOption 精准区分 Veo 3.1 - Lite 与 Veo 3.1 - Lite [Lower Priority]', () => {
  const opts = ['Omni 1.2 Flash', 'Veo 3.1 - Lite', 'Veo 3.1 - Lite [Lower Priority]'];
  assert.equal(flow.matchFlowModelOption('Omni 1.2 Flash', opts), 0);
  assert.equal(flow.matchFlowModelOption('Veo 3.1 - Lite', opts), 1);
  assert.equal(flow.matchFlowModelOption('Veo 3.1 - Lite [Lower Priority]', opts), 2);
  // 未勾选 Lower Priority 时绝不误选 Lower Priority；指定 Lower Priority 时也不误选普通 Lite
  assert.equal(flow.matchFlowModelOption('Veo 3.1 - Lite', ['Omni 1.2 Flash', 'Veo 3.1 - Lite [Lower Priority]']), -1);
  assert.equal(flow.matchFlowModelOption('Veo 3.1 - Lite [Lower Priority]', ['Omni 1.2 Flash', 'Veo 3.1 - Lite']), -1);
});
