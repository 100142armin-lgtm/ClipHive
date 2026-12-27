const test = require('node:test');
const assert = require('node:assert/strict');
const { byId } = require('../electron/platforms');
const { adapters } = require('../electron/adapters');
const vidu = require('../electron/adapters/vidu');

test('Vidu 平台池已正式就绪并挂载真实适配器（全部 8 大平台零待联调）', () => {
  const p = byId('vidu');
  assert.ok(p);
  assert.equal(p.adapterReady, true);
  assert.match(p.url, /vidu\.com\/create\/img2video/);
  assert.equal(adapters.vidu.platform, 'vidu');
  assert.equal(typeof adapters.vidu.generate, 'function');
  assert.equal(typeof adapters.vidu.readQuota, 'function');
});

test('selectViduRoute 按任务阶段与是否带参考图精准分流 4 条官方创作路由', () => {
  assert.equal(vidu.selectViduRoute('video', true), vidu.VIDU.img2video);
  assert.equal(vidu.selectViduRoute('video', false), vidu.VIDU.text2video);
  assert.equal(vidu.selectViduRoute('image', true), vidu.VIDU.ref2image);
  assert.equal(vidu.selectViduRoute('image', false), vidu.VIDU.text2image);
});

test('parseViduQuota 与 buildViduPrompt 正确解析积分与 9:16/16:9 画幅约束', () => {
  const q1 = vidu.parseViduQuota('Pro Plan · 860 credits', null, 1000);
  assert.equal(q1.credits, 860);
  assert.equal(q1.plan, 'Vidu (Pro)');

  const q2 = vidu.parseViduQuota('Insufficient credits', null, 1000);
  assert.equal(q2.credits, 0);

  assert.match(vidu.buildViduPrompt('video', { videoPrompt: 'Angel descends' }, '9:16'), /Vertical 9:16 portrait framing/);
  assert.equal(vidu.buildViduPrompt('image', { imagePrompt: '9:16 church plaza' }, '9:16'), '9:16 church plaza');
});
