const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const {
  CdpClient,
  parseLoopbackWsUrl,
  encodeWsFrame,
  parseWsFrames,
} = require('../electron/cdpClient');
const {
  ChromeEngineManager,
  ChromeBrowserWindow,
  profileKeyForAccount,
  profileDirForAccount,
  sanitizeProxyArg,
  sanitizeHttpUrl,
  computeOffscreenPosition,
  computeCenterPosition,
  buildPureLoginArgs,
  buildWorkerArgs,
  clearCrashExitState,
  mapKeyInputEvent,
} = require('../electron/chromeEngine');
const { MuseWebPage } = require('../electron/adapters/museWebPage');

/** 构造未掩码服务端 WS 帧（供本地回环测试服务端发消息） */
function makeServerWsFrame(payloadBuf, opcode = 0x1, fin = true) {
  const data = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

test('cdpClient: parseLoopbackWsUrl 严格仅允许本机回环 ws:// 并拦截 SSRF', () => {
  assert.deepEqual(parseLoopbackWsUrl('ws://127.0.0.1:9222/devtools/browser/abc'), {
    host: '127.0.0.1',
    port: 9222,
    path: '/devtools/browser/abc',
  });
  assert.equal(parseLoopbackWsUrl('ws://localhost:9333/devtools/page/1').host, '127.0.0.1');
  assert.throws(() => parseLoopbackWsUrl('ws://192.168.1.10:9222/x'), /拒绝连接非本机回环/);
  assert.throws(() => parseLoopbackWsUrl('ws://example.com:9222/x'), /拒绝连接非本机回环/);
  assert.throws(() => parseLoopbackWsUrl('wss://127.0.0.1:9222/x'), /仅允许本地 ws/);
  assert.throws(() => parseLoopbackWsUrl('http://127.0.0.1:9222/json'), /仅允许本地 ws/);
});

test('cdpClient: WS 帧编解码支持小帧、16-bit 中帧、64-bit 大帧与半包拼接', () => {
  for (const size of [12, 500, 70000]) {
    const raw = Buffer.from('A'.repeat(size), 'utf8');
    const frame = encodeWsFrame(raw, 0x1);
    // 故意拆成 3 段模拟 TCP 半包粘包
    const p1 = frame.subarray(0, 5);
    const p2 = frame.subarray(5, Math.min(frame.length, 200));
    const p3 = frame.subarray(Math.min(frame.length, 200));
    let acc = p1;
    let r = parseWsFrames(acc);
    assert.equal(r.frames.length, 0);
    acc = Buffer.concat([r.rest, p2, p3]);
    r = parseWsFrames(acc);
    assert.equal(r.frames.length, 1);
    assert.equal(r.frames[0].payload.length, size);
    assert.equal(r.rest.length, 0);
  }
});

test('cdpClient: 真实回环 WebSocket 握手、CDP RPC、分片大消息、Ping/Pong 与事件分发', async () => {
  let pongReceived = false;
  const server = net.createServer((sock) => {
    let handshaked = false;
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!handshaked) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const head = buf.subarray(0, idx).toString('utf8');
        buf = buf.subarray(idx + 4);
        const m = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(head);
        const accept = crypto.createHash('sha1').update(m[1].trim() + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        handshaked = true;
        // 主动发一个 Ping 检验客户端自动回 Pong
        sock.write(makeServerWsFrame(Buffer.from('hi'), 0x9, true));
      }
      const parsed = parseWsFrames(buf);
      buf = parsed.rest;
      for (const f of parsed.frames) {
        if (f.opcode === 0xA) { pongReceived = true; continue; }
        if (f.opcode === 0x1) {
          const msg = JSON.parse(f.payload.toString('utf8'));
          if (msg.method === 'Test.echo') {
            const resp = JSON.stringify({ id: msg.id, result: { ok: true, echoed: msg.params.val, sid: msg.sessionId || '' } });
            // 故意分片下发测试 continuation 拼接
            const half = Math.floor(resp.length / 2);
            sock.write(makeServerWsFrame(resp.slice(0, half), 0x1, false));
            sock.write(makeServerWsFrame(resp.slice(half), 0x0, true));
            // 再推送一条 CDP 事件
            sock.write(makeServerWsFrame(JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 123 }, sessionId: 'S1' }), 0x1, true));
          } else if (msg.method === 'Test.fail') {
            sock.write(makeServerWsFrame(JSON.stringify({ id: msg.id, error: { message: 'boom' } }), 0x1, true));
          }
        }
      }
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const client = new CdpClient();
  try {
    await client.connect(`ws://127.0.0.1:${port}/devtools/browser/test`);
    const evPromise = new Promise((resolve) => {
      client.once('event', (method, params, sid) => resolve({ method, params, sid }));
    });
    const res = await client.send('Test.echo', { val: 'hello_cdp' }, 'S1');
    assert.deepEqual(res, { ok: true, echoed: 'hello_cdp', sid: 'S1' });
    const ev = await evPromise;
    assert.equal(ev.method, 'Page.loadEventFired');
    assert.equal(ev.sid, 'S1');
    await assert.rejects(() => client.send('Test.fail'), /boom/);
    assert.equal(pongReceived, true);
  } finally {
    client.close();
    await new Promise((r) => server.close(r));
  }
});

