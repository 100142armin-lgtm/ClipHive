const http = require('http');
const crypto = require('crypto');
const { PLATFORMS } = require('./platforms');
const { handleMcpRpc } = require('./mcpServer');

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB 请求体上限，防止本地内存耗尽 DoS

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** 本地 HTTP API + 原生 MCP Server（仅监听 127.0.0.1，Bearer Token 或 6 位配对码鉴权） */
function startApi(engine, port = 8765, fetchFn = fetch) {
  const send = (res, code, obj) => {
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(obj === null ? '' : JSON.stringify(obj));
  };
  const body = (req) => new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        return reject(Object.assign(new Error('payload too large'), { statusCode: 413 }));
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });

  // 6 位配对码防爆破限速：60 秒内最多允许 10 次失败尝试
  let pairFailTimes = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');

    // 公开健康检查与 6 位配对码换取 Token（仅限本机 127.0.0.1）
    if (req.method === 'GET' && url.pathname === '/api/v1/health') {
      return send(res, 200, { ok: true, app: 'ClipHive', edition: 'Muse', mcp: `http://127.0.0.1:${port}/mcp` });
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/pair') {
      const now = Date.now();
      pairFailTimes = pairFailTimes.filter((t) => now - t < 60000);
      if (pairFailTimes.length >= 10) {
        return send(res, 429, { error: '尝试次数过多，请 1 分钟后再试' });
      }
      let b;
      try { b = await body(req); } catch (e) { return send(res, e.statusCode || 400, { error: e.message }); }
      const code = String(b.code || '').trim();
      const expected = String(engine.state.settings.pairCode || '');
      if (code && safeEqual(code, expected)) {
        pairFailTimes = [];
        return send(res, 200, { ok: true, token: engine.state.settings.apiToken, mcpUrl: `http://127.0.0.1:${port}/mcp` });
      }
      pairFailTimes.push(now);
      return send(res, 403, { error: '配对码不正确' });
    }

    const auth = String(req.headers.authorization || '');
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const xKey = String(req.headers['x-api-key'] || '');
    const qTok = String(url.searchParams.get('token') || '');
    const token = String(engine.state.settings.apiToken || '');
    const authed = safeEqual(bearer, token) || safeEqual(xKey, token) || safeEqual(qTok, token);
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
