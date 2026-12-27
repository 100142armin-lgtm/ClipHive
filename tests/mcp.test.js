const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Engine } = require('../electron/engine');
const { demoDriver } = require('../electron/drivers');
const { handleMcpRpc } = require('../electron/mcpServer');

test('MCP JSON-RPC 2.0：initialize / tools/list / tools/call 全流程', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphive-mcp-'));
  try {
    const engine = new Engine({ dataDir: dir, driver: demoDriver });
    const id = engine.addAccount({ platform: 'muse', email: 'm1@test.com', password: 'x' });
    engine.updateAccount(id, { loggedIn: true, credits: 80 });

    const init = await handleMcpRpc(engine, { jsonrpc: '2.0', id: 1, method: 'initialize' });
    assert.equal(init.result.serverInfo.name, 'cliphive');

    const list = await handleMcpRpc(engine, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.ok(list.result.tools.some((t) => t.name === 'cliphive_list_quotas'));

    const qRes = await handleMcpRpc(engine, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cliphive_list_quotas', arguments: {} } });
    const qJson = JSON.parse(qRes.result.content[0].text);
    assert.equal(qJson.pools.length, 8); // muse / flow / vids / gemini / chatgpt / dreamina / dola / vidu 八大独立池
    assert.equal(qJson.accounts.length, 1);
    assert.equal(qJson.accounts[0].credits, 80);

    const cRes = await handleMcpRpc(engine, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'cliphive_create_projects',
        arguments: {
          platform: 'flow',
          withImage: false,
          projects: [{ title: 'ZB-小明测试-20261221-PT', shots: [{ voiceover: 'Ola', video_prompt: 'push in' }] }],
        },
      },
    });
    const cJson = JSON.parse(cRes.result.content[0].text);
    assert.equal(cJson.ok, true);
    assert.equal(cJson.platform, 'flow');
    assert.equal(cJson.projectIds.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
