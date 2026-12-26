const test = require('node:test');
const assert = require('node:assert/strict');
const { PLATFORMS, byId } = require('../electron/platforms');
const { adapters } = require('../electron/adapters');
const dreamina = require('../electron/adapters/dreamina');

test('平台注册表包含 Dreamina（即梦国际版）并完整保留 Vidu（共 6 大独立池）', () => {
  assert.equal(PLATFORMS.length, 6);
  const dr = byId('dreamina');
  assert.ok(dr);
  assert.equal(dr.adapterReady, true);
  assert.match(dr.url, /dreamina\.capcut\.com/);
  assert.ok(byId('vidu'));
  assert.equal(adapters.dreamina.platform, 'dreamina');
  assert.equal(typeof adapters.dreamina.generate, 'function');
  assert.equal(typeof adapters.dreamina.readQuota, 'function');
});

test('parseDreaminaQuota 精准解析 Dreamina 中英文积分与额度耗尽提示', () => {
  const q1 = dreamina.parseDreaminaQuota('Pro Plan · 1,280 credits available', null, 1000);
  assert.equal(q1.credits, 1280);
  assert.equal(q1.remainingCredits, 1280);
  assert.equal(q1.plan, 'Dreamina (Pro)');

  const q2 = dreamina.parseDreaminaQuota('当前剩余 360 积分', null, 1000);
  assert.equal(q2.credits, 360);
  assert.equal(q2.remainingCredits, 360);

  const q3 = dreamina.parseDreaminaQuota('Insufficient credits, please upgrade', null, 1000);
  assert.equal(q3.credits, 0);
  assert.equal(q3.remainingCredits, 0);

  const q4 = dreamina.parseDreaminaQuota('Standard account', 540, 1000);
  assert.equal(q4.credits, 540);
  assert.equal(q4.plan, 'Dreamina (Standard)');
});

test('buildDreaminaPrompt 自动注入 9:16 / 16:9 画幅约束且不重复追加', () => {
  const p1 = dreamina.buildDreaminaPrompt('video', { videoPrompt: 'Angel descends on plaza' }, '9:16');
  assert.match(p1, /Vertical 9:16 portrait framing/);

  const p2 = dreamina.buildDreaminaPrompt('image', { imagePrompt: 'Vertical 9:16 cinematic shot of church' }, '9:16');
  assert.equal(p2, 'Vertical 9:16 cinematic shot of church');

  const p3 = dreamina.buildDreaminaPrompt('video', { videoPrompt: 'Wide ocean wave' }, '16:9');
  assert.match(p3, /Horizontal 16:9 widescreen framing/);
});
