const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { PLATFORMS, GOOGLE_SHARED_PLATFORMS, byId, accountSupportsStage } = require('../electron/platforms');
const { adapters } = require('../electron/adapters');
const gemini = require('../electron/adapters/gemini');
const chatgpt = require('../electron/adapters/chatgpt');
const { detectLoggedInScript } = require('../electron/loginHelper');
const antiRisk = require('../electron/antiRisk');
const S = require('../electron/scheduler');
const { Engine } = require('../electron/engine');

test('八大平台池全员就绪，Google 系三合一共享登录组包含 Flow / Vids / Gemini', () => {
  assert.equal(PLATFORMS.length, 8);
  assert.deepEqual(GOOGLE_SHARED_PLATFORMS, ['flow', 'vids', 'gemini']);
  for (const p of PLATFORMS) {
    assert.equal(p.adapterReady, true, `${p.id} 必须为已就绪`);
    assert.ok(adapters[p.id] && typeof adapters[p.id].generate === 'function', `${p.id} 适配器必须已注册`);
  }
  assert.equal(byId('gemini').supportsImage, true);
  assert.equal(byId('gemini').supportsVideo, false);
  assert.equal(byId('chatgpt').supportsImage, true);
  assert.equal(byId('chatgpt').supportsVideo, false);
});

test('能力路由保护：ChatGPT 绝不接视频单；Gemini 默认仅接生图单，仅开启 geminiAllowVideo 后才接视频单', () => {
  const gptAcc = { id: 'a1', platform: 'chatgpt', enabled: true, loggedIn: true, credits: 3, busy: false };
  const gemFree = { id: 'a2', platform: 'gemini', enabled: true, loggedIn: true, credits: 20, busy: false, geminiAllowVideo: false };
  const gemPro = { id: 'a3', platform: 'gemini', enabled: true, loggedIn: true, credits: 50, busy: false, geminiAllowVideo: true };

  assert.equal(accountSupportsStage(gptAcc, 'image'), true);
  assert.equal(accountSupportsStage(gptAcc, 'video'), false);
  assert.equal(accountSupportsStage(gemFree, 'image'), true);
  assert.equal(accountSupportsStage(gemFree, 'video'), false);
  assert.equal(accountSupportsStage(gemPro, 'video'), true);

  assert.equal(S.pickAccount([gptAcc], ['chatgpt'], 'video'), null);
  assert.equal(S.pickAccount([gptAcc], ['chatgpt'], 'image')?.acc.id, 'a1');
  assert.equal(S.pickAccount([gemFree], ['gemini'], 'video'), null);
  assert.equal(S.pickAccount([gemFree, gemPro], ['gemini'], 'video')?.acc.id, 'a3');
});

test('Gemini 与 ChatGPT 适配器：额度解析、9:16 生图提示词构造与人机验证检测精准有效', () => {
  assert.equal(gemini.parseGeminiQuota('Welcome to Google AI Pro').credits, 50);
  assert.equal(gemini.parseGeminiQuota("You've reached your daily image generation limit").credits, 0);
  assert.equal(gemini.detectGeminiChallenge('Our systems have detected unusual traffic from your computer'), true);
  const gPrompt = gemini.buildGeminiPrompt({ imagePrompt: 'An angel descending over a Maputo plaza' }, 'image', '9:16');
  assert.match(gPrompt, /9:16/);
  assert.match(gPrompt, /Generate a single photorealistic/i);

  // ChatGPT 兼容免费号 + 付费号 + 免费号每日上限识别
  assert.equal(chatgpt.parseChatGptQuota('ChatGPT Free plan · Upgrade to Plus').credits, 3);
  assert.equal(chatgpt.parseChatGptQuota('ChatGPT Plus workspace').credits, 40);
  assert.equal(chatgpt.parseChatGptQuota("You've reached your image generation limit. Try again after 24 hours.").credits, 0);
  assert.equal(chatgpt.parseChatGptQuota('您已达到图像生成上限，请升级到 Plus').credits, 0);
  assert.equal(chatgpt.detectChatGptChallenge('Verify you are human', false), true);
  assert.equal(chatgpt.detectChatGptChallenge('normal page', true), true);
  const cPrompt = chatgpt.buildChatGptPrompt({ imagePrompt: '75-year-old grandmother on a wooden log bridge' }, '9:16');
  assert.match(cPrompt, /9:16/);
  assert.match(cPrompt, /Create a single photorealistic/i);

  // 登录检测脚本语法与域名边界防仿冒校验
  for (const plat of ['gemini', 'chatgpt', 'flow', 'vids', 'muse', 'dreamina', 'dola', 'vidu']) {
    const script = detectLoggedInScript(plat);
    assert.doesNotThrow(() => new Function(script), `${plat} 登录检测脚本必须是合法 JS`);
  }
  assert.ok(detectLoggedInScript('gemini').includes('(?:^|\\.)gemini\\.google\\.com'));
  assert.ok(detectLoggedInScript('chatgpt').includes('(?:^|\\.)(?:chatgpt\\.com|chat\\.openai\\.com)'));
});

