const test = require('node:test');
const assert = require('node:assert');
const llm = require('../electron/llm');

test('前缀识别厂商（含 AQ. 新版 Google Vertex Express 密钥）', () => {
  assert.equal(llm.detect('AIzaSyXXXXXXXXXXXXXXXX').id, 'gemini');
  assert.equal(llm.detect('AQ.DemoVertexTestKey0000000000').id, 'gemini_vertex');
  assert.equal(llm.detect('sk-or-v1-abc').id, 'openrouter');
  assert.equal(llm.detect('gsk_abc').id, 'groq');
  assert.equal(llm.detect('sk-abcdef'), null);
});

test('AQ. 新版 Google 密钥优先直连 AI Studio (generativelanguage)，403 时自动回退 Vertex Express', async () => {
  const seenUrls = [];
  let seenHeader = '';
  const f1 = async (url, opt) => {
    seenUrls.push(url);
    seenHeader = opt.headers['x-goog-api-key'] || seenHeader;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: '{"title":"T","character_profile":"P","shots":[{"voiceover":"Ola","video_prompt":"push in","duration":"8s","image_index":0,"use_tail_frame":false}]}' }] } }],
      }),
    };
  };
  // 即使旧配置残留 aiplatform.googleapis.com，AQ. 密钥也会优先命中 AI Studio generativelanguage.googleapis.com
  const res = await llm.directFromAssets({ key: 'AQ.Ab8RN6TestKey', base: 'https://aiplatform.googleapis.com/v1/publishers/google/models', model: 'gemini-2.5-flash', title: 'T', script: 'Ola', images: [], langCode: 'PT', fetchFn: f1 });
  assert.match(seenUrls[0], /generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-2\.5-flash:generateContent/);
  assert.equal(seenHeader, 'AQ.Ab8RN6TestKey');
  assert.equal(res.shots[0].voiceover, 'Ola');

  // 若 AI Studio 返回 403，自动无感回退到 Vertex Express 通道
  const seenFallback = [];
  const f2 = async (url) => {
    seenFallback.push(url);
    if (url.includes('generativelanguage.googleapis.com')) {
      return { ok: false, status: 403, text: async () => '{"error":{"status":"PERMISSION_DENIED","message":"Vertex-only key"}}' };
    }
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }) };
  };
  const vt = await llm.testVisualKey({ key: 'AQ.VertexOnlyKey', model: 'gemini-2.5-flash', fetchFn: f2 });
  assert.equal(vt.ok, true);
  assert.match(vt.usedBase, /aiplatform\.googleapis\.com/);
  assert.ok(seenFallback.some((u) => u.includes('generativelanguage.googleapis.com')));
  assert.ok(seenFallback.some((u) => u.includes('aiplatform.googleapis.com')));
});

test('免 Key 直发拆单：无损切句并自动标记首帧与尾帧续写', () => {
  const longPt = 'Se um homem diz que te ama, como saber se ele pertence ao seu futuro? Olhe para as atitudes dele todos os dias. Deus nunca falha em mostrar a verdade no tempo certo!';
  const out = llm.demoDirectFromAssets({ title: 'ZB-测试-20261221-PT', script: longPt, images: ['img1.jpg'], langCode: 'PT', segmentSec: 8 });
  assert.ok(out.shots.length >= 2);
  assert.equal(out.shots.map((s) => s.voiceover).join(' '), longPt); // 一字不漏完全还原原文
  assert.equal(out.shots[0].sourceImage, 'img1.jpg');
  assert.equal(out.shots[0].useTailFrame, false);
  assert.equal(out.shots[1].useTailFrame, true);
});

test('sk- 撞前缀时探测 /models 并自动选推荐模型', async () => {
  const f = async (url) => ({ ok: url.includes('deepseek'), json: async () => ({ data: [{ id: 'deepseek-chat' }] }) });
  const r = await llm.resolve('sk-x', f);
  assert.equal(r.id, 'deepseek');
  assert.equal(r.model, 'deepseek-chat');
});

