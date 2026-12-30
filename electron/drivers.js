const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const ffmpegMgr = require('./ffmpegManager');
const postProcess = require('./postProcess');
const { CHALLENGE_PROBE_SCRIPT } = require('./antiRisk');
const { enrichVideoPromptWithDialogue } = require('./dialoguePrompt');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const resolveFfmpeg = (bin) => (bin && bin !== 'ffmpeg' ? bin : ffmpegMgr.getFfmpegBin());
const resolveFfprobe = (bin) => (bin && bin !== 'ffprobe' ? bin : ffmpegMgr.getFfprobeBin());

/** 演示驱动：不连任何网站，模拟耗时、偶发失败，用于跑通整条队列与质检流程 */
const demoDriver = {
  async generate({ account, stage, shot, dataDir }) {
    await sleep(1500 + Math.random() * 2500);
    const r = Math.random();
    if (r < 0.08) return { ok: false, code: 'NO_CREDITS', message: '模拟：额度不足' };
    if (r < 0.12) return { ok: false, code: 'CAPTCHA', message: '模拟：出现人机验证' };
    const dir = path.join(dataDir, 'assets'); fs.mkdirSync(dir, { recursive: true });
    const ext = stage === 'image' ? 'svg' : 'txt';
    const file = path.join(dir, `${shot.id}_${stage}_${Date.now()}.${ext}`);
    if (stage === 'image') {
      const hue = Math.floor(Math.random() * 360);
      fs.writeFileSync(file, `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="100%" height="100%" fill="hsl(${hue},60%,25%)"/><text x="30" y="60" fill="#fff" font-size="26">镜头 ${shot.index} 示意图</text><text x="30" y="100" fill="#9ff" font-size="16">${account.platform}</text></svg>`);
      return { ok: true, file };
    } else {
      fs.writeFileSync(file, `demo video for shot ${shot.index} via ${account.platform}\nsourceImage: ${shot.sourceImage || '(none)'}\nvoiceover: ${shot.voiceover}`);
      const tailFrameFile = path.join(dir, `${shot.id}_tail_${Date.now()}.svg`);
      fs.writeFileSync(tailFrameFile, `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="100%" height="100%" fill="#162447"/><text x="30" y="60" fill="#19d3ff" font-size="24">镜头 ${shot.index} 尾帧（供下段续写）</text><text x="30" y="105" fill="#fff" font-size="16">${account.platform}</text></svg>`);
      return { ok: true, file, tailFrameFile };
    }
  },
  async compose({ project, dataDir }) {
    const file = path.join(dataDir, 'assets', `${project.id}_final.txt`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `demo final cut of ${project.title}`);
    return file;
  },
};

/** 用 ffmpeg -i 解析视频元数据（无独立 ffprobe 时的兜底方案） */
function probeClipViaFfmpeg(file, ffmpegBin) {
  return new Promise((resolve) => {
    try {
      const p = spawn(resolveFfmpeg(ffmpegBin), ['-hide_banner', '-i', file], { windowsHide: true });
      let err = '';
      p.stderr.on('data', (c) => { if (err.length < 16000) err += c; });
      p.on('error', () => resolve(null));
      p.on('close', () => resolve(ffmpegMgr.parseFfmpegProbeStderr(err)));
    } catch { resolve(null); }
  });
}

/** 探测单个视频片段的流参数（分辨率、编码、时长、是否含音轨） */
function probeClipMeta(file, ffprobeBin = 'ffprobe', ffmpegBin = 'ffmpeg') {
  const probeExe = resolveFfprobe(ffprobeBin);
  if (!probeExe) return probeClipViaFfmpeg(file, ffmpegBin);
  return new Promise((resolve) => {
    try {
      const p = spawn(probeExe, ['-v', 'error', '-show_entries', 'stream=width,height,codec_type,codec_name:format=duration', '-of', 'json', file], { windowsHide: true });
      let out = '';
      p.stdout.on('data', (c) => (out += c));
      p.on('error', () => probeClipViaFfmpeg(file, ffmpegBin).then(resolve));
      p.on('close', (code) => {
        if (code !== 0) return probeClipViaFfmpeg(file, ffmpegBin).then(resolve);
        try {
          const j = JSON.parse(out);
          const streams = j.streams || [];
          const v = streams.find((s) => s.codec_type === 'video' && s.width > 0 && s.height > 0);
          const a = streams.find((s) => s.codec_type === 'audio');
          const dur = Number(j.format && j.format.duration) || 0;
          resolve(v ? { width: v.width, height: v.height, codec: v.codec_name || '', hasAudio: !!a, duration: dur } : null);
        } catch { probeClipViaFfmpeg(file, ffmpegBin).then(resolve); }
      });
    } catch { probeClipViaFfmpeg(file, ffmpegBin).then(resolve); }
  });
}

