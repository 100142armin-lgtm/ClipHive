const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const pp = require('../electron/postProcess');
const ffmpegMgr = require('../electron/ffmpegManager');

const FF = ffmpegMgr.findFfmpeg().path;

test('parseSilenceDetect：解析时长、音轨与静音区间（含静音到结尾无 end 的情况）', () => {
  const sample = `
  Duration: 00:00:04.00, start: 0.000000, bitrate: 200 kb/s
  Stream #0:0: Video: h264, yuv420p, 160x90, 15 fps
  Stream #0:1: Audio: aac, 44100 Hz, mono
[silencedetect @ 0x1] silence_start: 0
[silencedetect @ 0x1] silence_end: 1.02 | silence_duration: 1.02
[silencedetect @ 0x1] silence_start: 3.01
`;
  const a = pp.parseSilenceDetect(sample);
  assert.equal(a.duration, 4);
  assert.equal(a.hasAudio, true);
  assert.deepEqual(a.silences, [{ start: 0, end: 1.02 }, { start: 3.01, end: null }]);
});

test('computeTrimWindow：裁头尾气口并保留自然呼吸；整段静音/太短/边缘很短不裁', () => {
  const w = pp.computeTrimWindow({ duration: 4, silences: [{ start: 0, end: 1.02 }, { start: 3.01, end: null }] });
  assert.equal(w.trimmed, true);
  assert.ok(Math.abs(w.start - 0.94) < 0.001);
  assert.ok(Math.abs(w.end - 3.09) < 0.001);

  assert.equal(pp.computeTrimWindow({ duration: 4, silences: [{ start: 0, end: null }] }).silent, true);
  assert.equal(pp.computeTrimWindow({ duration: 4, silences: [{ start: 0, end: 0.2 }, { start: 3.9, end: 4 }] }).trimmed, false);
  assert.equal(pp.computeTrimWindow({ duration: 1.2, silences: [{ start: 0, end: 0.5 }] }).trimmed, false);
  // 中间的停顿绝不裁
  assert.equal(pp.computeTrimWindow({ duration: 6, silences: [{ start: 2, end: 3 }] }).trimmed, false);
  // 裁完不足 1.5 秒则放弃
  assert.equal(pp.computeTrimWindow({ duration: 3, silences: [{ start: 0, end: 1.2 }, { start: 2.0, end: 3 }] }).trimmed, false);
});

test('buildSrt 防闪烁：重叠时前一条收尾、过短的补足 0.3 秒；formatSrtTime 精确', () => {
  assert.equal(pp.formatSrtTime(3723.456), '01:02:03,456');
  const srt = pp.buildSrt([
    { start: 0, end: 2.5, text: 'Hello' },
    { start: 2.0, end: 2.1, text: 'World' },
    { start: 5, end: 6, text: '  ' },
  ]);
  assert.match(srt, /^1\n00:00:00,000 --> 00:00:02,000\nHello\n\n2\n00:00:02,000 --> 00:00:02,300\nWorld\n$/);
});

test('字幕切句：拉丁文按词折行、中文按字折行；估算对齐按字数比例铺满窗口', () => {
  const lat = pp.splitSubtitleText('Feliz ano novo para todos! Que 2027 traga muita saúde, paz e alegria para a sua família.', 30);
  assert.ok(lat.length >= 3);
  assert.ok(lat.every((l) => l.length <= 30), JSON.stringify(lat));
  const cjk = pp.splitSubtitleText('新年快乐，祝大家身体健康万事如意阖家幸福！', 30);
  assert.ok(cjk.every((l) => l.length <= 15));
  const est = pp.estimateAlign('One two three four. Five six seven eight.', 0.5, 6.5);
  assert.equal(est[0].start, 0.5);
  assert.ok(Math.abs(est[est.length - 1].end - 6.5) < 0.001);
});

test('validateAlignment：文字必须来自原稿、时间轴单调，否则拒收', () => {
  const script = 'Feliz ano novo. Muita saúde para todos.';
  const good = [{ start: 0.2, end: 1.5, text: 'Feliz ano novo.' }, { start: 1.6, end: 3.4, text: 'Muita saúde para todos.' }];
  assert.equal(pp.validateAlignment(script, good, 4), true);
  assert.equal(pp.validateAlignment(script, [{ start: 0, end: 1, text: 'Totally different words here' }], 4), false);
  assert.equal(pp.validateAlignment(script, [{ start: 2, end: 3, text: 'Feliz ano novo.' }, { start: 0.1, end: 1, text: 'Muita saúde para todos.' }], 4), false);
  assert.equal(pp.validateAlignment(script, [], 4), false);
});

