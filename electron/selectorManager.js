const fs = require('fs');
const path = require('path');

/**
 * 抗改版防线 ①：选择器规则云端热更新管理器
 * - 严格只读取纯 JSON 数据字段（绝不执行任何远程代码），校验类型与白名单字段；
 * - 启动时自动合并：内置 selectors.json < 本地缓存热更新文件 < 后台静默拉取的 GitHub 最新 selectors.json；
 * - 以后任意平台改了按钮文案或类名，只需更新仓库里的 selectors.json，团队重启软件 1 秒生效，无需重装安装包。
 */

const DEFAULT_REPO = '100142armin-lgtm/ClipHive';
const BUILTIN_PATH = path.join(__dirname, '..', 'selectors.json');

let runtimeDataDir = '';
let cachedMerged = null;
let lastSyncInfo = { source: 'builtin', updatedAt: '', syncedAt: 0 };

function loadBuiltin() {
  try {
    return JSON.parse(fs.readFileSync(BUILTIN_PATH, 'utf8'));
  } catch {
    return { schemaVersion: 1, flow: {}, vids: {}, muse: {} };
  }
}

/** 深度安全合并：仅接受 string / string[] / number 字段，防止恶意或畸形 JSON 污染 */
function sanitizeRuleTree(raw, depth = 0) {
  if (depth > 3 || !raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (typeof v === 'string' && v.length <= 600) out[k] = v;
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (Array.isArray(v)) out[k] = v.filter((x) => typeof x === 'string' && x.length <= 300).slice(0, 30);
    else if (v && typeof v === 'object') out[k] = sanitizeRuleTree(v, depth + 1);
  }
  return out;
}

function deepMergeRules(base, override) {
  const out = { ...base };
  for (const [k, v] of Object.entries(override || {})) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMergeRules(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function cacheFilePath(dataDir = runtimeDataDir) {
  if (!dataDir) return '';
  return path.join(dataDir, 'selectors_remote.json');
}

function setRuntimeDataDir(dir) {
  runtimeDataDir = String(dir || '').trim();
  cachedMerged = null;
}

function getRules(dataDir = runtimeDataDir) {
  if (cachedMerged && dataDir === runtimeDataDir) return cachedMerged;
  const builtin = sanitizeRuleTree(loadBuiltin());
  let remote = {};
  const cf = cacheFilePath(dataDir);
  if (cf && fs.existsSync(cf)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cf, 'utf8'));
      remote = sanitizeRuleTree(parsed);
      if (remote.updatedAt) lastSyncInfo = { ...lastSyncInfo, source: 'cache', updatedAt: String(remote.updatedAt) };
    } catch { /* ignore corrupt cache */ }
  }
  const merged = deepMergeRules(builtin, remote);
  if (dataDir === runtimeDataDir) cachedMerged = merged;
  return merged;
}

function getPlatformRules(platform, dataDir = runtimeDataDir) {
  const all = getRules(dataDir);
  return (all && all[platform] && typeof all[platform] === 'object') ? all[platform] : {};
}

function getSyncStatus() {
  const all = getRules();
  return { ...lastSyncInfo, updatedAt: lastSyncInfo.updatedAt || String(all.updatedAt || '') };
}

/** 从 GitHub Raw 静默拉取最新 selectors.json（仅 ~2KB，超时 8 秒失败静默沿用内置规则） */
async function syncRemoteSelectors({ repo = DEFAULT_REPO, branch = 'main', dataDir = runtimeDataDir, fetchFn = fetch } = {}) {
  const cleanRepo = String(repo || DEFAULT_REPO).trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(cleanRepo)) {
    return { ok: false, error: '无效仓库地址' };
  }
  const url = `https://raw.githubusercontent.com/${cleanRepo}/${encodeURIComponent(branch)}/selectors.json`;
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 8000) : null;
  let r;
  try {
    r = await fetchFn(url, {
      headers: { 'User-Agent': 'ClipHive-SelectorSync', Accept: 'application/json' },
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!r || !r.ok) return { ok: false, error: `HTTP ${r ? r.status : 'err'}` };
  let raw;
  if (typeof r.text === 'function') {
    const txt = await r.text();
    if (txt.length > 65536) return { ok: false, error: '云端规则文件异常偏大' };
    raw = JSON.parse(txt);
  } else {
    raw = await r.json();
  }
  if (!raw || typeof raw !== 'object' || Number(raw.schemaVersion || 0) < 1) {
    return { ok: false, error: '云端规则格式无效' };
  }
  const clean = sanitizeRuleTree(raw);
  const cf = cacheFilePath(dataDir);
  if (cf) {
    fs.mkdirSync(path.dirname(cf), { recursive: true });
    fs.writeFileSync(cf, JSON.stringify(clean, null, 2), 'utf8');
  }
  cachedMerged = null;
  lastSyncInfo = { source: 'remote', updatedAt: String(clean.updatedAt || ''), syncedAt: Date.now() };
  getRules(dataDir);
  return { ok: true, updatedAt: lastSyncInfo.updatedAt };
}

module.exports = {
  setRuntimeDataDir,
  getRules,
  getPlatformRules,
  getSyncStatus,
  sanitizeRuleTree,
  syncRemoteSelectors,
};
