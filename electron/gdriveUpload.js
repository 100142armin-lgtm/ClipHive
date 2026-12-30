// Google Drive API v3 成片直传模块（零外部依赖）
// 同时支持两种 Google 授权 JSON：
//   1. OAuth 客户端 JSON（installed / web，含 client_id + client_secret）→ 一键登录授权后使用你自己的个人 Gmail / Workspace 空间直传（推荐！）
//   2. 服务账号密钥 JSON（service_account，含 client_email + private_key）→ 适用于 Google Workspace 共享云端硬盘（Shared Drive）
// 采用 Resumable Upload 断点续传协议，支持大体积成片 MP4 稳定上传
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const OAUTH_SCOPE = 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/spreadsheets';
const SA_SCOPE = 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/spreadsheets';

function b64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

/** 从完整 Google Drive 文件夹链接或纯 ID 中提取文件夹 ID */
function extractFolderId(input) {
  const s = String(input || '').trim();
  if (!s) return '';
  const m1 = s.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
  if (m1) return m1[1];
  const m2 = s.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (m2) return m2[1];
  if (/^[a-zA-Z0-9_-]{10,}$/.test(s)) return s;
  return '';
}

/** 自动识别并解析 Google 授权 JSON（兼容 OAuth 客户端 JSON 与服务账号 JSON） */
function parseGoogleAuthJson(rawText) {
  let obj;
  try { obj = typeof rawText === 'string' ? JSON.parse(rawText) : rawText; }
  catch { throw new Error('授权文件不是合法的 JSON 格式'); }
  if (!obj || typeof obj !== 'object') throw new Error('授权 JSON 内容为空');

  // 1. OAuth 客户端 JSON（桌面应用 installed 或 Web 应用 web）
  const oauthNode = obj.installed || obj.web;
  if (oauthNode && oauthNode.client_id && oauthNode.client_secret) {
    return {
      mode: 'oauth',
      client_type: obj.installed ? 'installed' : 'web',
      client_id: String(oauthNode.client_id).trim(),
      client_secret: String(oauthNode.client_secret).trim(),
      project_id: String(oauthNode.project_id || ''),
      auth_uri: String(oauthNode.auth_uri || AUTH_URL),
      token_uri: String(oauthNode.token_uri || TOKEN_URL),
      redirect_uris: Array.isArray(oauthNode.redirect_uris) ? oauthNode.redirect_uris : [],
    };
  }

  // 2. 服务账号密钥 JSON
  if (obj.client_email && obj.private_key) {
    if (!String(obj.private_key).includes('BEGIN PRIVATE KEY')) {
      throw new Error('服务账号 JSON 中的 private_key 格式无效');
    }
    return {
      mode: 'service_account',
      client_email: String(obj.client_email).trim(),
      private_key: String(obj.private_key),
      project_id: String(obj.project_id || ''),
      token_uri: String(obj.token_uri || TOKEN_URL),
    };
  }

  throw new Error('未能识别该 JSON：请导入 Google Cloud 的「OAuth 桌面客户端 JSON」或「服务账号密钥 JSON」');
}

/** 兼容旧函数名 */
function parseServiceAccountJson(rawText) {
  const parsed = parseGoogleAuthJson(rawText);
  if (parsed.mode !== 'service_account') {
    throw new Error('该文件是 OAuth 客户端 JSON，不是服务账号 JSON');
  }
  return parsed;
}

/** 生成 OAuth 浏览器授权链接 */
function buildOAuthUrl({ client_id, auth_uri = AUTH_URL, redirectUri, state = '' }) {
  const params = new URLSearchParams({
    client_id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: OAUTH_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    ...(state ? { state } : {}),
  });
  return `${auth_uri}?${params.toString()}`;
}

/** 用浏览器回调的 code 换取 access_token + refresh_token */
async function exchangeOAuthCode({ client_id, client_secret, token_uri = TOKEN_URL, code, redirectUri, fetchFn = fetch }) {
  const body = new URLSearchParams({
    code,
    client_id,
    client_secret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  }).toString();
  const res = await fetchFn(token_uri || TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`换取 Google 登录令牌失败 (HTTP ${res.status}): ${data.error_description || data.error || '未知错误'}`);
  }
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token || '',
    expires_in: data.expires_in || 3600,
  };
}

