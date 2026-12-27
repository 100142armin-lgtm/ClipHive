const test = require('node:test');
const assert = require('node:assert');
const S = require('../electron/scheduler');

const mkState = () => ({
  accounts: [
    { id: 'a1', platform: 'muse', enabled: true, loggedIn: true, credits: 100, busy: false },
    { id: 'a2', platform: 'muse', enabled: true, loggedIn: true, credits: 50, busy: false },
    { id: 'a3', platform: 'vidu', enabled: true, loggedIn: false, credits: 90, busy: false },
    { id: 'a4', platform: 'flow', enabled: true, loggedIn: true, credits: 50, busy: false },
  ],
  projects: [],
});
const shots = [{ voiceover: 'x', image_prompt: 'i', video_prompt: 'v' }];

test('QC 跳过未登录账号并优先高积分', () => {
  const st = mkState();
  const p = S.createProject({ title: 't', shots, platform: 'muse', withImage: false });
  st.projects.push(p);
  const jobs = S.dispatch(st);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].account.id, 'a1');
});

test('严格分池隔离：指定 Google Vids 的任务绝不会串池使用 Muse 或 Flow 账号', () => {
  const st = mkState();
  const p = S.createProject({ title: 'vids-only', shots, platform: 'vids', withImage: false });
  st.projects.push(p);
  const jobs = S.dispatch(st);
  assert.equal(jobs.length, 0); // vids 池暂无账号，绝不借用 muse/flow 的额度
});

test('额度耗尽自动换本平台下一个号，不卡死', () => {
  const st = mkState();
  const p = S.createProject({ title: 't', shots, platform: 'muse', withImage: false });
  st.projects.push(p);
  const [job] = S.dispatch(st);
  S.complete(st, job, { ok: false, code: 'NO_CREDITS' });
  assert.equal(p.shots[0].status, 'queued');
  const [job2] = S.dispatch(st);
  assert.equal(job2.account.id, 'a2');
});

test('人工退回带意见，仅重跑该分镜', () => {
  const st = mkState();
  const p = S.createProject({ title: 't', shots: [...shots, ...shots], platform: 'muse', withImage: false });
  st.projects.push(p);
  for (const j of S.dispatch(st)) S.complete(st, j, { ok: true, file: 'f.mp4' });
  assert.ok(S.approve(st, p.shots[0].id));
  assert.ok(S.reject(st, p.shots[1].id, '镜头太晃'));
  assert.equal(p.shots[0].status, 'approved');
  assert.equal(p.shots[1].status, 'queued');
  assert.match(p.shots[1].videoPrompt, /镜头太晃/);
  assert.equal(S.readyToCompose(p), false);
});

test('图片通过后进入视频阶段', () => {
  const st = mkState();
  const p = S.createProject({ title: 't', shots, platform: 'muse', withImage: true });
  st.projects.push(p);
  for (const j of S.dispatch(st)) S.complete(st, j, { ok: true, file: 'i.png' });
  S.approve(st, p.shots[0].id);
  assert.equal(p.shots[0].stage, 'video');
  assert.equal(p.shots[0].status, 'queued');
});

test('尾帧续写等待上一段通过并继承尾帧图，同时锁本平台', () => {
  const st = mkState();
  const p = S.createProject({
    title: 'ZB-小明测试-20261209-PT',
    withImage: false,
    platform: 'muse',
    shots: [
      { voiceover: 'part 1', video_prompt: 'v1', sourceImage: 'orig.jpg', useTailFrame: false },
      { voiceover: 'part 2', video_prompt: 'v2', sourceImage: '', useTailFrame: true },
    ],
  });
  st.projects.push(p);
  const j1 = S.dispatch(st);
  assert.equal(j1.length, 1); // 第2段在等第1段尾帧，不提前派发
  assert.equal(p.lockedPlatform, 'muse');
  S.complete(st, j1[0], { ok: true, file: 'v1.mp4', tailFrameFile: 'v1_tail.jpg' });
  assert.equal(S.dispatch(st).length, 0); // 第1段尚未人工通过，第2段继续等
  S.approve(st, p.shots[0].id);
  const j2 = S.dispatch(st);
  assert.equal(j2.length, 1);
  assert.equal(j2[0].shot.sourceImage, 'v1_tail.jpg'); // 自动继承上一段尾帧
  assert.equal(j2[0].account.platform, 'muse'); // 锁定同平台
});