test('buildSubtitlesFilter：Windows 字体目录盘符冒号被转义，srt 用相对文件名', () => {
  const win = pp.buildSubtitlesFilter('clip.srt', 'win32');
  assert.match(win, /^subtitles=clip\.srt:fontsdir='[A-Za-z]\\:\/.*Fonts':force_style='FontName=Microsoft YaHei,/);
  const mac = pp.buildSubtitlesFilter('clip.srt', 'darwin');
  assert.match(mac, /fontsdir='\/System\/Library\/Fonts'/);
  assert.match(mac, /PingFang SC/);
});

// ———— 真实 FFmpeg 集成：造一段「1s 静音 + 2s 人声(正弦) + 1s 静音」的片段 ————
function makeClip(file) {
  const r = spawnSync(FF, [
    '-y', '-f', 'lavfi', '-i', 'testsrc=duration=4:size=160x90:rate=15',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-af', 'adelay=1000|1000,apad=whole_dur=4', '-shortest',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-t', '4', file,
  ], { windowsHide: true });
  return r.status === 0 && fs.existsSync(file);
}

test('FFmpeg 集成：真实检测并裁掉头尾气口，缓存命中', { skip: !FF }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-pp-'));
  try {
    const clip = path.join(dir, 'c.mp4');
    assert.ok(makeClip(clip), '造测试片段失败');
    const a = await pp.analyzeClip(clip, FF);
    assert.ok(a.hasAudio);
    const win = pp.computeTrimWindow(a);
    assert.equal(win.trimmed, true);
    assert.ok(win.start > 0.7 && win.start < 1.0, `start=${win.start}`);
    assert.ok(win.end > 3.0 && win.end < 3.3, `end=${win.end}`);

    const t1 = await pp.trimClip({ file: clip, start: win.start, end: win.end, dataDir: dir, ffmpegBin: FF });
    assert.equal(t1.cached, false);
    const dur = await pp.probeDuration(t1.file, FF);
    assert.ok(Math.abs(dur - (win.end - win.start)) < 0.25, `dur=${dur}`);
    const t2 = await pp.trimClip({ file: clip, start: win.start, end: win.end, dataDir: dir, ffmpegBin: FF });
    assert.equal(t2.cached, true);
    assert.equal(t2.file, t1.file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('composeWithPostProcess：去气口 + 逐段字幕偏移 + 输出 .srt（AI 对齐与估算兜底）', { skip: !FF }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-pp2-'));
  try {
    const c1 = path.join(dir, 'a.mp4');
    const c2 = path.join(dir, 'b.mp4');
    assert.ok(makeClip(c1) && makeClip(c2));
    let concatInput = null;
    const concatFn = async (files, out) => { concatInput = files; fs.copyFileSync(files[0], out); };
    const aligned = [];
    const alignFn = async ({ audioFile, text, duration }) => {
      assert.ok(fs.existsSync(audioFile), 'AI 对齐时应有临时音轨');
      aligned.push(text);
      if (text.startsWith('Ola')) return [{ start: 0.1, end: duration - 0.1, text }];
      throw new Error('模拟 AI 失败');
    };
    const logs = [];
    const out = path.join(dir, 'final.mp4');
    const r = await pp.composeWithPostProcess({
      clips: [{ file: c1, voiceover: 'Ola mundo' }, { file: c2, voiceover: 'Segundo clipe fala algo' }],
      outFile: out,
      options: { trimBreath: true, subtitleMode: 'srt' },
      dataDir: dir, ffmpegBin: FF, concatFn, alignFn,
      log: (lv, m) => logs.push(`${lv}:${m}`),
    });
    assert.equal(r.finalFile, out);
    assert.ok(concatInput.every((f) => f.includes(path.join('cache', 'trim'))), '拼片输入应是已去气口的缓存片段');
    assert.equal(r.extras.length, 1);
    assert.equal(r.extras[0].kind, 'srt');
    const srt = fs.readFileSync(r.extras[0].file, 'utf8');
    assert.ok(srt.includes('Ola mundo'));
    assert.ok(srt.includes('Segundo clipe fala algo'), 'AI 失败应降级为估算而不是丢字幕');
    // 第二段字幕应整体偏移第一段时长（≈2.16s）
    const m = srt.match(/2\n(\d\d):(\d\d):(\d\d),(\d+) -->/);
    assert.ok(m && Number(m[3]) >= 2, srt);
    assert.ok(logs.some((l) => l.includes('估算')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('composeWithPostProcess：AI 明确返回「无人声」时不加字幕；关闭字幕时只拼片', { skip: !FF }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-pp3-'));
  try {
    const c1 = path.join(dir, 'a.mp4');
    assert.ok(makeClip(c1));
    const concatFn = async (files, out) => { fs.copyFileSync(files[0], out); };
    const none = await pp.composeWithPostProcess({
      clips: [{ file: c1, voiceover: '镜头1：运河低空掠过' }],
      outFile: path.join(dir, 'x.mp4'), options: { subtitleMode: 'srt' },
      dataDir: dir, ffmpegBin: FF, concatFn, alignFn: async () => [],
    });
    assert.equal(none.extras.length, 0);
    assert.ok(none.notes.some((n) => n.includes('未检测到')));

    const off = await pp.composeWithPostProcess({
      clips: [{ file: c1, voiceover: 'Ola' }],
      outFile: path.join(dir, 'y.mp4'), options: {},
      dataDir: dir, ffmpegBin: FF, concatFn,
    });
    assert.equal(off.extras.length, 0);
    assert.ok(fs.existsSync(path.join(dir, 'y.mp4')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bundleComposeOutputs：有字幕/字幕版时自动创建同名子文件夹打包，无字幕时保留在根目录', () => {
  const { bundleComposeOutputs } = require('../electron/drivers');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-bundle-'));
  try {
    const exportsDir = path.join(dir, 'exports');
    fs.mkdirSync(exportsDir, { recursive: true });

    // 1. 单成片无字幕：留在 exports 根目录
    const soloMp4 = path.join(exportsDir, '无台词风景.mp4');
    fs.writeFileSync(soloMp4, 'mp4-solo');
    const rSolo = bundleComposeOutputs({ finalFile: soloMp4, safeTitle: '无台词风景', exportsDir });
    assert.equal(rSolo.bundledDir, null);
    assert.equal(rSolo.finalFile, soloMp4);
    assert.ok(fs.existsSync(soloMp4));

    // 2. 带 .srt 与 _字幕版.mp4：自动建同名子文件夹全部归档进去
    const mp4 = path.join(exportsDir, '摩西分海.mp4');
    const srt = path.join(exportsDir, '摩西分海.srt');
    const burned = path.join(exportsDir, '摩西分海_字幕版.mp4');
    fs.writeFileSync(mp4, 'mp4-main');
    fs.writeFileSync(srt, '1\n00:00:00,000 --> 00:00:02,000\nHello\n');
    fs.writeFileSync(burned, 'mp4-burned');
    const rPack = bundleComposeOutputs({
      finalFile: mp4,
      subtitleFile: srt,
      burnedVideoFile: burned,
      safeTitle: '摩西分海',
      exportsDir,
    });
    const expectedDir = path.join(exportsDir, '摩西分海');
    assert.equal(rPack.bundledDir, expectedDir);
    assert.equal(rPack.finalFile, path.join(expectedDir, '摩西分海.mp4'));
    assert.equal(rPack.subtitleFile, path.join(expectedDir, '摩西分海.srt'));
    assert.equal(rPack.burnedVideoFile, path.join(expectedDir, '摩西分海_字幕版.mp4'));
    assert.ok(fs.existsSync(rPack.finalFile));
    assert.ok(fs.existsSync(rPack.subtitleFile));
    assert.ok(fs.existsSync(rPack.burnedVideoFile));
    assert.equal(fs.existsSync(mp4), false);
    assert.equal(fs.existsSync(srt), false);

    // 3. 路径穿越防护：标题为 ".." 时严禁逃逸出 exports 目录
    const travMp4 = path.join(exportsDir, 'x.mp4');
    const travSrt = path.join(exportsDir, 'x.srt');
    fs.writeFileSync(travMp4, 'mp4-t');
    fs.writeFileSync(travSrt, '1\n00:00:00,000 --> 00:00:01,000\nHi\n');
    const rTrav = bundleComposeOutputs({ finalFile: travMp4, subtitleFile: travSrt, safeTitle: '..', exportsDir });
    assert.ok(path.resolve(rTrav.bundledDir).startsWith(path.resolve(exportsDir) + path.sep), '严禁路径穿越逃逸 exportsDir');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
