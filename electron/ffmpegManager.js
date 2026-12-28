const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

/**
 * 固定版本的官方静态 FFmpeg 单文件下载清单（eugeneware/ffmpeg-static b6.1.1）
 * 附带官方 SHA-256 校验摘要，确保团队成员新电脑自动零配置就绪且防篡改/防损坏
 */
const FFMPEG_ASSETS = {
  'win32-x64': {
    url: 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-win32-x64.gz',
    sha256: '8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77',
  },
  'darwin-arm64': {
    url: 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-darwin-arm64.gz',
    sha256: '8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa',
  },
  'darwin-x64': {
    url: 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-darwin-x64.gz',
    sha256: '929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106',
  },
  'linux-x64': {
    url: 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-linux-x64.gz',
    sha256: 'bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa',
  },
};

let runtimeDataDir = '';
let cachedFfmpeg = null;
let cachedFfprobe = null;
let inflightInstall = null;

function binName(base, platform = process.platform) {
  return platform === 'win32' ? `${base}.exe` : base;
}

function setRuntimeDataDir(dir) {
  runtimeDataDir = String(dir || '').trim();
  cachedFfmpeg = null;
  cachedFfprobe = null;
}

function canRunBinary(bin) {
  try {
    const r = spawnSync(bin, ['-version'], { stdio: 'ignore', timeout: 4000, windowsHide: true });
    return r && !r.error && r.status === 0;
  } catch {
    return false;
  }
}

function privateBinPath(base, dataDir = runtimeDataDir, platform = process.platform) {
  if (!dataDir) return '';
  return path.join(dataDir, 'bin', binName(base, platform));
}

function findBinary(base, dataDir = runtimeDataDir) {
  // 1. 优先检查软件私有 bin 目录
  const priv = privateBinPath(base, dataDir);
  if (priv && fs.existsSync(priv)) {
    try {
      if (fs.statSync(priv).size > 200000) return { path: priv, source: 'builtin' };
    } catch { /* ignore */ }
  }
  // 2. 检查系统 PATH
  if (canRunBinary(base)) return { path: base, source: 'system' };
  // 3. 检查常见安装路径（macOS Homebrew / Windows 常见目录）
  const extras = process.platform === 'darwin'
    ? [`/opt/homebrew/bin/${base}`, `/usr/local/bin/${base}`]
    : process.platform === 'win32'
      ? [
        path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', `${base}.exe`),
        `C:\\ffmpeg\\bin\\${base}.exe`,
      ]
      : [`/usr/bin/${base}`, `/usr/local/bin/${base}`];
  for (const p of extras) {
    if (p && fs.existsSync(p) && canRunBinary(p)) return { path: p, source: 'system' };
  }
  return { path: '', source: 'none' };
}

function findFfmpeg(dataDir = runtimeDataDir) {
  if (cachedFfmpeg && cachedFfmpeg.path) {
    if (cachedFfmpeg.source === 'system' || fs.existsSync(cachedFfmpeg.path)) return cachedFfmpeg;
  }
  const found = findBinary('ffmpeg', dataDir);
  if (found.path) cachedFfmpeg = found;
  return found;
}

function findFfprobe(dataDir = runtimeDataDir) {
  if (cachedFfprobe && cachedFfprobe.path) {
    if (cachedFfprobe.source === 'system' || fs.existsSync(cachedFfprobe.path)) return cachedFfprobe;
  }
  const found = findBinary('ffprobe', dataDir);
  if (found.path) cachedFfprobe = found;
  return found;
}

function getFfmpegBin(dataDir = runtimeDataDir) {
  const f = findFfmpeg(dataDir);
  return f.path || 'ffmpeg';
}

function getFfprobeBin(dataDir = runtimeDataDir) {
  const f = findFfprobe(dataDir);
  return f.path || '';
}

function selectAssetSpec(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') return FFMPEG_ASSETS['win32-x64'];
  if (platform === 'darwin') return arch === 'arm64' ? FFMPEG_ASSETS['darwin-arm64'] : FFMPEG_ASSETS['darwin-x64'];
  return FFMPEG_ASSETS['linux-x64'];
}

