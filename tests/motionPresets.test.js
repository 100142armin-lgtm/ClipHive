const test = require('node:test');
const assert = require('node:assert/strict');
const mp = require('../electron/motionPresets');

test('运镜预设库：内置 4 大类、id 唯一、每条都有英文运镜词与验收标准', () => {
  const list = mp.listPresets();
  assert.ok(list.length >= 12);
  assert.equal(new Set(list.map((p) => p.id)).size, list.length);
  const groups = new Set(list.map((p) => p.group));
  for (const g of ['口播稳定', '电影运镜', '反应镜头', '一镜到底']) assert.ok(groups.has(g), g);
  for (const p of list) { assert.ok(p.en.length > 20, p.id); assert.ok(p.qc, p.id); }
});

test('applyToPrompt / mergeQc 幂等：重复套用不会叠加', () => {
  const p = mp.getPreset('cine_slow_push');
  const once = mp.applyToPrompt('A woman smiles at the camera.', p);
  assert.ok(once.includes('Camera & motion:'));
  assert.equal(mp.applyToPrompt(once, p), once);
  const qc1 = mp.mergeQc('人物表情自然', p);
  assert.ok(qc1.includes('运镜要求：'));
  assert.equal(mp.mergeQc(qc1, p), qc1);
  assert.equal(mp.applyToPrompt('x', null), 'x');
  assert.equal(mp.mergeQc('', null), '');
});

test('自定义运镜预设：解析「名称｜英文｜验收」并可序列化回文本', () => {
  const text = '我的缓推｜Slow gentle push-in, no cuts.｜镜头缓慢推进\n  \n无英文词的行｜\n竖线兼容|Handheld breathing.';
  const list = mp.parseCustomPresets(text);
  assert.equal(list.length, 2);
  assert.equal(list[0].group, '自定义');
  assert.equal(list[0].qc, '镜头缓慢推进');
  assert.equal(list[1].en, 'Handheld breathing.');
  const all = mp.listPresets(list);
  assert.equal(mp.getPreset(list[0].id, list), all.find((p) => p.id === list[0].id));
  const back = mp.parseCustomPresets(mp.serializeCustomPresets(list));
  assert.deepEqual(back.map((p) => p.en), list.map((p) => p.en));
});

test('briefingLine：未选预设为空，选中后给队长明确指令', () => {
  assert.equal(mp.briefingLine(null), '');
  const line = mp.briefingLine(mp.getPreset('oral_breathing'));
  assert.ok(line.includes('口播·轻微手持呼吸感'));
  assert.ok(line.includes('Very subtle handheld'));
});

test('Engine 集成：选中运镜预设后建片自动注入英文词与验收标准，纯图项目不误加；compose 支持双备份产物', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { Engine } = require('../electron/engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-mp-'));
  try {
    const outMp4 = path.join(dir, 'final.mp4');
    const outSrt = path.join(dir, 'final.srt');
    const outBurned = path.join(dir, 'final_字幕版.mp4');
    fs.writeFileSync(outMp4, 'mp4');
    fs.writeFileSync(outSrt, 'srt');
    fs.writeFileSync(outBurned, 'burned');
    const eng = new Engine({
      dataDir: dir,
      driver: {
        generate: async () => ({ ok: true }),
        compose: async () => ({ finalFile: outMp4, subtitleFile: outSrt, burnedVideoFile: outBurned, postProcessNotes: ['测试字幕已生成'] }),
      },
    });
    eng.setSettings({ motionPreset: 'oral_breathing' });
    const [vidId] = eng.createProjects([{
      title: '口播测试',
      shots: [{ voiceover: '大家好', video_prompt: 'Speaker talks warmly.' }],
    }], { platform: 'flow', withImage: false });
    const prj = eng.state.projects.find((p) => p.id === vidId);
    assert.ok(prj.shots[0].videoPrompt.includes('Camera & motion:'));
    assert.ok(prj.qcCriteria.includes('运镜要求：'));

    // 纯图项目不应被混入视频运镜词
    const [imgId] = eng.createProjects([{
      title: '海报图',
      imageOnly: true,
      shots: [{ voiceover: '海报', image_prompt: 'A poster.', video_prompt: 'A poster.' }],
    }], { platform: 'flow', withImage: true, imageOnly: true });
    const imgPrj = eng.state.projects.find((p) => p.id === imgId);
    assert.ok(!imgPrj.shots[0].videoPrompt.includes('Camera & motion:'));

    // compose 支持对象返回值并记录 subtitleFile 与 burnedVideoFile
    await eng.compose(prj);
    assert.equal(prj.finalFile, outMp4);
    assert.equal(prj.subtitleFile, outSrt);
    assert.equal(prj.burnedVideoFile, outBurned);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