test('chromeEngine: Google 1 登 3 通共享独立资料夹，非谷歌严格按平台+ID隔离，且绝不越界', () => {
  const dataDir = path.join(os.tmpdir(), 'cliphive-prof-test');
  const kFlow = profileKeyForAccount({ id: 'a1', platform: 'flow', email: 'Boss@Gmail.com' });
  const kVids = profileKeyForAccount({ id: 'a2', platform: 'vids', email: 'boss@gmail.com' });
  const kGem = profileKeyForAccount({ id: 'a3', platform: 'gemini', email: ' boss@gmail.com ' });
  assert.equal(kFlow, kVids);
  assert.equal(kFlow, kGem);
  assert.ok(kFlow.startsWith('google_'));

  const kMuse1 = profileKeyForAccount({ id: 'm1', platform: 'muse', email: 'x@test.com' });
  const kMuse2 = profileKeyForAccount({ id: 'm2', platform: 'muse', email: 'x@test.com' });
  const kGpt = profileKeyForAccount({ id: 'g1', platform: 'chatgpt', email: 'x@test.com' });
  assert.notEqual(kMuse1, kMuse2);
  assert.notEqual(kMuse1, kGpt);

  const d1 = profileDirForAccount(dataDir, { id: '../../etc', platform: 'muse', email: 'bad@x.com' });
  assert.ok(d1.dir.startsWith(path.resolve(dataDir, 'chrome_profiles') + path.sep));
  assert.ok(!d1.dir.includes('..'));
});

