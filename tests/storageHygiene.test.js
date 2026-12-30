const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const hygiene = require('../electron/storageHygiene');
const { buildPureLoginArgs, buildWorkerArgs, profileKeyForAccount } = require('../electron/chromeEngine');

function mkFile(p, size = 1024, mtimeMs = null) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(size, 65));
  if (mtimeMs !== null) {
    const dt = new Date(mtimeMs);
    fs.utimesSync(p, dt, dt);
  }
}

test('storageHygiene: 保登录深度清缓存绝不删除 Cookies/Login Data/Local Storage，且精准清理孤儿分区与 boss_* 保护', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive-hygiene-'));
  const userDataDir = path.join(tmp, 'userData');
  const dataDir = path.join(userDataDir, 'data');
  try {
    const accounts = [
      { id: 'acc1', platform: 'muse', email: 'm1@test.com' },
      { id: 'acc2', platform: 'flow', email: 'ali@gmail.com' },
    ];
    const partFn = (a) => (a.platform === 'flow' ? `persist:google_${a.email.replace(/[^a-z0-9]/gi, '_')}` : `persist:${a.platform}_${a.id}`);

    // 1. 活跃账号内置分区：含登录态 + 纯缓存
    mkFile(path.join(userDataDir, 'Partitions', 'muse_acc1', 'Network', 'Cookies'), 2048);
    mkFile(path.join(userDataDir, 'Partitions', 'muse_acc1', 'Local Storage', 'leveldb', '001.ldb'), 2048);
    mkFile(path.join(userDataDir, 'Partitions', 'muse_acc1', 'Cache', 'f_0001'), 50000);
    mkFile(path.join(userDataDir, 'Partitions', 'muse_acc1', 'Code Cache', 'js', 'c1'), 40000);

    // 2. 在线队长分区 boss_gemini：清缓存但绝不删登录态、绝不当孤儿删掉！
    mkFile(path.join(userDataDir, 'Partitions', 'boss_gemini', 'Network', 'Cookies'), 2048);
    mkFile(path.join(userDataDir, 'Partitions', 'boss_gemini', 'Cache', 'f_0002'), 60000);

    // 3. 已删账号的孤儿内置分区：整目录安全清除
    mkFile(path.join(userDataDir, 'Partitions', 'vidu_deleted_999', 'Cache', 'x'), 30000);
    mkFile(path.join(userDataDir, 'Partitions', 'vidu_deleted_999', 'Network', 'Cookies'), 2048);

    // 4. 活跃正版 Chrome 资料夹：保 Cookies / Login Data / Preferences，清 Cache / optimization_guide_model_store / WasmTtsEngine
    const activeKey = profileKeyForAccount(accounts[1]);
    mkFile(path.join(dataDir, 'chrome_profiles', activeKey, 'Default', 'Network', 'Cookies'), 2048);
    mkFile(path.join(dataDir, 'chrome_profiles', activeKey, 'Default', 'Login Data'), 2048);
    mkFile(path.join(dataDir, 'chrome_profiles', activeKey, 'Default', 'Preferences'), 1024);
    mkFile(path.join(dataDir, 'chrome_profiles', activeKey, 'Default', 'Cache', 'c_001'), 70000);
    mkFile(path.join(dataDir, 'chrome_profiles', activeKey, 'optimization_guide_model_store', 'model.bin'), 80000);
    mkFile(path.join(dataDir, 'chrome_profiles', activeKey, 'WasmTtsEngine', 'tts.wasm'), 50000);

    // 5. 已删账号的孤儿 Chrome 资料夹
    mkFile(path.join(dataDir, 'chrome_profiles', 'muse_orphan_888', 'Default', 'Cache', 'z'), 25000);

    const statsBefore = hygiene.getBrowserCacheStats({ userDataDir, dataDir, accounts, partitionForAccount: partFn, profileKeyForAccount });
    assert.equal(statsBefore.orphanCount, 2);
    assert.ok(statsBefore.browserCacheBytes >= 350000);

    const cleanRes = hygiene.cleanBrowserCaches({ userDataDir, dataDir, accounts, partitionForAccount: partFn, profileKeyForAccount });
    assert.equal(cleanRes.removedOrphans, 2);
    assert.ok(cleanRes.freedBytes >= 350000);

    // 验证所有关键登录态 100% 完好无损！
    assert.equal(fs.existsSync(path.join(userDataDir, 'Partitions', 'muse_acc1', 'Network', 'Cookies')), true);
    assert.equal(fs.existsSync(path.join(userDataDir, 'Partitions', 'muse_acc1', 'Local Storage', 'leveldb', '001.ldb')), true);
    assert.equal(fs.existsSync(path.join(userDataDir, 'Partitions', 'boss_gemini', 'Network', 'Cookies')), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'chrome_profiles', activeKey, 'Default', 'Network', 'Cookies')), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'chrome_profiles', activeKey, 'Default', 'Login Data')), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'chrome_profiles', activeKey, 'Default', 'Preferences')), true);

    // 验证纯缓存、冗余组件与孤儿目录均已清除！
    assert.equal(fs.existsSync(path.join(userDataDir, 'Partitions', 'muse_acc1', 'Cache', 'f_0001')), false);
    assert.equal(fs.existsSync(path.join(userDataDir, 'Partitions', 'vidu_deleted_999')), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'chrome_profiles', activeKey, 'optimization_guide_model_store', 'model.bin')), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'chrome_profiles', activeKey, 'WasmTtsEngine', 'tts.wasm')), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'chrome_profiles', 'muse_orphan_888')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('storageHygiene: 自动清理超 7 天旧日志、超 3 天旧安装包，保留近期文件，并检查 Chrome 源头 50MB 缓存封顶参数', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive-stale-'));
  try {
    const now = Date.now();
    const tenDaysAgo = now - 10 * 24 * 3600 * 1000;
    const oneDayAgo = now - 1 * 24 * 3600 * 1000;
    const fiveDaysAgo = now - 5 * 24 * 3600 * 1000;

    const oldLog = path.join(tmp, 'logs', '2026-01-01.txt');
    const newLog = path.join(tmp, 'logs', '2026-12-28.txt');
    const oldUpd = path.join(tmp, 'updates', 'ClipHive-Setup-1.2.0.exe');
    const newUpd = path.join(tmp, 'updates', 'ClipHive-Setup-1.3.0.exe');
    mkFile(oldLog, 4096, tenDaysAgo);
    mkFile(newLog, 4096, oneDayAgo);
    mkFile(oldUpd, 8192, fiveDaysAgo);
    mkFile(newUpd, 8192, oneDayAgo);

    const res = hygiene.pruneStaleAppFiles({ dataDir: tmp, now });
    assert.equal(res.deletedFiles, 2);
    assert.equal(fs.existsSync(oldLog), false);
    assert.equal(fs.existsSync(newLog), true);
    assert.equal(fs.existsSync(oldUpd), false);
    assert.equal(fs.existsSync(newUpd), true);

    // 验证 Chrome 启动参数已带 50MB 缓存封顶与禁重复下组件
    const loginArgs = buildPureLoginArgs({ profileDir: tmp, vp: { width: 1200, height: 800 }, pos: { x: 0, y: 0 } });
    const workerArgs = buildWorkerArgs({ profileDir: tmp, port: 9222, vp: { width: 1200, height: 800 }, pos: { x: 0, y: 0 } });
    assert.ok(loginArgs.includes('--disk-cache-size=52428800'));
    assert.ok(loginArgs.includes('--disable-component-update'));
    assert.ok(workerArgs.includes('--disk-cache-size=52428800'));
    assert.ok(workerArgs.includes('--disable-component-update'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
