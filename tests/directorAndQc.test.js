const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../electron/scheduler');
const { Engine } = require('../electron/engine');
const llm = require('../electron/llm');
const commander = require('../electron/commanderProtocol');

test('scheduler.approve：先图后片（withImage:true）首帧图通过后自动把该图绑定到 shot.sourceImage 再转视频', () => {
  const st = { accounts: [], projects: [], settings: {} };
  const prj = S.createProject({
    title: '摩西过红海',
    platform: 'flow',
    withImage: true,
    shots: [
      { voiceover: 'Shot 1', image_prompt: 'Moses standing by sea', video_prompt: 'Moses raises staff', duration: '8s' },
      { voiceover: 'Shot 2', image_prompt: 'Sea parting', video_prompt: 'Walls of water rise', duration: '8s' },
    ],
  });
  st.projects.push(prj);
  assert.equal(prj.shots[0].stage, 'image');
  assert.equal(prj.shots[1].stage, 'image');
  assert.equal(prj.shots[1].useTailFrame, false, 'withImage 模式每镜独立生首帧图，不应阻塞等待前镜视频');

  prj.shots[0].status = 'review';
  prj.shots[0].versions.push({ v: 1, stage: 'image', file: '/tmp/shot1_first_frame.png' });
  const ok = S.approve(st, prj.shots[0].id);
  assert.equal(ok, true);
  assert.equal(prj.shots[0].stage, 'video');
  assert.equal(prj.shots[0].status, 'queued');
  assert.equal(prj.shots[0].sourceImage, '/tmp/shot1_first_frame.png', '必须把通过的首帧图自动绑定到视频阶段 sourceImage');
});

