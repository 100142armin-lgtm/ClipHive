// 本地磁盘瘦身与保登录深度保洁引擎（零外部依赖，严格白名单，绝不触碰任何登录态）
// 1) 仅清理明确的纯缓存子目录（Cache / Code Cache / GPUCache / Dawn* / Chrome 冗余组件库），
//    绝对不碰 Cookies / Network / Login Data / Local Storage / IndexedDB / Preferences
// 2) 自动清理已删除账号残留的孤儿分区与 Chrome 孤儿资料夹（始终保护在线队长 boss_* 分区）
// 3) 自动清理超过 7 天的旧日志、超过 3 天的旧更新安装包与残留 tmp_downloads

const fs = require('fs');
const path = require('path');

/** 内置 Electron 分区与主程序根目录中可安全删除的纯缓存子目录白名单（绝不含 Cookies/Network/Local Storage） */
const SAFE_ELECTRON_CACHE_SUBS = [
  'Cache',
  'Code Cache',
  'GPUCache',
  'GrShaderCache',
  'ShaderCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'ScriptCache',
];

/** 正版 Chrome 独立资料夹中可安全删除的纯缓存与冗余后台组件白名单（绝不含 Cookies/Network/Login Data/Preferences） */
const SAFE_CHROME_PROFILE_SUBS = [
  path.join('Default', 'Cache'),
  path.join('Default', 'Code Cache'),
  path.join('Default', 'GPUCache'),
  path.join('Default', 'DawnGraphiteCache'),
  path.join('Default', 'DawnWebGPUCache'),
  path.join('Default', 'Service Worker', 'CacheStorage'),
  'GrShaderCache',
  'ShaderCache',
  'optimization_guide_model_store',
  'component_crx_cache',
  'WasmTtsEngine',
  path.join('Crashpad', 'reports'),
];

/** 统计目录总字节数与文件数（忽略权限/瞬时锁定错误） */
function measureDir(dirPath) {
  let files = 0;
  let bytes = 0;
  if (!dirPath || !fs.existsSync(dirPath)) return { files, bytes };
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        try {
          bytes += fs.statSync(full).size;
          files++;
        } catch { /* ignore */ }
      }
    }
  };
  walk(dirPath);
  return { files, bytes };
}

/** 安全清空指定目录下的所有文件与子目录（逐文件删除，遇正在占用的文件自动跳过不报错） */
function safePurgeDir(dirPath, { removeSelf = false } = {}) {
  let deletedFiles = 0;
  let freedBytes = 0;
  if (!dirPath || !fs.existsSync(dirPath)) return { deletedFiles, freedBytes };
  const walk = (d, isRoot) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        walk(full, false);
        try {
          if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
        } catch { /* ignore busy dir */ }
      } else if (ent.isFile()) {
        try {
          const sz = fs.statSync(full).size;
          fs.unlinkSync(full);
          deletedFiles++;
          freedBytes += sz;
        } catch { /* ignore locked file */ }
      }
    }
    if (isRoot && removeSelf) {
      try {
        if (fs.readdirSync(d).length === 0) fs.rmdirSync(d);
      } catch { /* ignore */ }
    }
  };
  walk(dirPath, true);
  return { deletedFiles, freedBytes };
}

/** 计算有效（不应被视为孤儿的）内置分区名集合与 Chrome 资料夹键集合 */
function buildActiveSets({ accounts = [], partitionForAccount, profileKeyForAccount }) {
  const validPartitions = new Set(['boss_chatgpt', 'boss_gemini', 'boss_muse', 'boss_claude']);
  const validChromeKeys = new Set();
  for (const a of accounts || []) {
    if (!a) continue;
    if (typeof partitionForAccount === 'function') {
      const p = String(partitionForAccount(a) || '').replace(/^persist:/i, '').trim();
      if (p) validPartitions.add(p);
    }
    if (typeof profileKeyForAccount === 'function') {
      const k = String(profileKeyForAccount(a) || '').trim();
      if (k) validChromeKeys.add(k);
    }
  }
  return { validPartitions, validChromeKeys };
}