/** 查询当前 OAuth 授权账号的 Gmail 邮箱 */
async function fetchAuthorizedUserEmail(accessToken, fetchFn = fetch) {
  try {
    const res = await fetchFn('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const data = await res.json().catch(() => ({}));
    return data?.user?.emailAddress || '';
  } catch {
    return '';
  }
}

/** 使用服务账号私钥签发 JWT（有效期 1 小时） */
function createJwtAssertion(sa, nowSec = Math.floor(Date.now() / 1000)) {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: SA_SCOPE,
    aud: sa.token_uri || TOKEN_URL,
    exp: nowSec + 3600,
    iat: nowSec,
  }));
  const unsigned = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  const signature = signer.sign(sa.private_key);
  return `${unsigned}.${b64url(signature)}`;
}

/** 统一换取 access_token（自动区分 OAuth refresh_token 与 服务账号 JWT） */
async function getAccessToken(cred, fetchFn = fetch) {
  if (cred && cred.mode === 'oauth') {
    if (!cred.refresh_token) throw new Error('尚未完成 Google 账号授权登录，请先点击「🔑 授权登录谷歌账号」');
    const body = new URLSearchParams({
      client_id: cred.client_id,
      client_secret: cred.client_secret,
      refresh_token: cred.refresh_token,
      grant_type: 'refresh_token',
    }).toString();
    const res = await fetchFn(cred.token_uri || TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      throw new Error(`刷新 Google 登录授权失败（请重新点击授权登录）: ${data.error_description || data.error || `HTTP ${res.status}`}`);
    }
    return data.access_token;
  }

  // 服务账号 JWT 模式
  const assertion = createJwtAssertion(cred);
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  }).toString();
  const res = await fetchFn(cred.token_uri || TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`Google 服务账号换取令牌失败 (HTTP ${res.status}): ${data.error_description || data.error || '未知错误'}`);
  }
  return data.access_token;
}