test('Engine 首帧图阶段 AI 查脸审片：人物不一致自动退回重画，一致时 100% 遵循 autoApprove 开关', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-img-qc-'));
  try {
    const img1 = path.join(dir, 'shot1_v1.png');
    const img2 = path.join(dir, 'shot1_v2.png');
    fs.writeFileSync(img1, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(img2, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    let genCount = 0;
    let qcCalls = [];
    const driver = {
      async generate({ stage }) {
        genCount++;
        return { ok: true, file: stage === 'image' ? (genCount === 1 ? img1 : img2) : path.join(dir, 'v.mp4') };
      },
    };
    const eng = new Engine({
      dataDir: dir,
      driver,
      visualQcFn: async (arg) => {
        qcCalls.push(arg);
        if (qcCalls.length === 1) {
          return { pass: false, score: 4, consistent: false, animated: true, physicsOk: true, matchesRequirement: false, mode: 'image', reason: '天使铠甲领口过低且缺少左臂婴儿', rewrittenPrompt: 'Adult male angel in high-collar champagne gold armor cradling infant securely in left arm' };
        }
        return { pass: true, score: 9, consistent: true, animated: true, physicsOk: true, matchesRequirement: true, mode: 'image', reason: '人物五官、高领铠甲与婴儿均完全一致' };
      },
    });
    eng.state.settings.llm = { provider: 'gemini', base: 'https://x', model: 'gemini-3.5-flash', key: 'AQ.Test' };
    eng.state.settings.autoApprove = true;
    eng.state.accounts.push({ id: 'f1', platform: 'flow', email: 'f1@t', enabled: true, loggedIn: true, credits: 100, busy: false });
    eng.createProjects([{
      title: '神迹降临',
      platform: 'flow',
      withImage: true,
      characterProfile: '32岁男性天使，高领香槟金雕花胸甲，左臂始终稳稳托抱婴儿',
      shots: [{ voiceover: 'Mas Deus ouviu o teu clamor.', image_prompt: 'Angel portrait', video_prompt: 'Angel descends', duration: '6s' }],
    }], { platform: 'flow', withImage: true });

    // 第 1 次生图：触发 AI 首帧图查脸，识别出缺婴儿 → 自动退回重画
    const [j1] = S.dispatch(eng.state);
    await eng.run(j1);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(qcCalls.length, 1);
    assert.equal(qcCalls[0].stage, 'image');
    assert.match(qcCalls[0].characterProfile, /左臂始终稳稳托抱婴儿/);
    assert.equal(eng.state.projects[0].shots[0].stage, 'image');
    assert.equal(eng.state.projects[0].shots[0].status, 'queued', '不一致的首帧图必须自动退回重画');

    // 第 2 次生图：AI 查脸通过 + autoApprove:true → 自动携带通过的首帧图 img2 转入视频阶段！
    const [j2] = S.dispatch(eng.state);
    await eng.run(j2);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(qcCalls.length, 2);
    assert.equal(eng.state.projects[0].shots[0].stage, 'video', '开启自动放行时，首帧图通过后必须自动转入视频阶段');
    assert.equal(eng.state.projects[0].shots[0].sourceImage, img2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('visualQcCheck：图片对比查脸 + 铁面门槛(>=7分/mismatches一票否决) + 视频附带 0.05s 首帧图', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-vqc-'));
  try {
    const anchor = path.join(dir, 'anchor.jpg');
    const cand = path.join(dir, 'cand.png');
    const startF = path.join(dir, 'start.jpg');
    const vid = path.join(dir, 'clip.mp4');
    fs.writeFileSync(anchor, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]));
    fs.writeFileSync(cand, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]));
    fs.writeFileSync(startF, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]));
    fs.writeFileSync(vid, Buffer.alloc(6000, 1));

    // 1. 图片阶段：即使模型误给 pass:true，只要 mismatches 非空或分数 < 7 必须一票否决
    let seenPrompt = '';
    const rImg = await llm.visualQcCheck({
      key: 'AIzaTestImgQc',
      stage: 'image',
      imageFile: cand,
      anchorImage: anchor,
      characterProfile: '75岁非洲老妇人，青绿色针织开衫，芥末黄长裙',
      prompt: 'Elderly woman on log bridge',
      fetchFn: async (_u, opt) => {
        const body = JSON.parse(opt.body);
        seenPrompt = body.contents[0].parts[0].text;
        return {
          ok: true, status: 200,
          json: async () => ({ candidates: [{ content: { parts: [{ text: '{"pass":true,"score":7,"consistent":true,"mismatches":["skirt turned blue instead of mustard yellow"],"animated":true,"physics_ok":true,"matches_requirement":true,"reason":"裙子颜色不对"}' }] } }] }),
        };
      },
    });
    assert.match(seenPrompt, /FIXED CHARACTER & PROP ASSET SHEET/);
    assert.equal(rImg.mode, 'image');
    assert.equal(rImg.consistent, false, 'mismatches 非空时必须强制判 consistent:false');
    assert.equal(rImg.pass, false);

    // 2. 视频阶段：携带 anchor + 0.05s startFrameFile + mp4
    let seenMimes = [];
    const rVid = await llm.visualQcCheck({
      key: 'AIzaTestVidQc',
      stage: 'video',
      videoFile: vid,
      startFrameFile: startF,
      anchorImage: anchor,
      prompt: 'Angel descends',
      fetchFn: async (_u, opt) => {
        const body = JSON.parse(opt.body);
        seenMimes = body.contents[0].parts.filter((p) => p.inlineData).map((p) => p.inlineData.mimeType);
        return {
          ok: true, status: 200,
          json: async () => ({ candidates: [{ content: { parts: [{ text: '{"pass":true,"score":6,"consistent":true,"mismatches":[],"animated":true,"physics_ok":true,"matches_requirement":true,"reason":"一般般"}' }] } }] }),
        };
      },
    });
    assert.deepEqual(seenMimes, ['image/jpeg', 'image/jpeg', 'video/mp4']);
    assert.equal(rVid.pass, false, '铁面门槛 >=7 分，6 分不得放行');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rankCaptainGeminiModels 与 commanderProtocol：旗舰 Pro 排第一、剧本圣经与本地图片路径注入战报', () => {
  const ranked = llm.rankCaptainGeminiModels(['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-3.5-pro', 'gemini-2.5-pro', 'gemini-3.5-flash']);
  assert.equal(ranked[0], 'gemini-3.5-pro');
  assert.equal(ranked[1], 'gemini-2.5-pro');
  assert.equal(ranked[ranked.length - 1], 'gemini-2.5-flash-lite');

  const brief = commander.buildBriefing({
    pools: [],
    accounts: [],
    projects: [],
    scriptBible: '《神迹降临：2027天国邀请》8 镜完整莫桑比克葡语剧本',
    recentAssets: ['C:\\Users\\demo\\Downloads\\影巢成片\\神迹降临-S01.png'],
  });
  assert.match(brief, /当前定稿剧本/);
  assert.match(brief, /莫桑比克葡语剧本/);
  assert.match(brief, /神迹降临-S01\.png/);
  assert.match(brief, /save_script/);
});