test('404 旧模型名时自动从 /models 回退重连', async () => {
  let tried = [];
  const f = async (url) => {
    tried.push(url);
    if (url.endsWith('/models')) return { ok: true, json: async () => ({ data: [{ id: 'models/gemini-3-flash' }] }) };
    if (tried.filter((u) => u.endsWith('/chat/completions')).length === 1) return { status: 404, ok: false, text: async () => 'not found' };
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"title":"t","shots":[{"voiceover":"a","image_prompt":"i","video_prompt":"v","duration":"5s"}]}' } }] }) };
  };
  const res = await llm.storyboard({ key: 'AIzaTest', base: 'https://generativelanguage.googleapis.com/v1beta/openai/', model: 'old-model', topic: 'test', fetchFn: f });
  assert.equal(res.title, 't');
});

test('自动过滤 safeguard/whisper 等非对话模型，并从 429 限流切换备用模型', async () => {
  const f = async (url, opt) => {
    if (url.endsWith('/models')) {
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'openai/gpt-oss-safeguard-20b' }, { id: 'whisper-large-v3' }, { id: 'llama-3.3-70b-versatile' }, { id: 'llama-3.1-8b-instant' }] }) };
    }
    const body = JSON.parse(opt.body);
    assert.notEqual(body.model, 'openai/gpt-oss-safeguard-20b');
    if (body.model === 'llama-3.3-70b-versatile') return { ok: false, status: 429, text: async () => 'rate limit' };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"title":"T","character_profile":"P","shots":[{"voiceover":"Ola","video_prompt":"push in","duration":"8s","image_index":0,"use_tail_frame":false}]}' } }] }) };
  };
  const res = await llm.directFromAssets({ key: 'gsk_test', base: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-safeguard-20b', title: 'T', script: 'Ola', images: [], langCode: 'PT', fetchFn: f });
  assert.equal(res.usedModel, 'llama-3.1-8b-instant');
  assert.equal(res.shots[0].voiceover, 'Ola');
});

test('分镜 JSON 容错解析', () => {
  const o = llm.parseStoryboard('```json\n{"title":"t","shots":[{"voiceover":"a"}]}\n```');
  assert.equal(o.shots.length, 1);
  assert.throws(() => llm.parseStoryboard('nope'));
});

test('兼容 <think> 思考块、前后废话、别名字段', () => {
  const o = llm.parseStoryboard('<think>让我想想 {x}</think>好的：{"name":"猫","scenes":[{"narration":"喵","image":"cat","video":"dance"}]} 以上。');
  assert.equal(o.title, '猫');
  assert.equal(o.shots[0].voiceover, '喵');
  assert.equal(o.shots[0].video_prompt, 'dance');
});

test('第一次输出不合格会自动纠错重试', async () => {
  let n = 0;
  const f = async () => {
    n++;
    const content = n === 1 ? '抱歉，我来写：第一幕…' : '{"title":"t","shots":[{"voiceover":"a","image_prompt":"i","video_prompt":"v"}]}';
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) };
  };
  const r = await llm.storyboard({ key: 'k', base: 'http://x', model: 'm', topic: 't', fetchFn: f });
  assert.equal(r.title, 't');
  assert.equal(n, 2);
});

test('directFromAssets：404 切模型后若不支持多模态图片数组，自动降级为纯字符串成功', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const tmpImg = path.join(os.tmpdir(), 'cliphive_test_img.png');
  fs.writeFileSync(tmpImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
  try {
    const f = async (url, opt) => {
      if (url.endsWith('/models')) return { ok: true, status: 200, json: async () => ({ data: [{ id: 'text-only-model' }] }) };
      const body = JSON.parse(opt.body);
      if (body.model === 'stale-model') return { ok: false, status: 404, text: async () => 'model not found' };
      if (Array.isArray(body.messages[0].content)) return { ok: false, status: 400, text: async () => 'messages[0].content must be a string' };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"title":"T","character_profile":"P","shots":[{"voiceover":"Ola","video_prompt":"push in","duration":"8s","image_index":0,"use_tail_frame":false}]}' } }] }) };
    };
    const res = await llm.directFromAssets({ key: 'k', base: 'http://x', model: 'stale-model', title: 'T', script: 'Ola', images: [tmpImg], langCode: 'PT', fetchFn: f });
    assert.equal(res.shots.length, 1);
    assert.equal(res.shots[0].voiceover, 'Ola');
  } finally {
    fs.rmSync(tmpImg, { force: true });
  }
});