/** 自动下载并校验官方静态 FFmpeg 单文件到 dataDir/bin/，团队成员零配置开箱即用 */
async function installPrivateFfmpeg(dataDir = runtimeDataDir, fetchFn = fetch, { platform = process.platform, arch = process.arch } = {}) {
  if (!dataDir) throw new Error('未指定数据目录');
  const existing = findFfmpeg(dataDir);
  if (existing.path) return { ok: true, path: existing.path, source: existing.source, alreadyInstalled: true };
  if (inflightInstall) return inflightInstall;

  const spec = selectAssetSpec(platform, arch);
  if (!spec) throw new Error(`暂不支持当前系统架构 (${platform}-${arch}) 自动安装 FFmpeg`);

  inflightInstall = (async () => {
    const dest = privateBinPath('ffmpeg', dataDir, platform);
    const tmp = dest + '.downloading';
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try {
      const r = await fetchFn(spec.url, { headers: { 'User-Agent': 'ClipHive-FFmpeg-Setup' } });
      if (!r || !r.ok) throw new Error(`下载 FFmpeg 失败 (HTTP ${r ? r.status : 'unknown'})`);
      const gzBuf = Buffer.from(await r.arrayBuffer());
      const actualHash = crypto.createHash('sha256').update(gzBuf).digest('hex');
      if (spec.sha256 && actualHash !== spec.sha256) {
        throw new Error('FFmpeg 安装包完整性校验未通过（SHA-256 不匹配），已丢弃');
      }
      const binBuf = zlib.gunzipSync(gzBuf);
      if (binBuf.length < 5 * 1024 * 1024) throw new Error('解压后的 FFmpeg 文件异常偏小');
      fs.writeFileSync(tmp, binBuf);
      if (platform !== 'win32') fs.chmodSync(tmp, 0o755);
      try {
        fs.renameSync(tmp, dest);
      } catch {
        fs.copyFileSync(tmp, dest);
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      }
      cachedFfmpeg = { path: dest, source: 'builtin' };
      return { ok: true, path: dest, source: 'builtin', sizeMB: Number((binBuf.length / (1024 * 1024)).toFixed(1)) };
    } catch (e) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw e;
    } finally {
      inflightInstall = null;
    }
  })();
  return inflightInstall;
}

async function ensureFfmpeg(dataDir = runtimeDataDir, fetchFn = fetch, opts = {}) {
  const f = findFfmpeg(dataDir);
  if (f.path) return f.path;
  const r = await installPrivateFfmpeg(dataDir, fetchFn, opts);
  return r.path;
}

/** 从 `ffmpeg -i <file>` 的 stderr 文本解析分辨率、编码、时长和音轨（无独立 ffprobe 时的可靠兜底） */
function parseFfmpegProbeStderr(stderr = '') {
  const text = String(stderr || '');
  const durM = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
  const duration = durM ? (Number(durM[1]) * 3600 + Number(durM[2]) * 60 + Number(durM[3])) : 0;
  const vidLine = text.split(/\r?\n/).find((l) => /Stream\s+#\d+:\d+.*Video:/i.test(l)) || '';
  if (!vidLine) return null;
  const codecM = vidLine.match(/Video:\s*([a-z0-9_]+)/i);
  const resM = vidLine.match(/\b(\d{2,5})x(\d{2,5})\b/);
  if (!resM) return null;
  const width = Number(resM[1]) || 0;
  const height = Number(resM[2]) || 0;
  if (!width || !height) return null;
  const hasAudio = /Stream\s+#\d+:\d+.*Audio:/i.test(text);
  return {
    width,
    height,
    codec: (codecM && codecM[1] || '').toLowerCase(),
    hasAudio,
    duration,
  };
}

module.exports = {
  FFMPEG_ASSETS,
  setRuntimeDataDir,
  findFfmpeg,
  findFfprobe,
  getFfmpegBin,
  getFfprobeBin,
  selectAssetSpec,
  installPrivateFfmpeg,
  ensureFfmpeg,
  parseFfmpegProbeStderr,
};