function runFfmpeg(args, ffmpegBin = 'ffmpeg') {
  return new Promise((resolve, reject) => {
    const exe = resolveFfmpeg(ffmpegBin);
    const p = spawn(exe, args, { windowsHide: true });
    let err = '';
    p.stderr.on('data', (c) => { if (err.length < 2000) err += c; });
    p.on('error', (e) => {
      if (e && e.code === 'ENOENT') {
        reject(new Error('未找到视频处理组件 FFmpeg（请保持联网让软件自动下载内置组件，或安装 FFmpeg 后重试）'));
      } else {
        reject(e);
      }
    });
    p.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`ffmpeg exit ${c}: ${err.slice(-260)}`))));
  });
}

/** 归一化重编码拼片：统一分辨率/帧率/像素格式与音轨，彻底杜绝跨镜头或跨平台拼片花屏、黑屏与音画不同步 */
async function ffmpegConcatNormalized(files, metas, out, ffmpegBin = 'ffmpeg') {
  const first = metas.find(Boolean) || { width: 1280, height: 720 };
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  const W = even(first.width || 1280);
  const H = even(first.height || 720);
  const anyAudio = metas.some((m) => m && m.hasAudio);

  const args = ['-y'];
  for (const f of files) args.push('-i', f);

  const filters = [];
  const concatInputs = [];
  for (let i = 0; i < files.length; i++) {
    const m = metas[i] || {};
    filters.push(`[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=30,format=yuv420p,setpts=PTS-STARTPTS[v${i}]`);
    if (anyAudio) {
      if (m.hasAudio) {
        filters.push(`[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[a${i}]`);
      } else {
        const dur = Math.max(0.5, Number(m.duration) || 5).toFixed(3);
        filters.push(`anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=${dur},asetpts=PTS-STARTPTS[a${i}]`);
      }
      concatInputs.push(`[v${i}][a${i}]`);
    } else {
      concatInputs.push(`[v${i}]`);
    }
  }
  if (anyAudio) {
    filters.push(`${concatInputs.join('')}concat=n=${files.length}:v=1:a=1[vout][aout]`);
  } else {
    filters.push(`${concatInputs.join('')}concat=n=${files.length}:v=1:a=0[vout]`);
  }

  args.push('-filter_complex', filters.join(';'), '-map', '[vout]');
  if (anyAudio) args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '192k');
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out);

  await runFfmpeg(args, ffmpegBin);
  return out;
}

/** FFmpeg 智能拼片：单段直拷；多段一律强制归一化重编码（统一时间基/帧率/SPS-PPS/48kHz音轨），彻底杜绝跨平台或同分辨率不同时间基导致的画面卡死成静图与时长暴涨！ */
async function ffmpegConcat(files, out, ffmpegBin = 'ffmpeg', ffprobeBin = 'ffprobe') {
  if (!files || !files.length) throw new Error('没有可拼接的视频片段');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (files.length === 1) {
    fs.copyFileSync(files[0], out);
    return out;
  }

  const metas = await Promise.all(files.map((f) => probeClipMeta(f, ffprobeBin)));
  return ffmpegConcatNormalized(files, metas, out, ffmpegBin);
}