test('visualQcCheck：支持 Google AIza 原生多模态看脸并精准解析评分与纠偏建议', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const tmpGrid = path.join(os.tmpdir(), 'cliphive_qc_grid_test.jpg');
  fs.writeFileSync(tmpGrid, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]));
  try {
    let seenUrl = '';
    let hasInlineImage = false;
    const f = async (url, opt) => {
      seenUrl = url;
      const body = JSON.parse(opt.body);
      hasInlineImage = Boolean(body.contents?.[0]?.parts?.some((p) => p.inlineData?.mimeType === 'image/jpeg'));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '```json\n{"pass":false,"score":4,"consistent":false,"reason":"服装颜色与人物脸型漂移","revision_note":"Keep the exact same woman in purple shirt from reference image"}\n```' }] } }],
        }),
      };
    };
    const res = await llm.visualQcCheck({
      key: 'AIzaTestVisualKey',
      base: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      model: 'gemini-2.5-flash',
      gridImage: tmpGrid,
      prompt: 'Natural reaction shot',
      hasAnchor: true,
      fetchFn: f,
    });
    assert.match(seenUrl, /generativelanguage\.googleapis\.com\/v1beta\/models\/.*:generateContent/);
    assert.equal(hasInlineImage, true);
    assert.equal(res.pass, false);
    assert.equal(res.score, 4);
    assert.equal(res.consistent, false);
    assert.match(res.reason, /服装颜色/);
    assert.match(res.revisionNote, /purple shirt/);
  } finally {
    fs.rmSync(tmpGrid, { force: true });
  }
});

test('visualQcCheck：传入老板验收标准 qcCriteria，且对静态图假动画（animated:false）即使人物一致也一票否决', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const tmpGrid = path.join(os.tmpdir(), 'cliphive_qc_static_test.jpg');
  fs.writeFileSync(tmpGrid, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]));
  try {
    let sentText = '';
    const f = async (_url, opt) => {
      const body = JSON.parse(opt.body);
      sentText = body.contents?.[0]?.parts?.[0]?.text || '';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '{"pass":true,"score":9,"consistent":true,"animated":false,"matches_requirement":false,"reason":"静止假动画，母子表情几乎没动","revision_note":""}' }] } }],
        }),
      };
    };
    const res = await llm.visualQcCheck({
      key: 'AQ.TestVertexKey',
      base: 'https://aiplatform.googleapis.com/v1/publishers/google/models',
      model: 'gemini-2.5-flash',
      gridImage: tmpGrid,
      prompt: 'Mother and son playful reaction',
      qcCriteria: '母子表情丰富自然、小孩古灵精怪、严禁静态图缩放',
      fetchFn: f,
    });
    assert.match(sentText, /小孩古灵精怪/);
    assert.equal(res.animated, false);
    assert.equal(res.pass, false, '哪怕模型误给 pass:true，只要 animated:false 就必须强制拦截！');
    assert.ok(res.score <= 3);
    assert.match(res.revisionNote, /NOT a static photo/i);
  } finally {
    fs.rmSync(tmpGrid, { force: true });
  }
});

