const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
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

test('isStandardJpegOrPng：识别真实 JPEG/PNG 魔数，精准拦截伪装后缀的 WebP', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-vids-img-'));
  try {
    const realJpg = path.join(dir, 'ok.jpg');
    fs.writeFileSync(realJpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]));
    assert.equal(vids.isStandardJpegOrPng(realJpg), true);

    const realPng = path.join(dir, 'ok.png');
    fs.writeFileSync(realPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
    assert.equal(vids.isStandardJpegOrPng(realPng), true);

    // 伪装成 .png 的 WebP 文件（Google Vids 会报「無效或系統不支援」）
    const fakePng = path.join(dir, 'fake.png');
    fs.writeFileSync(fakePng, Buffer.from('RIFF1234WEBP', 'ascii'));
    assert.equal(vids.isStandardJpegOrPng(fakePng), false);

    const webpExt = path.join(dir, 'a.webp');
    fs.writeFileSync(webpExt, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]));
    assert.equal(vids.isStandardJpegOrPng(webpExt), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('matchVidsAspectLabel：精准识别 Google Vids 繁简英 9:16 竖屏与 16:9 横屏选项', () => {
  assert.equal(vids.matchVidsAspectLabel('直向 (9:16)', '9:16'), true);
  assert.equal(vids.matchVidsAspectLabel('✓ 直向\n9:16', '9:16'), true);
  assert.equal(vids.matchVidsAspectLabel('Portrait (9:16)', '9:16'), true);
  assert.equal(vids.matchVidsAspectLabel('竖屏', '9:16'), true);
  assert.equal(vids.matchVidsAspectLabel('橫向 (16:9)', '9:16'), false);
  assert.equal(vids.matchVidsAspectLabel('橫向 (16:9)', '16:9'), true);
  assert.equal(vids.matchVidsAspectLabel('Landscape 16:9', '16:9'), true);
  assert.equal(vids.matchVidsAspectLabel('直向 (9:16)', '16:9'), false);
});