/** 抓取单帧 64x36 灰度原始像素用于零成本运动量对比 */
function grabGrayFrame(file, sec, ffmpegBin = 'ffmpeg') {
  return new Promise((resolve) => {
    try {
      const p = spawn(resolveFfmpeg(ffmpegBin), ['-v', 'error', '-ss', String(Math.max(0, sec).toFixed(2)), '-i', file, '-vframes', '1', '-vf', 'scale=64:36,format=gray', '-f', 'rawvideo', 'pipe:1'], { windowsHide: true });
      const chunks = [];
      p.stdout.on('data', (c) => chunks.push(c));
      p.on('error', () => resolve(null));
      p.on('close', (code) => {
        if (code !== 0) return resolve(null);
        const buf = Buffer.concat(chunks);
        resolve(buf.length >= 64 * 36 ? buf.subarray(0, 64 * 36) : null);
      });
    } catch { resolve(null); }
  });
}

function meanAbsDiff(a, b) {
  const n = Math.min(a.length, b.length);
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs(a[i] - b[i]);
  return sum / n;
}

/** 零成本生成 2x2 人物与动作高清四宫格对比图（左上=基准人物原图，右上/左下/右下=本镜头15%/50%/85%帧，960x720 仅 ~80KB，0.4 秒完成） */
async function buildComparisonGrid({ anchorImage = '', videoFile, durationSec = 5, outImage, ffmpegBin = 'ffmpeg' }) {
  if (!videoFile || !fs.existsSync(videoFile)) return '';
  fs.mkdirSync(path.dirname(outImage), { recursive: true });
  const dur = Math.max(1.5, Number(durationSec) || 5);
  const t1 = (dur * 0.15).toFixed(2);
  const t2 = (dur * 0.5).toFixed(2);
  const t3 = (dur * 0.85).toFixed(2);
  const hasAnchor = !!(anchorImage && fs.existsSync(anchorImage));
  const cell = 'scale=480:360:force_original_aspect_ratio=decrease,pad=480:360:(ow-iw)/2:(oh-ih)/2:black,setsar=1';

  const args = ['-y'];
  if (hasAnchor) {
    args.push('-i', anchorImage);
  } else {
    args.push('-ss', '0.10', '-i', videoFile);
  }
  args.push(
    '-ss', t1, '-i', videoFile,
    '-ss', t2, '-i', videoFile,
    '-ss', t3, '-i', videoFile,
    '-filter_complex',
    `[0:v]${cell}[p0];[1:v]${cell}[p1];[2:v]${cell}[p2];[3:v]${cell}[p3];[p0][p1][p2][p3]xstack=inputs=4:layout=0_0|w0_0|0_h0|w0_h0[out]`,
    '-map', '[out]',
    '-frames:v', '1',
    '-q:v', '4',
    outImage
  );
  try {
    await runFfmpeg(args, ffmpegBin);
    return fs.existsSync(outImage) ? outImage : '';
  } catch {
    return '';
  }
}

/** 极速压缩整段审片预览视频（360p / 6fps / 静音，<0.8秒完成，8秒短片仅 ~300KB，专供 Gemini 原生看整段视频抓穿帮/倒走/悬空） */
/** 极速压缩整段爆款参考视频（480p / 8fps / 保留清晰音频，<12MB，供 Gemini 原生逐镜反推 90%+ 还原提示词） */
async function buildReversePromptVideo({ videoFile, outVideo, ffmpegBin = 'ffmpeg' }) {
  if (!videoFile || !fs.existsSync(videoFile)) throw new Error('参考视频文件不存在');
  fs.mkdirSync(path.dirname(outVideo), { recursive: true });
  await runFfmpeg([
    '-y', '-i', videoFile,
    '-vf', "scale='if(gt(iw,ih),min(854,iw),-2)':'if(gt(iw,ih),-2,min(480,ih))',scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=8",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '48k', '-ac', '1',
    '-movflags', '+faststart',
    outVideo,
  ], ffmpegBin);
  if (!fs.existsSync(outVideo) || fs.statSync(outVideo).size < 2000) {
    throw new Error('压缩参考视频失败');
  }
  return outVideo;
}

