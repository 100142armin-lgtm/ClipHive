const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { ffmpegConcat, checkVideoMotion, probeClipMeta, buildComparisonGrid, buildQcVideoPreview, buildReversePromptVideo } = require('../electron/drivers');

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

test('零成本运动量质检：精准拦截完全静止假动画，放行正常动态视频', { skip: !hasFfmpeg }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive_motion_'));
  const staticMp4 = path.join(dir, 'static.mp4');
  const movingMp4 = path.join(dir, 'moving.mp4');
  try {
    // 1. 生成 3 秒纯静止画面视频
    const r1 = spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=0x224466:s=320x180:d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', staticMp4]);
    assert.equal(r1.status, 0);
    const m1 = await checkVideoMotion(staticMp4, 3);
    assert.equal(m1.isStatic, true);
    assert.equal(m1.ok, false);

    // 2. 生成 3 秒有正常动态变化的视频
    const r2 = spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:duration=3:rate=25', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', movingMp4]);
    assert.equal(r2.status, 0);
    const m2 = await checkVideoMotion(movingMp4, 3);
    assert.equal(m2.isStatic, false);
    assert.equal(m2.ok, true);
    assert.ok(m2.diff > 1.0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FFmpeg 智能归一化拼片：不同分辨率 + 混合有无音轨也能无缝拼成正常成片', { skip: !hasFfmpeg }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive_concat_'));
  const clip1 = path.join(dir, 'c1_640_audio.mp4');
  const clip2 = path.join(dir, 'c2_480_silent.mp4');
  const merged = path.join(dir, 'merged.mp4');
  try {
    // 片段1：640x360 带正弦波音轨，2 秒
    const r1 = spawnSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:duration=2:rate=24',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:v', 'libx264', '-c:a', 'aac', '-pix_fmt', 'yuv420p', clip1,
    ]);
    assert.equal(r1.status, 0);

    // 片段2：480x270 无音轨，2 秒（分辨率、帧率、音轨均不同！）
    const r2 = spawnSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc2=size=480x270:duration=2:rate=30',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip2,
    ]);
    assert.equal(r2.status, 0);

    await ffmpegConcat([clip1, clip2], merged);
    assert.ok(fs.existsSync(merged));
    const meta = await probeClipMeta(merged);
    assert.ok(meta);
    assert.equal(meta.width, 640);
    assert.equal(meta.height, 360);
    assert.equal(meta.hasAudio, true);
    assert.ok(meta.duration >= 3.7 && meta.duration <= 4.4, `期望约 4 秒，实际 ${meta.duration}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FFmpeg 2×2 高清四宫格看脸与动作对比图：瞬间拼出 960x720 轻量 JPEG（左上原图 + 三采样帧）', { skip: !hasFfmpeg }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive_grid_'));
  const anchorImg = path.join(dir, 'anchor.jpg');
  const clip = path.join(dir, 'clip.mp4');
  const outGrid = path.join(dir, 'grid.jpg');
  try {
    const r0 = spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=0xaa3344:s=320x240:d=1', '-frames:v', '1', anchorImg]);
    assert.equal(r0.status, 0);
    const r1 = spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:duration=4:rate=24', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip]);
    assert.equal(r1.status, 0);

    const grid = await buildComparisonGrid({ anchorImage: anchorImg, videoFile: clip, durationSec: 4, outImage: outGrid });
    assert.equal(grid, outGrid);
    assert.ok(fs.existsSync(outGrid));
    const stat = fs.statSync(outGrid);
    assert.ok(stat.size > 2000 && stat.size < 400 * 1024, `期望轻量对比图，实际 ${stat.size} 字节`);
    const meta = await probeClipMeta(outGrid);
    assert.equal(meta.width, 960);
    assert.equal(meta.height, 720);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FFmpeg 极速压缩整段审片小视频（360p 6fps 静音 MP4）：专供 Gemini 原生看完整视频防穿帮', { skip: !hasFfmpeg }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive_qcvid_'));
  const clip = path.join(dir, 'src_portrait.mp4');
  const outVid = path.join(dir, 'qc_preview.mp4');
  try {
    const r1 = spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc2=size=720x1280:duration=3:rate=24', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip]);
    assert.equal(r1.status, 0);

    const qcVid = await buildQcVideoPreview({ videoFile: clip, outVideo: outVid });
    assert.equal(qcVid, outVid);
    assert.ok(fs.existsSync(outVid));
    const stat = fs.statSync(outVid);
    assert.ok(stat.size > 4000 && stat.size < 500 * 1024, `期望极轻量审片视频(<500KB)，实际 ${stat.size} 字节`);
    const meta = await probeClipMeta(outVid);
    assert.ok(meta && meta.height <= 360 && meta.hasAudio === false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FFmpeg 爆款反推参考视频压缩（480p 8fps 保留音轨）：专供 Gemini 逐镜看片听声反推提示词', { skip: !hasFfmpeg }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive_revvid_'));
  const clip = path.join(dir, 'viral.mp4');
  const outVid = path.join(dir, 'viral_rev.mp4');
  try {
    const r1 = spawnSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc2=size=720x1280:duration=2:rate=24',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:v', 'libx264', '-c:a', 'aac', '-pix_fmt', 'yuv420p', clip,
    ]);
    assert.equal(r1.status, 0);

    const rev = await buildReversePromptVideo({ videoFile: clip, outVideo: outVid });
    assert.equal(rev, outVid);
    assert.ok(fs.existsSync(outVid));
    const meta = await probeClipMeta(outVid);
    assert.ok(meta && meta.height <= 480 && meta.hasAudio === true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
