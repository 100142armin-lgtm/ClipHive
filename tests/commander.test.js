const test = require('node:test');
const assert = require('node:assert');
const C = require('../electron/commanderProtocol');

test('从老板网页回复中精准提取 ```cliphive 指令块', () => {
  const reply = `收到，我看了当前员工状态，Muse 3个号满血，准备分派如下：
\`\`\`cliphive
{"summary":"前2条给Muse，第3条给Vids","actions":[{"action":"dispatch_sheet","platform":"muse","rowIndices":[0,1]},{"action":"dispatch_sheet","platform":"vids","rowIndices":[2]}]}
\`\`\`
执行后请汇报进度。`;
  const cmd = C.extractCommanderCommands(reply);
  assert.ok(cmd);
  assert.equal(cmd.summary, '前2条给Muse，第3条给Vids');
  assert.equal(cmd.actions.length, 2);
  assert.equal(cmd.actions[0].platform, 'muse');
  assert.deepEqual(cmd.actions[0].rowIndices, [0, 1]);
  assert.equal(cmd.actions[1].platform, 'vids');
});

test('构建全盘实时战报包含员工状态、四池额度与表格清单', () => {
  const text = C.buildBriefing({
    pools: [{ platform: 'muse', name: 'Muse AI', usable: 3, accounts: 3, busy: 1, credits: 292, quotaUnit: '%', adapterReady: true }],
    accounts: [{ platform: 'muse', email: 'm1@test.com', enabled: true, loggedIn: true, busy: true, currentTaskTitle: '项目A·镜头1', busySince: Date.now() - 45000, credits: 100, completedCount: 2, failedCount: 0 }],
    projects: [],
    sheetPreview: { totalRows: 10, rows: [{ index: 0, cnPreview: '如果一个男人说他爱你', imageCount: 1 }] },
    cloudFolder: 'G:\\My Drive\\ClipHive成片',
  });
  assert.match(text, /Muse AI/);
  assert.match(text, /m1@test\.com/);
  assert.match(text, /工作中/);
  assert.match(text, /行 0：如果一个男人说他爱你/);
  assert.match(text, /G:\\My Drive\\ClipHive成片/);
});

test('战报在开启平台硬锁时明确告知队长禁止派单或转池到其他平台', () => {
  const text = C.buildBriefing({
    pools: [{ platform: 'muse', name: 'Muse AI', usable: 3, accounts: 3, busy: 0, credits: 200, quotaUnit: '%', adapterReady: true }],
    accounts: [],
    projects: [],
    lockedPlatform: 'muse',
  });
  assert.match(text, /已开启平台硬锁：仅限 \[Muse AI \(muse\)\]/);
  assert.match(text, /严禁派单或转池到任何其他平台/);
});

test('实时兵力条精准呈现可用健康池与额度满/冷却原因，方便队长零盲派', () => {
  const now = Date.now();
  const bar = C.formatPoolStatusBar(
    [
      { platform: 'muse', name: 'Muse AI', usable: 0, accounts: 2, credits: 0, quotaUnit: '%' },
      { platform: 'flow', name: 'Google Flow', usable: 1, accounts: 1, credits: 1050, quotaUnit: '点' },
    ],
    [
      { platform: 'muse', enabled: true, loggedIn: true, quotaExhaustedUntil: now + 3600_000 },
      { platform: 'muse', enabled: true, loggedIn: true, quotaExhaustedUntil: now + 3600_000 },
      { platform: 'flow', enabled: true, loggedIn: true, credits: 1050 },
    ],
    '',
    now
  );
  assert.match(bar, /Muse AI\(muse\):🔴0\/2\(额度已满\)/);
  assert.match(bar, /Google Flow\(flow\):🟢可用1\/1·剩1050点/);
  assert.match(bar, /自由调度/);
});

test('战报自动注入团队制片规范（SOP）与每镜 AI 审片评分结论，打通质检到队长的双向闭环', () => {
  const text = C.buildBriefing({
    pools: [{ platform: 'flow', name: 'Google Flow', usable: 1, accounts: 1, busy: 0, credits: 900, quotaUnit: '点', adapterReady: true }],
    accounts: [],
    teamSop: '1. 必须9:16竖屏；2. 严禁出现乱码文字与悬空道具。',
    projects: [{
      id: 'p1',
      title: '圣诞老人祝福',
      platform: 'flow',
      shots: [
        { id: 's1', index: 1, status: 'approved', aiQc: { score: 9, reason: '飞行流畅' }, feedback: [] },
        { id: 's2', index: 2, status: 'review', aiQc: { score: 10, reason: '口型清晰自然' }, feedback: [] },
      ],
    }],
  });
  assert.match(text, /团队制片规范 \/ SOP 底线/);
  assert.match(text, /严禁出现乱码文字与悬空道具/);
  assert.match(text, /AI均分:9\.5/);
  assert.match(text, /AI10分:口型清晰自然/);
});
