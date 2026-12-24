const test = require('node:test');
const assert = require('node:assert');
const vids = require('../electron/adapters/vids');

test('解析繁体中文 Google Vids 剩余秒数（還剩 490 秒）', () => {
  const q = vids.parseVidsQuotaLabel('還剩 490 秒', 1000);
  assert.equal(q.remainingSec, 490);
  assert.equal(q.credits, 490);
  assert.equal(q.usedPercent, 2);
});

test('解析简体中文与英文 Google Vids 剩余秒数', () => {
  assert.equal(vids.parseVidsQuotaLabel('还剩 320 秒').remainingSec, 320);
  assert.equal(vids.parseVidsQuotaLabel('180 seconds left').remainingSec, 180);
  assert.equal(vids.parseVidsQuotaLabel('0s remaining').credits, 0);
});
