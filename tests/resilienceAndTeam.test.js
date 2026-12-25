const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const selectorMgr = require('../electron/selectorManager');
const visionLocator = require('../electron/visionLocator');
const teamBundle = require('../electron/teamBundle');
const llm = require('../electron/llm');

test('selectorManager：加载内置规则、拉取云端热更新覆盖且拦截原型污染键', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-sel-'));
  try {
    selectorMgr.setRuntimeDataDir(dir);
    const builtin = selectorMgr.getPlatformRules('flow');
    assert.ok(Array.isArray(builtin.accountDetailSelectors) && builtin.accountDetailSelectors.length >= 3);
    assert.ok(builtin.accountDetailSelectors[0].includes('帳戶詳細資料'));

    const mockFetch = async () => ({
      ok: true,
      json: async () => ({
        schemaVersion: 1,
        updatedAt: '2026-12-26',
        flow: { creditsCount: '.new-credits-class' },
        __proto__: { polluted: true },
      }),
    });
    const res = await selectorMgr.syncRemoteSelectors({ repo: 'demo/repo', dataDir: dir, fetchFn: mockFetch });
    assert.equal(res.ok, true);
    assert.equal(res.updatedAt, '2026-12-26');
    const updated = selectorMgr.getPlatformRules('flow', dir);
    assert.equal(updated.creditsCount, '.new-credits-class');
    assert.equal(({}).polluted, undefined);
    // 未覆盖字段仍保留内置值
    assert.ok(updated.promptEditor.includes('ProseMirror'));
  } finally {
    selectorMgr.setRuntimeDataDir('');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('visionLocator：归一化坐标 [0..1000] 精准换算视口像素并拦截越界值', () => {
  assert.deepEqual(visionLocator.mapNormalizedPoint(500, 250, 1200, 800), { x: 600, y: 200 });
  assert.deepEqual(visionLocator.mapNormalizedPoint(0, 1000, 1000, 800), { x: 4, y: 796 });
  assert.equal(visionLocator.mapNormalizedPoint(-10, 500, 1000, 800), null);
  assert.equal(visionLocator.mapNormalizedPoint(1200, 500, 1000, 800), null);
});

test('teamBundle：导出团队模板严格剔除所有个人密钥与账号，导入白名单防越权', () => {
  const dirtySettings = {
    sheetUrl: 'https://docs.google.com/spreadsheets/d/demo123/edit',
    langCode: 'pt',
    aspectRatio: '9:16',
    teamSop: '严禁静态假动画',
    motionPreset: 'oral_breathing',
    customMotionPresets: [{ id: 'custom_a', group: '自定义', name: '⭐ 缓推', cn: '', en: 'Slow push-in.', qc: '平稳' }],
    trimBreath: true,
    subtitleMode: 'dual',
    maxVisualRetries: 1,
    // 敏感字段必须被彻底剥离！
    llm: { key: 'AIzaSySecretKeyShouldNeverExport123456', model: 'gemini-3.5-flash' },
    gdrive: { clientId: 'secret-client', refreshTokenEnc: 'enc:secret' },
    apiToken: 'super-secret-token',
    pairCode: '998877',
    userName: '内部测试名',
    cloudFolder: 'C:\\Users\\SecretUser\\Downloads',
  };
  const bundle = teamBundle.exportTeamTemplate(dirtySettings);
  const raw = JSON.stringify(bundle);
  assert.ok(!raw.includes('AIzaSySecret'));
  assert.ok(!raw.includes('super-secret-token'));
  assert.ok(!raw.includes('refreshTokenEnc'));
  assert.ok(!raw.includes('SecretUser'));
  assert.equal(bundle.settings.maxVisualRetries, 1);
  assert.equal(bundle.settings.subtitleMode, 'dual');

  // 导入时即使恶意塞入 apiToken/llm 也绝不透传
  const malicious = { ...bundle, settings: { ...bundle.settings, apiToken: 'hacked', llm: { key: 'bad' }, maxVisualRetries: 99 } };
  const patch = teamBundle.parseTeamTemplate(JSON.stringify(malicious));
  assert.equal(patch.apiToken, undefined);
  assert.equal(patch.llm, undefined);
  assert.equal(patch.maxVisualRetries, 5); // 自动钳制在安全上限 5
  assert.equal(patch.teamSop, '严禁静态假动画');
});

test('buildSanitizedDiagnostics：自动打码隐藏 API Key、Bearer Token、邮箱与系统用户名路径', () => {
  const report = teamBundle.buildSanitizedDiagnostics({
    version: '1.2.0',
    accounts: [{ platform: 'flow', email: 'realuser@gmail.com', loggedIn: true, enabled: true, credits: 752 }],
    recentLogs: [{
      at: Date.now(),
      level: 'error',
      cat: 'qc',
      text: 'Key AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz failed with Bearer tok_1234567890abcdef at C:\\Users\\Alice\\file.mp4',
    }],
  });
  assert.ok(!report.includes('AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz'));
  assert.ok(!report.includes('tok_1234567890abcdef'));
  assert.ok(!report.includes('realuser@gmail.com'));
  assert.ok(!report.includes('C:\\Users\\Alice'));
  assert.ok(report.includes('[KEY_REDACTED]'));
  assert.ok(report.includes('[TOKEN_REDACTED]'));
  assert.ok(report.includes('re***@gmail.com'));
  assert.ok(report.includes('C:\\Users\\[USER]'));
});

test('llm.fissionReversePrompts 与 locateUiElementByVision 正常解析 Gemini 结构化输出', async () => {
  const mockFissionFetch = async () => ({
    ok: true,
    json: async () => ({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              variants: [
                { title: '圣诞老人版', angle: '节日奇幻', cn_prompt: '中文分镜1', en_prompt: '35mm slow dolly in, Santa in red velvet coat, Sound: sleigh bells.', qc_criteria: '动作自然无穿帮' },
                { title: '小熊猫版', angle: '萌宠反差', cn_prompt: '中文分镜2', en_prompt: '50mm tracking shot, red panda in snow, Sound: soft crunching snow.', qc_criteria: '毛发自然生动' },
              ],
            }),
          }],
        },
      }],
    }),
  });
  const fiss = await llm.fissionReversePrompts({
    key: 'AIzaSyMockTestKeyForUnitTest12345678',
    title: '原爆款',
    enPrompt: 'Original hit prompt',
    count: 2,
    fetchFn: mockFissionFetch,
  });
  assert.equal(fiss.variants.length, 2);
  assert.equal(fiss.variants[0].title, '圣诞老人版');

  const mockVisionFetch = async () => ({
    ok: true,
    json: async () => ({
      candidates: [{
        content: { parts: [{ text: JSON.stringify({ found: true, x: 940, y: 45, reason: 'top-right account details button' }) }] },
      }],
    }),
  });
  const loc = await llm.locateUiElementByVision({
    key: 'AIzaSyMockTestKeyForUnitTest12345678',
    imageBase64: 'iVBORw0KGgo=',
    targetDescription: 'Account details button',
    fetchFn: mockVisionFetch,
  });
  assert.equal(loc.found, true);
  assert.equal(loc.x, 940);
  assert.equal(loc.y, 45);
});
