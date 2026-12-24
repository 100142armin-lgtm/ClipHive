const http = require('http');
const { PLATFORMS } = require('./platforms');
const { handleMcpRpc } = require('./mcpServer');

/** 本地 HTTP API + 原生 MCP Server（仅监听 127.0.0.1，Bearer Token 或 6 位配对码鉴权） */
function startApi(engine, port = 8765, fetchFn = fetch) {
  const send = (res, code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(obj === null ? '' : JSON.stringify(obj));
  };
  const body = (req) => new Promise((ok) => {
    let d = '';
    req.on('data', (c) => (d += c));
    req.on('end', () => { try { ok(JSON.parse(d || '{}')); } catch { ok({}); } });
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');

    // 公开健康检查与 6 位配对码换取 Token（仅限本机 127.0.0.1）
    if (req.method === 'GET' && url.pathname === '/api/v1/health') {
      return send(res, 200, { ok: true, app: 'ClipHive', edition: 'Muse', mcp: `http://127.0.0.1:${port}/mcp` });
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/pair') {
      const b = await body(req);
      if (String(b.code || '').trim() && String(b.code).trim() === String(engine.state.settings.pairCode || '')) {
        return send(res, 200, { ok: true, token: engine.state.settings.apiToken, mcpUrl: `http://127.0.0.1:${port}/mcp` });
      }
      return send(res, 403, { error: '配对码不正确' });
    }

    const auth = req.headers.authorization || '';
    const xKey = req.headers['x-api-key'] || '';
    const token = engine.state.settings.apiToken;
    const authed = auth === `Bearer ${token}` || xKey === token || url.searchParams.get('token') === token;
    if (!authed) return send(res, 401, { error: 'unauthorized' });

    try {
      // 原生 MCP Streamable HTTP 端点
      if (req.method === 'POST' && url.pathname === '/mcp') {
        const rpc = await body(req);
        const reply = await handleMcpRpc(engine, rpc, fetchFn);
        if (reply === null) { res.writeHead(202); return res.end(); }
        return send(res, 200, reply);
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/quotas') {
        return send(res, 200, {
          platforms: engine.quotas(),
          accounts: engine.snapshot().accounts.map((a) => ({
            id: a.id, platform: a.platform, email: a.email, credits: a.credits,
            loggedIn: a.loggedIn, enabled: a.enabled, quota: a.quota || null,
          })),
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/platforms') return send(res, 200, PLATFORMS);
      if (req.method === 'POST' && url.pathname === '/api/v1/pipelines') {
        const b = await body(req);
        const items = b.projects || [{ title: b.title, shots: b.shots }];
        if (!items.every((i) => i.title && Array.isArray(i.shots) && i.shots.length)) return send(res, 400, { error: 'need title and shots[]' });
        return send(res, 200, { projectIds: engine.createProjects(items, { platform: b.platform || (b.platforms && b.platforms[0]) || '', platforms: b.platforms || [], withImage: b.withImage !== false }) });
      }
      const m = url.pathname.match(/^\/api\/v1\/projects\/([^/]+)$/);
      if (req.method === 'GET' && m) {
        const p = engine.state.projects.find((x) => x.id === m[1]);
        return p ? send(res, 200, p) : send(res, 404, { error: 'not found' });
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/projects') {
        return send(res, 200, engine.state.projects.map((p) => ({
          id: p.id, title: p.title, shots: p.shots.map((s) => ({ id: s.id, stage: s.stage, status: s.status })), finalFile: p.finalFile || null,
        })));
      }
      const r = url.pathname.match(/^\/api\/v1\/shots\/([^/]+)\/(approve|reject)$/);
      if (req.method === 'POST' && r) {
        const b = await body(req);
        const ok = r[2] === 'approve' ? engine.approve(r[1]) : await engine.reject(r[1], b.comment || '');
        return send(res, ok ? 200 : 409, { ok });
      }
      send(res, 404, { error: 'not found' });
    } catch (e) { send(res, 500, { error: String(e.message || e) }); }
  });
  server.boundPort = port;
  const tryListen = (p, triesLeft = 10) => {
    server.once('error', (err) => {
      if (err && err.code === 'EADDRINUSE' && triesLeft > 0) {
        tryListen(p + 1, triesLeft - 1);
      } else {
        console.error('API Server listen error:', err);
      }
    });
    server.listen(p, '127.0.0.1', () => { server.boundPort = p; });
  };
  tryListen(port);
  return server;
}

module.exports = { startApi };
