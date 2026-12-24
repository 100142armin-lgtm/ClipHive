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
