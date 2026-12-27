const path = require('path');
const sheet = require('./sheetImporter');
const llm = require('./llm');

// 标准 MCP (Model Context Protocol) JSON-RPC 2.0 处理器（零外部依赖，直接挂载在本地 HTTP /mcp 路径）
const TOOLS = [
  {
    name: 'cliphive_list_quotas',
    description: '按独立平台池（muse / flow / vids / gemini / chatgpt / dreamina / dola / vidu）查询 ClipHive 各平台可用账号数、剩余免费额度与明细，互不串池。',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['muse', 'flow', 'vids', 'gemini', 'chatgpt', 'dreamina', 'dola', 'vidu'], description: '可选，只查看某一个独立平台池' },
      },
    },
  },
  {
    name: 'cliphive_read_sheet',
    description: '读取工作台已保存的（或指定的）Google 表格，返回表格链接、用户命名设置、表头列名及前 20 行预览。',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: '可选，不填则直接读取工作台已保存的 Google 表格链接' } },
    },
  },
  {
    name: 'cliphive_dispatch_sheet_rows',
    description: '直接从工作台已保存的（或指定的）Google 表格抽取指定条数/行号的任务，自动下载云盘原图、按 ZB 规范命名、无损切句并派发到指定独立平台池开工生产（免第三方 API Key）。',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['muse', 'flow', 'vids', 'gemini', 'chatgpt', 'dreamina', 'dola', 'vidu'], description: '目标平台池（必填，如 muse / flow / vids / gemini / chatgpt / dreamina / dola / vidu）' },
        url: { type: 'string', description: '可选，不填则自动使用工作台已保存的 Google 表格' },
        count: { type: 'number', description: '从头勾选几条有效任务（默认 2）' },
        rowIndices: { type: 'array', items: { type: 'number' }, description: '可选，指定数据行下标（从 0 开始）' },
        segmentSec: { type: 'number', description: '单段时长秒数（默认 8）' },
      },
      required: ['platform'],
    },
  },
  {
    name: 'cliphive_create_projects',
    description: '指定一个独立平台池（muse / flow / vids / gemini / chatgpt / dreamina / dola / vidu），批量提交生产项目进入该平台专属队列（严格池内多号轮替，绝不跨平台串池）。',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: ['muse', 'flow', 'vids', 'gemini', 'chatgpt', 'dreamina', 'dola', 'vidu'], description: '目标平台池（必填，如 muse / flow / vids / gemini / chatgpt / dreamina / dola / vidu）' },
        projects: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              cnText: { type: 'string' },
              shots: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    voiceover: { type: 'string' },
                    video_prompt: { type: 'string' },
                    image_prompt: { type: 'string' },
                    duration: { type: 'string' },
                    sourceImage: { type: 'string' },
                    useTailFrame: { type: 'boolean' },
                  },
                  required: ['voiceover', 'video_prompt'],
                },
              },
            },
            required: ['title', 'shots'],
          },
        },
        withImage: { type: 'boolean', description: '是否先出分镜图再出视频，定稿原图模式传 false' },
      },
      required: ['platform', 'projects'],
    },
  },
  {
    name: 'cliphive_list_projects',
    description: '查看当前所有视频项目的分镜进度、质检状态及最终成片路径。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'cliphive_review_shot',
    description: '对指定分镜执行质检操作：通过（approve）或带修改意见退回重拍（reject）。',
    inputSchema: {
      type: 'object',
      properties: {
        shotId: { type: 'string' },
        action: { type: 'string', enum: ['approve', 'reject'] },
        comment: { type: 'string', description: '退回时的修改意见（将自动并入提示词重跑）' },
      },
      required: ['shotId', 'action'],
    },
  },
];