test('visualQcCheck 原生整段视频模式：附带 video/mp4 并对物理穿帮（倒着走/数字悬空 physics_ok:false）一票否决', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const tmpVid = path.join(os.tmpdir(), 'cliphive_qc_vid_test.mp4');
  const tmpAnchor = path.join(os.tmpdir(), 'cliphive_qc_anchor_test.jpg');
  fs.writeFileSync(tmpVid, Buffer.alloc(6000, 1));
  fs.writeFileSync(tmpAnchor, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]));
  try {
    let seenMimeTypes = [];
    const f = async (_url, opt) => {
      const body = JSON.parse(opt.body);
      seenMimeTypes = (body.contents?.[0]?.parts || []).filter((p) => p.inlineData).map((p) => p.inlineData.mimeType);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '{"pass":true,"score":8,"consistent":true,"animated":true,"physics_ok":false,"matches_requirement":true,"reason":"小羊倒着走且数字7悬空未绑在背上","revision_note":"The lamb must walk forward and the golden 7 must be strapped firmly to its back with rope"}' }] } }],
        }),
      };
    };
    const res = await llm.visualQcCheck({
      key: 'AIzaTestVideoQcKey',
      base: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      model: 'gemini-2.5-flash',
      videoFile: tmpVid,
      anchorImage: tmpAnchor,
      prompt: 'Lamb walking forward with golden 7 tied to its back',
      qcCriteria: '小羊向前走，数字7用绳子绑在背上',
      fetchFn: f,
    });
    assert.deepEqual(seenMimeTypes, ['image/jpeg', 'video/mp4']);
    assert.equal(res.mode, 'video');
    assert.equal(res.physicsOk, false);
    assert.equal(res.pass, false, '存在物理穿帮时必须强制拦截，不得放行');
    assert.ok(res.score <= 4);
    assert.match(res.reason, /倒着走/);
  } finally {
    fs.rmSync(tmpVid, { force: true });
    fs.rmSync(tmpAnchor, { force: true });
  }
});

test('formatHttpError 与 testVisualKey：把 Google 多行 JSON 403 精准解码成单行可读原因，绝不截断成空括号', async () => {
  const google403 = JSON.stringify({
    error: { code: 403, message: 'Permission denied on resource project demo-proj (Vertex Express expired).', status: 'PERMISSION_DENIED' },
  }, null, 2);
  const msg = llm.formatHttpError(403, 'gemini-2.5-flash', google403, { isVertex: true });
  assert.match(msg, /PERMISSION_DENIED/);
  assert.match(msg, /Vertex Express expired/);
  assert.match(msg, /AI Studio/);

  const okRes = await llm.testVisualKey({
    key: 'AIzaTestPingKey',
    model: 'gemini-2.5-flash',
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }) }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.supportsNativeVideo, true);
});

test('旧模型 404 停服时，自动读取谷歌推荐模型（如 gemini-3.5-flash-lite）并秒级切换成功', async () => {
  const seen = [];
  const f = async (url) => {
    seen.push(url);
    if (url.includes('/gemini-2.5-flash:generateContent')) {
      return {
        ok: false,
        status: 404,
        text: async () => '{"error":{"code":404,"status":"NOT_FOUND","message":"This model models/gemini-2.5-flash is no longer available to new users. Please update your code to use models/gemini-3.5-flash-lite"}}',
      };
    }
    if (url.includes('/gemini-3.5-flash-lite:generateContent')) {
      return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }) };
    }
    return { ok: false, status: 404, text: async () => 'not found' };
  };
  const r = await llm.testVisualKey({ key: 'AQ.NewUserKey', model: 'gemini-2.5-flash', fetchFn: f });
  assert.equal(r.ok, true);
  assert.equal(r.usedModel, 'gemini-3.5-flash-lite');
  assert.ok(seen.some((u) => u.includes('/gemini-3.5-flash-lite:generateContent')));
});

test('高峰拥堵 503 / 限流 429 时自动秒切同账号备用模型（如 gemini-3.5-flash -> gemini-3.5-flash-lite）', async () => {
  const seen = [];
  const f = async (url) => {
    seen.push(url);
    if (url.includes('/gemini-3.5-flash:generateContent')) {
      return { ok: false, status: 503, text: async () => '{"error":{"code":503,"status":"UNAVAILABLE","message":"high demand"}}' };
    }
    if (url.includes('/gemini-3.5-flash-lite:generateContent')) {
      return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }) };
    }
    return { ok: false, status: 404, text: async () => 'not found' };
  };
  const r = await llm.testVisualKey({ key: 'AQ.BusyTestKey', model: 'gemini-3.5-flash', fetchFn: f });
  assert.equal(r.ok, true);
  assert.equal(r.usedModel, 'gemini-3.5-flash-lite');
  assert.ok(seen.some((u) => u.includes('/gemini-3.5-flash:generateContent')));
  assert.ok(seen.some((u) => u.includes('/gemini-3.5-flash-lite:generateContent')));
});

