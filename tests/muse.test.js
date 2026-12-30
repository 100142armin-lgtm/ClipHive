const test = require('node:test');
const assert = require('node:assert');
const muse = require('../electron/adapters/muse');

test('解析英文 Muse 使用情况（周额度 + 额外词元）', () => {
  const txt = `Usage
Free plan
Weekly limit resets on Dec 28
42% used
Additional tokens
5B tokens left
Never expires
0% used
Language`;
  const q = muse.parseQuotaText(txt, 1000);
  assert.equal(q.plan, 'Free plan');
  assert.equal(q.usedPercent, 42);
  assert.equal(q.resetsOn, 'Dec 28');
  assert.equal(q.credits, 58);
  assert.equal(q.additional.remainingApprox, 5e9);
  assert.equal(q.additional.expiryLabel, 'Never expires');
});

test('解析中文 Muse 使用情况：周额度 100% 但有额外词元时仍保持账号可用', () => {
  const txt = `使用情况
免费版
周限额重置时间：12月28日
已用 100%
额外的使用额度
剩余 8.5 亿个词元
从不过期
已用 10%
语言`;
  const q = muse.parseQuotaText(txt, 1000);
  assert.equal(q.plan, '免费版');
  assert.equal(q.usedPercent, 100);
  assert.equal(q.resetsOn, '12月28日');
  assert.equal(q.additional.remainingApprox, 8.5e8);
  assert.equal(q.credits, 50); // 仍保留可用分数，不误杀账号
});

test('Muse 提示词拼装（有首帧图 vs 纯文生视频 + 强制 9:16/16:9 画幅锁定）', () => {
  const p1 = muse.buildMusePrompt('video', { sourceImage: 'a.jpg', videoPrompt: 'push in' }, '9:16');
  assert.match(p1, /Animate the attached image into a short video, using it as the first frame: push in/);
  assert.match(p1, /9:16 vertical portrait/i);
  const p2 = muse.buildMusePrompt('video', { sourceImage: '', videoPrompt: 'push in' }, '9:16');
  assert.match(p2, /^Generate a short video: push in\./);
  assert.match(p2, /9:16 vertical portrait/i);
  const p3 = muse.buildMusePrompt('video', { sourceImage: '', videoPrompt: 'push in' }, '16:9');
  assert.match(p3, /16:9 horizontal widescreen/i);
});

test('精准拦截 Muse 方形短时头像动画，不误杀真实生成的 16:9 / 9:16 成片', () => {
  assert.equal(muse.isLikelyMascotVideo({ width: 512, height: 512, duration: 4.0 }), true);
  assert.equal(muse.isLikelyMascotVideo({ width: 720, height: 720, duration: 4.3 }), true);
  assert.equal(muse.isLikelyMascotVideo({ width: 256, height: 256, duration: 8.0 }), true);
  assert.equal(muse.isLikelyMascotVideo({ width: 1280, height: 720, duration: 8.0 }), false);
  assert.equal(muse.isLikelyMascotVideo({ width: 720, height: 1280, duration: 4.0 }), false);
  assert.equal(muse.isLikelyMascotVideo({ width: 1024, height: 1024, duration: 8.0 }), false);
});

test('Muse 安全检查拦截词库立即命中 safety check，且 Vids 标记不支持单生静图、战报注入 genMode', () => {
  assert.equal(muse.TEXT.policyRefusal.test("That image request was blocked by the image tool's safety check, so I couldn't generate it."), true);
  assert.equal(muse.TEXT.policyRefusal.test('Content blocked by safety filter'), true);
  const { byId } = require('../electron/platforms');
  assert.equal(byId('vids').supportsImage, false);
  assert.equal(byId('vids').supportsVideo, true);
  const { buildBriefing } = require('../electron/commanderProtocol');
  const bT2v = buildBriefing({ pools: [], accounts: [], projects: [], genMode: 't2v' });
  assert.match(bT2v, /文生视频/);
  const bI2v = buildBriefing({ pools: [], accounts: [], projects: [], genMode: 'i2v' });
  assert.match(bI2v, /图生视频/);
});
