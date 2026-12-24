const test = require('node:test');
const assert = require('node:assert');
const L = require('../electron/multiLauncher');

test('URL 安全过滤：仅允许 http/https，拦截参数注入', () => {
  const out = L.sanitizeUrls(['https://muse.ai/', '--disable-web-security', 'javascript:alert(1)', 'https://accounts.google.com/signup']);
  assert.deepEqual(out, ['https://muse.ai/', 'https://accounts.google.com/signup']);
});

test('九宫格与双窗自动布局坐标计算', () => {
  const area = { x: 0, y: 0, width: 1800, height: 900 };
  const g2 = L.computeGrid(2, area);
  assert.equal(g2.length, 2);
  assert.equal(g2[0].width, 900);
  assert.equal(g2[1].x, 900);

  const g9 = L.computeGrid(9, area);
  assert.equal(g9.length, 9);
  assert.equal(g9[8].x, 1200);
  assert.equal(g9[8].y, 600);
});

test('Chromium 缩放级别计算正确', () => {
  assert.equal(Math.round(L.chromeZoomLevel(100) * 1000), 0);
  assert.ok(L.chromeZoomLevel(75) < 0);
});