/** 测试凭证是否对目标云端文件夹有访问权限 */
async function testFolderAccess({ serviceAccount, credential, folderId, fetchFn = fetch }) {
  const cred = credential || serviceAccount;
  const fid = extractFolderId(folderId);
  if (!fid) throw new Error('请填写有效的 Google 云盘文件夹 ID 或链接');
  const token = await getAccessToken(cred, fetchFn);
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fid)}?fields=id,name,mimeType,capabilities&supportsAllDrives=true`;
  const res = await fetchFn(url, { headers: { Authorization: `Bearer ${token}` } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (cred.mode === 'oauth' && res.status === 404) {
      // drive.file 非敏感权限下无法列举非本应用创建的旧文件夹，但可直接向其上传新文件；校验账号令牌有效即可放行
      const aboutRes = await fetchFn('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (aboutRes.ok) {
        return { ok: true, id: fid, name: `${fid}（非敏感权限直传就绪）`, canAddChildren: true };
      }
    }
    const reason = data?.error?.message || `HTTP ${res.status}`;
    const hint = cred.mode === 'oauth'
      ? '请确认当前授权登录的 Gmail 账号对该文件夹有编辑权限'
      : `请确认已把该文件夹共享给 ${cred.client_email} 并设为编辑者`;
    throw new Error(`无法访问云端文件夹（${hint}）：${reason}`);
  }
  return { ok: true, id: data.id, name: data.name || fid, canAddChildren: data?.capabilities?.canAddChildren !== false };
}

/** 将本地成片 MP4 分片直传到指定 Google Drive 文件夹（Resumable Upload，支持实时进度回调） */
async function uploadFileToDrive({ serviceAccount, credential, folderId, filePath, fileName, mimeType = 'video/mp4', fetchFn = fetch, onProgress = null, chunkSize = 2 * 1024 * 1024 }) {
  const cred = credential || serviceAccount;
  const fid = extractFolderId(folderId);
  if (!fid) throw new Error('未配置有效的 Google 云盘文件夹 ID');
  if (!filePath || !fs.existsSync(filePath)) throw new Error('成片文件不存在：' + filePath);

  const token = await getAccessToken(cred, fetchFn);
  const name = fileName || path.basename(filePath);
  const buf = fs.readFileSync(filePath);
  const total = buf.length;

  // 第 1 步：发起 Resumable Upload 会话
  const initUrl = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,webViewLink';
  const initRes = await fetchFn(initUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimeType,
      'X-Upload-Content-Length': String(total),
    },
    body: JSON.stringify({ name, parents: [fid] }),
  });
  if (!initRes.ok) {
    const errText = await initRes.text().catch(() => '');
    if (/storageQuotaExceeded|do not have storage quota/i.test(errText)) {
      throw new Error('个人 Gmail 云盘禁止服务账号写入（0 配额）。请改导入「OAuth 客户端 JSON」并一键授权登录你的 Gmail，即可用个人空间直接上传！');
    }
    throw new Error(`初始化云盘上传失败 (HTTP ${initRes.status}): ${errText.slice(0, 220)}`);
  }
  const uploadUrl = initRes.headers.get('location') || initRes.headers.get('Location');
  if (!uploadUrl) throw new Error('Google Drive 未返回上传会话地址 (Location)');

  // 第 2 步：按 2MB（256KB 整数倍）分片上传，实时汇报已传字节与速度
  const unit = 256 * 1024;
  const step = Math.max(unit, Math.floor(chunkSize / unit) * unit);
  if (onProgress) onProgress({ loaded: 0, total, percent: 0 });

  let offset = 0;
  let data = null;
  while (offset < total || total === 0) {
    const end = Math.min(offset + step, total);
    const slice = buf.subarray(offset, end);
    const headers = { 'Content-Type': mimeType };
    if (total > step) {
      headers['Content-Range'] = `bytes ${offset}-${end - 1}/${total}`;
    }
    const putRes = await fetchFn(uploadUrl, {
      method: 'PUT',
      headers,
      body: new Uint8Array(slice),
    });

    if (putRes.status === 308) {
      offset = end;
      if (onProgress) onProgress({ loaded: offset, total, percent: Math.round((offset / total) * 100) });
      continue;
    }

    data = await putRes.json().catch(() => ({}));
    if (!putRes.ok || !data.id) {
      const errMsg = data?.error?.message || `HTTP ${putRes.status}`;
      if (/storageQuotaExceeded|do not have storage quota/i.test(errMsg)) {
        throw new Error('个人 Gmail 云盘禁止服务账号写入（0 配额）。请改导入「OAuth 客户端 JSON」并一键授权登录你的 Gmail！');
      }
      throw new Error(`成片上传云盘失败：${errMsg}`);
    }
    offset = total;
    if (onProgress) onProgress({ loaded: total, total, percent: 100 });
    break;
  }

  return {
    ok: true,
    fileId: data.id,
    name: data.name || name,
    webViewLink: data.webViewLink || `https://drive.google.com/file/d/${data.id}/view`,
  };
}

/** 从 Google 表格链接或纯 ID 中提取 spreadsheetId 与 gid */
function extractSpreadsheetId(input) {
  const s = String(input || '').trim();
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{10,})/);
  if (m) return m[1];
  return /^[a-zA-Z0-9_-]{20,}$/.test(s) ? s : '';
}

function extractGid(input) {
  const m = String(input || '').match(/[?&#]gid=(\d+)/);
  return m ? Number(m[1]) : null;
}

/** 0-based 列号转 A1 列字母（0->A, 25->Z, 26->AA） */
function colIndexToA1(idx) {
  let n = idx + 1;
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s || 'A';
}

/** 根据 gid 查找工作表标签名 */
async function resolveSheetTitle({ token, spreadsheetId, gid, fetchFn = fetch }) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=sheets(properties(sheetId,title))`;
  const res = await fetchFn(url, { headers: { Authorization: `Bearer ${token}` } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`;
    if (/sheets\.googleapis\.com/i.test(msg) || /has not been used|disabled/i.test(msg)) {
      throw new Error(`请先在 Google Cloud 启用 Google Sheets API：${msg}`);
    }
    throw new Error(`读取表格结构失败：${msg}`);
  }
  const sheets = data.sheets || [];
  if (!sheets.length) throw new Error('该 Google 表格里没有任何工作表');
  if (gid !== null && gid !== undefined) {
    const found = sheets.find((x) => x.properties && Number(x.properties.sheetId) === Number(gid));
    if (found) return found.properties.title;
  }
  return sheets[0].properties.title;
}