async function buildQcVideoPreview({ videoFile, outVideo, ffmpegBin = 'ffmpeg' }) {
  if (!videoFile || !fs.existsSync(videoFile)) return '';
  fs.mkdirSync(path.dirname(outVideo), { recursive: true });
  try {
    await runFfmpeg([
      '-y', '-i', videoFile,
      '-vf', "scale='if(gt(iw,ih),min(640,iw),-2)':'if(gt(iw,ih),-2,min(360,ih))',scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=6",
      '-an',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '32', '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      outVideo,
    ], ffmpegBin);
    return fs.existsSync(outVideo) && fs.statSync(outVideo).size > 4000 ? outVideo : '';
  } catch {
    return '';
  }
}

/** 零成本静止假动画检测：对比首/中/尾 3 帧像素变化量，自动拦截“有声音但画面几乎静止/仅轻微噪点闪烁的假动态视频” */
async function checkVideoMotion(file, durationSec, { minDiff = 2.4, ffmpegBin = 'ffmpeg' } = {}) {
  if (!durationSec || durationSec < 1.5) return { ok: true, isStatic: false, diff: null, skipped: true };
  const [f1, f2, f3] = await Promise.all([
    grabGrayFrame(file, durationSec * 0.15, ffmpegBin),
    grabGrayFrame(file, durationSec * 0.5, ffmpegBin),
    grabGrayFrame(file, durationSec * 0.85, ffmpegBin),
  ]);
  if (!f1 || !f2 || !f3) return { ok: true, isStatic: false, diff: null, skipped: true };
  const maxDiff = Math.max(meanAbsDiff(f1, f2), meanAbsDiff(f2, f3), meanAbsDiff(f1, f3));
  const diff = Number(maxDiff.toFixed(2));
  const isStatic = maxDiff < minDiff;
  return { ok: !isStatic, isStatic, diff };
}

/** FFmpeg 截取视频第 0.05s 高清首帧（专供 AI 视觉审片精准捕捉 0.01s 领口/人脸闪现穿帮） */
function extractStartFrame(videoFile, outImage, ffmpegBin = 'ffmpeg') {
  return new Promise((resolve) => {
    try {
      fs.mkdirSync(path.dirname(outImage), { recursive: true });
      const p = spawn(resolveFfmpeg(ffmpegBin), ['-y', '-ss', '0.05', '-i', videoFile, '-vframes', '1', '-q:v', '2', outImage], { windowsHide: true });
      p.on('error', () => resolve(''));
      p.on('close', (c) => resolve(c === 0 && fs.existsSync(outImage) && fs.statSync(outImage).size > 2000 ? outImage : ''));
    } catch {
      resolve('');
    }
  });
}

/** FFmpeg 截取视频最后一帧高清尾帧（供下一段尾帧续写使用） */
function extractTailFrame(videoFile, outImage, ffmpegBin = 'ffmpeg') {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(outImage), { recursive: true });
    const p = spawn(resolveFfmpeg(ffmpegBin), ['-y', '-sseof', '-0.15', '-i', videoFile, '-vframes', '1', '-q:v', '2', outImage], { windowsHide: true });
    p.on('error', reject);
    p.on('close', (c) => (c === 0 && fs.existsSync(outImage) ? resolve(outImage) : reject(new Error('ffmpeg tail frame exit ' + c))));
  });
}

/** FFprobe / FFmpeg 自动技术质检：校验文件大小、视频流宽高与有效时长（损坏/空文件返回 ok:false 自动重试） */
async function autoProbeMedia(file, stage, ffprobeBin = 'ffprobe', ffmpegBin = 'ffmpeg') {
  try {
    const st = fs.statSync(file);
    if (st.size < (stage === 'video' ? 20000 : 1000)) {
      return { ok: false, reason: '文件过小或损坏' };
    }
    if (stage !== 'video' || !/\.mp4|\.webm|\.mov$/i.test(file)) return { ok: true };
    const meta = await probeClipMeta(file, ffprobeBin, ffmpegBin);
    if (!meta) {
      // 无 ffprobe 且无 ffmpeg 时按文件大小放行；若本机确有可用工具却完全解不出视频流则判定损坏
      const hasTool = Boolean(resolveFfprobe(ffprobeBin) || ffmpegMgr.findFfmpeg().path);
      return hasTool ? { ok: false, reason: '视频文件无法解码（已损坏）' } : { ok: true };
    }
    if (!meta.width || !meta.height || meta.duration < 1.5) {
      return { ok: false, reason: `视频流异常或时长过短(${(meta.duration || 0).toFixed(1)}s)` };
    }
    return { ok: true, duration: meta.duration, width: meta.width, height: meta.height };
  } catch {
    return { ok: false, reason: '文件不存在' };
  }
}