test('触发额度上限进入 6 小时休眠，连续失败 3 次自动熔断 5 分钟，超限卡死不死循环', () => {
  const st = mkState();
  const p = S.createProject({ title: 'cb-test', shots, platform: 'muse', withImage: false });
  st.projects.push(p);

  // NO_CREDITS -> 6小时休眠冷却
  const [j1] = S.dispatch(st);
  S.complete(st, j1, { ok: false, code: 'NO_CREDITS', message: '7天额度已满' });
  assert.equal(st.accounts[0].credits, 0);
  assert.ok(st.accounts[0].quotaExhaustedUntil > Date.now() + 5 * 60 * 60 * 1000);
  assert.ok(st.accounts[0].cooldownUntil >= st.accounts[0].quotaExhaustedUntil);

  // a2 渐进式风控退避：连续失败 2 次轻度冷却 2 分钟；冷却过后第 3 次仍失败 -> 10 分钟熔断冷却
  for (let i = 0; i < 3; i++) {
    p.shots[0].status = 'queued';
    p.shots[0].retries = 0;
    if (i === 2) {
      assert.ok(st.accounts[1].cooldownUntil > Date.now() + 90 * 1000, '连败 2 次应触发 2 分钟轻度退避');
      st.accounts[1].cooldownUntil = 0; // 模拟 2 分钟轻度冷却期满后再次派单
    }
    const [j] = S.dispatch(st);
    assert.equal(j.account.id, 'a2');
    S.complete(st, j, { ok: false, code: 'ERROR', message: 'timeout' });
  }
  assert.equal(st.accounts[1].consecutiveFails, 3);
  assert.ok(st.accounts[1].cooldownUntil > Date.now() + 9 * 60 * 1000);
  assert.equal(S.qcAccount(st.accounts[1], 5).ok, false);

  // reapStuck 超过最大重试次数后转为 failed，绝不无限死循环
  p.shots[0].status = 'running';
  p.shots[0].retries = 3;
  p.shots[0].startedAt = Date.now() - 15 * 60 * 1000;
  const n = S.reapStuck(st);
  assert.equal(n, 1);
  assert.equal(p.shots[0].status, 'failed');
});