async function callTool(engine, name, args = {}, fetchFn = fetch) {
  if (name === 'cliphive_list_quotas') {
    const snap = engine.snapshot();
    const filter = args.platform || '';
    const pools = engine.quotas().filter((p) => !filter || p.platform === filter);
    const accounts = snap.accounts
      .filter((a) => !filter || a.platform === filter)
      .map((a) => ({
        id: a.id,
        email: a.email,
        platform: a.platform,
        loggedIn: a.loggedIn,
        enabled: a.enabled,
        busy: a.busy,
        credits: a.credits,
        quota: a.quota || null,
      }));
    return { pools, accounts };
  }
  if (name === 'cliphive_read_sheet') {
    const targetUrl = String(args.url || (engine.state.settings && engine.state.settings.sheetUrl) || '').trim();
    if (!targetUrl) throw new Error('工作台尚未保存 Google 表格链接，请传入 url 参数或在工作台先读取一次表格');
    const data = await sheet.fetchSheet(targetUrl, fetchFn);
    return {
      sheetUrl: targetUrl,
      userName: engine.state.settings.userName || '',
      langCode: engine.state.settings.langCode || 'PT',
      headers: data.headers,
      guessed: data.guessed,
      totalRows: data.rows.length,
      previewRows: data.rows.slice(0, 20),
    };
  }
  if (name === 'cliphive_dispatch_sheet_rows') {
    const platform = args.platform || 'muse';
    const targetUrl = String(args.url || (engine.state.settings && engine.state.settings.sheetUrl) || '').trim();
    if (!targetUrl) throw new Error('工作台尚未保存 Google 表格链接');
    const data = await sheet.fetchSheet(targetUrl, fetchFn);
    const { foreignCol, cnCol, imageCol } = data.guessed;
    const userName = engine.state.settings.userName || '';
    const langCode = engine.state.settings.langCode || 'PT';
    const segSec = Number(args.segmentSec) || 8;

    let indices = Array.isArray(args.rowIndices) && args.rowIndices.length
      ? args.rowIndices
      : data.rows.map((r, i) => ({ r, i })).filter(({ r }) => String(r[foreignCol] || '').trim()).slice(0, Math.max(1, Number(args.count) || 2)).map(({ i }) => i);

    const prepared = [];
    for (const ri of indices) {
      const row = data.rows[ri];
      if (!row) continue;
      const foreignText = String(row[foreignCol] || '').trim();
      const cnText = String(row[cnCol] || '').trim();
      const imageCell = String(row[imageCol] || '').trim();
      if (!foreignText) continue;
      const title = sheet.formatExportName({ userName, cnText, langCode });
      const destDir = path.join(engine.dataDir, 'imports', `mcp_${Date.now()}_${ri + 1}`);
      const dl = await sheet.downloadCellImages(imageCell, destDir, fetchFn);
      const directed = llm.demoDirectFromAssets({ title, script: foreignText, images: dl.files, langCode, segmentSec: segSec });
      prepared.push({
        ...directed,
        title,
        platform,
        cnText,
        origScript: foreignText,
        sourceImages: dl.files,
        withImage: false,
        lockPlatform: true,
      });
    }
    if (!prepared.length) throw new Error('表格中未找到可派发的有效文案行');
    const projectIds = engine.createProjects(prepared, { platform, withImage: false, lockPlatform: true });
    return {
      ok: true,
      platform,
      dispatchedCount: projectIds.length,
      projects: prepared.map((p, i) => ({
        id: projectIds[i],
        title: p.title,
        imagesDownloaded: p.sourceImages.length,
        shotsCount: p.shots.length,
      })),
    };
  }
  if (name === 'cliphive_create_projects') {
    const platform = args.platform || 'muse';
    const ids = engine.createProjects(args.projects || [], {
      platform,
      withImage: args.withImage === true,
      lockPlatform: true,
    });
    return { ok: true, platform, projectIds: ids };
  }
  if (name === 'cliphive_list_projects') {
    return engine.state.projects.map((p) => ({
      id: p.id,
      title: p.title,
      platform: p.platform || (p.platforms && p.platforms[0]) || '',
      cnText: p.cnText || '',
      finalFile: p.finalFile || null,
      shots: p.shots.map((s) => ({
        id: s.id,
        index: s.index,
        stage: s.stage,
        status: s.status,
        voiceover: s.voiceover,
        useTailFrame: !!s.useTailFrame,
        versionsCount: s.versions.length,
        lastError: s.lastError || null,
      })),
    }));
  }
  if (name === 'cliphive_review_shot') {
    const ok = args.action === 'approve'
      ? engine.approve(args.shotId)
      : await engine.reject(args.shotId, args.comment || '请重新生成');
    return { ok, shotId: args.shotId, action: args.action };
  }
  throw new Error(`Unknown tool: ${name}`);
}

/** 处理单条 MCP JSON-RPC 2.0 请求 */
async function handleMcpRpc(engine, rpc, fetchFn = fetch) {
  if (!rpc || rpc.jsonrpc !== '2.0' || !rpc.method) {
    return { jsonrpc: '2.0', id: (rpc && rpc.id) ?? null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const { id, method, params } = rpc;
  if (method === 'notifications/initialized') return null;
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'cliphive', version: '1.1.0' },
      },
    };
  }
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  }
  if (method === 'tools/call') {
    try {
      const data = await callTool(engine, params && params.name, (params && params.arguments) || {}, fetchFn);
      return {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] },
      };
    } catch (e) {
      return {
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: String(e.message || e) }] },
      };
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

module.exports = { TOOLS, handleMcpRpc };