test('chromeEngine: 代理与网址清洗严防启动参数注入，纯登录模式零调试端口零自动化标记', () => {
  assert.equal(sanitizeProxyArg('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(sanitizeProxyArg('socks5://user:pass@10.0.0.1:1080'), 'socks5://user:pass@10.0.0.1:1080');
  assert.equal(sanitizeProxyArg('--remote-debugging-port=9222'), '');
  assert.equal(sanitizeProxyArg('http://127.0.0.1:7890 --evil'), '');
  assert.equal(sanitizeHttpUrl('https://flow.google.com/'), 'https://flow.google.com/');
  assert.equal(sanitizeHttpUrl('--gpu-launcher=calc'), 'about:blank');
  assert.equal(sanitizeHttpUrl('javascript:alert(1)'), 'about:blank');

  const loginArgs = buildPureLoginArgs({
    profileDir: 'C:\\ClipHive\\data\\chrome_profiles\\google_a',
    vp: { width: 1200, height: 820 },
    pos: { x: 100, y: 80 },
    proxy: 'http://127.0.0.1:7890',
    targetUrl: 'https://flow.google.com/',
  });
  assert.ok(loginArgs.some((a) => a.startsWith('--user-data-dir=')));
  assert.ok(!loginArgs.some((a) => /remote-debugging|enable-automation/i.test(a)));
  assert.equal(loginArgs[loginArgs.length - 1], 'https://flow.google.com/');

  const workerArgs = buildWorkerArgs({
    profileDir: 'C:\\ClipHive\\data\\chrome_profiles\\google_a',
    port: 9555,
    vp: { width: 1200, height: 820 },
    pos: { x: 2200, y: 40 },
    proxy: '',
    allowSystemNetwork: false,
  });
  assert.ok(workerArgs.includes('--remote-debugging-port=9555'));
  assert.ok(workerArgs.includes('--remote-debugging-address=127.0.0.1'));
  assert.ok(workerArgs.includes('--no-proxy-server'));
  assert.ok(!workerArgs.some((a) => /enable-automation|remote-allow-origins/i.test(a)));
});

test('chromeEngine: 双引擎路由（全局切换 / 单号覆盖 / 无 Chrome 自动兜底）与崩溃气泡清理', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive-pref-'));
  try {
    const defDir = path.join(tmp, 'Default');
    fs.mkdirSync(defDir, { recursive: true });
    fs.writeFileSync(path.join(defDir, 'Preferences'), JSON.stringify({ profile: { exit_type: 'Crashed', exited_cleanly: false }, other: 1 }));
    clearCrashExitState(tmp);
    const after = JSON.parse(fs.readFileSync(path.join(defDir, 'Preferences'), 'utf8'));
    assert.equal(after.profile.exit_type, 'Normal');
    assert.equal(after.profile.exited_cleanly, true);
    assert.equal(after.other, 1);

    const mgrWithChrome = new ChromeEngineManager({ dataDir: tmp });
    mgrWithChrome.detectBrowsers = () => [{ id: 'chrome', name: 'Google Chrome', exe: 'C:\\chrome.exe' }];
    assert.equal(mgrWithChrome.resolveEngineForAccount({ id: '1', platform: 'flow' }, { browserEngine: 'chrome' }).engine, 'chrome');
    // 老账号已登录归属内置引擎(sessionEngine:'builtin')：即使全局默认正版 Chrome，也原地保持内置引擎免重登！
    assert.equal(mgrWithChrome.resolveEngineForAccount({ id: 'old1', platform: 'flow', loggedIn: true, sessionEngine: 'builtin' }, { browserEngine: 'chrome' }).engine, 'builtin');
    // 新账号在 Chrome 登录(sessionEngine:'chrome')：即使全局切内置，也继续走它的 Chrome 隔离资料夹！
    assert.equal(mgrWithChrome.resolveEngineForAccount({ id: 'new1', platform: 'flow', loggedIn: true, sessionEngine: 'chrome' }, { browserEngine: 'builtin' }).engine, 'chrome');
    assert.equal(mgrWithChrome.resolveEngineForAccount({ id: '1', platform: 'muse', engineOverride: 'builtin' }, { browserEngine: 'chrome' }).engine, 'builtin');
    assert.equal(mgrWithChrome.resolveEngineForAccount({ id: '1', platform: 'flow', engineOverride: 'chrome' }, { browserEngine: 'builtin' }).engine, 'chrome');
    assert.equal(mgrWithChrome.resolveEngineForAccount({ id: '1', platform: 'muse' }, { browserEngine: 'builtin' }).engine, 'builtin');

    // 验证 Engine.load() 升级迁移：旧版已在线老号自动标为 sessionEngine='builtin'，未登录新号保持自由选择
    const { Engine } = require('../electron/engine');
    const engDir = path.join(tmp, 'eng_mig');
    fs.mkdirSync(engDir, { recursive: true });
    fs.writeFileSync(path.join(engDir, 'state.json'), JSON.stringify({
      accounts: [
        { id: 'old_online', platform: 'muse', email: 'old@test.com', loggedIn: true, enabled: true, credits: 80 },
        { id: 'new_offline', platform: 'flow', email: 'new@gmail.com', loggedIn: false, enabled: true, credits: 50 },
      ],
      projects: [],
      settings: {},
    }));
    const eng = new Engine({ dataDir: engDir, driver: {} });
    assert.equal(eng.state.accounts.find((a) => a.id === 'old_online').sessionEngine, 'builtin');
    assert.equal(eng.state.accounts.find((a) => a.id === 'new_offline').sessionEngine, undefined);

    const mgrNoChrome = new ChromeEngineManager({ dataDir: tmp });
    mgrNoChrome.detectBrowsers = () => [];
    assert.equal(mgrNoChrome.resolveEngineForAccount({ id: '1', platform: 'flow' }, { browserEngine: 'chrome' }).engine, 'builtin');
    assert.equal(mgrNoChrome.getEngineInfo({ browserEngine: 'chrome' }).active, 'builtin');

    const off = computeOffscreenPosition([{ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }, { bounds: { x: 1920, y: 0, width: 1440, height: 900 } }]);
    assert.ok(off.x > 3360);
    const ctr = computeCenterPosition({ x: 0, y: 0, width: 1920, height: 1040 }, { width: 1200, height: 800 });
    assert.equal(ctr.x, 360);
    assert.equal(ctr.y, 120);
    assert.equal(mapKeyInputEvent({ type: 'keyDown', keyCode: 'Return' }).windowsVirtualKeyCode, 13);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ChromeBrowserWindow: 完整兼容 MuseWebPage、文件选择拦截、Return 按键与 will-download 静默保存/防弹窗取消', async () => {
  const tmpDl = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive-dl-'));
  const destOut = path.join(tmpDl, 'saved_video.mp4');
  const sent = [];

  class FakeCdpClient extends EventEmitter {
    constructor() { super(); this.connected = true; }
    async send(method, params = {}, sid = '') {
      sent.push({ method, params, sid });
      if (method === 'Runtime.evaluate') {
        if (params.expression === 'location.href') return { result: { value: 'https://flow.google.com/project/1' } };
        if (params.expression.includes('1+1')) return { result: { value: 2 } };
        return { result: { value: true } };
      }
      if (method === 'Page.captureScreenshot') return { data: Buffer.from('pngbytes').toString('base64') };
      if (method === 'Page.navigate') {
        setTimeout(() => this.emit('event', 'Page.loadEventFired', {}, 'S1'), 15);
        return { frameId: 'F1', loaderId: 'L1' };
      }
      return {};
    }
    close() { this.connected = false; this.emit('close'); }
  }

  const fakeClient = new FakeCdpClient();
  const win = new ChromeBrowserWindow({
    profileKey: 'google_test',
    proc: null,
    client: fakeClient,
    targetId: 'T1',
    sessionId: 'S1',
    windowId: 7,
    tmpDlDir: tmpDl,
    vp: { width: 1200, height: 800 },
    centerPos: { x: 100, y: 100, width: 1200, height: 800 },
    offscreenPos: { x: 2400, y: 40 },
    visible: false,
  });

  try {
    const page = new MuseWebPage(win.webContents);
    await page.load('https://flow.google.com/project/1');
    assert.equal(page.url(), 'https://flow.google.com/project/1');
    assert.equal(await page.eval('1+1'), 2);

    // 测试 sendInputEvent Return
    await win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
    assert.ok(sent.some((x) => x.method === 'Input.dispatchKeyEvent' && x.params.key === 'Enter'));

    // 测试 capturePage
    const shot = await win.webContents.capturePage();
    assert.ok(shot.toDataURL().startsWith('data:image/png;base64,'));

    // 测试 uploadViaFileChooser（通过 debugger message 事件桥接）
    const uploaded = await page.uploadViaFileChooser(async () => {
      fakeClient.emit('event', 'Page.fileChooserOpened', { backendNodeId: 42 }, 'S1');
    }, ['C:\\test.png'], 2000);
    assert.equal(uploaded, true);
    assert.ok(sent.some((x) => x.method === 'DOM.setFileInputFiles' && x.params.backendNodeId === 42));

    // 测试 will-download：第 1 个被适配器认领保存，第 2 个未认领自动取消
    const dlDone = new Promise((resolve) => {
      win.webContents.session.once('will-download', (_ev, item) => {
        item.setSavePath(destOut);
        item.once('done', (_e, st) => resolve(st));
      });
    });
    fs.writeFileSync(path.join(tmpDl, 'guid-1'), 'fake-mp4-content');
    fakeClient.emit('event', 'Browser.downloadWillBegin', { guid: 'guid-1', url: 'https://flow.google.com/v.mp4', suggestedFilename: 'v.mp4' }, '');
    fakeClient.emit('event', 'Browser.downloadProgress', { guid: 'guid-1', state: 'completed' }, '');
    assert.equal(await dlDone, 'completed');
    assert.equal(fs.readFileSync(destOut, 'utf8'), 'fake-mp4-content');

    // 第 2 个无监听认领的下载 -> 应自动调 Browser.cancelDownload
    fakeClient.emit('event', 'Browser.downloadWillBegin', { guid: 'guid-stray', url: 'https://flow.google.com/v2.mp4', suggestedFilename: 'v2.mp4' }, '');
    assert.ok(sent.some((x) => x.method === 'Browser.cancelDownload' && x.params.guid === 'guid-stray'));
  } finally {
    await win.destroy();
    fs.rmSync(tmpDl, { recursive: true, force: true });
  }
});
