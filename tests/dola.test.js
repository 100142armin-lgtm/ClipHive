const test = require('node:test');
const assert = require('node:assert/strict');
const dola = require('../electron/adapters/dola');

test('解析 Dola 中文/英文/日文每日剩余额度与耗尽提示', () => {
  const q1 = dola.parseDolaQuota('本次将消耗 1 个视频生成额度，今日剩余 8 个视频生成额度');
  assert.equal(q1.credits, 8);
  const q2 = dola.parseDolaQuota('今日额度已用完，明天再来免费生成');
  assert.equal(q2.credits, 0);
  const q3 = dola.parseDolaQuota('Remaining 5 credits today');
  assert.equal(q3.credits, 5);
});

test('Dola 提示词拼装支持中英文与画幅比例', () => {
  assert.match(dola.buildDolaPrompt({ videoPrompt: '一个女孩开心地笑' }, '9:16'), /^生成视频：.*9:16/);
  assert.match(dola.buildDolaPrompt({ videoPrompt: 'A woman smiling warmly' }, '16:9'), /^Generate video \(16:9\):/);
});