/** 失败时采集页面按钮与正文摘要快照（参考火狐多账户管理排错设计），方便 1 分钟定位平台改版或报错 */
async function capturePageSnapshot(win) {
  if (!win || win.isDestroyed()) return '';
  try {
    const snap = await win.webContents.executeJavaScript(`(() => {
      const btns = Array.from(document.querySelectorAll('button, [role="button"], [role="tab"]'))
        .filter((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
        .map((b) => (b.getAttribute('aria-label') || b.innerText || '').replace(/\\s+/g, ' ').trim())
        .filter(Boolean)
        .slice(0, 20);
      const vids = Array.from(document.querySelectorAll('video')).map((v) => ({
        src: (v.currentSrc || v.src || ((v.querySelector('source') || {}).src) || '').slice(0, 120),
        dur: Number.isFinite(v.duration) ? Number(v.duration.toFixed(1)) : -1,
        w: v.videoWidth || 0,
        h: v.videoHeight || 0,
      })).slice(0, 6);
      const txt = (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').trim().slice(-260);
      return { url: location.href, buttons: btns, vids, tailText: txt };
    })()`);
    const vStr = snap.vids && snap.vids.length ? `\n页面视频(${snap.vids.length}): ${snap.vids.map((v) => `[${v.w}x${v.h} ${v.dur}s] ${v.src}`).join(' | ')}` : '';
    return `页面URL: ${snap.url}${vStr}\n可见按钮(${snap.buttons.length}): ${snap.buttons.join(' | ')}\n页面摘要: ${snap.tailText}`;
  } catch {
    return '';
  }
}

function moveFileSafe(src, dest) {
  if (!src || !fs.existsSync(src)) return null;
  if (path.resolve(src) === path.resolve(dest)) return dest;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch {
    fs.copyFileSync(src, dest);
    try { fs.unlinkSync(src); } catch { /* ignore */ }
  }
  return dest;
}

function sanitizeFolderSegment(rawName) {
  const cleaned = String(rawName || '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\.+/g, (m) => (m.length > 1 ? '_' : m))
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 120);
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'output';
}

/** 若本次成片附带 .srt 字幕或硬烧录字幕版，自动归档至同名子文件夹（单成片无字幕则留在 exports 根目录；严防路径穿越） */
function bundleComposeOutputs({ finalFile, subtitleFile = null, burnedVideoFile = null, safeTitle, exportsDir }) {
  const hasSrt = Boolean(subtitleFile && fs.existsSync(subtitleFile));
  const hasBurned = Boolean(burnedVideoFile && fs.existsSync(burnedVideoFile));
  if (!hasSrt && !hasBurned) {
    return {
      finalFile,
      subtitleFile: null,
      burnedVideoFile: null,
      bundledDir: null,
    };
  }
  const folderName = sanitizeFolderSegment(safeTitle || (finalFile ? path.parse(finalFile).name : 'output'));
  const rootAbs = path.resolve(exportsDir);
  const bundleDir = path.resolve(rootAbs, folderName);
  if (!bundleDir.startsWith(rootAbs + path.sep)) {
    throw new Error('归档目录路径校验失败');
  }
  fs.mkdirSync(bundleDir, { recursive: true });
  const movedFinal = finalFile && fs.existsSync(finalFile)
    ? moveFileSafe(finalFile, path.join(bundleDir, path.basename(finalFile)))
    : finalFile;
  const movedSrt = hasSrt
    ? moveFileSafe(subtitleFile, path.join(bundleDir, path.basename(subtitleFile)))
    : null;
  const movedBurned = hasBurned
    ? moveFileSafe(burnedVideoFile, path.join(bundleDir, path.basename(burnedVideoFile)))
    : null;
  return {
    finalFile: movedFinal,
    subtitleFile: movedSrt,
    burnedVideoFile: movedBurned,
    bundledDir: bundleDir,
  };
}

