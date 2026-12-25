const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const sn = require('../electron/flowMediaSniffer');

const VID = 'https://flow-content.google/video/abc123?Expires=1900000000&Signature=sigXYZ&Key-Pair-Id=K1';
const VID_NEWSIG = 'https://flow-content.google/video/abc123?Expires=1900000999&Signature=sigNEW&Key-Pair-Id=K1';
const VID2 = 'https://flow-content.google/video/def456?Expires=1900000000&Signature=sig2';

test('classifyFlowMediaUrl：只认带完整签名的成片，过滤截断签名与官方样例', () => {
  assert.equal(sn.classifyFlowMediaUrl(VID), 'video');
  assert.equal(sn.classifyFlowMediaUrl('https://flow-content.google/image/img1?Expires=1&Signature=s'), 'image');
  assert.equal(sn.classifyFlowMediaUrl('https://flow-content.google/video/abc123?Expires=1900000000'), '', '缺 Signature 必须丢弃');
  assert.equal(sn.classifyFlowMediaUrl('https://storage.googleapis.com/website/flow/showcase/left.mp4', 'video/mp4'), '');
  assert.equal(sn.classifyFlowMediaUrl('https://lh3.googleusercontent.com/x', 'video/mp4'), 'video');
  assert.equal(sn.classifyFlowMediaUrl('https://example.com/a.mp4', 'video/mp4'), '', '非 Google 域名不认');
});

test('unescapeBoQ 还原 BoQ 转义的签名直链', () => {
  const raw = 'https:\\/\\/flow-content.google\\/video\\/abc?Expires\\u003d1\\u0026Signature\\u003dxx';
  assert.equal(sn.unescapeBoQ(raw), 'https://flow-content.google/video/abc?Expires=1&Signature=xx');
});

test('FlowMediaSniffer：基线之前出现的旧素材不算新成片，同素材换签名也不算新', async () => {
  const dbg = new EventEmitter();
  const calls = [];
  const page = { cdp: async (m) => { calls.push(m); }, wc: { debugger: dbg } };
  const s = new sn.FlowMediaSniffer(page);
  await s.start();
  assert.deepEqual(calls, ['Network.enable']);

  dbg.emit('message', {}, 'Network.responseReceived', { response: { url: VID, mimeType: 'video/mp4' } });
  s.markBaseline();
  // 旧素材重新请求（换了新签名）——仍然是旧的
  dbg.emit('message', {}, 'Network.requestWillBeSent', { request: { url: VID_NEWSIG } });
  assert.equal(s.latest('video'), '');
  // 提交后出现的新素材
  dbg.emit('message', {}, 'Network.responseReceived', { response: { url: VID2, mimeType: 'video/mp4' } });
  assert.equal(s.latest('video'), VID2);
  assert.equal(s.latest('image'), '');
  s.stop();
  assert.ok(calls.includes('Network.disable'));
  assert.equal(dbg.listenerCount('message'), 0);
});

test('downloadDirect：落盘成功；XML 报错页/过小文件会被拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-dl-'));
  try {
    const good = async () => ({ ok: true, status: 200, headers: { get: () => 'video/mp4' }, arrayBuffer: async () => new Uint8Array(30000).buffer });
    const f = await sn.downloadDirect({ url: VID, destFile: path.join(dir, 'a.mp4'), fetchFn: good });
    assert.equal(fs.statSync(f).size, 30000);

    const xml = async () => ({ ok: true, status: 200, headers: { get: () => 'application/xml' }, arrayBuffer: async () => new Uint8Array(30000).buffer });
    await assert.rejects(() => sn.downloadDirect({ url: VID, destFile: path.join(dir, 'b.mp4'), fetchFn: xml }), /不是媒体文件/);

    const tiny = async () => ({ ok: true, status: 200, headers: { get: () => 'video/mp4' }, arrayBuffer: async () => new Uint8Array(100).buffer });
    await assert.rejects(() => sn.downloadDirect({ url: VID, destFile: path.join(dir, 'c.mp4'), fetchFn: tiny }), /异常偏小/);

    const bad = async () => ({ ok: false, status: 403, headers: { get: () => '' }, arrayBuffer: async () => new ArrayBuffer(0) });
    await assert.rejects(() => sn.downloadDirect({ url: VID, destFile: path.join(dir, 'd.mp4'), fetchFn: bad }), /HTTP 403/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