test('多账号防风控：WebRTC 防泄露参数、稳定窗口微差、同 IP 同平台串行错峰锁 & 异代理并行', () => {
  assert.deepEqual(antiRisk.WEBRTC_LEAK_GUARD_SWITCH, ['force-webrtc-ip-handling-policy', 'disable_non_proxied_udp']);

  const vp1a = antiRisk.getAccountViewportSize('acc_alpha');
  const vp1b = antiRisk.getAccountViewportSize('acc_alpha');
  assert.deepEqual(vp1a, vp1b);
  assert.ok(vp1a.width >= 1140 && vp1a.width <= 1340);
  assert.ok(vp1a.height >= 760 && vp1a.height <= 880);

  // 同 IP（均未配独立代理）的两个 ChatGPT 账号在 real 模式下严格错峰串行，绝不同时并发
  const state = {
    settings: { mode: 'real', sameIpStagger: true },
    accounts: [
      { id: 'g1', platform: 'chatgpt', email: 'u1@test.com', proxy: '', enabled: true, loggedIn: true, credits: 3, busy: false },
      { id: 'g2', platform: 'chatgpt', email: 'u2@test.com', proxy: '', enabled: true, loggedIn: true, credits: 3, busy: false },
    ],
    projects: [
      S.createProject({
        title: '双图测试',
        platform: 'chatgpt',
        imageOnly: true,
        deliveryMode: 'image_only',
        shots: [
          { imagePrompt: 'shot 1', videoPrompt: '' },
          { imagePrompt: 'shot 2', videoPrompt: '' },
        ],
      }),
    ],
  };

  const t0 = 1_700_000_000_000;
  const jobs1 = S.dispatch(state, { now: t0 });
  assert.equal(jobs1.length, 1, '同 IP 同平台两号不能同时并发派单');

  // 完成后立即触发 5~12s 错峰冷却
  S.complete(state, jobs1[0], { ok: true, file: 'a.png' });
  const nowAfter = Date.now();
  const jobsImmediate = S.dispatch(state, { now: nowAfter + 500 });
  assert.equal(jobsImmediate.length, 0, '刚完成 0.5 秒内同 IP 处于 5~12s 错峰冷却期');

  const jobsLater = S.dispatch(state, { now: nowAfter + 15000 });
  assert.equal(jobsLater.length, 1, '错峰冷却期过后自动放行下一号');

  // 配备不同独立代理的两号可以同时并发！
  const proxyState = {
    settings: { mode: 'real', sameIpStagger: true },
    accounts: [
      { id: 'p1', platform: 'chatgpt', email: 'p1@test.com', proxy: 'http://10.0.0.1:8080', enabled: true, loggedIn: true, credits: 3, busy: false },
      { id: 'p2', platform: 'chatgpt', email: 'p2@test.com', proxy: 'http://10.0.0.2:8080', enabled: true, loggedIn: true, credits: 3, busy: false },
    ],
    projects: [
      S.createProject({
        title: '异代理并行测试',
        platform: 'chatgpt',
        imageOnly: true,
        deliveryMode: 'image_only',
        shots: [
          { imagePrompt: 'shot 1', videoPrompt: '' },
          { imagePrompt: 'shot 2', videoPrompt: '' },
        ],
      }),
    ],
  };
  const parallelJobs = S.dispatch(proxyState, { now: t0 });
  assert.equal(parallelJobs.length, 2, '配置了不同独立代理的两号允许并行开工');
});