test('全链路本地耗时打点与分平台均速统计：生图/生片/通过耗时与 state.metrics 准确累计', () => {
  const prj = S.createProject({
    title: '耗时统计测试',
    platform: 'flow',
    withImage: true,
    shots: [{ voiceover: '镜头1', image_prompt: 'p1', video_prompt: 'v1' }],
  });
  const acc = { id: 'a1', platform: 'flow', email: 'u@test.com', enabled: true, loggedIn: true, credits: 100, busy: false };
  const state = { accounts: [acc], projects: [prj], settings: {}, metrics: {} };
  const shot = prj.shots[0];

  shot.status = 'running';
  shot.startedAt = Date.now() - 12000;
  S.complete(state, { project: prj, shot, account: acc, cost: 0 }, { ok: true, file: 'C:\\tmp\\s1.png' });
  assert.ok(shot.timings.image.durationMs >= 11500);
  assert.equal(state.metrics.flow.imageCount, 1);
  assert.ok(state.metrics.flow.imageMs >= 11500);

  S.approve(state, shot.id);
  shot.status = 'running';
  shot.startedAt = Date.now() - 45000;
  S.complete(state, { project: prj, shot, account: acc, cost: 10 }, { ok: true, file: 'C:\\tmp\\s1.mp4' });
  assert.ok(shot.timings.video.durationMs >= 44500);
  assert.equal(state.metrics.flow.videoCount, 1);
  assert.ok(state.metrics.flow.videoMs >= 44500);

  S.approve(state, shot.id);
  assert.equal(shot.status, 'approved');
  assert.ok(shot.approvedAt > 0);
  assert.ok(shot.timings.totalMs >= 11500);
});

