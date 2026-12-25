const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const ffmpegMgr = require('./ffmpegManager');

/**
 * 口播成片后处理（借鉴 FlowCue 的拼片后处理思路，针对 ClipHive 全链路重写）：
 *  1. ✂️ 去气口紧凑拼片：用 FFmpeg silencedetect 零成本裁掉每段头尾的无效静音（带 SHA-256 缓存）
 *  2. 📝 自动字幕：以「老板定稿台词」为准做逐段时间轴对齐 → 防闪烁 .srt；可选再硬烧录一份字幕版
 *  任何一步失败都只降级、绝不影响主成片交付。
 */

const resolveBin = (bin) => (bin && bin !== 'ffmpeg' ? bin : ffmpegMgr.getFfmpegBin());

/** 运行 ffmpeg 并完整收集 stderr（不因非 0 退出码抛错，由调用方判断） */
function runCapture(args, ffmpegBin = 'ffmpeg', { cwd } = {}) {
  return new Promise((resolve, reject) => {
    let stderr = '';
    let p;
    try {
      p = spawn(resolveBin(ffmpegBin), args, { windowsHide: true, cwd });
    } catch (e) { return reject(e); }
    p.stderr.on('data', (c) => { if (stderr.length < 400000) stderr += c; });
    p.on('error', (e) => reject(e));
    p.on('close', (code) => resolve({ code, stderr }));
  });
}

// ───────────────────────── 字幕文本与 SRT ─────────────────────────