/** 回写 Google 表格单元格（rowIndex 为 0-based 数据行号，不含表头行；column 可传列名如「状态」或列号） */
async function updateSheetCell({ credential, serviceAccount, sheetUrl, rowIndex = 0, column = '状态', value = '', fetchFn = fetch }) {
  const cred = credential || serviceAccount;
  const spreadsheetId = extractSpreadsheetId(sheetUrl);
  if (!spreadsheetId) throw new Error('无效的 Google 表格链接或 ID');
  const token = await getAccessToken(cred, fetchFn);
  const gid = extractGid(sheetUrl);
  const title = await resolveSheetTitle({ token, spreadsheetId, gid, fetchFn });

  // 读取第 1 行表头，定位目标列
  const headRange = `'${title.replace(/'/g, "''")}'!1:1`;
  const headRes = await fetchFn(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(headRange)}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const headData = await headRes.json().catch(() => ({}));
  const headers = (headData.values && headData.values[0]) || [];

  let colIdx = -1;
  if (typeof column === 'number' && Number.isInteger(column) && column >= 0) {
    colIdx = column;
  } else {
    const want = String(column || '状态').trim().toLowerCase();
    colIdx = headers.findIndex((h) => String(h || '').trim().toLowerCase() === want);
    if (colIdx < 0) colIdx = headers.findIndex((h) => String(h || '').trim().toLowerCase().includes(want));
    if (colIdx < 0) colIdx = headers.length; // 没找到该列则追加到最后一列
  }

  const colLetter = colIndexToA1(colIdx);
  const a1Row = Math.max(0, Number(rowIndex) || 0) + 2; // row 1 是表头，数据行 0 对应第 2 行
  const range = `'${title.replace(/'/g, "''")}'!${colLetter}${a1Row}`;
  const safeValue = sanitizeSheetCellValue(value);
  const putRes = await fetchFn(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify({ range, majorDimension: 'ROWS', values: [[safeValue]] }),
    }
  );
  const putData = await putRes.json().catch(() => ({}));
  if (!putRes.ok) {
    const msg = putData?.error?.message || `HTTP ${putRes.status}`;
    if (/insufficient|scope/i.test(msg)) {
      throw new Error('当前授权缺少表格写入权限：请到「设置 → 谷歌云盘授权」点一次「🔄 重新授权」即可获得表格读写权限');
    }
    throw new Error(`写入 Google 表格失败：${msg}`);
  }
  return { ok: true, range, sheetTitle: title, value: String(value) };
}

/** 防电子表格公式注入（CWE-1236）：USER_ENTERED 模式下对以 =/+/-/@/Tab/CR 开头的文本自动加单引号前缀，保留 URL 超链接与常规文本不变 */
function sanitizeSheetCellValue(val) {
  const s = String(val == null ? '' : val);
  if (/^[=+\-@\t\r]/.test(s)) return `'${s}`;
  return s;
}

