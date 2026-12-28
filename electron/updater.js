const fs = require('fs');
const path = require('path');

const DEFAULT_REPO = '100142armin-lgtm/ClipHive';

/** 规范化版本号（去除前缀 v/V 与构筑后缀） */
function normalizeVersion(v) {
  return String(v || '0.0.0').trim().replace(/^v/i, '').split(/[+-]/)[0].trim();
}

/** 语义化版本比较：a > b 返回 1，a < b 返回 -1，相等返回 0 */
function compareVersions(a, b) {
  const pa = normalizeVersion(a).split('.').map((x) => parseInt(x, 10) || 0);
  const pb = normalizeVersion(b).split('.').map((x) => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

/** 清理仓库名（兼容完整 GitHub 链接或 owner/repo 简写） */
function normalizeRepo(input) {
  const s = String(input || '').trim().replace(/\.git$/i, '').replace(/\/+$/, '');
  const m = s.match(/github\.com\/([^/\s]+\/[^/\s]+)/i);
  if (m) return m[1];
  if (/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(s)) return s;
  return DEFAULT_REPO;
}

/** 解析实际目标架构：若在 Apple Silicon (M1–M4) 上误装了 Intel x64 版（经 Rosetta 2 转译运行），自动纠正为 arm64 原生架构 */
function resolveEffectiveArch(platform = process.platform, arch = process.arch, runningUnderARM64Translation = false) {
  if (platform === 'darwin' && (arch === 'arm64' || runningUnderARM64Translation)) return 'arm64';
  return arch;
}

/** 从 GitHub Release assets 中挑选最适合当前平台与芯片架构的安装包（Windows 优先 Setup .exe；macOS 自动区分 Apple Silicon arm64 与 Intel x64） */
function pickInstallerAsset(assets = [], platform = process.platform, arch = process.arch, runningUnderARM64Translation = false) {
  const effectiveArch = resolveEffectiveArch(platform, arch, runningUnderARM64Translation);
  const list = Array.isArray(assets) ? assets.filter((a) => a && a.browser_download_url && a.name) : [];
  if (platform === 'win32') {
    return (
      list.find((a) => /setup.*\.exe$/i.test(a.name)) ||
      list.find((a) => /\.exe$/i.test(a.name)) ||
      list.find((a) => /win.*\.zip$/i.test(a.name)) ||
      null
    );
  }
  if (platform === 'darwin') {
    const dmgs = list.filter((a) => /\.dmg$/i.test(a.name));
    if (dmgs.length) {
      if (effectiveArch === 'arm64') {
        return dmgs.find((a) => /arm64|universal/i.test(a.name)) || dmgs[0];
      }
      return dmgs.find((a) => /x64|intel|universal/i.test(a.name)) || dmgs.find((a) => !/arm64/i.test(a.name)) || dmgs[0];
    }
    return list.find((a) => /mac.*\.zip$/i.test(a.name)) || null;
  }
  return list.find((a) => /\.AppImage$/i.test(a.name)) || list.find((a) => /\.deb$/i.test(a.name)) || null;
}

/**
 * 检查 GitHub Releases 最新版本（自动走系统代理/梯子，零外部依赖，绝不因未签名崩溃）
 */
async function checkForUpdate({ currentVersion = '0.1.0', repo = DEFAULT_REPO, platform = process.platform, arch = process.arch, runningUnderARM64Translation = false, fetchFn = fetch } = {}) {
  const cleanRepo = normalizeRepo(repo);
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `ClipHive/${normalizeVersion(currentVersion)}`,
  };
  let release = null;
  const r = await fetchFn(`https://api.github.com/repos/${cleanRepo}/releases/latest`, { headers });
  if (r.ok) {
    release = await r.json();
  } else if (r.status === 404) {
    // 兜底查 /releases（兼容只有 pre-release 或刚创建仓库尚未发版的情况）
    const r2 = await fetchFn(`https://api.github.com/repos/${cleanRepo}/releases?per_page=5`, { headers }).catch(() => null);
    if (r2 && r2.ok) {
      const arr = await r2.json().catch(() => []);
      if (Array.isArray(arr) && arr.length) {
        release = arr.find((x) => !x.draft) || null;
      }
    }
    if (!release) {
      return {
        ok: true,
        repo: cleanRepo,
        currentVersion: normalizeVersion(currentVersion),
        latestVersion: normalizeVersion(currentVersion),
        hasUpdate: false,
        noReleaseYet: true,
        message: '当前已是最新版（云端仓库尚未发布更新包）',
      };
    }
  } else {
    throw new Error(`检查更新失败 (HTTP ${r.status})，请检查网络连接或稍后重试`);
  }

  const latestVersion = normalizeVersion(release.tag_name || release.name || currentVersion);
  const hasUpdate = compareVersions(latestVersion, currentVersion) > 0;
  const asset = pickInstallerAsset(release.assets, platform, arch, runningUnderARM64Translation);

  return {
    ok: true,
    repo: cleanRepo,
    currentVersion: normalizeVersion(currentVersion),
    latestVersion,
    hasUpdate,
    releaseName: String(release.name || `v${latestVersion}`).trim(),
    releaseNotes: String(release.body || '').trim(),
    publishedAt: release.published_at || '',
    releaseUrl: release.html_url || `https://github.com/${cleanRepo}/releases`,
    downloadUrl: asset ? asset.browser_download_url : '',
    assetName: asset ? asset.name : '',
    assetSize: asset ? Number(asset.size || 0) : 0,
    message: hasUpdate
      ? `发现新版本 v${latestVersion}（当前 v${normalizeVersion(currentVersion)}）`
      : `当前已是最新版本 v${normalizeVersion(currentVersion)}`,
  };
}

/**
 * 流式下载新版本安装包到软件私有 updates/ 目录，并实时回调百分比、已下载 MB 与下载速度
 */
async function downloadUpdate({ downloadUrl, assetName = '', version = '', dataDir, fetchFn = fetch, onProgress = () => {} }) {
  if (!downloadUrl || !/^https?:\/\//i.test(downloadUrl)) {
    throw new Error('该版本未附带可直接安装的安装包，请点击打开网页手动下载');
  }
  const safeName = String(assetName || `ClipHive-Setup-${normalizeVersion(version) || 'latest'}.exe`).replace(/[\\/:*?"<>|]/g, '_');
  const dir = path.join(dataDir, 'updates');
  fs.mkdirSync(dir, { recursive: true });
  const destFile = path.join(dir, safeName);
  const tmpFile = destFile + '.downloading';

  const r = await fetchFn(downloadUrl, { headers: { 'User-Agent': 'ClipHive-Updater' } });
  if (!r.ok) throw new Error(`下载新版安装包失败 (HTTP ${r.status})，请检查网络后重试`);

  const totalBytes = Number(r.headers && r.headers.get ? r.headers.get('content-length') : 0) || 0;
  const startedAt = Date.now();
  let downloaded = 0;
  let lastEmit = 0;

  const emit = (force = false) => {
    const now = Date.now();
    if (!force && now - lastEmit < 180) return;
    lastEmit = now;
    const elapsedSec = Math.max(0.2, (now - startedAt) / 1000);
    const speedMBs = Number(((downloaded / (1024 * 1024)) / elapsedSec).toFixed(2));
    const percent = totalBytes > 0 ? Math.min(99, Math.round((downloaded / totalBytes) * 100)) : 0;
    onProgress({
      stage: 'downloading',
      percent,
      downloadedBytes: downloaded,
      totalBytes,
      downloadedMB: Number((downloaded / (1024 * 1024)).toFixed(1)),
      totalMB: Number((totalBytes / (1024 * 1024)).toFixed(1)),
      speedMBs,
    });
  };

  if (r.body && typeof r.body.getReader === 'function') {
    const ws = fs.createWriteStream(tmpFile);
    const reader = r.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length) {
          ws.write(Buffer.from(value));
          downloaded += value.length;
          emit(false);
        }
      }
      await new Promise((resolve, reject) => {
        ws.on('finish', resolve);
        ws.on('error', reject);
        ws.end();
      });
    } catch (e) {
      try { ws.destroy(); } catch { /* ignore */ }
      try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch { /* ignore */ }
      throw e;
    }
  } else {
    const buf = Buffer.from(await r.arrayBuffer());
    downloaded = buf.length;
    fs.writeFileSync(tmpFile, buf);
  }

  if (downloaded < 1024) {
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch { /* ignore */ }
    throw new Error('下载的新版安装包文件异常（体积过小），请重试');
  }
  if (fs.existsSync(destFile)) {
    try { fs.unlinkSync(destFile); } catch { /* ignore */ }
  }
  fs.renameSync(tmpFile, destFile);
  onProgress({
    stage: 'ready',
    percent: 100,
    downloadedBytes: downloaded,
    totalBytes: totalBytes || downloaded,
    downloadedMB: Number((downloaded / (1024 * 1024)).toFixed(1)),
    totalMB: Number(((totalBytes || downloaded) / (1024 * 1024)).toFixed(1)),
    speedMBs: 0,
    file: destFile,
  });
  return { ok: true, file: destFile, bytes: downloaded };
}

module.exports = {
  DEFAULT_REPO,
  normalizeVersion,
  compareVersions,
  normalizeRepo,
  resolveEffectiveArch,
  pickInstallerAsset,
  checkForUpdate,
  downloadUpdate,
};