function formatSrtTime(sec) {
  let ms = Math.max(0, Math.round(Number(sec || 0) * 1000));
  const h = Math.floor(ms / 3600000); ms %= 3600000;
  const m = Math.floor(ms / 60000); ms %= 60000;
  const s = Math.floor(ms / 1000); ms %= 1000;
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(h)}:${p2(m)}:${p2(s)},${String(ms).padStart(3, '0')}`;
}

/** 防闪烁：相邻字幕时间重叠时把前一条的结束时间收到后一条的开始，并保证每条至少 0.3 秒 */
function buildSrt(items) {
  const list = (Array.isArray(items) ? items : [])
    .map((i) => ({ start: Number(i.start), end: Number(i.end), text: String(i.text || '').trim() }))
    .filter((i) => i.text && Number.isFinite(i.start) && Number.isFinite(i.end))
    .sort((a, b) => a.start - b.start);
  for (let i = 0; i < list.length; i++) {
    if (list[i].end - list[i].start < 0.3) list[i].end = list[i].start + 0.3;
    if (i > 0 && list[i].start < list[i - 1].end) {
      list[i - 1].end = Math.max(list[i - 1].start + 0.1, list[i].start);
    }
  }
  return list.map((c, idx) => `${idx + 1}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\n${c.text}\n`).join('\n');
}

const hasCjk = (s) => /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(String(s || ''));

/** 按标点切句，再按字数折行成适合屏幕的字幕行（CJK 按字，拉丁文按词） */
function splitSubtitleText(text, maxLatin = 34) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return [];
  const sentences = raw.split(/(?<=[.!?;:。！？；：…])\s*/).map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const sent of sentences.length ? sentences : [raw]) {
    if (hasCjk(sent)) {
      const max = Math.max(8, Math.round(maxLatin * 0.5));
      for (let i = 0; i < sent.length; i += max) out.push(sent.slice(i, i + max));
    } else {
      let cur = '';
      for (const w of sent.split(' ')) {
        if (cur && (cur + ' ' + w).length > maxLatin) { out.push(cur); cur = w; }
        else cur = cur ? `${cur} ${w}` : w;
      }
      if (cur) out.push(cur);
    }
  }
  return out.filter(Boolean);
}

/** 无需 AI 的兜底：按字数比例把台词均分到 [startSec, endSec] */
function estimateAlign(text, startSec, endSec, maxLatin = 34) {
  const lines = splitSubtitleText(text, maxLatin);
  if (!lines.length) return [];
  const total = Math.max(0.6, endSec - startSec);
  const weights = lines.map((l) => Math.max(1, l.replace(/\s/g, '').length));
  const sum = weights.reduce((a, b) => a + b, 0);
  let t = startSec;
  return lines.map((l, i) => {
    const dur = (weights[i] / sum) * total;
    const item = { start: t, end: t + dur, text: l };
    t += dur;
    return item;
  });
}

const normText = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** 校验 AI 返回的对齐结果：文字必须来自原稿、时间轴单调且落在片内 */
function validateAlignment(scriptText, items, duration) {
  if (!Array.isArray(items) || !items.length) return false;
  const sn = normText(scriptText);
  if (!sn) return false;
  let prevEnd = -1;
  let covered = 0;
  let inScript = 0;
  for (const it of items) {
    const st = Number(it.start); const en = Number(it.end);
    if (!Number.isFinite(st) || !Number.isFinite(en) || en <= st) return false;
    if (st < prevEnd - 0.25) return false;
    if (duration && st > duration + 0.5) return false;
    prevEnd = en;
    const tn = normText(it.text);
    if (tn && sn.includes(tn)) inScript++;
    covered += tn.length;
  }
  return inScript / items.length >= 0.8 && covered / sn.length >= 0.7;
}

// ───────────────────────── 静音检测与去气口 ─────────────────────────

function parseSilenceDetect(stderr = '') {
  const text = String(stderr || '');
  const dm = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
  const duration = dm ? Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]) : 0;
  const hasAudio = /Stream\s+#\d+:\d+.*Audio:/i.test(text);
  const silences = [];
  const re = /silence_(start|end):\s*(-?\d+(?:\.\d+)?)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const v = Number(m[2]);
    if (m[1] === 'start') silences.push({ start: Math.max(0, v), end: null });
    else if (silences.length && silences[silences.length - 1].end === null) silences[silences.length - 1].end = v;
  }
  return { duration, hasAudio, silences };
}

function computeTrimWindow(analysis, { minEdge = 0.3, pad = 0.08, minKeep = 1.5 } = {}) {
  const duration = Number(analysis && analysis.duration) || 0;
  const untouched = { start: 0, end: duration, trimmed: false, silent: false };
  if (!duration || duration < minKeep) return untouched;
  const EPS = 0.06;
  let leadEnd = 0;
  let trailStart = duration;
  for (const s of (analysis.silences || [])) {
    const end = s.end == null ? duration : s.end;
    if (s.start <= EPS) {
      if (end >= duration - EPS) return { ...untouched, silent: true };
      leadEnd = Math.max(leadEnd, end);
    } else if (end >= duration - EPS) {
      trailStart = Math.min(trailStart, s.start);
    }
  }
  let start = 0;
  let end = duration;
  if (leadEnd >= minEdge) start = Math.max(0, leadEnd - pad);
  if (duration - trailStart >= minEdge) end = Math.min(duration, trailStart + pad);
  if (end - start < minKeep) return untouched;
  const trimmed = start > 0.02 || end < duration - 0.02;
  return { start, end, trimmed, silent: false };
}

async function analyzeClip(file, ffmpegBin = 'ffmpeg', { noiseDb = -35, minSilence = 0.25 } = {}) {
  const { stderr } = await runCapture(['-hide_banner', '-nostats', '-i', file, '-vn', '-af', `silencedetect=noise=${noiseDb}dB:d=${minSilence}`, '-f', 'null', '-'], ffmpegBin);
  return parseSilenceDetect(stderr);
}

async function probeDuration(file, ffmpegBin = 'ffmpeg') {
  const { stderr } = await runCapture(['-hide_banner', '-i', file], ffmpegBin);
  const dm = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
  return dm ? Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]) : 0;
}

/** 裁剪单段（精确重编码），以 SHA-256(路径+大小+修改时间+窗口) 缓存，重拼时秒级复用 */
async function trimClip({ file, start, end, dataDir, ffmpegBin = 'ffmpeg' }) {
  const st = fs.statSync(file);
  const key = crypto.createHash('sha256')
    .update(`${path.resolve(file)}|${st.size}|${Math.round(st.mtimeMs)}|${start.toFixed(2)}|${end.toFixed(2)}`)
    .digest('hex').slice(0, 24);
  const dir = path.join(dataDir, 'cache', 'trim');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `${key}.mp4`);
  if (fs.existsSync(out) && fs.statSync(out).size > 2000) return { file: out, cached: true };
  const tmp = out + '.tmp.mp4';
  const { code, stderr } = await runCapture([
    '-y', '-ss', start.toFixed(3), '-i', file, '-t', (end - start).toFixed(3),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', tmp,
  ], ffmpegBin);
  if (code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size < 2000) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw new Error(`裁剪气口失败：${stderr.slice(-160)}`);
  }
  fs.renameSync(tmp, out);
  return { file: out, cached: false };
}

async function extractWav(file, out, ffmpegBin = 'ffmpeg') {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const { code, stderr } = await runCapture(['-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', out], ffmpegBin);
  if (code !== 0 || !fs.existsSync(out)) throw new Error(`提取音轨失败：${stderr.slice(-120)}`);
  return out;
}

// ───────────────────────── 字幕烧录 ─────────────────────────

function fontConfig(platform = process.platform) {
  if (platform === 'win32') {
    const dir = `${process.env.WINDIR || 'C:\\Windows'}\\Fonts`.replace(/\\/g, '/');
    return { dir, name: 'Microsoft YaHei' };
  }
  if (platform === 'darwin') return { dir: '/System/Library/Fonts', name: 'PingFang SC' };
  return { dir: '/usr/share/fonts', name: 'Noto Sans CJK SC' };
}

/** 构造 subtitles 滤镜字符串（srt 以相对文件名传入，配合 cwd，规避 Windows 盘符转义） */
function buildSubtitlesFilter(srtBaseName, platform = process.platform) {
  const f = fontConfig(platform);
  const fontsdir = f.dir.replace(/:/g, '\\:');
  const style = `FontName=${f.name},FontSize=11,PrimaryColour=&H00FFFFFF,OutlineColour=&H90000000,BorderStyle=1,Outline=2,Shadow=0,Alignment=2,MarginV=70`;
  return `subtitles=${srtBaseName}:fontsdir='${fontsdir}':force_style='${style}'`;
}

async function burnSubtitles({ video, srt, out, ffmpegBin = 'ffmpeg', platform = process.platform }) {
  const cwd = path.dirname(srt);
  const base = path.basename(srt);
  if (/[:'\\,;\[\]]/.test(base)) throw new Error('字幕文件名含特殊字符，已跳过烧录');
  const tmp = out + '.tmp.mp4';
  const { code, stderr } = await runCapture([
    '-y', '-i', path.resolve(video), '-vf', buildSubtitlesFilter(base, platform),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-c:a', 'copy', '-movflags', '+faststart', tmp,
  ], ffmpegBin, { cwd });
  if (code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size < 2000) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw new Error(`烧录失败（当前 FFmpeg 可能不含字幕滤镜或字体）：${stderr.slice(-140)}`);
  }
  fs.renameSync(tmp, out);
  return out;
}

// ───────────────────────── 总编排 ─────────────────────────

/**
 * @param clips [{ file, voiceover }] 按镜头顺序
 * @param options { trimBreath:boolean, subtitleMode:'off'|'srt'|'dual', platform? }
 * @param deps { concatFn(files,out), alignFn({audioFile,text,duration})→items|Promise, log?(level,msg) }
 * @returns { finalFile, extras:[{kind,file}], notes:[] }
 */
async function composeWithPostProcess({ clips, outFile, options = {}, dataDir, ffmpegBin = 'ffmpeg', concatFn, alignFn = null, log = () => {} }) {
  const wantTrim = !!options.trimBreath;
  const subMode = ['srt', 'dual'].includes(options.subtitleMode) ? options.subtitleMode : 'off';
  const notes = [];
  const work = [];

  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    let file = clip.file;
    let duration = 0;
    let hasAudio = true;
    try {
      if (wantTrim) {
        const a = await analyzeClip(file, ffmpegBin);
        duration = a.duration;
        hasAudio = a.hasAudio;
        if (a.hasAudio) {
          const win = computeTrimWindow(a);
          if (win.trimmed) {
            const t = await trimClip({ file, start: win.start, end: win.end, dataDir, ffmpegBin });
            file = t.file;
            duration = win.end - win.start;
            notes.push(`镜头${i + 1} 去气口 ${(a.duration - duration).toFixed(2)}s${t.cached ? '（缓存）' : ''}`);
          }
        }
      } else if (subMode !== 'off') {
        duration = await probeDuration(file, ffmpegBin);
      }
    } catch (e) {
      log('warn', `镜头 ${i + 1} 去气口/测时长失败，已沿用原片段：${String(e.message || e).slice(0, 120)}`);
      file = clip.file;
      if (!duration) duration = await probeDuration(file, ffmpegBin).catch(() => 0);
    }
    work.push({ file, duration, hasAudio, voiceover: String(clip.voiceover || '').trim() });
  }

  await concatFn(work.map((w) => w.file), outFile);
  const result = { finalFile: outFile, extras: [], notes };
  if (subMode === 'off') return result;

  // —— 逐段对齐字幕 ——
  const items = [];
  let offset = 0;
  let aligned = 0;
  let estimated = 0;
  for (let i = 0; i < work.length; i++) {
    const w = work[i];
    const dur = w.duration || 0;
    if (w.voiceover && w.hasAudio && dur > 0.8) {
      let rel = null;
      let isEstimate = false;
      if (alignFn) {
        try {
          const wav = path.join(dataDir, 'cache', 'subs', `sub_${Date.now()}_${i}.wav`);
          await extractWav(w.file, wav, ffmpegBin);
          try {
            rel = await alignFn({ audioFile: wav, text: w.voiceover, duration: dur });
          } finally {
            try { fs.unlinkSync(wav); } catch { /* ignore */ }
          }
          if (Array.isArray(rel) && rel.length === 0) rel = []; // AI 明确判定「无人声」→ 不加字幕
          else if (!validateAlignment(w.voiceover, rel, dur)) { rel = null; }
        } catch (e) {
          log('warn', `镜头 ${i + 1} AI 字幕对齐失败，改用按字数估算：${String(e.message || e).slice(0, 100)}`);
          rel = null;
        }
      }
      if (rel === null) { rel = estimateAlign(w.voiceover, 0.1, Math.max(0.8, dur - 0.1)); isEstimate = true; }
      if (rel.length) {
        for (const r of rel) items.push({ start: r.start + offset, end: r.end + offset, text: r.text });
        if (isEstimate) estimated++; else aligned++;
      }
    }
    offset += dur;
  }

  if (!items.length) {
    notes.push('未检测到可加字幕的人声台词，已跳过字幕');
    return result;
  }
  const srtPath = outFile.replace(/\.[^.]+$/, '') + '.srt';
  fs.writeFileSync(srtPath, '\uFEFF' + buildSrt(items), 'utf8');
  result.extras.push({ kind: 'srt', file: srtPath });
  notes.push(`字幕已生成（AI 对齐 ${aligned} 段${estimated ? `，估算 ${estimated} 段` : ''}）`);

  if (subMode === 'dual') {
    const burned = outFile.replace(/\.[^.]+$/, '') + '_字幕版.mp4';
    try {
      await burnSubtitles({ video: outFile, srt: srtPath, out: burned, ffmpegBin, platform: options.platform });
      result.extras.push({ kind: 'burned', file: burned });
      notes.push('已同步生成硬烧录字幕版（干净原片 + 字幕版 + .srt 三份）');
    } catch (e) {
      log('warn', `字幕烧录失败，已保留干净原片与 .srt：${String(e.message || e).slice(0, 160)}`);
      notes.push('字幕烧录失败，已保留干净原片 + .srt');
    }
  }
  return result;
}

module.exports = {
  formatSrtTime,
  buildSrt,
  splitSubtitleText,
  estimateAlign,
  validateAlignment,
  parseSilenceDetect,
  computeTrimWindow,
  analyzeClip,
  probeDuration,
  trimClip,
  extractWav,
  fontConfig,
  buildSubtitlesFilter,
  burnSubtitles,
  composeWithPostProcess,
};
