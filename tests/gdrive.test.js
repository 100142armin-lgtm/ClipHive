const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const gd = require('../electron/gdriveUpload');

test('从完整 Google 云盘文件夹链接和纯 ID 中正确提取文件夹 ID', () => {
  assert.equal(
    gd.extractFolderId('https://drive.google.com/drive/u/0/folders/1DemoFolderIdExample000000000001?usp=sharing'),
    '1DemoFolderIdExample000000000001'
  );
  assert.equal(gd.extractFolderId('1DemoFolderIdExample000000000001'), '1DemoFolderIdExample000000000001');
  assert.equal(gd.extractFolderId('invalid'), '');
});

test('服务账号 JSON 解析、RS256 JWT 签发与 Resumable 成片直传流程', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const sa = gd.parseServiceAccountJson(JSON.stringify({
    client_email: 'cliphive-bot@demo-project.iam.gserviceaccount.com',
    private_key: privateKey,
    project_id: 'demo-project',
  }));
  const jwt = gd.createJwtAssertion(sa);
  assert.equal(jwt.split('.').length, 3);

  const tmpFile = path.join(os.tmpdir(), `cliphive_test_${Date.now()}.mp4`);
  fs.writeFileSync(tmpFile, Buffer.from('FAKE_MP4_DATA'));

  const calls = [];
  const mockFetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' });
    if (url.includes('oauth2.googleapis.com/token')) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'mock_tok_123' }) };
    }
    if (url.includes('uploadType=resumable')) {
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'location' ? 'https://upload.example/session_1' : null) },
        text: async () => '',
      };
    }
    if (url === 'https://upload.example/session_1') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'drive_file_999', name: 'ZB-test.mp4', webViewLink: 'https://drive.google.com/file/d/drive_file_999/view' }),
      };
    }
    throw new Error('Unexpected URL: ' + url);
  };

  try {
    const res = await gd.uploadFileToDrive({
      serviceAccount: sa,
      folderId: 'https://drive.google.com/drive/folders/1DemoFolderIdExample000000000001',
      filePath: tmpFile,
      fileName: 'ZB-test.mp4',
      fetchFn: mockFetch,
    });
    assert.equal(res.ok, true);
    assert.equal(res.fileId, 'drive_file_999');
    assert.equal(calls.length, 3);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
  }
});

test('识别 Google OAuth 桌面客户端 JSON 并支持 refresh_token 刷新上传', async () => {
  const oauth = gd.parseGoogleAuthJson(JSON.stringify({
    installed: {
      client_id: '123456.apps.googleusercontent.com',
      client_secret: 'GOCSPX-secret',
      project_id: 'my-drive-app',
    },
  }));
  assert.equal(oauth.mode, 'oauth');
  assert.equal(oauth.client_id, '123456.apps.googleusercontent.com');

  const url = gd.buildOAuthUrl({ client_id: oauth.client_id, redirectUri: 'http://127.0.0.1:54321/callback' });
  assert.ok(url.includes('access_type=offline'));
  assert.ok(url.includes('123456.apps.googleusercontent.com'));

  const tok = await gd.getAccessToken(
    { ...oauth, refresh_token: '1//mock_refresh_token' },
    async () => ({ ok: true, status: 200, json: async () => ({ access_token: 'oauth_access_999' }) })
  );
  assert.equal(tok, 'oauth_access_999');
});

test('Google 表格 ID/列号转换与单元格自动回写', async () => {
  assert.equal(gd.extractSpreadsheetId('https://docs.google.com/spreadsheets/d/1DemoSheetIdExample000000000000000000000001/edit?gid=897145607'), '1DemoSheetIdExample000000000000000000000001');
  assert.equal(gd.extractGid('https://docs.google.com/spreadsheets/d/abc/edit?gid=897145607#gid=897145607'), 897145607);
  assert.equal(gd.colIndexToA1(0), 'A');
  assert.equal(gd.colIndexToA1(26), 'AA');

  let writtenBody = null;
  const mockFetch = async (url, init = {}) => {
    if (url.includes('oauth2.googleapis.com/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'tok' }) };
    if (url.includes('fields=sheets')) return { ok: true, status: 200, json: async () => ({ sheets: [{ properties: { sheetId: 897145607, title: '任务单' } }] }) };
    if (init.method === 'PUT') {
      writtenBody = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ updatedCells: 1 }) };
    }
    return { ok: true, status: 200, json: async () => ({ values: [['文案', '图片', '状态']] }) };
  };

  const res = await gd.updateSheetCell({
    credential: { mode: 'oauth', client_id: 'cid', client_secret: 'sec', refresh_token: 'ref' },
    sheetUrl: 'https://docs.google.com/spreadsheets/d/1DemoSheetIdExample000000000000000000000001/edit?gid=897145607',
    rowIndex: 2,
    column: '状态',
    value: '已完成',
    fetchFn: mockFetch,
  });
  assert.equal(res.ok, true);
  assert.equal(res.range, "'任务单'!C4");
  assert.equal(writtenBody.values[0][0], '已完成');
});