/** 真实驱动：由 main 进程注入各平台网页适配器（adapters/*.js）。 */
function makeRealDriver(adapters, openAccountWindow, { ensureFfmpegFn = null, alignSubtitlesFn = null, onWindowRelease = null } = {}) {
  return {
    async generate({ account, project = null, stage, shot, dataDir, aspectRatio = '9:16', langCode = '', showWindow = false, onStep = () => {}, isCancelled = () => false }) {
      const ad = adapters[account.platform];
      if (!ad) return { ok: false, code: 'ERROR', message: '适配器未实现' };
      const win = await openAccountWindow(account, { show: !!showWindow });
      if (isCancelled()) {
        try { onWindowRelease && onWindowRelease(account, win); } catch { /* ignore */ }
        return { ok: false, code: 'CANCELLED', message: '任务已取消' };
      }
      // 全 6 大视频平台统一自动注入原语种台词原文（仅生成副本发给适配器，不污染原 shot 状态；英文受众正常说英文、非英文语种锁死原语种防说回英文）
      const effectiveShot = stage === 'video'
        ? { ...shot, videoPrompt: enrichVideoPromptWithDialogue({ videoPrompt: shot.videoPrompt, voiceover: shot.voiceover, langCode }) }
        : shot;
      try {
        const res = await ad.generate({ win, account, project, stage, shot: effectiveShot, dataDir, aspectRatio, onStep, isCancelled });
        if (isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消' };
        if (!res.ok) {
          // 全 8 平台统一「遇人机验证即刻停手」安全网：若任意平台失败实因弹出 Cloudflare / reCAPTCHA / 滑块验证，自动升级为 CAPTCHA 立即休眠 30 分钟护号，绝不盲目连撞 3 次！
          if (res.code !== 'CAPTCHA' && res.code !== 'NO_CREDITS' && res.code !== 'POLICY_BLOCKED' && win && !win.isDestroyed()) {
            const ch = await win.webContents.executeJavaScript(CHALLENGE_PROBE_SCRIPT, true).catch(() => null);
            if (ch && ch.detected) {
              res.code = 'CAPTCHA';
              res.message = `平台触发人机安全验证（${ch.kind}），已立即停手并保护冷却该号，请点「打开窗口」手动验证一次`;
            }
          }
          res.pageSnapshot = await capturePageSnapshot(win);
          return res;
        }
        if (res.ok && res.file) {
          const qc = await autoProbeMedia(res.file, stage);
          if (!qc.ok) {
            return { ok: false, code: 'ERROR', message: '自动质检未通过：' + qc.reason, pageSnapshot: await capturePageSnapshot(win) };
          }
          // 二次兜底拦截 Muse 方形小玩偶加载动画（任何尺寸的 1:1 方形 <= 5.5s 都拦截，绝不让它混进质检台或传上云端）
          if (account.platform === 'muse' && stage === 'video' && qc.width && qc.height) {
            const maxDim = Math.max(qc.width, qc.height);
            const isSquare = Math.abs(qc.width - qc.height) / maxDim < 0.08;
            if (isSquare && (qc.duration <= 5.5 || maxDim <= 320)) {
              try { fs.unlinkSync(res.file); } catch { /* ignore */ }
              return { ok: false, code: 'ERROR', message: `拦截到 Muse 头像加载动画（${qc.width}x${qc.height}, ${qc.duration.toFixed(1)}s），已自动丢弃重拍`, pageSnapshot: await capturePageSnapshot(win) };
            }
          }
          // 零成本运动量质检：拦截平台偶发吐出的“完全静止不动的假动态视频”
          if (stage === 'video' && qc.duration) {
            const motion = await checkVideoMotion(res.file, qc.duration);
            if (motion.isStatic) {
              try { fs.unlinkSync(res.file); } catch { /* ignore */ }
              return { ok: false, code: 'ERROR', message: `检测到静止假动画（画面几乎未动，变化量 ${motion.diff}），已自动丢弃重拍`, pageSnapshot: await capturePageSnapshot(win) };
            }
            // 零成本并行生成：2x2 人物四宫格对比图 + 360p 6fps 极速审片小视频 + 0.05s 高清首帧截图（精准抓 0.01s 领口/五官穿帮）
            const ts = Date.now();
            const gridOut = path.join(dataDir, 'assets', `${shot.id}_grid_${ts}.jpg`);
            const qcVidOut = path.join(dataDir, 'assets', `${shot.id}_qcvid_${ts}.mp4`);
            const startOut = path.join(dataDir, 'assets', `${shot.id}_start_${ts}.jpg`);
            const [gridFile, qcVideoFile, startFrameFile] = await Promise.all([
              buildComparisonGrid({
                anchorImage: shot.anchorImage || shot.sourceImage || '',
                videoFile: res.file,
                durationSec: qc.duration,
                outImage: gridOut,
              }),
              buildQcVideoPreview({ videoFile: res.file, outVideo: qcVidOut }),
              extractStartFrame(res.file, startOut),
            ]);
            res.qcGridFile = gridFile;
            res.qcVideoFile = qcVideoFile;
            res.qcStartFrameFile = startFrameFile;
          }
        }
        if (res.ok && stage === 'video' && res.file && !res.tailFrameFile) {
          const tailOut = path.join(dataDir, 'assets', `${shot.id}_tail_${Date.now()}.jpg`);
          res.tailFrameFile = await extractTailFrame(res.file, tailOut).catch(() => '');
        }
        return res;
      } finally {
        try { onWindowRelease && onWindowRelease(account, win); } catch { /* ignore */ }
      }
    },
    async compose({ project, dataDir, settings = {}, log = () => {} }) {
      const safeTitle = String(project.title || 'output').replace(/[\\/:*?"<>|]/g, '_').replace(/\.+/g, (m) => (m.length > 1 ? '_' : m)).replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120) || 'output';
      const exportsRoot = path.resolve(dataDir, 'exports');
      fs.mkdirSync(exportsRoot, { recursive: true });
      const dMode = project.deliveryMode || (project.imageOnly || project.shots.every((s) => s.imageOnly) ? 'image_only' : 'final_video');

      // 1. 「🖼️ 仅出图」模式：单张直接输出，多张自动按 S01~SN 归档至同名文件夹
      if (dMode === 'image_only' || project.imageOnly || project.shots.every((s) => s.imageOnly)) {
        const imgs = project.shots
          .map((s) => ({ shot: s, ver: (s.versions || []).filter((v) => v.stage === 'image' && v.file).pop() }))
          .filter((x) => x.ver && x.ver.file && fs.existsSync(x.ver.file));
        if (!imgs.length) throw new Error('未找到可导出的图片成品');
        const safeImgExt = (f) => {
          const e = path.extname(String(f || '')).toLowerCase();
          return /^\.(?:png|jpe?g|webp|gif|bmp)$/.test(e) ? e : '.png';
        };
        if (imgs.length === 1) {
          const ext = safeImgExt(imgs[0].ver.file);
          const out = path.join(exportsRoot, `${safeTitle}${ext}`);
          fs.copyFileSync(imgs[0].ver.file, out);
          return { finalFile: out, exportedDir: null, exportedFiles: [out], deliveryMode: 'image_only', postProcessNotes: ['已导出单张高清首帧图'] };
        }
        const dir = path.resolve(exportsRoot, safeTitle);
        if (!dir.startsWith(exportsRoot + path.sep)) throw new Error('归档路径越界');
        fs.mkdirSync(dir, { recursive: true });
        const exportedFiles = [];
        for (const item of imgs) {
          const ext = safeImgExt(item.ver.file);
          const num = String(item.shot.index).padStart(2, '0');
          const dest = path.join(dir, `S${num}_镜头${item.shot.index}${ext}`);
          fs.copyFileSync(item.ver.file, dest);
          exportedFiles.push(dest);
        }
        return {
          finalFile: exportedFiles[0],
          exportedDir: dir,
          exportedFiles,
          deliveryMode: 'image_only',
          postProcessNotes: [`仅出图模式：已将 ${exportedFiles.length} 张高清首帧图按序归档至同名文件夹「${safeTitle}」`],
        };
      }

      const clips = project.shots.map((s) => ({
        shot: s,
        file: (s.versions || []).filter((v) => v.stage === 'video' && v.file).pop()?.file || '',
        voiceover: s.voiceover || '',
      })).filter((c) => c.file && fs.existsSync(c.file));
      if (!clips.length) throw new Error('未找到可导出的视频片段');

      // 2. 「🎞️ 仅出单镜」模式：零二次压制，直接把每镜无损原片按 S01~SN 归档至同名文件夹供剪映/PR 精剪！
      if (dMode === 'clips_only') {
        const dir = path.resolve(exportsRoot, safeTitle);
        if (!dir.startsWith(exportsRoot + path.sep)) throw new Error('归档路径越界');
        fs.mkdirSync(dir, { recursive: true });
        const exportedFiles = [];
        for (const c of clips) {
          const rawExt = path.extname(String(c.file || '')).toLowerCase();
          const ext = /^\.(?:mp4|mov|webm|mkv|m4v)$/.test(rawExt) ? rawExt : '.mp4';
          const num = String(c.shot.index).padStart(2, '0');
          const dest = path.join(dir, `S${num}_镜头${c.shot.index}${ext}`);
          fs.copyFileSync(c.file, dest);
          exportedFiles.push(dest);
        }
        return {
          finalFile: exportedFiles[0],
          exportedDir: dir,
          exportedFiles,
          deliveryMode: 'clips_only',
          postProcessNotes: [`仅出单镜模式（未拼片、零二次压缩）：已无损归档 ${exportedFiles.length} 个分镜原片至文件夹「${safeTitle}」，可直接拖入剪映/PR 精剪`],
        };
      }

      // 3. 「🎬 完整成片」模式：正常 FFmpeg 拼片 + 去气口 + 字幕归档
      const files = clips.map((c) => c.file);
      const out = path.join(exportsRoot, `${safeTitle}.mp4`);
      const wantTrim = Boolean(settings && settings.trimBreath);
      const subMode = settings && ['srt', 'dual'].includes(settings.subtitleMode) ? settings.subtitleMode : 'off';
      if ((files.length > 1 || wantTrim || subMode !== 'off') && ensureFfmpegFn) {
        await ensureFfmpegFn().catch(() => {});
      }
      if (!wantTrim && subMode === 'off') {
        const merged = await ffmpegConcat(files, out);
        return { finalFile: merged, exportedDir: null, exportedFiles: [merged], deliveryMode: 'final_video', postProcessNotes: [] };
      }
      const ppRes = await postProcess.composeWithPostProcess({
        clips,
        outFile: out,
        options: { trimBreath: wantTrim, subtitleMode: subMode },
        dataDir,
        concatFn: (clipFiles, dest) => ffmpegConcat(clipFiles, dest),
        alignFn: alignSubtitlesFn,
        log,
      });
      const srtItem = ppRes.extras.find((x) => x.kind === 'srt');
      const burnedItem = ppRes.extras.find((x) => x.kind === 'burned');
      const bundled = bundleComposeOutputs({
        finalFile: ppRes.finalFile,
        subtitleFile: srtItem ? srtItem.file : null,
        burnedVideoFile: burnedItem ? burnedItem.file : null,
        safeTitle,
        exportsDir: exportsRoot,
      });
      const notes = [...(ppRes.notes || [])];
      if (bundled.bundledDir) {
        notes.push(`已自动归档至同名文件夹「${path.basename(bundled.bundledDir)}」`);
      }
      return {
        finalFile: bundled.finalFile,
        subtitleFile: bundled.subtitleFile,
        burnedVideoFile: bundled.burnedVideoFile,
        bundledDir: bundled.bundledDir,
        exportedDir: bundled.bundledDir || null,
        exportedFiles: [bundled.finalFile, bundled.subtitleFile, bundled.burnedVideoFile].filter(Boolean),
        deliveryMode: 'final_video',
        postProcessNotes: notes,
      };
    },
  };
}

module.exports = { demoDriver, makeRealDriver, bundleComposeOutputs, ffmpegConcat, extractTailFrame, autoProbeMedia, checkVideoMotion, buildComparisonGrid, buildQcVideoPreview, buildReversePromptVideo, probeClipMeta };