test('nativeCaptainChat：内置原生队长支持附带本地参考图 + 系统态势感知 + 503 秒切备用模型', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const tmpImg = path.join(os.tmpdir(), 'cliphive_captain_ref.jpg');
  fs.writeFileSync(tmpImg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]));
  try {
    let sawSys = false;
    let sawImg = false;
    const f = async (url, opt) => {
      const body = JSON.parse(opt.body);
      sawSys = Boolean(body.systemInstruction?.parts?.[0]?.text?.includes('全盘实时战报'));
      sawImg = Boolean(body.contents?.[0]?.parts?.some((p) => p.inlineData?.mimeType === 'image/jpeg'));
      if (url.includes('/gemini-3.5-flash:generateContent')) {
        return { ok: false, status: 503, text: async () => '{"error":{"status":"UNAVAILABLE","message":"busy"}}' };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '收到！已看到你发的参考图，准备派单。\n```cliphive\n{"summary":"派单测试","actions":[{"action":"check_workers"}]}\n```' }] } }],
        }),
      };
    };
    const r = await llm.nativeCaptainChat({
      key: 'AQ.NativeCaptainTest',
      model: 'gemini-3.5-flash',
      systemPrompt: '【ClipHive 影巢·队长全盘实时战报】',
      messages: [{ role: 'user', text: '把这张图做成反应镜头', images: [tmpImg] }],
      fetchFn: f,
    });
    assert.equal(r.ok, true);
    assert.equal(sawSys, true);
    assert.equal(sawImg, true);
    assert.equal(r.usedModel, 'gemini-3.5-flash-lite');
    assert.match(r.text, /check_workers/);
  } finally {
    fs.rmSync(tmpImg, { force: true });
  }
});

test('多 Key 自动轮替池：遇到 429 限流立刻 0 秒切换下一把 Key 并冷却限流 Key；支持逐个测通汇总', async () => {
  llm.clearKeyCooldowns();
  assert.deepEqual(llm.parseKeyList('AQ.KeyOne\nAQ.KeyTwo\nAQ.KeyOne\n'), ['AQ.KeyOne', 'AQ.KeyTwo']);

  const usedKeys = [];
  const f = async (_url, opt) => {
    const k = opt.headers['x-goog-api-key'] || '';
    usedKeys.push(k);
    if (k === 'AQ.KeyOne') {
      return { ok: false, status: 429, text: async () => '{"error":{"status":"RESOURCE_EXHAUSTED","message":"rate limit"}}' };
    }
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: '轮替成功' }] } }] }) };
  };

  // 第 1 次调用：KeyOne 撞 429 -> 自动秒切 KeyTwo 成功
  const r1 = await llm.nativeCaptainChat({
    key: 'AQ.KeyOne\nAQ.KeyTwo',
    model: 'gemini-3.5-flash-lite',
    messages: [{ role: 'user', text: '测试' }],
    fetchFn: f,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.text, '轮替成功');
  assert.ok(usedKeys.includes('AQ.KeyOne') && usedKeys.includes('AQ.KeyTwo'));

  // 第 2 次调用：KeyOne 仍在 65 秒冷却中，直接跳过它直连健康的 KeyTwo
  usedKeys.length = 0;
  const r2 = await llm.nativeCaptainChat({
    key: 'AQ.KeyOne\nAQ.KeyTwo',
    model: 'gemini-3.5-flash-lite',
    messages: [{ role: 'user', text: '再测' }],
    fetchFn: f,
  });
  assert.equal(r2.ok, true);
  assert.deepEqual(usedKeys, ['AQ.KeyTwo']);

  // testVisualKey 逐个测通多把 Key 并汇总成功数与明细
  const t = await llm.testVisualKey({ key: 'AQ.KeyOne\nAQ.KeyTwo', model: 'gemini-3.5-flash-lite', fetchFn: f });
  assert.equal(t.ok, true);
  assert.equal(t.totalKeys, 2);
  assert.equal(t.okKeys, 1);
  assert.equal(t.details[0].ok, false);
  assert.equal(t.details[1].ok, true);
});