/** 扫描浏览器冗余缓存体积（含 Partitions 纯缓存、chrome_profiles 纯缓存、主程序 Cache 与孤儿分区），绝不计入登录态文件 */
function getBrowserCacheStats({ userDataDir, dataDir, accounts = [], partitionForAccount, profileKeyForAccount }) {
  let bytes = 0;
  let files = 0;
  let orphanCount = 0;
  const addStats = (d) => {
    const m = measureDir(d);
    bytes += m.bytes;
    files += m.files;
  };

  const { validPartitions, validChromeKeys } = buildActiveSets({ accounts, partitionForAccount, profileKeyForAccount });

  // 1. 主程序顶层纯缓存目录
  if (userDataDir) {
    for (const sub of SAFE_ELECTRON_CACHE_SUBS) addStats(path.join(userDataDir, sub));
    // 2. 内置浏览器 Partitions/
    const partsRoot = path.join(userDataDir, 'Partitions');
    if (fs.existsSync(partsRoot)) {
      let ents = [];
      try { ents = fs.readdirSync(partsRoot, { withFileTypes: true }); } catch { /* ignore */ }
      for (const ent of ents) {
        if (!ent.isDirectory()) continue;
        const full = path.join(partsRoot, ent.name);
        if (!ent.name.startsWith('boss_') && !validPartitions.has(ent.name)) {
          orphanCount++;
          addStats(full);
        } else {
          for (const sub of SAFE_ELECTRON_CACHE_SUBS) addStats(path.join(full, sub));
        }
      }
    }
  }

  // 3. 正版 Chrome 隔离资料夹 data/chrome_profiles/
  if (dataDir) {
    const chromeRoot = path.join(dataDir, 'chrome_profiles');
    if (fs.existsSync(chromeRoot)) {
      let ents = [];
      try { ents = fs.readdirSync(chromeRoot, { withFileTypes: true }); } catch { /* ignore */ }
      for (const ent of ents) {
        if (!ent.isDirectory()) continue;
        const full = path.join(chromeRoot, ent.name);
        if (!validChromeKeys.has(ent.name)) {
          orphanCount++;
          addStats(full);
        } else {
          for (const sub of SAFE_CHROME_PROFILE_SUBS) addStats(path.join(full, sub));
        }
      }
    }
  }

  return {
    browserCacheFiles: files,
    browserCacheBytes: bytes,
    browserCacheMB: Number((bytes / (1024 * 1024)).toFixed(2)),
    orphanCount,
  };
}

/** 深度保洁：精准清理浏览器纯缓存与孤儿目录，100% 保留所有账号登录态与在线队长会话 */
function cleanBrowserCaches({
  userDataDir,
  dataDir,
  accounts = [],
  partitionForAccount,
  profileKeyForAccount,
  activePartitions = new Set(),
  activeChromeKeys = new Set(),
  onlyOverMB = 0, // 启动自动保洁可设阈值（如 200MB），仅清理膨胀过大的分区；手动点清理传 0 表示全清
} = {}) {
  let deletedFiles = 0;
  let freedBytes = 0;
  let removedOrphans = 0;
  const thresholdBytes = Math.max(0, Number(onlyOverMB) || 0) * 1024 * 1024;
  const { validPartitions, validChromeKeys } = buildActiveSets({ accounts, partitionForAccount, profileKeyForAccount });

  const purge = (target, removeSelf = false) => {
    const r = safePurgeDir(target, { removeSelf });
    deletedFiles += r.deletedFiles;
    freedBytes += r.freedBytes;
  };

  if (userDataDir) {
    // 1. 主程序自身纯缓存（仅在手动清理或超阈值时清理）
    if (thresholdBytes === 0) {
      for (const sub of SAFE_ELECTRON_CACHE_SUBS) purge(path.join(userDataDir, sub), false);
    } else {
      let mainCacheBytes = 0;
      for (const sub of SAFE_ELECTRON_CACHE_SUBS) mainCacheBytes += measureDir(path.join(userDataDir, sub)).bytes;
      if (mainCacheBytes > thresholdBytes) {
        for (const sub of SAFE_ELECTRON_CACHE_SUBS) purge(path.join(userDataDir, sub), false);
      }
    }

    // 2. Partitions/
    const partsRoot = path.join(userDataDir, 'Partitions');
    if (fs.existsSync(partsRoot)) {
      let ents = [];
      try { ents = fs.readdirSync(partsRoot, { withFileTypes: true }); } catch { /* ignore */ }
      for (const ent of ents) {
        if (!ent.isDirectory()) continue;
        if (activePartitions.has(ent.name)) continue;
        const full = path.join(partsRoot, ent.name);
        if (!ent.name.startsWith('boss_') && !validPartitions.has(ent.name)) {
          purge(full, true);
          removedOrphans++;
          continue;
        }
        if (thresholdBytes > 0) {
          let subBytes = 0;
          for (const sub of SAFE_ELECTRON_CACHE_SUBS) subBytes += measureDir(path.join(full, sub)).bytes;
          if (subBytes <= thresholdBytes) continue;
        }
        for (const sub of SAFE_ELECTRON_CACHE_SUBS) purge(path.join(full, sub), false);
      }
    }
  }

  // 3. data/chrome_profiles/
  if (dataDir) {
    const chromeRoot = path.join(dataDir, 'chrome_profiles');
    if (fs.existsSync(chromeRoot)) {
      let ents = [];
      try { ents = fs.readdirSync(chromeRoot, { withFileTypes: true }); } catch { /* ignore */ }
      for (const ent of ents) {
        if (!ent.isDirectory()) continue;
        if (activeChromeKeys.has(ent.name)) continue;
        const full = path.join(chromeRoot, ent.name);
        if (!validChromeKeys.has(ent.name)) {
          purge(full, true);
          removedOrphans++;
          continue;
        }
        if (thresholdBytes > 0) {
          let subBytes = 0;
          for (const sub of SAFE_CHROME_PROFILE_SUBS) subBytes += measureDir(path.join(full, sub)).bytes;
          if (subBytes <= thresholdBytes) continue;
        }
        for (const sub of SAFE_CHROME_PROFILE_SUBS) purge(path.join(full, sub), false);
      }
    }
  }

  return {
    deletedFiles,
    freedBytes,
    freedMB: Number((freedBytes / (1024 * 1024)).toFixed(2)),
    removedOrphans,
  };
}