test('全 8 平台统一防风控：纯净 Chrome UA/Sec-CH-UA 清洗、硬件权限拒绝、全平台通用人机探测与同谷歌邮箱跨产品错峰', () => {
  const dirtyUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ClipHive/1.2.1 Chrome/136.0.7103.49 Electron/45.8.2 Safari/537.36';
  const cleanUa = antiRisk.buildCleanChromeUserAgent(dirtyUa, '136.0.7103.49', 'win32');
  assert.doesNotMatch(cleanUa, /Electron|ClipHive/i);
  assert.match(cleanUa, /Chrome\/136\.0\.7103\.49/);

  const cleanCh = antiRisk.sanitizeSecChUa('"Chromium";v="136", "Electron";v="45", "ClipHive";v="1", "Not.A/Brand";v="99"');
  assert.doesNotMatch(cleanCh, /Electron|ClipHive/i);
  assert.match(cleanCh, /Chromium/);

  assert.equal(antiRisk.BLOCKED_FINGERPRINT_PERMISSIONS.has('geolocation'), true);
  assert.equal(antiRisk.BLOCKED_FINGERPRINT_PERMISSIONS.has('usb'), true);
  assert.equal(antiRisk.BLOCKED_FINGERPRINT_PERMISSIONS.has('hid'), true);

  // 通用人机验证探测覆盖 Cloudflare / reCAPTCHA / 字节滑块 / 谷歌安全校验，且脚本语法合法
  assert.doesNotThrow(() => new Function(antiRisk.CHALLENGE_PROBE_SCRIPT));
  assert.equal(antiRisk.isChallengeText('Please complete the security verification / 拖动滑块完成验证'), true);
  assert.equal(antiRisk.isChallengeText('Normal video generation ready'), false);

  // 同一个 Google 邮箱在 Flow 和 Vids 两个池不能同一毫秒并发（防止单谷歌号跨产品同时并发触发风控）
  const gState = {
    settings: { mode: 'real', sameIpStagger: true },
    accounts: [
      { id: 'gf1', platform: 'flow', email: 'same@gmail.com', proxy: '', enabled: true, loggedIn: true, credits: 100, busy: false },
      { id: 'gv1', platform: 'vids', email: 'same@gmail.com', proxy: '', enabled: true, loggedIn: true, credits: 500, busy: false },
    ],
    projects: [
      S.createProject({ title: 'Flow片', platform: 'flow', withImage: false, shots: [{ videoPrompt: 'v1' }] }),
      S.createProject({ title: 'Vids片', platform: 'vids', withImage: false, shots: [{ videoPrompt: 'v2' }] }),
    ],
  };
  const gJobs = S.dispatch(gState, { now: 1_700_000_000_000 });
  assert.equal(gJobs.length, 1, '同一 Google 邮箱跨 Flow/Vids 必须串行错峰，绝不同时并发');

  // 渐进式风控退避（全 8 平台统一）：连败 2 次冷却 >= 2 分钟，连败 3 次熔断 >= 10 分钟
  const backoffAcc = { id: 'm1', platform: 'muse', email: 'm@test.com', proxy: '', enabled: true, loggedIn: true, credits: 100, busy: true, consecutiveFails: 1 };
  const fakeShot = { id: 's1', index: 1, stage: 'video', status: 'running', retries: 0, versions: [], triedAccounts: [] };
  S.complete({ settings: { mode: 'demo' } }, { shot: fakeShot, account: backoffAcc, cost: 5 }, { ok: false, code: 'ERROR', message: 'timeout' });
  assert.equal(backoffAcc.consecutiveFails, 2);
  assert.ok(backoffAcc.cooldownUntil >= Date.now() + 110 * 1000, '连败 2 次应触发 2 分钟轻度风控冷却');
  backoffAcc.busy = true;
  backoffAcc.cooldownUntil = 0;
  S.complete({ settings: { mode: 'demo' } }, { shot: fakeShot, account: backoffAcc, cost: 5 }, { ok: false, code: 'ERROR', message: 'timeout' });
  assert.equal(backoffAcc.consecutiveFails, 3);
  assert.ok(backoffAcc.cooldownUntil >= Date.now() + 9 * 60 * 1000, '连败 3 次应触发 10 分钟保护熔断');
  assert.equal(backoffAcc.needsAttention, true);
});

