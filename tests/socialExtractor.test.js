const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  getPrivateYtdlpPath,
  findYtdlpBinary,
  parseElectronProxyString,
  assertSafePublicHttpUrl,
  extractHtmlVideoUrl,
  fetchMediaFromUrl,
} = require('../electron/socialExtractor');

test('extractHtmlVideoUrl parses Facebook browser_native_hd_url and og:video', () => {
  const fbHtml = '<html><script>{"browser_native_hd_url":"https:\\/\\/video.xx.fbcdn.net\\/v\\/t42.1790-2\\/123.mp4?_nc_cat=1\\u0026ccb=1-7"}</script></html>';
  assert.equal(
    extractHtmlVideoUrl(fbHtml),
    'https://video.xx.fbcdn.net/v/t42.1790-2/123.mp4?_nc_cat=1&ccb=1-7',
  );

  const ogHtml = '<head><meta property="og:video:secure_url" content="https://cdn.example.com/reel.mp4?a=1&amp;b=2" /></head>';
  assert.equal(
    extractHtmlVideoUrl(ogHtml),
    'https://cdn.example.com/reel.mp4?a=1&b=2',
  );
});

test('fetchMediaFromUrl handles direct video and HTML embedded video extraction', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive-ext-'));
  try {
    const fakeMp4 = Buffer.alloc(20000, 0x42);

    // 1. Direct video URL
    const directRes = await fetchMediaFromUrl({
      rawUrl: 'https://cdn.example.com/demo.mp4',
      dataDir: tmpDir,
      fetchFn: async () => ({
        ok: true,
        headers: new Map([['content-type', 'video/mp4']]),
        arrayBuffer: async () => fakeMp4,
      }),
    });
    assert.equal(directRes.ok, true);
    assert.equal(directRes.method, 'direct');
    assert.ok(fs.existsSync(directRes.file));
    assert.equal(fs.statSync(directRes.file).size, 20000);

    // 2. HTML page with embedded og:video
    let calls = 0;
    const htmlRes = await fetchMediaFromUrl({
      rawUrl: 'https://www.facebook.com/reel/1467480872020971',
      dataDir: tmpDir,
      fetchFn: async (u) => {
        calls += 1;
        if (calls === 1) {
          return {
            ok: true,
            headers: new Map([['content-type', 'text/html; charset=utf-8']]),
            text: async () => '<meta property="og:video" content="https://video.xx.fbcdn.net/test.mp4">',
          };
        }
        assert.equal(u, 'https://video.xx.fbcdn.net/test.mp4');
        return {
          ok: true,
          headers: new Map([['content-type', 'video/mp4']]),
          arrayBuffer: async () => fakeMp4,
        };
      },
    });
    assert.equal(htmlRes.ok, true);
    assert.equal(htmlRes.method, 'html_extract');
    assert.ok(fs.existsSync(htmlRes.file));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('findYtdlpBinary detects private binary in dataDir/bin', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive-bin-'));
  try {
    const target = getPrivateYtdlpPath(tmpDir);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, Buffer.alloc(600 * 1024, 1));
    const found = findYtdlpBinary(tmpDir);
    assert.equal(found.installed, true);
    assert.equal(found.source, 'builtin');
    assert.equal(found.path, target);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseElectronProxyString 精准解析 Electron PROXY/SOCKS5 系统代理规则喂给 yt-dlp', () => {
  assert.equal(parseElectronProxyString('PROXY 127.0.0.1:7890; DIRECT'), 'http://127.0.0.1:7890');
  assert.equal(parseElectronProxyString('SOCKS5 127.0.0.1:7891; DIRECT'), 'socks5://127.0.0.1:7891');
  assert.equal(parseElectronProxyString('PROXY file:///etc/passwd'), '');
  assert.equal(parseElectronProxyString('DIRECT'), '');
  assert.equal(parseElectronProxyString(''), '');
});

test('assertSafePublicHttpUrl 与 fetchMediaFromUrl 拦截回环/内网 SSRF 及非 http(s) 协议', async () => {
  assert.throws(() => assertSafePublicHttpUrl('http://127.0.0.1:8080/secret'), /内网|本机/);
  assert.throws(() => assertSafePublicHttpUrl('http://169.254.169.254/latest/meta-data/'), /内网|本机/);
  assert.throws(() => assertSafePublicHttpUrl('http://localhost:3000/api'), /内网|本机/);
  assert.throws(() => assertSafePublicHttpUrl('http://192.168.1.1/admin'), /内网|本机/);
  assert.throws(() => assertSafePublicHttpUrl('file:///C:/Windows/win.ini'), /http/);
  assert.equal(assertSafePublicHttpUrl('https://www.facebook.com/reel/123'), 'https://www.facebook.com/reel/123');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive-ssrf-'));
  try {
    await assert.rejects(
      () => fetchMediaFromUrl({ rawUrl: 'http://127.0.0.1:9999/test.mp4', dataDir: tmpDir }),
      /内网|本机/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
