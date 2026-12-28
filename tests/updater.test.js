const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const U = require('../electron/updater');

test('compareVersions 正确比较语义化版本号与 v 前缀', () => {
  assert.equal(U.compareVersions('v1.0.2', '1.0.1'), 1);
  assert.equal(U.compareVersions('1.2.0', '1.10.0'), -1);
  assert.equal(U.compareVersions('v0.1.0', '0.1.0'), 0);
  assert.equal(U.compareVersions('2.0', '1.9.9'), 1);
});

test('normalizeRepo 兼容完整 GitHub 链接与 owner/repo 简写', () => {
  assert.equal(U.normalizeRepo('https://github.com/100142armin-lgtm/ClipHive/'), '100142armin-lgtm/ClipHive');
  assert.equal(U.normalizeRepo('100142armin-lgtm/cliphive-app'), '100142armin-lgtm/cliphive-app');
  assert.equal(U.normalizeRepo('invalid'), U.DEFAULT_REPO);
});

test('checkForUpdate 解析 GitHub Release 并挑选 Windows Setup.exe 安装包', async () => {
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      tag_name: 'v1.2.0',
      name: 'ClipHive v1.2.0 正式版',
      body: '1. 新增爆款提词工作室\n2. 全面优化 Flow/Vids 稳定性',
      published_at: '2026-12-24T12:00:00Z',
      html_url: 'https://github.com/100142armin-lgtm/ClipHive/releases/tag/v1.2.0',
      assets: [
        { name: 'ClipHive-1.2.0-mac.dmg', size: 80000000, browser_download_url: 'https://github.com/dl/mac.dmg' },
        { name: 'ClipHive-Setup-1.2.0.exe', size: 75000000, browser_download_url: 'https://github.com/dl/ClipHive-Setup-1.2.0.exe' },
      ],
    }),
  });
  const res = await U.checkForUpdate({
    currentVersion: '1.0.0',
    repo: '100142armin-lgtm/ClipHive',
    platform: 'win32',
    fetchFn: mockFetch,
  });
  assert.equal(res.ok, true);
  assert.equal(res.hasUpdate, true);
  assert.equal(res.latestVersion, '1.2.0');
  assert.equal(res.assetName, 'ClipHive-Setup-1.2.0.exe');
  assert.match(res.downloadUrl, /ClipHive-Setup-1\.2\.0\.exe$/);
  assert.match(res.releaseNotes, /爆款提词/);
});

test('pickInstallerAsset 在 macOS 自动区分 Apple Silicon (arm64) 与 Intel (x64) 安装包', () => {
  const assets = [
    { name: 'ClipHive-Setup-1.0.0.exe', browser_download_url: 'https://x/win.exe' },
    { name: 'ClipHive-1.0.0-mac-arm64.dmg', browser_download_url: 'https://x/mac-arm64.dmg' },
    { name: 'ClipHive-1.0.0-mac-x64.dmg', browser_download_url: 'https://x/mac-x64.dmg' },
  ];
  assert.equal(U.pickInstallerAsset(assets, 'darwin', 'arm64').name, 'ClipHive-1.0.0-mac-arm64.dmg');
  assert.equal(U.pickInstallerAsset(assets, 'darwin', 'x64').name, 'ClipHive-1.0.0-mac-x64.dmg');
  // Apple Silicon (M1–M4) 误装 Intel x64 版（Rosetta 2 转译运行）时，一键更新自动纠偏切回 arm64 原生包
  assert.equal(U.pickInstallerAsset(assets, 'darwin', 'x64', true).name, 'ClipHive-1.0.0-mac-arm64.dmg');
  assert.equal(U.resolveEffectiveArch('darwin', 'x64', true), 'arm64');
  assert.equal(U.resolveEffectiveArch('win32', 'x64', false), 'x64');
});

test('checkForUpdate 在仓库尚未发布任何 Release (404) 时优雅提示已是最新', async () => {
  const mockFetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
  const res = await U.checkForUpdate({
    currentVersion: '1.0.0',
    repo: '100142armin-lgtm/ClipHive',
    fetchFn: mockFetch,
  });
  assert.equal(res.ok, true);
  assert.equal(res.hasUpdate, false);
  assert.equal(res.noReleaseYet, true);
});

test('downloadUpdate 流式下载安装包并上报 100% 进度', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive-upd-'));
  try {
    const payload = Buffer.alloc(16384, 0x55);
    const events = [];
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      headers: new Map([['content-length', String(payload.length)]]),
      arrayBuffer: async () => payload,
    });
    const r = await U.downloadUpdate({
      downloadUrl: 'https://github.com/dl/ClipHive-Setup-1.2.0.exe',
      assetName: 'ClipHive-Setup-1.2.0.exe',
      version: '1.2.0',
      dataDir: tmpDir,
      fetchFn: mockFetch,
      onProgress: (p) => events.push(p),
    });
    assert.equal(r.ok, true);
    assert.ok(fs.existsSync(r.file));
    assert.equal(fs.statSync(r.file).size, payload.length);
    assert.equal(events[events.length - 1].percent, 100);
    assert.equal(events[events.length - 1].stage, 'ready');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