test('AI 脱敏剥离 JSON 外壳 + Vids 撞图风控详细日志诊断、有备用池保图转池与一键去图纯文生重拍', async () => {
  // 1. rewritePromptForRevision 剥离模型误包的 {"prompt":"..."} JSON 外壳
  const rw = await llm.rewritePromptForRevision({
    key: 'AIzaTestUnwrapJson',
    originalPrompt: 'Angel holding infant above crimson river',
    feedback: '這項要求似乎違反相關條款',
    mode: 'sanitize',
    fetchFn: async () => ({
      ok: true, status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: '```json\n{"prompt": "Cinematic warm golden light over a peaceful rocky riverbank, dignified angel in champagne armor extends a comforting hand toward an elderly woman smiling with relief."}\n```' }] } }],
      }),
    }),
  });
  assert.equal(rw.ok, true);
  assert.ok(!rw.prompt.startsWith('{'), '必须剥离 JSON 外壳，不得把 {"prompt":...} 贴进平台');
  assert.match(rw.prompt, /Cinematic warm golden light/);

  // 2. Vids 带图拦截：第 1 次文字脱敏写清平台原话与诱因；第 2 次仍拒且 Flow 有额度时自动保图转池；retryWithoutImage 撤图重拍
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive-policy-'));
  const logs = [];
  let vidsHits = 0;
  try {
    const eng = new Engine({
      dataDir: tmpDir,
      log: { add: (lv, cat, text, detail) => logs.push({ lv, cat, text, detail }), error: (cat, p, r) => logs.push({ lv: 'error', cat, text: `${p}：${r}` }) },
      driver: {
        generate: async ({ account }) => {
          if (account.platform === 'vids') {
            vidsHits++;
            return { ok: false, code: 'POLICY_BLOCKED', message: 'Google Vids 内容安全审核拦截：這項要求似乎違反相關條款，請試著提出其他問題。' };
          }
          return { ok: true, file: path.join(tmpDir, 'ok.mp4') };
        },
        compose: async () => path.join(tmpDir, 'final.mp4'),
      },
      rewritePromptFn: async () => ({ ok: true, prompt: 'Peaceful warm golden riverbank scene with graceful elderly woman smiling.' }),
    });
    eng.setSettings({ llm: { provider: 'gemini', base: '', model: 'gemini-3.5-flash', key: 'x' }, aiVisualQc: false });
    const vidsId = eng.addAccount({ platform: 'vids', email: 'v@test.com' });
    const flowId = eng.addAccount({ platform: 'flow', email: 'f@test.com' });
    eng.updateAccount(vidsId, { loggedIn: true, credits: 300 });
    eng.updateAccount(flowId, { loggedIn: true, credits: 100 });
    const [prjId] = eng.createProjects([{
      title: '神迹测试',
      platform: 'vids',
      shots: [{ voiceover: '镜头7', video_prompt: 'Angel with infant beside crimson river', sourceImage: 'C:\\tmp\\baby_ref.png' }],
    }], { platform: 'vids', withImage: false });

    const prj = eng.state.projects.find((p) => p.id === prjId);
    const shot = prj.shots[0];
    // 第 1 次 tick：Vids 拦截 → 脱敏改词 + 日志包含平台原话与疑似触发点
    await eng.tick();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(vidsHits, 1);
    assert.equal(shot.status, 'queued');
    assert.equal(shot.sourceImage, 'C:\\tmp\\baby_ref.png', '第 1 次脱敏必须保留原图');
    assert.ok(logs.some((l) => l.text.includes('這項要求似乎違反相關條款') && l.text.includes('婴儿/儿童')), '日志必须写清平台原话与具体触发原因');

    // 第 2 次 tick：Vids 带图仍拦截 → 自动保图转派至 Flow 池接力
    await eng.tick();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(vidsHits, 2);
    assert.equal(prj.lockedPlatform, 'flow', '有宽容备用池时必须自动保图转池至 Flow');
    assert.equal(shot.sourceImage, 'C:\\tmp\\baby_ref.png');
    assert.ok(logs.some((l) => l.text.includes('参考图触发 Vids 图片风控') && l.text.includes('Google Flow')));

    // 验证 retryWithoutImage 撤掉参考图重新排队
    await eng.retryWithoutImage(shot.id);
    assert.equal(shot.sourceImage, '');
    assert.equal(shot.status, 'queued');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Engine.clearProjects 同步解除旧项目 scriptBible 剧本锁，防止换新剧本串台', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive-clear-'));
  try {
    const eng = new Engine({ dataDir: tmpDir, driver: { generate: async () => ({ ok: true }), compose: async () => '' } });
    eng.setSettings({ scriptBible: '旧剧本《神迹降临》' });
    eng.createProjects([{ title: '旧片', shots: [{ voiceover: 'v1', image_prompt: 'p1', video_prompt: 'v1' }] }], { platform: 'flow', withImage: false });
    assert.equal(eng.state.settings.scriptBible, '旧剧本《神迹降临》');
    eng.clearProjects();
    assert.equal(eng.state.projects.length, 0);
    assert.equal(eng.state.settings.scriptBible, '', '清空队列必须同步解除旧剧本锁');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('方式 A 以图锁图闭环：镜头1定妆锚点自动继承给后续镜头 + 指定参照镜头返工 + 分镜墙一键开闸转视频', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive-wall-'));
  const img1 = path.join(tmpDir, 'shot1_anchor.png');
  const img2 = path.join(tmpDir, 'shot2_frame.png');
  const img5 = path.join(tmpDir, 'shot5_angel.png');
  fs.writeFileSync(img1, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(img2, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(img5, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  try {
    const eng = new Engine({
      dataDir: tmpDir,
      driver: { generate: async () => ({ ok: true, file: img1 }), compose: async () => path.join(tmpDir, 'final.mp4') },
    });
    const a1 = eng.addAccount({ platform: 'flow', email: 'f1@test.com' });
    const a2 = eng.addAccount({ platform: 'flow', email: 'f2@test.com' });
    eng.updateAccount(a1, { loggedIn: true, credits: 100 });
    eng.updateAccount(a2, { loggedIn: true, credits: 100 });

    const [prjId] = eng.createProjects([{
      title: '分镜墙测试片',
      platform: 'flow',
      withImage: true,
      shots: [
        { voiceover: 'S01', image_prompt: 'church man', video_prompt: 'v1' },
        { voiceover: 'S02', image_prompt: 'angel descends', video_prompt: 'v2' },
      ],
    }], { platform: 'flow', withImage: true });

    // 1. 镜头 1 未出图前，即使有 2 个空闲账号，镜头 2 必须等待镜头 1 定妆锚点
    const firstJobs = S.dispatch(eng.state);
    assert.equal(firstJobs.length, 1);
    assert.equal(firstJobs[0].shot.index, 1);

    // 2. 镜头 1 出图后，镜头 2 自动继承镜头 1 首帧图作为 sourceImage & anchorImage！（测试单步跳过同 IP 错峰等待）
    S.complete(eng.state, firstJobs[0], { ok: true, file: img1 });
    const nextJobs = S.dispatch(eng.state, { sameIpStagger: false });
    assert.equal(nextJobs.length, 1);
    assert.equal(nextJobs[0].shot.index, 2);
    assert.equal(nextJobs[0].shot.sourceImage, img1);
    assert.equal(nextJobs[0].shot.anchorImage, img1);
    S.complete(eng.state, nextJobs[0], { ok: true, file: img2 });

    // 3. 退回镜头 2 并显式指定参照 img5（例如镜头 5 天使图），必须绑定到 shot.sourceImage！
    const prj = eng.state.projects.find((p) => p.id === prjId);
    const shot2 = prj.shots[1];
    // 3a. 安全边界：尝试注入非图片文件（state.json）或目录外任意图片，均被拦截不覆盖 sourceImage
    const secretFile = path.join(tmpDir, 'state.json');
    fs.writeFileSync(secretFile, '{"secret":"nope"}');
    await eng.reject(shot2.id, '尝试非法绑定非图片', secretFile);
    assert.equal(shot2.sourceImage, img1);
    shot2.status = 'review';

    // 3b. 合法的 dataDir 内图片 refImageFile 正常绑定
    await eng.reject(shot2.id, '天使脸和金甲参照镜头5', img5);
    assert.equal(shot2.sourceImage, img5);
    assert.equal(shot2.anchorImage, img5);
    assert.equal(shot2.status, 'queued');

    // 重新模拟镜头 2 出图待确认
    shot2.status = 'review';
    shot2.versions.push({ v: 2, stage: 'image', file: img2, account: a1, platform: 'flow', prompt: 'p2', at: Date.now() });

    // 4. 分镜墙一键开闸转拍视频（并切到 Muse 池）：两镜全部自动绑定各自首帧图转入 stage: 'video'
    const res = eng.launchProjectVideos(prjId, 'muse');
    assert.equal(res.ok, true);
    assert.equal(res.count, 2);
    assert.equal(prj.lockedPlatform, 'muse');
    assert.equal(prj.shots[0].stage, 'video');
    assert.equal(prj.shots[0].sourceImage, img1);
    assert.equal(prj.shots[1].stage, 'video');
    assert.equal(prj.shots[1].sourceImage, img2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3档交付终点(clips_only 无损归档不拼片 + composeProjectNow 后悔药)与全目录缓存清理(含 exports 可选清空)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive-delivery-'));
  try {
    const assetsDir = path.join(tmpDir, 'assets');
    const postDir = path.join(tmpDir, 'postprocess');
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.mkdirSync(postDir, { recursive: true });
    const v1 = path.join(assetsDir, 'clip1.mp4');
    const v2 = path.join(assetsDir, 'clip2.mp4');
    const junk = path.join(postDir, 'old_trim.mp4');
    fs.writeFileSync(v1, Buffer.alloc(4096, 0x11));
    fs.writeFileSync(v2, Buffer.alloc(4096, 0x22));
    fs.writeFileSync(junk, Buffer.alloc(8192, 0x33));

    const { makeRealDriver } = require('../electron/drivers');
    let concatCalled = false;
    const realDrv = makeRealDriver({ openWindow: async () => { throw new Error('unused'); } });
    const driver = {
      ...realDrv,
      async compose(args) {
        if (args.project.deliveryMode === 'final_video') {
          concatCalled = true;
          const out = path.join(args.dataDir, 'exports', `${args.project.title}_merged.mp4`);
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.writeFileSync(out, Buffer.alloc(9000, 0x44));
          return { finalFile: out, exportedDir: null, exportedFiles: [out], deliveryMode: 'final_video', postProcessNotes: [] };
        }
        return realDrv.compose(args);
      },
    };

    const eng = new Engine({ dataDir: tmpDir, driver });
    const [prjId] = eng.createProjects([{
      title: '单镜剪映包测试',
      platform: 'muse',
      withImage: false,
      deliveryMode: 'clips_only',
      shots: [
        { voiceover: 'S01', video_prompt: 'v1' },
        { voiceover: 'S02', video_prompt: 'v2' },
      ],
    }], { platform: 'muse', withImage: false, deliveryMode: 'clips_only' });

    const prj = eng.state.projects.find((p) => p.id === prjId);
    prj.shots[0].status = 'approved';
    prj.shots[0].versions.push({ v: 1, stage: 'video', file: v1, account: 'a1', platform: 'muse', prompt: 'v1', at: Date.now() });
    prj.shots[1].status = 'approved';
    prj.shots[1].versions.push({ v: 1, stage: 'video', file: v2, account: 'a1', platform: 'muse', prompt: 'v2', at: Date.now() });

    // 1. clips_only 走归档：绝不触发拼片，自动无损拷出 S01_镜头1.mp4 与 S02_镜头2.mp4
    await eng.compose(prj);
    assert.equal(concatCalled, false);
    assert.equal(prj.deliveryMode, 'clips_only');
    assert.ok(prj.exportedDir && fs.existsSync(prj.exportedDir));
    assert.equal(prj.exportedFiles.length, 2);
    assert.ok(fs.existsSync(path.join(prj.exportedDir, 'S01_镜头1.mp4')));
    assert.ok(fs.existsSync(path.join(prj.exportedDir, 'S02_镜头2.mp4')));

    // 2. 缓存统计必须包含 assets + postprocess，同时单独统计 exports
    const st1 = eng.getCacheStats();
    assert.ok(st1.cleanableFiles >= 3);
    assert.equal(st1.exportsFiles, 2);

    // 3. 默认清理缓存只清 assets/postprocess，绝不误删 exports 成片包
    const c1 = eng.cleanAllUnusedAssets({ includeExports: false });
    assert.ok(c1.deletedFiles >= 3);
    assert.equal(fs.existsSync(junk), false);
    assert.equal(fs.existsSync(path.join(prj.exportedDir, 'S01_镜头1.mp4')), true);

    // 4. 后悔药 composeProjectNow：若重新放入原片可一键补拼为 final_video
    fs.writeFileSync(v1, Buffer.alloc(4096, 0x11));
    const up = await eng.composeProjectNow(prjId);
    assert.equal(up.ok, true);
    assert.equal(concatCalled, true);
    assert.equal(prj.deliveryMode, 'final_video');

    // 5. includeExports:true 连同 exports/ 历史成片一并清空
    const c2 = eng.cleanAllUnusedAssets({ includeExports: true });
    assert.ok(c2.deletedFiles >= 3);
    assert.equal(eng.getCacheStats().exportsFiles, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