test('Engine 非阻塞异步 AI 看脸质检：不占队员名额、变脸自动返工、通过自动放行解锁尾帧、多镜头同片不拆池', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { Engine } = require('../electron/engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive_eng_qc_'));
  try {
    let qcCallCount = 0;
    let releaseQc;
    const qcPending = new Promise((r) => { releaseQc = r; });
    const driver = {
      async generate({ shot }) {
        return {
          ok: true,
          file: path.join(dir, `shot_${shot.index}_v${shot.versions.length + 1}.mp4`),
          tailFrameFile: path.join(dir, `shot_${shot.index}_tail.jpg`),
          qcGridFile: path.join(dir, `shot_${shot.index}_grid.jpg`),
        };
      },
      async compose() { return path.join(dir, 'final.mp4'); },
    };
    const eng = new Engine({
      dataDir: dir,
      driver,
      visualQcFn: async () => {
        qcCallCount++;
        if (qcCallCount === 1) {
          await qcPending;
          return { pass: false, score: 4, consistent: false, reason: '人脸漂移', revisionNote: 'Lock character face strictly' };
        }
        return { pass: true, score: 9, consistent: true, reason: '人物服装高度一致', revisionNote: '' };
      },
    });
    eng.state.settings.autoApprove = true;
    eng.state.settings.aiVisualQc = true;
    eng.state.settings.llm = { provider: 'gemini', base: 'https://x', model: 'gemini-2.5-flash', key: 'AIzaTest' };
    eng.state.accounts.push(
      { id: 'a1', platform: 'muse', email: 'm1@test', enabled: true, loggedIn: true, credits: 100, busy: false },
      { id: 'a2', platform: 'vids', email: 'v1@test', enabled: true, loggedIn: true, credits: 500, busy: false }
    );
    const prj = S.createProject({
      title: '多镜头故事',
      platform: 'muse',
      withImage: false,
      lockPlatform: true,
      shots: [
        { voiceover: 'part 1', video_prompt: 'v1', sourceImage: 'anchor.jpg', anchorImage: 'anchor.jpg', useTailFrame: false },
        { voiceover: 'part 2', video_prompt: 'v2', sourceImage: '', anchorImage: 'anchor.jpg', useTailFrame: true },
      ],
    });
    eng.state.projects.push(prj);

    // 第 1 次执行镜头 1：队员交片后应立即释放（busy === false），同时后台处于 AI 审片 checking
    const [j1] = S.dispatch(eng.state);
    await eng.run(j1);
    assert.equal(eng.state.accounts[0].busy, false, '队员必须在 AI 审片开始前就立即释放');
    assert.equal(prj.shots[0].aiQc.status, 'checking');
    assert.equal(prj.shots[0].status, 'review');

    // 放行第 1 次 AI 审片结果（判定不通过）-> 自动带纠偏建议退回重拍
    releaseQc();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(prj.shots[0].status, 'queued');
    assert.equal(prj.shots[0].visualRetries, 1);
    assert.match(prj.shots[0].videoPrompt, /Lock character face strictly/);

    // 第 2 次执行镜头 1 -> AI 审片通过（9/10）-> 自动放行并解锁镜头 2 继承尾帧与锚点原图
    const [j2] = S.dispatch(eng.state);
    await eng.run(j2);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(prj.shots[0].status, 'approved');
    assert.equal(prj.shots[0].aiQc.status, 'pass');

    // 验证同片锁池保护：镜头 1 已通过，reassignPool 绝不可把镜头 2 拆分迁到 Google Vids
    const moved = eng.reassignPool({ fromPlatform: 'muse', toPlatform: 'vids' });
    assert.equal(moved.movedProjects, 0);
    assert.equal(moved.skippedMixed, 1);
    assert.equal(prj.lockedPlatform, 'muse');

    // 镜头 2 自动接力且同时持有上段尾帧 + 基准人物原图
    const [j3] = S.dispatch(eng.state);
    assert.equal(j3.shot.index, 2);
    assert.equal(j3.account.platform, 'muse');
    assert.match(j3.shot.sourceImage, /shot_1_tail\.jpg$/);
    assert.equal(j3.shot.anchorImage, 'anchor.jpg');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('平台硬锁双保险：全局只用 Muse 绝不唤醒其他池任务，且阻止 reassignPool 跨池转单', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { Engine } = require('../electron/engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive_plat_lock_'));
  try {
    const eng = new Engine({ dataDir: dir, driver: { generate: async () => ({ ok: true, file: 'a.mp4' }) } });
    eng.state.accounts.push(
      { id: 'm1', platform: 'muse', email: 'm1@t', enabled: true, loggedIn: true, credits: 100, busy: false },
      { id: 'v1', platform: 'vids', email: 'v1@t', enabled: true, loggedIn: true, credits: 500, busy: false }
    );
    eng.state.settings.lockedPlatform = 'muse';
    eng.createProjects([{ title: 'Muse任务', shots }], { platform: 'muse', withImage: false });
    eng.createProjects([{ title: '旧Vids任务', shots }], { platform: 'vids', withImage: false, strictPlatform: false });

    // 1. 调度器在全局锁死 muse 时，只派发 Muse 任务，Vids 旧任务绝不唤醒
    const jobs = S.dispatch(eng.state);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].account.platform, 'muse');
    assert.equal(jobs[0].project.title, 'Muse任务');

    // 2. 全局硬锁拦截 reassignPool 转去 vids
    const r1 = eng.reassignPool({ fromPlatform: 'muse', toPlatform: 'vids' });
    assert.equal(r1.blockedByLock, true);
    assert.equal(r1.movedProjects, 0);

    // 3. 即使解除全局硬锁，口头指定的 strictPlatform 项目仍受保护不被转池
    eng.state.settings.lockedPlatform = '';
    eng.state.projects[0].shots[0].status = 'queued';
    const r2 = eng.reassignPool({ fromPlatform: 'muse', toPlatform: 'vids' });
    assert.equal(r2.blockedByLock, false);
    assert.equal(r2.movedProjects, 0);
    assert.equal(r2.skippedStrict, 1);

    // 4. 验证项目验收标准 qcCriteria 自动穿透到所有子镜头
    eng.createProjects([{ title: '母子反应', qcCriteria: '表情丰富自然、小孩古灵精怪', shots }], { platform: 'muse', withImage: false });
    const latest = eng.state.projects[eng.state.projects.length - 1];
    assert.equal(latest.qcCriteria, '表情丰富自然、小孩古灵精怪');
    assert.equal(latest.shots[0].qcCriteria, '表情丰富自然、小孩古灵精怪');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('防穿帮安全阀（Fail-Closed）：AI 视觉审片报 403 异常时绝不自动放行上云，统一拦在质检台并告警', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { Engine } = require('../electron/engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive_qc_failclosed_'));
  try {
    const incidents = [];
    const driver = {
      async generate({ shot }) {
        return {
          ok: true,
          file: path.join(dir, `shot_${shot.index}.mp4`),
          qcVideoFile: path.join(dir, `shot_${shot.index}_qcvid.mp4`),
          qcGridFile: path.join(dir, `shot_${shot.index}_grid.jpg`),
        };
      },
      async compose() { throw new Error('未通过审片的镜头绝不应进入拼片上云！'); },
    };
    const eng = new Engine({
      dataDir: dir,
      driver,
      onIncident: (inc) => incidents.push(inc),
      visualQcFn: async () => {
        throw new Error('Vertex AQ. 密钥无权限/已失效 (HTTP 403) [gemini-2.5-flash]: PERMISSION_DENIED');
      },
    });
    eng.state.settings.autoApprove = true;
    eng.state.settings.aiVisualQc = true;
    eng.state.settings.llm = { provider: 'Google Gemini (Vertex Express)', base: 'https://aiplatform.googleapis.com/v1/publishers/google/models', model: 'gemini-2.5-flash', key: 'AQ.BrokenKey' };
    eng.state.accounts.push({ id: 'f1', platform: 'flow', email: 'f1@test', enabled: true, loggedIn: true, credits: 1000, busy: false });
    const prj = S.createProject({ title: '小羊2027', platform: 'flow', withImage: false, shots });
    eng.state.projects.push(prj);

    const [job] = S.dispatch(eng.state);
    await eng.run(job);
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(prj.shots[0].status, 'review', '视觉 Key 报 403 时必须停在 review 质检台，严禁自动 approve！');
    assert.equal(prj.shots[0].aiQc.status, 'error');
    assert.match(prj.shots[0].aiQc.reason, /PERMISSION_DENIED/);
    assert.equal(S.readyToCompose(prj), false);
    assert.ok(incidents.some((i) => i.kind === 'visual_qc_error'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('防幽灵任务串台：删除正在运行的旧项目后立即建新单，旧任务迟到返回绝不抢占队员状态或跑幽灵质检', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { Engine } = require('../electron/engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive_ghost_guard_'));
  try {
    let finishOld;
    let qcRuns = 0;
    const oldPending = new Promise((r) => { finishOld = r; });
    let callIdx = 0;
    const driver = {
      async generate({ shot }) {
        callIdx++;
        if (callIdx === 1) {
          await oldPending;
          return { ok: true, file: path.join(dir, 'old.mp4'), qcVideoFile: path.join(dir, 'old_qc.mp4') };
        }
        return { ok: true, file: path.join(dir, `new_${shot.index}.mp4`), qcVideoFile: path.join(dir, 'new_qc.mp4') };
      },
    };
    const eng = new Engine({
      dataDir: dir,
      driver,
      visualQcFn: async () => { qcRuns++; return { pass: true, score: 9, reason: 'ok' }; },
    });
    eng.state.settings.llm = { provider: 'gemini', base: 'https://x', model: 'gemini-3.5-flash-lite', key: 'AQ.Test' };
    eng.state.accounts.push({ id: 'f1', platform: 'flow', email: 'f1@test', enabled: true, loggedIn: true, credits: 1000, busy: false });

    const oldPrj = S.createProject({ title: '旧圣诞老人', platform: 'flow', withImage: false, shots });
    eng.state.projects.push(oldPrj);
    const [oldJob] = S.dispatch(eng.state);
    const oldRunPromise = eng.run(oldJob);

    // 模拟队长清队列删掉旧项目，立刻新建同名新项目并开跑
    eng.removeProject(oldPrj.id);
    const newPrj = S.createProject({ title: '新圣诞老人', platform: 'flow', withImage: false, shots });
    eng.state.projects.push(newPrj);
    const [newJob] = S.dispatch(eng.state);
    assert.equal(eng.state.accounts[0].busy, true);

    // 此时迟到的旧任务突然返回 ok:true -> 必须被彻底忽略，绝不能把新任务的 busy 清成 false，也不触发幽灵质检！
    finishOld();
    await oldRunPromise;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(eng.state.accounts[0].busy, true, '迟到的旧任务绝不可释放新任务占用的队员！');
    assert.equal(qcRuns, 0, '已删除项目的旧任务绝不可触发幽灵 AI 质检！');
    assert.equal(newPrj.shots[0].status, 'running');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AI 审片干净重写提示词 + 仅存本地模式（autoUploadCloud:false）绝不触发自动上传云盘', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { Engine } = require('../electron/engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive_rewrite_local_'));
  try {
    let cloudUploadCalls = 0;
    const outFinal = path.join(dir, 'final_local.mp4');
    const driver = {
      async generate({ shot }) {
        return { ok: true, file: path.join(dir, `s${shot.index}.mp4`), qcVideoFile: path.join(dir, `s${shot.index}_qc.mp4`) };
      },
      async compose() {
        fs.writeFileSync(outFinal, Buffer.from('mp4data'));
        return outFinal;
      },
    };
    const eng = new Engine({
      dataDir: dir,
      driver,
      onFinalVideo: async () => { cloudUploadCalls++; return { ok: true, webViewLink: 'https://drive.google.com/x' }; },
      visualQcFn: async () => ({
        pass: false,
        score: 3,
        physicsOk: false,
        reason: '小羊倒着走',
        revisionNote: 'walk forward',
        rewrittenPrompt: 'A gentle white lamb walks steadily FORWARD across a sunlit meadow with a golden number 7 strapped firmly to its back with rope.',
      }),
    });
    eng.state.settings.llm = { provider: 'gemini', base: 'https://x', model: 'gemini-3.5-flash-lite', key: 'AQ.Test' };
    eng.state.settings.autoUploadCloud = false;
    eng.state.accounts.push({ id: 'f1', platform: 'flow', email: 'f1@test', enabled: true, loggedIn: true, credits: 1000, busy: false });
    const prj = S.createProject({ title: '本地测试片', platform: 'flow', withImage: false, shots });
    eng.state.projects.push(prj);

    const [j1] = S.dispatch(eng.state);
    await eng.run(j1);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(prj.shots[0].status, 'queued');
    assert.equal(prj.shots[0].videoPrompt, 'A gentle white lamb walks steadily FORWARD across a sunlit meadow with a golden number 7 strapped firmly to its back with rope.');
    assert.ok(!prj.shots[0].videoPrompt.includes('Revision notes:'), '有干净重写提示词时不应再拼接冗长 Revision notes');

    // 手动模拟全部通过并拼片 -> 因为 autoUploadCloud:false，绝不调用 onFinalVideo 上传云盘
    prj.shots[0].status = 'approved';
    await eng.compose(prj);
    assert.equal(prj.finalFile, outFinal);
    assert.equal(cloudUploadCalls, 0, '关闭自动上传云盘后，成片只能保存在本地，不可触发云盘直传');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('纯生图模式（imageOnly:true）：任务走 image 阶段，质检通过后直接完工不强行转拍视频', () => {
  const st = mkState();
  const p = S.createProject({ title: '圣诞老人夜景图', shots, platform: 'muse', imageOnly: true });
  st.projects.push(p);
  assert.equal(p.imageOnly, true);
  assert.equal(p.shots[0].stage, 'image');
  assert.equal(p.shots[0].imageOnly, true);
  const [j] = S.dispatch(st);
  assert.equal(j.shot.stage, 'image');
  S.complete(st, j, { ok: true, file: 'santa.png' });
  assert.equal(p.shots[0].status, 'review');
  assert.equal(S.approve(st, p.shots[0].id), true);
  assert.equal(p.shots[0].status, 'approved', '纯生图任务通过后必须直接完工，不可转入 video 阶段');
  assert.equal(p.shots[0].stage, 'image');
  assert.equal(S.readyToCompose(p), true);
});

test('人工退回 AI 返修导演重写 + POLICY_BLOCKED 不误惩罚健康账号且自动脱敏重拍一次', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { Engine } = require('../electron/engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive_policy_rev_'));
  try {
    let runCount = 0;
    const driver = {
      async generate({ shot }) {
        runCount++;
        if (runCount === 1) {
          return { ok: false, code: 'POLICY_BLOCKED', message: 'Google Flow 内容安全审核拦截：policy violation' };
        }
        return { ok: true, file: path.join(dir, `ok_${shot.index}.mp4`) };
      },
      async compose() { return path.join(dir, 'out.mp4'); },
    };
    const eng = new Engine({
      dataDir: dir,
      driver,
      rewritePromptFn: async ({ mode }) => ({
        ok: true,
        prompt: mode === 'sanitize'
          ? 'Warm uplifting golden hour cinematic shot of a guardian shadow gently steadying a rolling stroller along a sunlit brick sidewalk.'
          : 'Medium shot in golden hour light, luminous angel silhouette clearly holds the stroller handle firmly while the mother picks up fallen oranges.',
      }),
    });
    eng.state.settings.llm = { provider: 'gemini', base: 'https://x', model: 'gemini-3.5-flash-lite', key: 'AQ.Test' };
    eng.state.accounts.push({ id: 'f1', platform: 'flow', email: 'f1@test', enabled: true, loggedIn: true, credits: 800, busy: false, consecutiveFails: 0 });
    const prj = S.createProject({ title: '天使守护测试', platform: 'flow', withImage: false, shots });
    eng.state.projects.push(prj);

    // 1. 首次运行遇到 POLICY_BLOCKED -> 健康账号不记失败、不冷却；AI 自动脱敏改词并重新排队！
    const [j1] = S.dispatch(eng.state);
    await eng.run(j1);
    assert.equal(eng.state.accounts[0].consecutiveFails, 0, 'POLICY_BLOCKED 绝不可惩罚健康账号的连续失败计数');
    assert.ok(!eng.state.accounts[0].cooldownUntil, 'POLICY_BLOCKED 绝不可触发健康账号冷却熔断');
    assert.equal(prj.shots[0].status, 'queued', '首次 POLICY_BLOCKED 自动脱敏后应重新进入 queued');
    assert.match(prj.shots[0].videoPrompt, /Warm uplifting golden hour/);

    // 2. 第二次跑成功进入 review -> 老板写中文意见退回返工 -> AI 返修导演自动重写成干净英文词！
    const [j2] = S.dispatch(eng.state);
    await eng.run(j2);
    assert.equal(prj.shots[0].status, 'review');
    await eng.reject(prj.shots[0].id, '天使帮助的视觉感太弱了');
    assert.equal(prj.shots[0].status, 'queued');
    assert.match(prj.shots[0].videoPrompt, /luminous angel silhouette clearly holds/);
    assert.ok(!prj.shots[0].videoPrompt.includes('Revision notes:'), 'AI 重写后不应残留中英混杂的 Revision notes');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Engine.addAccountsBulk：批量导入多邮箱自动去重、免存密码并保留备注昵称', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { Engine } = require('../electron/engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive_bulk_acc_'));
  try {
    const eng = new Engine({ dataDir: dir, driver: { generate: async () => ({ ok: true }) } });
    const r1 = eng.addAccountsBulk({
      platform: 'muse',
      entries: [
        { email: 'team1@example.com', displayName: '小红1号' },
        { email: 'TEAM1@example.com', displayName: '重复忽略' },
        { email: 'team2@example.com' },
      ],
    });
    assert.equal(r1.addedCount, 2);
    assert.deepEqual(r1.skipped, ['TEAM1@example.com']);
    assert.equal(eng.state.accounts[0].displayName, '小红1号');
    assert.equal(eng.state.accounts[0].password, '', '批量建号不应存任何密码');

    // 二次粘贴相同邮箱自动跳过
    const r2 = eng.addAccountsBulk({
      platform: 'muse',
      entries: [{ email: 'team2@example.com' }, { email: 'team3@example.com' }],
    });
    assert.equal(r2.addedCount, 1);
    assert.deepEqual(r2.skipped, ['team2@example.com']);
    assert.equal(eng.state.accounts.length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('切回自由模式（lockedPlatform:""）自动释放旧排队项目的 strictPlatform，队长可立刻转池', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { Engine } = require('../electron/engine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive_unlock_'));
  try {
    const eng = new Engine({ dataDir: dir, driver: { generate: async () => ({ ok: true }) } });
    eng.setSettings({ lockedPlatform: 'muse' });
    eng.createProjects([{ title: '旧Muse任务', shots }], { platform: 'muse', withImage: false, lockPlatform: true });
    assert.equal(eng.state.projects[0].strictPlatform, true);

    // 仍在硬锁时禁止转池
    const blocked = eng.reassignPool({ fromPlatform: 'muse', toPlatform: 'vids' });
    assert.equal(blocked.blockedByLock, true);

    // 老板点「自由」解锁后，旧排队项目的 strictPlatform 自动释放；
    // 规则 A：若原池仍有可用额度账号，必须继续同池轮询，严禁提前跨池
    eng.state.accounts.push(
      { id: 'm1', platform: 'muse', email: 'm1@t', enabled: true, loggedIn: true, credits: 50, busy: false },
      { id: 'v1', platform: 'vids', email: 'v1@t', enabled: true, loggedIn: true, credits: 500, busy: false }
    );
    eng.setSettings({ lockedPlatform: '' });
    assert.equal(eng.state.projects[0].strictPlatform, false);
    const staySame = eng.reassignPool({ fromPlatform: 'muse', toPlatform: 'vids' });
    assert.equal(staySame.movedProjects, 0);
    assert.equal(staySame.skippedHasCredits, 1, '同平台还有可用额度号时应继续同池轮询，不提前切池');

    // 规则 B：当原平台全部账号积分耗尽（含剩 2% 低于 Muse 5% 起拍门槛、无任何可接力号）后，
    // 即使旧项目带有历史 strictPlatform:true，自由模式下也自动放行切换到健康池接力完成，且 quotas().usable 准确报 0
    eng.state.accounts[0].credits = 2;
    eng.state.projects[0].strictPlatform = true;
    assert.equal(eng.quotas().find((q) => q.platform === 'muse').usable, 0, '低于视频起拍门槛的号不应误计为可用');
    eng.state.projects[0].shots.push({ id: 's2', index: 2, stage: 'video', status: 'queued', sourceImage: 'tail1.jpg', anchorImage: 'anchor.jpg', versions: [] });
    eng.state.projects[0].shots[0].status = 'approved';
    const moved = eng.reassignPool({ fromPlatform: 'muse', toPlatform: 'vids' });
    assert.equal(moved.movedProjects, 1);
    assert.equal(moved.movedShots, 1);
    assert.equal(eng.state.projects[0].platform, 'vids');
    assert.equal(eng.state.projects[0].strictPlatform, false);
    assert.equal(eng.state.projects[0].shots[1].sourceImage, 'tail1.jpg', '跨池接力必须保留上段尾帧');

    // 防重复建单护栏：未完成项目同名检测命中，已完工项目不阻拦
    assert.ok(eng.findActiveDuplicate('旧Muse任务'), '未完工同名项目应被防重护栏拦截');
    assert.ok(eng.findActiveDuplicate('  旧muse任务  '), '忽略大小写与首尾空格命中');
    eng.state.projects[0].finalFile = 'done.mp4';
    assert.equal(eng.findActiveDuplicate('旧Muse任务'), null, '已完工项目不拦截后续新项目');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