test('首帧墙接力：在 ChatGPT/Gemini 生完首帧图后，点「一键转拍视频」自动接力到健康视频池', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive-img2vid-'));
  try {
    const imgPath = path.join(tmpDir, 's1.png');
    fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const eng = new Engine({ dataDir: tmpDir });
    const gptId = eng.addAccount({ platform: 'chatgpt', email: 'gpt@test.com' });
    const flowId = eng.addAccount({ platform: 'flow', email: 'flow@test.com' });
    eng.updateAccount(gptId, { loggedIn: true, credits: 3 });
    eng.updateAccount(flowId, { loggedIn: true, credits: 100 });

    const [prjId] = eng.createProjects(
      [{ title: 'GPT生图接力Flow视频', shots: [{ image_prompt: 'hero', video_prompt: 'hero walks', voiceover: 'hi', duration: '6s' }] }],
      { platform: 'chatgpt', withImage: true, deliveryMode: 'image_only' }
    );
    const prj = eng.state.projects.find((p) => p.id === prjId);
    prj.shots[0].status = 'approved';
    prj.shots[0].versions.push({ v: 1, stage: 'image', file: imgPath, account: gptId, platform: 'chatgpt', prompt: 'hero' });

    const res = eng.launchProjectVideos(prjId, '');
    assert.equal(res.ok, true);
    assert.equal(res.count, 1);
    assert.equal(res.platform, 'flow', '纯生图池开闸转视频时应自动接力给健康的视频池 Flow');
    assert.equal(prj.shots[0].stage, 'video');
    assert.equal(prj.shots[0].status, 'queued');
    assert.equal(prj.shots[0].sourceImage, imgPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('新用户冷启动与老版本升级迁移兼容：老 state.json 平滑补齐默认值，reassignPool 绝不把视频单迁给纯生图池，refreshDaily 不覆盖付费号高额度', () => {
  const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive-fresh-'));
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive-legacy-'));
  try {
    // 1. 全新用户冷启动（无 state.json）
    const freshEng = new Engine({ dataDir: freshDir });
    assert.equal(freshEng.state.settings.mode, 'real');
    assert.equal(freshEng.state.settings.sameIpStagger, true);
    assert.equal(freshEng.state.settings.agreementVersion, '');
    assert.equal(freshEng.state.settings.deliveryMode, 'final_video');

    // 2. 老用户从 v1.1.x 升级（state.json 缺少 sameIpStagger / deliveryMode / metrics / geminiAllowVideo）
    fs.writeFileSync(path.join(legacyDir, 'state.json'), JSON.stringify({
      accounts: [
        { id: 'old_m1', platform: 'muse', email: 'old@test.com', enabled: true, loggedIn: true, credits: 80, busy: true },
        { id: 'old_gpt_plus', platform: 'chatgpt', email: 'plus@test.com', enabled: true, loggedIn: true, credits: 40, refreshDay: 'Mon Jan 01 2024', busy: false },
        { id: 'old_gpt_free', platform: 'chatgpt', email: 'free@test.com', enabled: true, loggedIn: true, credits: 0, refreshDay: 'Mon Jan 01 2024', busy: false },
      ],
      projects: [],
      settings: { theme: 'dark', fontScale: 'normal', mode: 'real' },
    }));
    const upEng = new Engine({ dataDir: legacyDir });
    assert.equal(upEng.state.settings.sameIpStagger, true);
    assert.equal(upEng.state.settings.deliveryMode, 'final_video');
    assert.equal(upEng.state.accounts[0].busy, false, '崩溃/升级重启后运行中账号自动解锁');

    // 3. refreshDaily：付费 Plus 号保持 40 不回降，免费耗尽号次日回血至 3
    upEng.refreshDaily();
    assert.equal(upEng.state.accounts.find((a) => a.id === 'old_gpt_plus').credits, 40);
    assert.equal(upEng.state.accounts.find((a) => a.id === 'old_gpt_free').credits, 3);

    // 4. reassignPool 严禁把视频阶段任务迁移到纯生图池 ChatGPT
    upEng.updateAccount('old_m1', { credits: 0 });
    upEng.createProjects([{ title: '视频单防误迁', shots: [{ voiceover: 'hi', video_prompt: 'walk', duration: '6s' }] }], { platform: 'muse', withImage: false });
    const mv = upEng.reassignPool({ fromPlatform: 'muse', toPlatform: 'chatgpt', force: true });
    assert.equal(mv.movedProjects, 0, '视频阶段项目绝不允许被转池到纯生图池 ChatGPT');
  } finally {
    fs.rmSync(freshDir, { recursive: true, force: true });
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }
});