/** 清理超期旧日志（默认保留近 7 天）、超期旧安装包（默认 3 天）与残留 tmp_downloads */
function pruneStaleAppFiles({ dataDir, logMaxAgeDays = 7, updateMaxAgeDays = 3, now = Date.now() } = {}) {
  let deletedFiles = 0;
  let freedBytes = 0;
  if (!dataDir) return { deletedFiles, freedBytes, freedMB: 0 };

  const removeIfOld = (dirPath, maxAgeMs, filterFn = () => true) => {
    if (!fs.existsSync(dirPath)) return;
    let ents = [];
    try { ents = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const full = path.join(dirPath, ent.name);
      if (!filterFn(ent)) continue;
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs < maxAgeMs) continue;
        if (ent.isDirectory()) {
          const r = safePurgeDir(full, { removeSelf: true });
          deletedFiles += r.deletedFiles;
          freedBytes += r.freedBytes;
        } else if (ent.isFile()) {
          fs.unlinkSync(full);
          deletedFiles++;
          freedBytes += st.size;
        }
      } catch { /* ignore */ }
    }
  };

  removeIfOld(path.join(dataDir, 'logs'), logMaxAgeDays * 24 * 3600 * 1000, (e) => e.isFile() && /\.(?:txt|log)$/i.test(e.name));
  removeIfOld(path.join(dataDir, 'updates'), updateMaxAgeDays * 24 * 3600 * 1000);
  removeIfOld(path.join(dataDir, 'tmp_downloads'), 60 * 60 * 1000);

  return { deletedFiles, freedBytes, freedMB: Number((freedBytes / (1024 * 1024)).toFixed(2)) };
}

/** 账号删除时清理其专属的孤儿 Electron 分区目录（仅在确认无兄弟号共享时调用） */
function removeOrphanPartitionDir(userDataDir, partitionName) {
  if (!userDataDir || !partitionName) return false;
  const clean = String(partitionName).replace(/^persist:/i, '').trim();
  if (!clean || clean.startsWith('boss_') || /[\\/]/.test(clean) || clean.includes('..')) return false;
  const root = path.resolve(userDataDir, 'Partitions');
  const target = path.resolve(root, clean);
  if (!target.startsWith(root + path.sep)) return false;
  if (!fs.existsSync(target)) return false;
  safePurgeDir(target, { removeSelf: true });
  return true;
}

module.exports = {
  SAFE_ELECTRON_CACHE_SUBS,
  SAFE_CHROME_PROFILE_SUBS,
  measureDir,
  safePurgeDir,
  getBrowserCacheStats,
  cleanBrowserCaches,
  pruneStaleAppFiles,
  removeOrphanPartitionDir,
};