test('智能分列回写 Google 表格：精准区分「素材链接」与「成品链接」，并同步回填状态/成品链接/质检结果', async () => {
  // 1. 含「状态 / 成品链接 / 质检结果」三列的完整团队表
  const pFull = gd.resolveSheetWritebackPlan(
    ['序号', '素材链接', '状态', '成品链接', '质检结果', '领取'],
    { statusValue: '已完成', linkValue: 'https://drive.google.com/file/d/abc/view', qcValue: '质检合格：9:16竖屏' }
  );
  assert.equal(pFull.statusCol, 2);
  assert.equal(pFull.linkCol, 3); // 绝不误命中索引 1 的「素材链接」
  assert.equal(pFull.qcCol, 4);
  assert.deepEqual(pFull.updates, [
    { colIdx: 2, field: '状态', value: '已完成' },
    { colIdx: 3, field: '成品链接', value: 'https://drive.google.com/file/d/abc/view' },
    { colIdx: 4, field: '质检结果', value: '质检合格：9:16竖屏' },
  ]);

  // 2. 只有「状态」列的简化表：向后兼容合并写入
  const pSimple = gd.resolveSheetWritebackPlan(
    ['文案', '素材链接', '状态'],
    { statusValue: '已完成', linkValue: 'https://drive.google.com/file/d/xyz/view', qcValue: '质检合格' }
  );
  assert.equal(pSimple.linkCol, -1);
  assert.equal(pSimple.qcCol, -1);
  assert.deepEqual(pSimple.updates, [
    { colIdx: 2, field: '状态', value: '已完成 https://drive.google.com/file/d/xyz/view' },
  ]);

  // 3. 端到端 batchUpdate 请求验证
  let batchBody = null;
  const mockFetch = async (url, init = {}) => {
    if (url.includes('oauth2.googleapis.com/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'tok' }) };
    if (url.includes('fields=sheets')) return { ok: true, status: 200, json: async () => ({ sheets: [{ properties: { sheetId: 0, title: 'Sheet1' } }] }) };
    if (url.includes('values:batchUpdate')) {
      batchBody = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ totalUpdatedCells: 3 }) };
    }
    return { ok: true, status: 200, json: async () => ({ values: [['序号', '素材链接', '状态', '成品链接', '质检结果', '领取']] }) };
  };

  const r = await gd.writeBackSheetCompletion({
    credential: { mode: 'oauth', client_id: 'cid', client_secret: 'sec', refresh_token: 'ref' },
    sheetUrl: 'https://docs.google.com/spreadsheets/d/1DemoSheetIdExample000000000000000000000001/edit#gid=0',
    rowIndex: 0,
    statusValue: '已完成',
    linkValue: 'https://drive.google.com/file/d/abc/view',
    qcValue: '质检合格：9:16竖屏·6镜',
    fetchFn: mockFetch,
  });
  assert.equal(r.ok, true);
  assert.equal(batchBody.data.length, 3);
  assert.deepEqual(batchBody.data[0], { range: "'Sheet1'!C2", values: [['已完成']] });
  assert.deepEqual(batchBody.data[1], { range: "'Sheet1'!D2", values: [['https://drive.google.com/file/d/abc/view']] });
  assert.deepEqual(batchBody.data[2], { range: "'Sheet1'!E2", values: [['质检合格：9:16竖屏·6镜']] });
});

test('sanitizeSheetCellValue 防护电子表格公式注入同时保留普通链接与中文文本', () => {
  assert.equal(gd.sanitizeSheetCellValue('=IMPORTXML("http://evil.test","//a")'), '\'=IMPORTXML("http://evil.test","//a")');
  assert.equal(gd.sanitizeSheetCellValue('+cmd|"/c calc"!A0'), '\'+cmd|"/c calc"!A0');
  assert.equal(gd.sanitizeSheetCellValue('-1+1'), '\'-1+1');
  assert.equal(gd.sanitizeSheetCellValue('@SUM(A1:A2)'), '\'@SUM(A1:A2)');
  assert.equal(gd.sanitizeSheetCellValue('https://drive.google.com/file/d/abc/view'), 'https://drive.google.com/file/d/abc/view');
  assert.equal(gd.sanitizeSheetCellValue('已完成'), '已完成');
});