/** 智能匹配表格表头并规划分列回写方案（表里拆了「状态 / 成品链接 / 质检结果」则精准分列回填；仅含「状态」列则自动合并兼容） */
function resolveSheetWritebackPlan(headers = [], { statusValue = '已完成', linkValue = '', qcValue = '' } = {}) {
  const norm = (headers || []).map((h) => String(h || '').trim());
  const findCol = (re) => norm.findIndex((h) => re.test(h));

  let statusCol = findCol(/^(?:状态|狀態|完成状态|完成狀態|进度|進度|status|state)$/i);
  if (statusCol < 0) statusCol = findCol(/状态|狀態|status/i);

  // 严格避开「素材链接 / 原图链接 / 参考链接」，只匹配成品/成片/交付链接列
  const linkCol = norm.findIndex((h) =>
    !/素材|原图|原圖|参考|參考|输入|輸入/i.test(h) &&
    /成品链接|成品連結|成片链接|成片連結|视频链接|視頻連結|影片链接|影片連結|交付链接|交付連結|导出链接|result\s*link|output\s*(?:link|url)|video\s*url|final\s*(?:link|url)/i.test(h)
  );

  const qcCol = findCol(/质检结果|質檢結果|审片结果|審片結果|验收结果|驗收結果|质检|質檢|审片|審片|qc\s*result|qa\s*result|review/i);

  const updates = [];
  const cleanStatus = String(statusValue || '已完成').trim();
  const cleanLink = String(linkValue || '').trim();
  const cleanQc = String(qcValue || '').trim();

  if (linkCol >= 0) {
    updates.push({ colIdx: statusCol >= 0 ? statusCol : norm.length, field: '状态', value: cleanStatus });
    if (cleanLink) updates.push({ colIdx: linkCol, field: '成品链接', value: cleanLink });
  } else {
    updates.push({ colIdx: statusCol >= 0 ? statusCol : norm.length, field: '状态', value: `${cleanStatus} ${cleanLink}`.trim() });
  }
  if (qcCol >= 0 && cleanQc) {
    updates.push({ colIdx: qcCol, field: '质检结果', value: cleanQc });
  }
  return { statusCol, linkCol, qcCol, updates };
}

/** 成片上传后智能分列回写 Google 表格（单次 values:batchUpdate 原子写入 状态 / 成品链接 / 质检结果） */
async function writeBackSheetCompletion({ credential, serviceAccount, sheetUrl, rowIndex = 0, statusValue = '已完成', linkValue = '', qcValue = '', fetchFn = fetch }) {
  const cred = credential || serviceAccount;
  const spreadsheetId = extractSpreadsheetId(sheetUrl);
  if (!spreadsheetId) throw new Error('无效的 Google 表格链接或 ID');
  const token = await getAccessToken(cred, fetchFn);
  const gid = extractGid(sheetUrl);
  const title = await resolveSheetTitle({ token, spreadsheetId, gid, fetchFn });

  const headRange = `'${title.replace(/'/g, "''")}'!1:1`;
  const headRes = await fetchFn(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(headRange)}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const headData = await headRes.json().catch(() => ({}));
  const headers = (headData.values && headData.values[0]) || [];

  const plan = resolveSheetWritebackPlan(headers, { statusValue, linkValue, qcValue });
  const a1Row = Math.max(0, Number(rowIndex) || 0) + 2;
  const escapedTitle = title.replace(/'/g, "''");
  const data = plan.updates.map((u) => {
    const colLetter = colIndexToA1(u.colIdx);
    const range = `'${escapedTitle}'!${colLetter}${a1Row}`;
    const safeVal = sanitizeSheetCellValue(u.value);
    return { range, field: u.field, value: safeVal, values: [[safeVal]] };
  });

  const postRes = await fetchFn(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify({
        valueInputOption: 'USER_ENTERED',
        data: data.map(({ range, values }) => ({ range, values })),
      }),
    }
  );
  const postData = await postRes.json().catch(() => ({}));
  if (!postRes.ok) {
    const msg = postData?.error?.message || `HTTP ${postRes.status}`;
    if (/insufficient|scope/i.test(msg)) {
      throw new Error('当前授权缺少表格写入权限：请到「设置 → 谷歌云盘授权」点一次「🔄 重新授权」即可获得表格读写权限');
    }
    throw new Error(`分列回写 Google 表格失败：${msg}`);
  }
  return {
    ok: true,
    sheetTitle: title,
    updated: data.map(({ range, field, value }) => ({ range, field, value })),
    range: data.map((d) => `${d.field}(${d.range.split('!')[1]})`).join('、'),
  };
}

module.exports = {
  extractFolderId,
  extractSpreadsheetId,
  extractGid,
  colIndexToA1,
  parseGoogleAuthJson,
  parseServiceAccountJson,
  buildOAuthUrl,
  exchangeOAuthCode,
  fetchAuthorizedUserEmail,
  createJwtAssertion,
  getAccessToken,
  testFolderAccess,
  uploadFileToDrive,
  updateSheetCell,
  sanitizeSheetCellValue,
  resolveSheetWritebackPlan,
  writeBackSheetCompletion,
};
