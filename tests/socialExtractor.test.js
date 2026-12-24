const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  getPrivateYtdlpPath,
  findYtdlpBinary,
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