test('reversePromptFromMedia：支持爆款视频逐镜时间线反推（含中英双语提示词、声音拆解与验收标准）', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const tmpVid = path.join(os.tmpdir(), 'cliphive_reverse_test.mp4');
  fs.writeFileSync(tmpVid, Buffer.alloc(6000, 2));
  try {
    let sawVideoMime = false;
    let sawHint = false;
    const f = async (_url, opt) => {
      const body = JSON.parse(opt.body);
      const parts = body.contents?.[0]?.parts || [];
      sawVideoMime = parts.some((p) => p.inlineData?.mimeType === 'video/mp4');
      sawHint = String(parts[0]?.text || '').includes('把主角换成小熊猫');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  title: '雪夜运河圣诞祝福',
                  duration_est: '约 8 秒（共 2 个镜头）',
                  style_summary: '暖金街灯与冷蓝雪夜高对比电影感，9:16 竖屏跟拍',
                  sound_design: '轻柔风铃与温和中文祝福对白',
                  shots: [{ time: '0-4s', cn: '低空跟拍小熊猫雪橇飞过运河', en: '1. [0-4s] Tracking shot of a red panda on a sleigh flying over Amsterdam canals...' }],
                  cn_full_prompt: '9:16竖屏，0-4秒跟拍小熊猫驾雪橇飞越雪夜运河，4-8秒特写挥手微笑。',
                  en_full_prompt: '1. [0-4s] 9:16 vertical tracking shot... 2. [4-8s] Close-up... Sound: warm jingle bells.',
                  qc_criteria: '9:16竖屏，主角为小熊猫，动作流畅无穿帮',
                }),
              }],
            },
          }],
        }),
      };
    };
    const r = await llm.reversePromptFromMedia({
      key: 'AQ.ReverseTestKey',
      model: 'gemini-3.5-flash-lite',
      mediaFile: tmpVid,
      mediaType: 'video',
      userHint: '把主角换成小熊猫',
      fetchFn: f,
    });
    assert.equal(sawVideoMime, true);
    assert.equal(sawHint, true);
    assert.equal(r.mediaKind, 'video');
    assert.equal(r.title, '雪夜运河圣诞祝福');
    assert.equal(r.shots.length, 1);
    assert.match(r.enFullPrompt, /Sound:/);
    assert.match(r.cnFullPrompt, /小熊猫/);
  } finally {
    fs.rmSync(tmpVid, { force: true });
  }
});

test('rewritePromptForRevision：中文返修意见秒重写为正向英文电影词，支持脱敏模式', async () => {
  let seenBody = '';
  const f = async (_url, opt) => {
    seenBody = opt.body;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{
          content: {
            parts: [{
              text: '"Medium tracking shot in warm golden hour sunlight. A mother drops her grocery bag and bends down as her baby stroller begins rolling; a luminous translucent angel silhouette on the brick wall clearly extends a glowing hand onto the stroller handle, visibly halting the wheels."',
            }],
          },
        }],
      }),
    };
  };
  const r = await llm.rewritePromptForRevision({
    key: 'AQ.RewriteTestKey',
    model: 'gemini-3.5-flash-lite',
    originalPrompt: 'A woman pushes a stroller past a brick wall.',
    feedback: '不行，人物掉东西太假了，天使的暗中帮助也看不到，天使帮助人的视觉感太弱了',
    stage: 'video',
    mode: 'revision',
    fetchFn: f,
  });
  assert.equal(r.ok, true);
  assert.match(seenBody, /天使的暗中帮助/);
  assert.ok(!r.prompt.startsWith('"') && !r.prompt.endsWith('"'), '应自动去除外层引号');
  assert.match(r.prompt, /luminous translucent angel silhouette/i);
});
