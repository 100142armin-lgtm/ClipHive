const fs = require('fs');
const path = require('path');

const GEMINI_AISTUDIO_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const GEMINI_VERTEX_BASE = 'https://aiplatform.googleapis.com/v1/publishers/google/models';

// 文案引擎：只贴 Key，自动识别厂商 → Base URL → 实时拉取可用模型（OpenAI 兼容格式 + Google 原生多模态）
const PROVIDERS = [
  { id: 'gemini_vertex', name: 'Google Gemini (AI Studio / 新版 AQ 密钥)', base: GEMINI_AISTUDIO_BASE, model: 'gemini-3.5-flash-lite', prefer: ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3-flash', 'gemini-2.5-flash', 'gemini-2.5-pro'], nativeGemini: true, test: (k) => /^AQ\./.test(k) },
  { id: 'gemini', name: 'Google Gemini (AI Studio)', base: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.5-flash-lite', prefer: ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3-flash', 'gemini-2.5-flash'], test: (k) => /^AIza/.test(k) },
  { id: 'openrouter', name: 'OpenRouter', base: 'https://openrouter.ai/api/v1', model: 'openrouter/free', prefer: ['openrouter/free'], test: (k) => /^sk-or-/.test(k) },
  { id: 'groq', name: 'Groq', base: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile', prefer: ['llama-3.3-70b-versatile', 'meta-llama/llama-4-scout-17b-16e-instruct', 'qwen/qwen3.8-27b', 'llama-3.1-8b-instant', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'], test: (k) => /^gsk_/.test(k) },
  { id: 'openai', name: 'OpenAI', base: 'https://api.openai.com/v1', model: 'gpt-4o-mini', prefer: ['gpt-4o-mini', 'gpt-4.1-mini'], test: (k) => /^sk-proj-/.test(k) },
  // sk- 撞前缀：需要点选或自动探测
  { id: 'deepseek', name: 'DeepSeek', base: 'https://api.deepseek.com/v1', model: 'deepseek-chat', prefer: ['deepseek-chat'], test: () => false },
  { id: 'qwen', name: '通义千问', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', prefer: ['qwen-plus', 'qwen-turbo'], test: () => false },
  { id: 'glm', name: '智谱 GLM', base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash', prefer: ['glm-4-flash'], test: () => false },
];

const cleanBase = (b) => String(b || '').trim().replace(/\/+$/, '');
const NON_CHAT_RE = /whisper|tts|guard|safeguard|embed|moderation|audio|imagen|veo|sora|rerank|transcribe|orpheus|playai|compound|allam/i;
const REASONING_RE = /gpt-oss|qwen3|deepseek-r1|o1|o3/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 解析单把或多把 API Key（支持换行、逗号、分号分隔，自动去重） */
function parseKeyList(raw) {
  const seen = new Set();
  const out = [];
  for (const part of String(raw || '').split(/[\r\n,;]+/)) {
    const k = part.trim();
    if (k.length >= 1 && !seen.has(k)) {
      seen.add(k);
      out.push(k);
    }
  }
  return out;
}

/** 内存级多 Key 轮询与熔断冷却表（429 限流自动冷却 65 秒并 0 秒切下一把；401/403 冷却 10 分钟） */
const _keyCooldown = new Map();
let _keyCursor = 0;

function orderedKeysForCall(raw) {
  const keys = parseKeyList(raw);
  if (keys.length <= 1) return keys;
  const now = Date.now();
  const start = (_keyCursor++) % keys.length;
  const rotated = [...keys.slice(start), ...keys.slice(0, start)];
  const ready = rotated.filter((k) => (_keyCooldown.get(k) || 0) <= now);
  const cooling = rotated.filter((k) => (_keyCooldown.get(k) || 0) > now);
  return [...ready, ...cooling];
}

function markKeyError(key, msg) {
  const s = String(msg || '');
  if (/429|rate limit|quota|resource_exhausted/i.test(s)) {
    _keyCooldown.set(key, Date.now() + 65 * 1000);
  } else if (/401|403|permission_denied|unauthenticated|invalid/i.test(s)) {
    _keyCooldown.set(key, Date.now() + 10 * 60 * 1000);
  }
}

function clearKeyCooldowns() {
  _keyCooldown.clear();
  _keyCursor = 0;
}

/** 多 Key 自动容错执行器：轮询选健康 Key，遇 429/401/403/503 自动无缝切下一把 Key 重试 */
async function withKeyPool(rawKeys, fn) {
  const keys = orderedKeysForCall(rawKeys);
  if (!keys.length) throw new Error('尚未配置 API Key');
  let lastErr = null;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    try {
      const res = await fn(k, i);
      _keyCooldown.delete(k);
      return res;
    } catch (e) {
      lastErr = e;
      markKeyError(k, e && e.message ? e.message : e);
      // 还有下一把 Key 时无缝切换重试
      if (i < keys.length - 1) continue;
    }
  }
  throw lastErr || new Error('全部 API Key 均调用失败');
}

function detect(key) {
  const first = parseKeyList(key)[0] || String(key || '').trim();
  return PROVIDERS.find((p) => p.test(first)) || null;
}

/** 查询 /models，过滤掉语音/安全审核(safeguard)/向量等非对话模型 */
async function fetchModels(base, key, fetchFn = fetch) {
  const r = await fetchFn(cleanBase(base) + '/models', { headers: { Authorization: `Bearer ${key}` } });
  if (!r.ok) return null;
  const j = await r.json().catch(() => ({}));
  const list = Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : [];
  const all = list.map((m) => String(m.id || m.name || '').replace(/^models\//, '')).filter(Boolean);
  const chat = all.filter((id) => !NON_CHAT_RE.test(id));
  return chat.length ? chat : all;
}

function pickModel(provider, models, exclude = []) {
  const pool = (models || []).filter((m) => !exclude.includes(m) && !NON_CHAT_RE.test(m));
  if (!pool.length) return provider.model;
  for (const m of provider.prefer || [provider.model]) {
    if (pool.includes(m)) return m;
  }
  const good =
    pool.find((m) => /llama-3\.3|llama-4|qwen3|flash|mini|versatile|scout|maverick|70b/i.test(m)) ||
    pool.find((m) => /instant|chat|free|gpt-oss/i.test(m));
  return good || pool[0] || provider.model;
}

async function resolveSafeModel(base, key, model, fetchFn, exclude = []) {
  if (model && !NON_CHAT_RE.test(model) && !exclude.includes(model)) return { model, models: null };
  const models = await fetchModels(base, key, fetchFn).catch(() => null);
  const p = PROVIDERS.find((x) => cleanBase(x.base) === cleanBase(base)) || { model: 'llama-3.3-70b-versatile', prefer: [] };
  return { model: pickModel(p, models, exclude), models };
}

const isVertexNative = (base, key) => /^AQ\./.test(String(key || '').trim()) || /aiplatform\.googleapis\.com/i.test(String(base || ''));
const isGoogleGeminiKey = (base, key) => isVertexNative(base, key) || /^AIza/i.test(String(key || '').trim()) || /generativelanguage\.googleapis\.com/i.test(String(base || ''));

/** 为 Google 密钥生成原生 generateContent 接口候选列表：新版 AQ. 密钥同时兼容 AI Studio 与 Vertex Express，优先直连 AI Studio，403 自动回退 Vertex */
function resolveGeminiHosts(base, key) {
  const k = String(key || '').trim();
  const b = cleanBase(base);
  if (/^AQ\./.test(k)) {
    return [GEMINI_AISTUDIO_BASE, GEMINI_VERTEX_BASE];
  }
  if (/aiplatform\.googleapis\.com/i.test(b)) {
    return [b, GEMINI_AISTUDIO_BASE];
  }
  return [GEMINI_AISTUDIO_BASE];
}

/** 实时拉取 Google AI Studio 当前账号真正支持 generateContent 的 Gemini 模型列表（彻底告别模型停服 404） */
async function fetchGeminiNativeModels(key, fetchFn = fetch) {
  try {
    const r = await fetchFn(GEMINI_AISTUDIO_BASE, { headers: { 'x-goog-api-key': String(key || '').trim() } });
    if (!r.ok) return null;
    const j = await r.json().catch(() => ({}));
    const list = Array.isArray(j.models) ? j.models : [];
    const usable = list
      .filter((m) => !Array.isArray(m.supportedGenerationMethods) || m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => String(m.name || m.id || '').replace(/^models\//, ''))
      .filter((id) => id && /gemini/i.test(id) && !NON_CHAT_RE.test(id) && !/embedding|aqa|robotics|computer-use/i.test(id));
    if (!usable.length) return null;
    // 优先把最新稳定 flash / flash-lite 排到最前面
    const score = (id) => {
      let s = 0;
      if (/flash/i.test(id)) s += 50;
      if (/3\.5/.test(id)) s += 40;
      else if (/3\.0|gemini-3\b/.test(id)) s += 30;
      else if (/2\.5/.test(id)) s += 20;
      if (/lite/i.test(id)) s += 5;
      if (/preview|exp|latest/i.test(id)) s -= 3;
      return s;
    };
    return [...new Set(usable)].sort((a, b) => score(b) - score(a));
  } catch {
    return null;
  }
}

/** 调用原生 Gemini generateContent 接口（统一支持新版 AQ. 密钥、旧版 AIza 密钥与 Vertex Express；原生看图与整段 MP4 视频） */
async function callGeminiNative({ key, base, model, promptText, images = [], mediaFiles = [], inlineParts = [], temperature = 0.2, maxOutputTokens = 2048, fetchFn = fetch }) {
  const k = String(key || '').trim();
  const hosts = resolveGeminiHosts(base, k);
  const candidates = [model, 'gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3-flash', 'gemini-2.5-flash'].filter((v, i, a) => v && !NON_CHAT_RE.test(v) && a.indexOf(v) === i);
  let dynamicLoaded = false;

  const parts = [{ text: promptText }];
  for (const p of inlineParts) if (p) parts.push(p);
  const allFiles = [
    ...images.map((p) => (typeof p === 'string' ? { file: p } : p)),
    ...mediaFiles.map((p) => (typeof p === 'string' ? { file: p } : p)),
  ].filter((x) => x && x.file).slice(0, 6);

  for (const item of allFiles) {
    try {
      const f = item.file;
      const ext = path.extname(f).toLowerCase();
      const isVideo = item.mimeType ? /^video\//i.test(item.mimeType) : /\.(?:mp4|webm|mov)$/i.test(ext);
      const isAudio = item.mimeType ? /^audio\//i.test(item.mimeType) : /\.(?:wav|mp3|m4a|ogg)$/i.test(ext);
      const maxBytes = isVideo ? 14 * 1024 * 1024 : isAudio ? 10 * 1024 * 1024 : 4 * 1024 * 1024;
      if (fs.statSync(f).size <= maxBytes) {
        const mimeType = item.mimeType || (ext === '.mp4' ? 'video/mp4' : ext === '.webm' ? 'video/webm' : ext === '.wav' ? 'audio/wav' : ext === '.mp3' ? 'audio/mpeg' : ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg');
        parts.push({ inlineData: { mimeType, data: fs.readFileSync(f).toString('base64') } });
      }
    } catch { /* skip unreadable */ }
  }

  let firstStatus = 0;
  let firstTxt = '';
  let firstHostIsVertex = false;
  let lastStatus = 0;
  let lastTxt = '';
  let lastHostIsVertex = false;

  for (const host of hosts) {
    const isVert = /aiplatform\.googleapis\.com/i.test(host);
    const tried = new Set();
    const queue = [...candidates];
    while (queue.length) {
      const m = queue.shift();
      if (!m || tried.has(m)) continue;
      tried.add(m);
      const baseUrl = `${host}/${encodeURIComponent(m)}:generateContent`;
      const bodyStr = JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature, maxOutputTokens, responseMimeType: 'application/json' },
      });
      let r = await fetchFn(baseUrl, {
        method: 'POST',
        headers: { 'x-goog-api-key': k, 'Content-Type': 'application/json' },
        body: bodyStr,
      });
      // 部分旧网关/密钥偏好通过 ?key= 传参，401/403 时同域重试一次
      if (r.status === 401 || r.status === 403) {
        r = await fetchFn(`${baseUrl}?key=${encodeURIComponent(k)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: bodyStr,
        });
      }
      if (r.ok) {
        const j = await r.json();
        const respParts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
        const nonThought = respParts.filter((p) => !p.thought).map((p) => p.text || '').join('');
        const text = nonThought || respParts.map((p) => p.text || '').join('');
        return { ok: true, usedModel: m, usedBase: host, text };
      }
      lastStatus = r.status;
      lastTxt = await r.text().catch(() => '');
      lastHostIsVertex = isVert;
      if (!firstStatus) {
        firstStatus = lastStatus;
        firstTxt = lastTxt;
        firstHostIsVertex = isVert;
      }
      // 遇到 404（模型停服）或 429/503（高峰拥堵限流），自动顺延切换队列里的下一个可用模型，零中断！
      if ((r.status === 404 || r.status === 429 || r.status >= 500) && !isVert && !dynamicLoaded) {
        dynamicLoaded = true;
        // 若报错正文里谷歌直接推荐了替代模型（如 "use models/gemini-3.5-flash-lite"），插队最优先尝试！
        const hintMatch = lastTxt.match(/models\/(gemini-[a-z0-9._-]+)/i);
        if (hintMatch && hintMatch[1] && !tried.has(hintMatch[1])) queue.unshift(hintMatch[1]);
        const live = await fetchGeminiNativeModels(k, fetchFn);
        if (live) {
          for (const lm of live.slice(0, 6)) if (!tried.has(lm)) queue.push(lm);
        }
      }
      // 仅认证失败 (401/403) 才直接切换 host；404/400/429/5xx 都在同 host 自动轮换下一个备用模型
      if (r.status === 401 || r.status === 403) break;
    }
  }
  // 两个通道都失败时，优先报 AI Studio 主通道的真实错误（避免 Vertex 兜底的 aiplatform 报错误导 AI Studio 用户）
  const useFirst = firstStatus && !firstHostIsVertex;
  throw new Error(formatHttpError(
    (useFirst ? firstStatus : lastStatus) || 400,
    model || 'gemini-3.5-flash-lite',
    useFirst ? firstTxt : lastTxt,
    { isVertex: useFirst ? firstHostIsVertex : lastHostIsVertex, isAqKey: /^AQ\./.test(k) }
  ));
}

/** 自动识别厂商并实时校验 Key、拉取可用模型（支持一行一个多把 Key，自动统计数量） */
async function resolve(key, fetchFn = fetch) {
  const keys = parseKeyList(key);
  const primary = keys[0] || String(key || '').trim();
  const keyCount = Math.max(1, keys.length);
  const byPrefix = detect(primary);
  if (byPrefix) {
    if (byPrefix.nativeGemini) {
      const live = await fetchGeminiNativeModels(primary, fetchFn);
      const picked = live && live.length ? pickModel(byPrefix, live) : byPrefix.model;
      return { id: byPrefix.id, name: byPrefix.name, base: byPrefix.base, model: picked, models: live && live.length ? live : byPrefix.prefer, keyCount };
    }
    const models = await fetchModels(byPrefix.base, primary, fetchFn).catch(() => null);
    return { id: byPrefix.id, name: byPrefix.name, base: byPrefix.base, model: pickModel(byPrefix, models), models: models || [byPrefix.model], keyCount };
  }
  for (const id of ['openai', 'deepseek', 'qwen', 'glm']) {
    const p = PROVIDERS.find((x) => x.id === id);
    try {
      const models = await fetchModels(p.base, primary, fetchFn);
      if (models) return { id: p.id, name: p.name, base: p.base, model: pickModel(p, models), models, keyCount };
    } catch { /* next */ }
  }
  return null;
}

function extractErrorDetail(txt) {
  const raw = String(txt || '').trim();
  if (!raw) return '';
  try {
    const j = JSON.parse(raw);
    const err = j && (j.error || j);
    if (err && typeof err === 'object') {
      const msg = String(err.message || err.detail || '').replace(/\s+/g, ' ').trim();
      const st = String(err.status || err.type || '').trim();
      if (msg) return st ? `${st}: ${msg}` : msg;
    }
  } catch { /* fallback to flattened text */ }
  return raw.replace(/\s+/g, ' ').trim();
}

function formatHttpError(status, activeModel, txt, { isVertex = false, isAqKey = false } = {}) {
  const detail = extractErrorDetail(txt);
  if (status === 403 && /access denied|network settings|region|country|unsupported_country|user location is not supported/i.test(detail || txt)) {
    return `网络节点被拒绝访问 (HTTP 403) [${activeModel}]：该 AI 厂商封禁了当前地区 IP，请把梯子切换为【美国 / 新加坡 / 日本】节点后再试！`;
  }
  if (status === 403 && isVertex) {
    return `Vertex AQ. 密钥无权限/未启用 API (HTTP 403) [${activeModel}]${detail ? ': ' + detail.slice(0, 180) : ''}（若为 AI Studio 密钥请确认网络节点为美/新/日，或等待 1 分钟生效后重试）`;
  }
  if (status === 401 || status === 403) {
    const aqHint = isAqKey ? '（刚申请的新版 AQ. 密钥需约 1 分钟生效，或请确认梯子已切到美国/新加坡/日本节点）' : '';
    return `API 密钥权限被拒 (HTTP ${status}) [${activeModel}]${detail ? ': ' + detail.slice(0, 180) : ''}${aqHint}`;
  }
  return `LLM HTTP ${status} [${activeModel}]${detail ? ': ' + detail.slice(0, 180) : ''}`;
}

const SYSTEM = `你是短视频编剧兼分镜师。根据用户主题，只输出 JSON：{"title":string,"shots":[{"voiceover":string,"image_prompt":string(English),"video_prompt":string(English, camera+motion),"duration":"5s"}]}。镜头数 4-8，不要输出任何其他文字。`;

// 兼容性优先：把指令和主题合并成「单条 user 消息」（部分模型/网关不支持 system 角色），
// 不支持 response_format 时自动去掉重试。
async function callChat({ key, base, model, topic, fetchFn }) {
  const send = (extra) => fetchFn(cleanBase(base) + '/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: `${SYSTEM}\n\n主题：${topic}` }], ...extra }),
  });
  let r = await send({ response_format: { type: 'json_object' } });
  if (r.status === 400) r = await send({});
  return r;
}

async function storyboard({ key, base, model, topic, fetchFn = fetch, _retry = 0 }) {
  return withKeyPool(key, (singleKey) => _storyboardSingle({ key: singleKey, base, model, topic, fetchFn, _retry }));
}

async function _storyboardSingle({ key, base, model, topic, fetchFn = fetch, _retry = 0 }) {
  if (isVertexNative(base, key)) {
    const g = await callGeminiNative({ key, base, model, promptText: `${SYSTEM}\n\n主题：${topic}`, fetchFn });
    const out = parseStoryboard(g.text);
    out.usedModel = g.usedModel;
    return out;
  }
  const safe = await resolveSafeModel(base, key, model, fetchFn);
  let activeModel = safe.model;
  let r = await callChat({ key, base, model: activeModel, topic, fetchFn });
  // 若旧模型名 404 或触发限流 429，自动查 /models 换一个可用对话模型重试
  if (r.status === 404 || r.status === 429) {
    if (r.status === 429) await sleep(1500);
    const next = await resolveSafeModel(base, key, '', fetchFn, [activeModel]);
    if (next.model && next.model !== activeModel) {
      activeModel = next.model;
      r = await callChat({ key, base, model: activeModel, topic, fetchFn });
    }
  }
  if (!r.ok) {
    const txt = await r.text().catch(() => '');
    throw new Error(formatHttpError(r.status, activeModel, txt));
  }
  const j = await r.json();
  const msg = (j.choices && j.choices[0] && j.choices[0].message) || {};
  const finish = (j.choices && j.choices[0] && j.choices[0].finish_reason) || '';
  const raw = msg.content || msg.reasoning_content || msg.reasoning || '';
  try {
    const out = parseStoryboard(raw);
    out.usedModel = activeModel;
    return out;
  } catch (e) {
    // 模型偶尔没按格式输出或返回空：换一个备选对话模型重试一次
    if (!_retry) {
      const nextModel = !String(raw).trim() ? (await resolveSafeModel(base, key, '', fetchFn, [activeModel])).model : activeModel;
      return storyboard({ key, base, model: nextModel || activeModel, topic: `${topic}\n\n（上次输出格式不对。这次只输出一个合法 JSON 对象，不要解释、不要代码块、不要思考过程。）`, fetchFn, _retry: 1 });
    }
    throw new Error(`${e.message} [${activeModel}${finish ? '/' + finish : ''}]。模型原始返回：${String(raw).slice(0, 150) || '(空)'}`);
  }
}

/** 从任意文本里提取第一个括号平衡的 JSON 对象（兼容 ```json 围栏、<think> 思考块、前后废话） */
function extractJson(text) {
  const t = String(text).replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```(?:json)?/gi, '');
  for (let i = t.indexOf('{'); i !== -1; i = t.indexOf('{', i + 1)) {
    let depth = 0, inStr = false, esc = false;
    for (let k = i; k < t.length; k++) {
      const c = t[k];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        try { return JSON.parse(t.slice(i, k + 1)); } catch { break; }
      }
    }
  }
  return null;
}

function parseStoryboard(text) {
  let o = extractJson(text);
  if (!o) throw new Error('分镜 JSON 解析失败');
  // 兼容别名字段
  const shots = o.shots || o.scenes || o.storyboard;
  if (!Array.isArray(shots) || !shots.length) throw new Error('分镜结构不完整');
  return {
    title: String(o.title || o.name || '未命名项目'),
    character_profile: String(o.character_profile || ''),
    shots: shots.map((s, idx) => ({
      voiceover: String(s.voiceover || s.dialogue || s.narration || s.script || ''),
      image_prompt: String(s.image_prompt || s.imagePrompt || s.image || ''),
      video_prompt: String(s.video_prompt || s.videoPrompt || s.video || s.image_prompt || ''),
      duration: String(s.duration || '8s'),
      imageIndex: Number.isInteger(s.image_index) ? s.image_index : Number.isInteger(s.imageIndex) ? s.imageIndex : (idx === 0 ? 0 : -1),
      useTailFrame: Boolean(s.use_tail_frame ?? s.useTailFrame ?? (idx > 0 && !(Number.isInteger(s.image_index) && s.image_index >= 0))),
    })),
  };
}

function fileToDataUrl(file) {
  const buf = fs.readFileSync(file);
  const ext = path.extname(file).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  return `data:${mime};base64,${buf.toString('base64')}`;
}

/**
 * 多模态导演模式（定稿外语文案 + 定稿云盘原图 → 无损切句 + 运镜/尾帧续写提示词）
 * 严格约束：原始外语文案一字不能改，仅做自然句意切分并写入各段音画直出提示词。
 */
async function directFromAssets({ key, base, model, title, script, images = [], langCode = '', segmentSec = 8, fetchFn = fetch, _retry = 0 }) {
  return withKeyPool(key, (singleKey) => _directFromAssetsSingle({ key: singleKey, base, model, title, script, images, langCode, segmentSec, fetchFn, _retry }));
}

async function _directFromAssetsSingle({ key, base, model, title, script, images = [], langCode = '', segmentSec = 8, fetchFn = fetch, _retry = 0 }) {
  const imgCount = images.length;
  const directorPrompt = `You are a professional AI video director for native audio-video generation models (Google Veo, Kling, Dreamina).
You are given:
1. ${imgCount} fixed reference image(s) (indexed 0 to ${Math.max(0, imgCount - 1)}) showing the EXACT character & scene that MUST stay consistent.
2. An EXACT foreign-language script (${langCode || 'original language'}) that MUST NOT BE ALTERED by even a single word.

Task:
- Split the EXACT original script into natural speaking segments so each segment can be spoken comfortably within ~${segmentSec} seconds (never pack too many words; concatenating all segments' "voiceover" must reproduce the exact original script verbatim).
- Analyze the image(s) and create a fixed "character_profile" describing the person's exact appearance, clothing, lighting, environment, and a consistent voice timbre for ${langCode || 'the script language'}.
- For each segment, decide whether to start from one of the fixed images ("image_index": 0..${Math.max(0, imgCount - 1)}, "use_tail_frame": false) OR seamlessly continue from the previous segment's tail frame ("image_index": -1, "use_tail_frame": true). If only 1 image is provided, segment 1 uses image_index 0 and subsequent segments use use_tail_frame: true.
- Write a detailed English "video_prompt" for native audio-video generation: include the consistent character/voice anchor, camera movement (push-in, subtle handheld, slow dolly, etc.), facial expressions & hand gestures matching the emotional tone, smooth ending pose for tail-frame continuation, AND embed the exact verbatim foreign line to be spoken: e.g. 'The character speaks warmly in ${langCode || 'the original language'}: "<exact voiceover>"'.

Output ONLY a valid JSON object (no markdown, no explanation):
{"title":${JSON.stringify(title || 'Video')},"character_profile":string,"shots":[{"voiceover":string,"video_prompt":string,"duration":"${segmentSec}s","image_index":number,"use_tail_frame":boolean}]}

ORIGINAL SCRIPT (KEEP VERBATIM, DO NOT TRANSLATE OR CHANGE ANY WORD):
${script}`;

  if (isVertexNative(base, key)) {
    const g = await callGeminiNative({ key, base, model, promptText: directorPrompt, images, fetchFn });
    const parsed = parseStoryboard(g.text);
    return {
      title: title || parsed.title,
      usedModel: g.usedModel,
      characterProfile: parsed.character_profile,
      shots: parsed.shots.map((s, idx) => {
        const hasImg = s.imageIndex >= 0 && s.imageIndex < images.length;
        return {
          ...s,
          sourceImage: hasImg ? images[s.imageIndex] : (idx === 0 && images[0] ? images[0] : ''),
          useTailFrame: idx === 0 ? false : (hasImg ? false : true),
        };
      }),
    };
  }

  const contentParts = [{ type: 'text', text: directorPrompt }];
  if (!_retry) {
    for (const img of images.slice(0, 3)) {
      try {
        if (fs.statSync(img).size <= 2.5 * 1024 * 1024) contentParts.push({ type: 'image_url', image_url: { url: fileToDataUrl(img) } });
      } catch { /* skip unreadable */ }
    }
  }

  const trySend = async (targetModel) => {
    const isReason = REASONING_RE.test(targetModel);
    const send = (content, extra) => fetchFn(cleanBase(base) + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: targetModel, max_tokens: 3000, temperature: 0.3, ...(isReason ? { reasoning_effort: 'low' } : {}), messages: [{ role: 'user', content }], ...extra }),
    });
    const sendPlain = (content) => fetchFn(cleanBase(base) + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: targetModel, max_tokens: 3000, temperature: 0.3, messages: [{ role: 'user', content }] }),
    });
    // 优先多模态（带图 + JSON）；若不支持图片、reasoning_effort 或 response_format 则自动逐级降级
    let res = await send(contentParts.length > 1 ? contentParts : directorPrompt, { response_format: { type: 'json_object' } });
    if (res.status === 400 && contentParts.length > 1) res = await send(contentParts, {});
    if (res.status === 400) res = await send(directorPrompt, { response_format: { type: 'json_object' } });
    if (res.status === 400) res = await send(directorPrompt, {});
    if (res.status === 400 && isReason) res = await sendPlain(directorPrompt);
    return res;
  };

  // 若之前误存了安全审核/语音类模型（如 gpt-oss-safeguard），直接自动切换为正常对话/视觉模型
  const safe = await resolveSafeModel(base, key, model, fetchFn);
  let activeModel = safe.model;
  const tried = [activeModel];
  let r = await trySend(activeModel);
  for (let attempt = 0; attempt < 2 && (r.status === 404 || r.status === 429 || r.status === 413); attempt++) {
    if (r.status === 429) await sleep(1800);
    const next = await resolveSafeModel(base, key, '', fetchFn, tried);
    if (next.model && !tried.includes(next.model)) {
      activeModel = next.model;
      tried.push(activeModel);
      r = await trySend(activeModel);
    } else if (r.status === 429) {
      r = await trySend(activeModel);
    } else break;
  }
  if (!r.ok) {
    const txt = await r.text().catch(() => '');
    throw new Error(formatHttpError(r.status, activeModel, txt));
  }
  const j = await r.json();
  const choice = (j.choices && j.choices[0]) || {};
  const msg = choice.message || {};
  const finish = choice.finish_reason || '';
  const raw = msg.content || msg.reasoning_content || msg.reasoning || '';
  try {
    const parsed = parseStoryboard(raw);
    return {
      title: title || parsed.title,
      usedModel: activeModel,
      characterProfile: parsed.character_profile,
      shots: parsed.shots.map((s, idx) => {
        const hasImg = s.imageIndex >= 0 && s.imageIndex < images.length;
        return {
          ...s,
          sourceImage: hasImg ? images[s.imageIndex] : (idx === 0 && images[0] ? images[0] : ''),
          useTailFrame: idx === 0 ? false : (hasImg ? false : true),
        };
      }),
    };
  } catch (e) {
    if (!_retry) {
      // 返回空或格式异常时，切换到另一个稳定的对话模型并用纯文本重试一次
      const next = await resolveSafeModel(base, key, '', fetchFn, [activeModel]);
      return directFromAssets({ key, base, model: next.model || activeModel, title, script, images, langCode, segmentSec, fetchFn, _retry: 1 });
    }
    throw new Error(`${e.message} [${activeModel}${finish ? '/' + finish : ''}]。模型原始返回：${String(raw).slice(0, 150) || '(空)'}`);
  }
}

/** 免 API Key 本地智能切句直发模式：按句号/问号/叹号与语速无损切分定稿外语文案，自动配好首帧/尾帧续写与运镜词 */
function demoDirectFromAssets({ title, script, images = [], langCode = '', segmentSec = 8 }) {
  const raw = String(script || '').trim();
  const sentences = raw.split(/(?<=[.!?。！？；;])\s+/).map((s) => s.trim()).filter(Boolean);
  const maxChars = Math.max(60, Math.round(segmentSec * 14)); // 约 8 秒 ~110 字符外语自然语速
  const chunks = [];
  let cur = '';
  for (const s of sentences.length ? sentences : [raw]) {
    if (cur && (cur.length + s.length) > maxChars) { chunks.push(cur); cur = s; }
    else cur = cur ? `${cur} ${s}` : s;
  }
  if (cur) chunks.push(cur);
  const moves = [
    'Gentle cinematic push-in, warm natural lighting, expressive eye contact and subtle hand gestures.',
    'Subtle handheld medium close-up, smooth natural breathing and emotional facial expression.',
    'Slow steady camera drift, natural head nod and sincere conversational delivery.',
    'Soft shallow depth-of-field close-up, calm confident posture and authentic lip-sync emotion.',
  ];
  return {
    title: title || '未命名成片',
    characterProfile: 'Keep exact character identity, outfit, background, lighting, and consistent voice from the reference frame.',
    shots: (chunks.length ? chunks : [raw]).map((line, i) => {
      const img = i < images.length ? images[i] : (i === 0 ? (images[0] || '') : '');
      const useTail = i > 0 && !img;
      return {
        voiceover: line,
        image_prompt: '',
        video_prompt: `Keep exact character appearance, clothing, background and consistent voice timbre. ${useTail ? 'Seamlessly continue motion from the attached first frame. ' : ''}${moves[i % moves.length]} The person speaks verbatim in ${langCode || 'the original language'}: "${line}"`,
        duration: `${segmentSec}s`,
        sourceImage: img,
        useTailFrame: useTail,
      };
    }),
  };
}

/**
 * AI 视觉四维自动审片（极速异步，不阻塞队员生产）
 * - Google Gemini (AIza / Vertex AQ.) 原生看「整段压缩 MP4 视频 + 基准原图」，能一眼抓出倒着走、物体悬空穿帮、文字畸变、假动画！
 * - 其他 OpenAI 兼容视觉模型自动降级看「960×720 高清四宫格对比图」。
 * 四大一票否决维度：① 人物与场景一致 ② 真人真动 ③ 无物理/方向/道具穿帮 ④ 严格符合老板验收标准 (qcCriteria)
 */
async function visualQcCheck({ key, base, model, videoFile = '', anchorImage = '', gridImage = '', startFrameFile = '', prompt = '', qcCriteria = '', voiceover = '', hasAnchor = true, stage = 'video', imageFile = '', anchorImages = [], characterProfile = '', fetchFn = fetch }) {
  const keys = parseKeyList(key);
  if (!keys.length) throw new Error('缺少视觉质检所需密钥');
  return withKeyPool(key, (singleKey) => _visualQcCheckSingle({ key: singleKey, base, model, videoFile, anchorImage, gridImage, startFrameFile, prompt, qcCriteria, voiceover, hasAnchor, stage, imageFile, anchorImages, characterProfile, fetchFn }));
}

async function _visualQcCheckSingle({ key, base, model, videoFile = '', anchorImage = '', gridImage = '', startFrameFile = '', prompt = '', qcCriteria = '', voiceover = '', hasAnchor = true, stage = 'video', imageFile = '', anchorImages = [], characterProfile = '', fetchFn = fetch }) {
  const k = String(key || '').trim();
  const isVertex = isVertexNative(base, k);
  const isAiStudio = !isVertex && (/^AIza/i.test(k) || /generativelanguage\.googleapis\.com/i.test(String(base || '')));
  const isGoogle = isVertex || isAiStudio;
  const hasVideo = Boolean(isGoogle && videoFile && fs.existsSync(videoFile) && fs.statSync(videoFile).size <= 8 * 1024 * 1024);
  const hasGrid = Boolean(gridImage && fs.existsSync(gridImage));
  const isImageStage = stage === 'image';
  const hasImageFile = Boolean(isImageStage && imageFile && fs.existsSync(imageFile));
  if (!k || (!hasVideo && !hasGrid && !hasImageFile)) throw new Error('缺少视觉质检所需密钥或待审视频/对比图');
  // 铁面查脸：最多并排 2 张定妆/基准参考图（主角 + 配角/环境），与待审画面逐项比对
  const anchorList = [anchorImage, ...(Array.isArray(anchorImages) ? anchorImages : [])]
    .filter((f, i, a) => f && a.indexOf(f) === i)
    .filter((f) => { try { return fs.existsSync(f) && fs.statSync(f).size <= 3 * 1024 * 1024; } catch { return false; } })
    .slice(0, 2);
  const profBlock = String(characterProfile || '').trim()
    ? `\nFIXED CHARACTER & PROP ASSET SHEET (verify EVERY line against the picture; any mismatch means consistent:false): ${String(characterProfile).trim().slice(0, 1600)}`
    : '';

  const hasAnchorFile = Boolean(anchorImage && fs.existsSync(anchorImage) && fs.statSync(anchorImage).size <= 3 * 1024 * 1024);
  const reqBlock = String(qcCriteria || '').trim()
    ? `\nBOSS ACCEPTANCE CRITERIA (MUST SATISFY EVERY ITEM): ${String(qcCriteria).trim().slice(0, 500)}`
    : '';
  const voBlock = String(voiceover || '').trim()
    ? `\nShot intent / scene description: ${String(voiceover).trim().slice(0, 220)}`
    : '';

  const imageDesc = `You are inspecting ONE generated FIRST-FRAME STILL IMAGE (attached LAST) against the FIXED REFERENCE IMAGE(S) attached first. This is a still image: it can never be judged as a static fake animation, set animated:true. Check composition, anatomy, identity and props with a magnifying-glass eye.`;
  const mediaDesc = hasImageFile ? imageDesc : hasVideo
    ? `You are inspecting the FULL generated video clip directly${hasAnchorFile ? ' along with the FIXED REFERENCE ANCHOR IMAGE (attached first)' : ''}. Watch the entire video motion from start to end carefully!
NOTE: This preview video has its audio track intentionally muted for fast visual inspection — NEVER fail a clip for lacking audible sound or voice! Judge spoken lines strictly by visual lip-sync & facial expression ONLY if the current shot's prompt actually includes speaking/dialogue. For multi-shot stories, only check criteria relevant to THIS specific shot (do NOT fail an establishing/outro shot for actions/dialogue scheduled in another shot).`
    : `Look carefully at this 2x2 high-res comparison grid image:
- Top-Left: ${hasAnchor ? 'FIXED CHARACTER REFERENCE ANCHOR IMAGE (ground truth for face, hair, clothing, headcount, and setting)' : 'Start frame of this video clip'}
- Top-Right: Frame at 15% of the generated video
- Bottom-Left: Frame at 50% of the generated video
- Bottom-Right: Frame at 85% of the generated video
NOTE: You are inspecting visual frames only (no audio) — NEVER fail for missing sound, and only apply criteria relevant to THIS specific shot.`;

  const qcPrompt = `You are a strict, sharp-eyed AI video quality inspector for a commercial short-video studio.
${mediaDesc}

Target ${isImageStage ? 'image' : 'video'} prompt: ${String(prompt || '').slice(0, 400)}${voBlock}${profBlock}${reqBlock}

Inspect ALL 4 MANDATORY CRITERIA strictly (ANY single failure MUST set pass: false):
1. CHARACTER & SCENE CONSISTENCY (consistent): Are ALL main characters/animals/objects consistent (face, hair, age, species, clothing, headcount, setting) with the reference${hasAnchorFile || hasAnchor ? '' : ' across the clip'}, without melted faces, extra limbs/heads, or abrupt morphing? Run an explicit checklist: face shape/age/gender/skin tone, hairstyle & hair colour, beard, clothing colour/neckline/material, armor/cape/wings count, held infant/props count and hand placement, wet-vs-dry state, background geography. List EVERY mismatch you find in the "mismatches" array.
2. REAL LIVE-ACTION MOTION (animated — CRITICAL!): Does the subject genuinely animate with lively, natural movement and expressions?
   - IMMEDIATELY FAIL (pass: false, animated: false, score <= 3) if it looks like a frozen static photo or a Ken Burns zoom/pan slideshow!
3. REALISTIC PHYSICS, DIRECTION & PROP INTEGRITY (physics_ok — CRITICAL!): Actively hunt for AI video bloopers & unnatural physics:
   - Movement direction error (e.g., an animal or person walking/moonwalking BACKWARDS when they should move forward, or sliding unnaturally without leg motion);
   - Floating, detached, or clipping props (e.g., a number/object hovering in mid-air behind/above a body instead of properly strapped/tied/held on the back/hand as described);
   - Teleporting/vanishing items, broken gravity, impossible joint bending, or garbled/deformed numbers & text (e.g., broken "2026", "2027", "7" or random gibberish watermarks).
   - IMMEDIATELY FAIL (pass: false, physics_ok: false, score <= 4) if ANY obvious physical blooper, reverse-walking, floating prop, or garbled text appears!
4. MATCHES BOSS REQUIREMENTS (matches_requirement): Does the visual action, emotion, aspect ratio, and content faithfully satisfy ALL items in BOSS ACCEPTANCE CRITERIA and the prompt above?

Return ONLY a strict JSON object:
{"pass": boolean, "score": number (1 to 10), "consistent": boolean, "mismatches": [string], "animated": boolean, "physics_ok": boolean, "matches_requirement": boolean, "reason": "简短中文大白话结论（36字以内，若穿帮请直说具体穿帮点，如「小羊倒着走/数字7悬空未绑牢/文字畸变/静止假动画」）", "revision_note": "If pass is false, concrete English summary of what went wrong; if pass is true, empty string", "rewritten_prompt": "If pass is false, write a CLEAN, complete, self-contained English ${isImageStage ? 'image' : 'video'} generation prompt (40-110 words) that keeps the original creative intent while explicitly fixing the observed blooper without contradicting itself; if pass is true, empty string"}`;

  let rawText = '';
  // 视觉质检不再默认跑在最小号 lite 上：优先标准 Flash（不可用时自动顺延到备用模型）
  let usedModel = (!model || /lite/i.test(model)) ? 'gemini-3.5-flash' : model;
  let usedBase = base || '';
  const inspectMode = hasVideo ? 'video' : 'grid';

  const hasStartFrame = Boolean(!isImageStage && startFrameFile && fs.existsSync(startFrameFile) && fs.statSync(startFrameFile).size <= 3 * 1024 * 1024);
  if (isGoogle) {
    const mediaFiles = hasImageFile
      ? [...anchorList.map((f) => ({ file: f })), { file: imageFile }]
      : hasVideo
        ? [...anchorList.map((f) => ({ file: f })), ...(hasStartFrame ? [{ file: startFrameFile }] : []), { file: videoFile, mimeType: 'video/mp4' }]
        : [{ file: gridImage, mimeType: 'image/jpeg' }];
    const g = await callGeminiNative({ key: k, base, model: usedModel, promptText: qcPrompt, mediaFiles, temperature: 0.1, maxOutputTokens: 2048, fetchFn });
    rawText = g.text;
    usedModel = g.usedModel;
    usedBase = g.usedBase || usedBase;
  } else {
    // OpenAI / OpenRouter 兼容多模态接口（四宫格图模式）
    const content = [
      { type: 'text', text: qcPrompt },
      { type: 'image_url', image_url: { url: fileToDataUrl(hasImageFile ? imageFile : gridImage) } },
    ];
    const r = await fetchFn(cleanBase(base) + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: usedModel, max_tokens: 600, temperature: 0.1, messages: [{ role: 'user', content }] }),
    });
    if (!r.ok) throw new Error(formatHttpError(r.status, usedModel, await r.text().catch(() => '')));
    const j = await r.json();
    rawText = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
  }

  const o = extractJson(rawText);
  if (!o) throw new Error('视觉质检返回格式异常：' + String(rawText).slice(0, 120));
  const animated = isImageStage ? true : (o.animated !== undefined ? Boolean(o.animated) : true);
  const mismatchList = (Array.isArray(o.mismatches) ? o.mismatches : [])
    .map((x) => String(x || '').trim())
    .filter((x) => x && !/^(?:none|n\/a|no mismatch(?:es)?|无|没有|无差异)$/i.test(x));
  const consistent = (o.consistent !== undefined ? Boolean(o.consistent) : true) && mismatchList.length === 0;
  const physicsOk = o.physics_ok !== undefined ? Boolean(o.physics_ok) : (o.physicsOk !== undefined ? Boolean(o.physicsOk) : true);
  const matchesRequirement = o.matches_requirement !== undefined ? Boolean(o.matches_requirement) : (o.matchesRequirement !== undefined ? Boolean(o.matchesRequirement) : true);
  let score = Math.max(1, Math.min(10, Number(o.score) || (o.pass ? 8 : 4)));
  if (!animated) score = Math.min(score, 3);
  if (!physicsOk) score = Math.min(score, 4);
  const rawPass = o.pass !== undefined ? Boolean(o.pass) : score >= 7;
  const pass = rawPass && consistent && animated && physicsOk && matchesRequirement && score >= 7;
  const fallbackNote = !animated
    ? 'Generate TRUE animated live-action video (NOT a static photo or Ken Burns zoom slideshow): animate clearly visible natural facial expressions, blinking, head movement, and lively motion.'
    : !physicsOk
      ? 'Strictly enforce realistic physics and motion direction: subjects must move forward naturally (never backwards/moonwalking), all props must be physically attached/held properly (never floating in mid-air), and all numbers/text must be crisp and undistorted.'
      : !matchesRequirement
        ? 'Follow the exact requested actions, facial expressions, and acceptance criteria closely while keeping exact identity.'
        : 'Keep the exact same character face, hair, clothing and scene from the reference image without distortion.';
  const rawRewritten = String(o.rewritten_prompt || o.rewrittenPrompt || '').trim();
  const rewrittenPrompt = !pass && rawRewritten.length >= 24 ? rawRewritten.slice(0, 800) : '';
  return {
    pass,
    score,
    consistent,
    animated,
    physicsOk,
    matchesRequirement,
    mode: hasImageFile ? 'image' : inspectMode,
    reason: String(o.reason || (!animated ? '静止假动画（画面表情几乎没动）' : !physicsOk ? '检测到物理/动作或道具穿帮' : pass ? '画面连贯真实，无穿帮，符合要求' : '未达质检标准')).slice(0, 96),
    revisionNote: String(((o.revision_note || o.revisionNote || '') + (mismatchList.length && !pass ? ` Mismatches: ${mismatchList.join('; ')}` : '')).trim() || (!pass ? fallbackNote : '')).slice(0, 420),
    rewrittenPrompt,
    usedModel,
    usedBase,
  };
}

/** 1x1 像素透明 PNG（用于设置页一键测试视觉审片 Key 的多模态连通性，几乎零 Token 消耗） */
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

/** 设置页一键测试视觉审片 Key 连通性：单把直测、多把逐一检测并汇总可用数量，立刻返回明确耗时或精确报错原因 */
async function testVisualKey({ key, base = '', model = '', fetchFn = fetch }) {
  const keys = parseKeyList(key);
  if (!keys.length) throw new Error('请先粘贴或保存 API Key');
  const perKey = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const mask = `${k.slice(0, 6)}…${k.slice(-4)}`;
    try {
      const r = await _testSingleVisualKey({ key: k, base, model, fetchFn });
      _keyCooldown.delete(k);
      perKey.push({ index: i + 1, mask, ok: true, usedModel: r.usedModel, usedBase: r.usedBase, latencyMs: r.latencyMs, supportsNativeVideo: r.supportsNativeVideo });
    } catch (e) {
      perKey.push({ index: i + 1, mask, ok: false, error: String(e && e.message ? e.message : e) });
    }
  }
  const okItems = perKey.filter((x) => x.ok);
  if (!okItems.length) {
    if (perKey.length === 1) throw new Error(perKey[0].error);
    throw new Error(`全部 ${perKey.length} 把 Key 均未通过：\n` + perKey.map((x) => `#${x.index} (${x.mask}): ${x.error}`).join('\n'));
  }
  const first = okItems[0];
  return {
    ok: true,
    usedModel: first.usedModel,
    usedBase: first.usedBase,
    latencyMs: first.latencyMs,
    supportsNativeVideo: first.supportsNativeVideo,
    totalKeys: perKey.length,
    okKeys: okItems.length,
    details: perKey,
  };
}

async function _testSingleVisualKey({ key, base = '', model = '', fetchFn = fetch }) {
  const k = String(key || '').trim();
  if (!k) throw new Error('请先粘贴或保存 API Key');
  const t0 = Date.now();
  const promptText = 'Visual health check. Reply ONLY valid JSON: {"ok":true}';

  if (isGoogleGeminiKey(base, k)) {
    const g = await callGeminiNative({
      key: k,
      base,
      model: model || 'gemini-3.5-flash-lite',
      promptText,
      inlineParts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG_B64 } }],
      temperature: 0,
      maxOutputTokens: 64,
      fetchFn,
    });
    return { ok: true, usedModel: g.usedModel, usedBase: g.usedBase, latencyMs: Date.now() - t0, supportsNativeVideo: true };
  }

  const targetModel = String(captainModel || '').trim() || model || 'gpt-4o-mini';
  const r = await fetchFn(cleanBase(base) + '/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: targetModel,
      max_tokens: 40,
      temperature: 0,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: promptText },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${TINY_PNG_B64}` } },
        ],
      }],
    }),
  });
  if (!r.ok) throw new Error(formatHttpError(r.status, targetModel, await r.text().catch(() => '')));
  return { ok: true, usedModel: targetModel, usedBase: cleanBase(base), latencyMs: Date.now() - t0, supportsNativeVideo: false };
}

/**
 * 内置原生队长多模态对话引擎（直接调用用户已配好的免费 Gemini / OpenAI API Key）：
 * - 零网页拒答、零 DOM 改版风险、直接把本地参考图送进上下文看图导演；
 * - 自动在 404/429/503 时秒切同账号备用模型，确保团队全天候稳定指挥。
 */
/** 对 Google 动态返回的模型列表按总导演能力排序：最新版本 Pro 旗舰 > 标准 Flash > Flash-Lite（绝不把旧版或 lite 排第一） */
function rankCaptainGeminiModels(models = []) {
  const score = (id) => {
    const low = String(id || '').toLowerCase();
    let s = 0;
    const vm = /gemini-(\d+(?:\.\d+)?)/.exec(low);
    const ver = vm ? parseFloat(vm[1]) : 1.0;
    s += Math.round(ver * 30);
    if (/\bpro\b|-pro\b/.test(low)) s += 100;
    else if (/flash-lite|lite/.test(low)) s += 10;
    else if (/flash/.test(low)) s += 60;
    if (/preview|exp/.test(low)) s -= 4;
    if (/thinking|image|tts|audio/.test(low)) s -= 80;
    return s;
  };
  return [...new Set((Array.isArray(models) ? models : []).filter((m) => m && !NON_CHAT_RE.test(m)))].sort((a, b) => score(b) - score(a));
}

/** 实时拉取当前 API Key 可用的全部对话模型清单（用于设置页/队长大脑下拉自由切换） */
async function listAvailableModels({ key, base = '', fetchFn = fetch }) {
  const keys = parseKeyList(key);
  const k = keys[0] || String(key || '').trim();
  if (!k) return [];
  if (isGoogleGeminiKey(base, k)) {
    const live = await fetchGeminiNativeModels(k, fetchFn);
    return rankCaptainGeminiModels(live && live.length ? live : CAPTAIN_PREFER);
  }
  const targetBase = cleanBase(base) || (detect(k)?.base) || '';
  if (!targetBase) return [];
  const list = await fetchModels(targetBase, k, fetchFn);
  return Array.isArray(list) ? list : [];
}

/** 总导演（队长）大脑优先级：旗舰 Pro → 标准 Flash → 最后才救急用 flash-lite；最近一次可用模型缓存 20 分钟，过期后重新从旗舰开始探测 */
const CAPTAIN_PREFER = ['gemini-3.5-pro', 'gemini-3-pro', 'gemini-2.5-pro', 'gemini-3.5-flash', 'gemini-3-flash', 'gemini-2.5-flash', 'gemini-3.5-flash-lite'];
const _captainGood = new Map();

function captainModelCandidates(key, pinned = '', fallbackModel = '') {
  const head = String(key || '').slice(0, 14);
  const good = _captainGood.get(head);
  const explicit = String(pinned || '').trim();
  // 若调用方显式传了非 lite 主力模型且未指定 pinned，也纳入优先队列（兼容旧调用与单测）
  const fb = (!explicit && fallbackModel && !/lite/i.test(fallbackModel)) ? [String(fallbackModel).trim()] : [];
  const lead = explicit
    ? [explicit]
    : (good && Date.now() - good.at < 20 * 60 * 1000 ? [good.model] : []);
  return [...lead, ...fb, ...CAPTAIN_PREFER].filter((v, i, a) => v && !NON_CHAT_RE.test(v) && a.indexOf(v) === i);
}

async function nativeCaptainChat({ key, base = '', model = '', captainModel = '', systemPrompt = '', messages = [], fetchFn = fetch }) {
  const keys = parseKeyList(key);
  if (!keys.length) throw new Error('请先到「设置」填写免费 Google Gemini API Key，即可解锁内置原生队长！');
  return withKeyPool(key, (singleKey) => _nativeCaptainChatSingle({ key: singleKey, base, model, captainModel, systemPrompt, messages, fetchFn }));
}

async function fetchWithTimeout(fetchFn, url, opts = {}, timeoutMs = 60000) {
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  try {
    const call = fetchFn(url, ac ? { ...opts, signal: ac.signal } : opts);
    return await Promise.race([
      call,
      new Promise((_, rej) => {
        timer = setTimeout(() => {
          try { if (ac) ac.abort(); } catch { /* ignore */ }
          rej(new Error(`模型响应超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function _nativeCaptainChatSingle({ key, base = '', model = '', captainModel = '', systemPrompt = '', messages = [], fetchFn = fetch }) {
  const k = String(key || '').trim();
  if (!k) throw new Error('请先到「设置」填写免费 Google Gemini API Key，即可解锁内置原生队长！');
  const cleanMsgs = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && (String(m.text || '').trim() || (Array.isArray(m.images) && m.images.length)))
    .slice(-32);
  if (!cleanMsgs.length) throw new Error('对话内容不能为空');

  if (isGoogleGeminiKey(base, k)) {
    const hosts = resolveGeminiHosts(base, k);
    const candidates = captainModelCandidates(k, captainModel, model);
    const contents = [];
    for (const m of cleanMsgs) {
      const parts = [];
      if (String(m.text || '').trim()) parts.push({ text: String(m.text) });
      for (const img of (m.images || []).slice(0, 4)) {
        try {
          const ext = path.extname(String(img || '')).toLowerCase();
          if (img && /^\.(?:png|jpe?g|webp|gif)$/i.test(ext) && fs.existsSync(img) && fs.statSync(img).size <= 4 * 1024 * 1024) {
            const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
            parts.push({ inlineData: { mimeType, data: fs.readFileSync(img).toString('base64') } });
          }
        } catch { /* skip unreadable */ }
      }
      if (parts.length) contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts });
    }

    let dynamicLoaded = false;
    let firstStatus = 0, firstTxt = '', firstHostIsVertex = false;
    let lastStatus = 0, lastTxt = '', lastHostIsVertex = false;

    for (const host of hosts) {
      const isVert = /aiplatform\.googleapis\.com/i.test(host);
      const tried = new Set();
      const queue = [...candidates];
      while (queue.length) {
        const mName = queue.shift();
        if (!mName || tried.has(mName)) continue;
        tried.add(mName);
        const baseUrl = `${host}/${encodeURIComponent(mName)}:generateContent`;
        const payload = {
          ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
          contents,
          generationConfig: { temperature: 0.4, maxOutputTokens: 16384 },
        };
        const bodyStr = JSON.stringify(payload);
        let r;
        try {
          r = await fetchWithTimeout(fetchFn, baseUrl, {
            method: 'POST',
            headers: { 'x-goog-api-key': k, 'Content-Type': 'application/json' },
            body: bodyStr,
          }, 60000);
          if (r.status === 401 || r.status === 403) {
            r = await fetchWithTimeout(fetchFn, `${baseUrl}?key=${encodeURIComponent(k)}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: bodyStr,
            }, 60000);
          }
        } catch (te) {
          // 单模型 60 秒超时或网络波动：记录并立刻自动顺延切下一个可用模型，绝不死等 6 分钟！
          lastStatus = 504;
          lastTxt = String(te && te.message ? te.message : te);
          lastHostIsVertex = isVert;
          if (!firstStatus) { firstStatus = 504; firstTxt = lastTxt; firstHostIsVertex = isVert; }
          continue;
        }
        if (r.ok) {
          const j = await r.json();
          const respParts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
          const text = respParts.filter((p) => !p.thought).map((p) => p.text || '').join('') || respParts.map((p) => p.text || '').join('');
          _captainGood.set(k.slice(0, 14), { model: mName, at: Date.now() });
          return { ok: true, text: text.trim(), usedModel: mName, usedBase: host };
        }
        lastStatus = r.status;
        lastTxt = await r.text().catch(() => '');
        lastHostIsVertex = isVert;
        if (!firstStatus) { firstStatus = lastStatus; firstTxt = lastTxt; firstHostIsVertex = isVert; }
        if ((r.status === 404 || r.status === 429 || r.status >= 500) && !isVert && !dynamicLoaded) {
          dynamicLoaded = true;
          const hintMatch = lastTxt.match(/models\/(gemini-[a-z0-9._-]+)/i);
          if (hintMatch && hintMatch[1] && !tried.has(hintMatch[1])) queue.unshift(hintMatch[1]);
          const live = await fetchGeminiNativeModels(k, fetchFn);
          if (live) for (const lm of rankCaptainGeminiModels(live).slice(0, 8)) if (!tried.has(lm)) queue.push(lm);
        }
        if (r.status === 401 || r.status === 403) break;
      }
    }
    const useFirst = firstStatus && !firstHostIsVertex;
    throw new Error(formatHttpError(
      (useFirst ? firstStatus : lastStatus) || 400,
      model || 'gemini-3.5-flash-lite',
      useFirst ? firstTxt : lastTxt,
      { isVertex: useFirst ? firstHostIsVertex : lastHostIsVertex, isAqKey: /^AQ\./.test(k) }
    ));
  }

  // OpenAI / DeepSeek / OpenRouter 兼容对话接口
  const targetModel = String(captainModel || '').trim() || model || 'gpt-4o-mini';
  const oaMsgs = [];
  if (systemPrompt) oaMsgs.push({ role: 'system', content: systemPrompt });
  for (const m of cleanMsgs) {
    const imgs = (m.images || []).filter((f) => f && /\.(?:png|jpe?g|webp|gif)$/i.test(String(f)) && fs.existsSync(f)).slice(0, 3);
    if (imgs.length && m.role === 'user') {
      const content = [];
      if (String(m.text || '').trim()) content.push({ type: 'text', text: String(m.text) });
      for (const img of imgs) {
        try {
          if (fs.statSync(img).size <= 3 * 1024 * 1024) content.push({ type: 'image_url', image_url: { url: fileToDataUrl(img) } });
        } catch { /* skip */ }
      }
      oaMsgs.push({ role: 'user', content });
    } else {
      oaMsgs.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.text || '') });
    }
  }
  const r = await fetchWithTimeout(fetchFn, cleanBase(base) + '/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: targetModel, max_tokens: 8192, temperature: 0.4, messages: oaMsgs }),
  }, 60000);
  if (!r.ok) throw new Error(formatHttpError(r.status, targetModel, await r.text().catch(() => '')));
  const j = await r.json();
  const text = String((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '').trim();
  return { ok: true, text, usedModel: targetModel, usedBase: cleanBase(base) };
}

/**
 * 爆款视频/图片反推提词引擎（融合 muse-video-prompt v2.0 导演拆解规范）：
 * - 逐镜提取时间线 [0-4s] / 景别 / 运镜 / 人物动作表情 / 光影色调 / 原生声音 Sound:
 * - 输出「中文可读可改版」+「英文 90%+ 高还原生成提示词」+「分镜拆解」+「验收标准」
 */
async function reversePromptFromMedia({ key, base = '', model = '', mediaFile, mediaType = '', userHint = '', fetchFn = fetch }) {
  const keys = parseKeyList(key);
  if (!keys.length) throw new Error('请先到「设置」配置免费 Google Gemini API Key，即可使用爆款反推提词！');
  if (!mediaFile || !fs.existsSync(mediaFile)) throw new Error('找不到参考素材文件');
  const ext = path.extname(mediaFile).toLowerCase();
  const isVideo = mediaType === 'video' || /\.(?:mp4|webm|mov|mkv)$/i.test(ext);
  return withKeyPool(key, (singleKey) => _reversePromptSingle({ key: singleKey, base, model, mediaFile, isVideo, userHint, fetchFn }));
}

async function _reversePromptSingle({ key, base, model, mediaFile, isVideo, userHint, fetchFn }) {
  const k = String(key || '').trim();
  const isGoogle = isGoogleGeminiKey(base, k);
  if (isVideo && !isGoogle) {
    throw new Error('视频逐镜反推提词需要使用 Google Gemini API Key（支持原生看完整段视频与听声音）');
  }

  const hintBlock = String(userHint || '').trim()
    ? `\nUSER EXTRA REQUIREMENT / ADAPTATION HINT: ${String(userHint).trim().slice(0, 400)}`
    : '';

  const promptText = `You are a world-class commercial film director, cinematographer, and AI video prompt architect (mastering Google Veo 3 / Flow, Muse AI, and Runway visual fidelity).
Analyze the attached ${isVideo ? 'reference VIDEO (watch EVERY single shot, camera move, lens focal length, lighting shift, facial micro-expression, fabric/particle physics, and listen carefully to dialogue/SFX/BGM)' : 'reference IMAGE (inspect framing, focal length, lighting direction, skin/fabric texture, color palette, and background depth)'} and reverse-engineer an ULTRA-DETAILED, EXECUTION-READY production prompt that reproduces the reference at 90%+ visual fidelity.${hintBlock}

STRICT ANTI-VAGUENESS RULES (CRITICAL):
1. ZERO generic filler words! NEVER write lazy umbrella phrases like "epic cinematic look", "high quality", "dramatic lighting", "beautiful scene" alone. Instead, specify EXACT visual anchors:
   - Subject Anchor: exact age, ethnicity, hair texture/color, facial features, clothing cut/fabric/color/wear, accessories.
   - Physical Action & Micro-Expression: concrete verbs and physics (e.g. "slowly raises right wooden staff to chest height, wind ripples brown linen cloak from left to right, blinks slowly then furrows brow, lips part naturally").
   - Camera & Lens: exact shot size (extreme wide / medium close-up / low-angle OTS), focal length feel (24mm wide / 50mm natural / 85mm shallow DOF), camera movement trajectory (steady slow push-in / handheld subtle breathing / lateral dolly left-to-right), pacing.
   - Lighting & Color Palette: light source & angle (golden-hour rim backlight from upper-right, soft volumetric dust rays, cool teal shadows vs warm amber highlights), foreground/midground/background depth layers.
2. ${isVideo ? 'Shot-by-Shot Execution Breakdown: Split into exact time-stamped 4s-8s shots (e.g. "0-4s", "4-8s", "8-12s"). Every single shot\'s English prompt MUST be rich and self-contained enough to paste directly into Google Flow / Muse / Vids to reproduce that exact clip!' : 'Composition & Material Lock: Capture exact framing, lens depth, foreground/background layering, skin/material texture, and lighting geometry so an image model reproduces it faithfully.'}
3. ${isVideo ? 'Native Audio & Sound Layer: In EVERY shot and summary, include a concrete "Sound:" specification (exact spoken language & tone, ambient acoustics, foley SFX, music instrumentation & tempo — or explicitly "no speech, ambient wind and distant waves" if silent).' : 'Specify exact photographic texture (film grain, natural lens falloff, color temperature).'}
4. Bilingual Deliverables: Provide BOTH a detailed, easy-to-edit Chinese breakdown AND a rich, concrete, ready-to-run English prompt.

Return ONLY a valid JSON object:
{
  "title": "简短中文标题（15字以内）",
  "duration_est": "${isVideo ? '约 X 秒（共 N 个镜头）' : '静态参考图'}",
  "style_summary": "画面风格、焦段景深、主光/逆光色温与色彩分级拆解（中文，拒绝空话）",
  "sound_design": "${isVideo ? '语种、对白语气、环境底噪、拟音音效与 BGM 配器拆解（中文）' : '无音频（静图）'}",
  "shots": [
    {"time": "${isVideo ? '0-4s' : '主画面'}", "cn": "该镜头中文高细节拆解（景别运镜 + 人物服装外貌 + 具体动作微表情 + 光影 + 声音，方便老板逐项微调）", "en": "Ultra-concrete, self-contained English generation prompt for this exact shot (framing + lens + subject appearance/outfit + physical motion + lighting + Sound: layer)"}
  ],
  "cn_full_prompt": "完整高密度中文版反推提示词（含视觉锚点、逐镜时间线细节与声音层，方便老板直接修改）",
  "en_full_prompt": "Complete, ultra-detailed English reproduction prompt (concrete visual anchors + shot-by-shot camera/action/lighting + Sound: layer, zero vague buzzwords)",
  "qc_criteria": "根据原片提炼的核心防穿帮验收标准（中文一句话，供后续 AI 审片对照）"
}`;

  let rawText = '';
  // 视觉质检不再默认跑在最小号 lite 上：优先标准 Flash（不可用时自动顺延到备用模型）
  let usedModel = (!model || /lite/i.test(model)) ? 'gemini-3.5-flash' : model;
  if (isGoogle) {
    const ext = path.extname(mediaFile).toLowerCase();
    const mimeType = isVideo
      ? (ext === '.webm' ? 'video/webm' : ext === '.mov' ? 'video/quicktime' : 'video/mp4')
      : (ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg');
    const g = await callGeminiNative({
      key: k,
      base,
      model: usedModel,
      promptText,
      mediaFiles: [{ file: mediaFile, mimeType }],
      temperature: 0.25,
      maxOutputTokens: 4096,
      fetchFn,
    });
    rawText = g.text;
    usedModel = g.usedModel;
  } else {
    const r = await fetchFn(cleanBase(base) + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: usedModel,
        max_tokens: 2000,
        temperature: 0.25,
        messages: [{ role: 'user', content: [{ type: 'text', text: promptText }, { type: 'image_url', image_url: { url: fileToDataUrl(mediaFile) } }] }],
      }),
    });
    if (!r.ok) throw new Error(formatHttpError(r.status, usedModel, await r.text().catch(() => '')));
    const j = await r.json();
    rawText = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
  }

  const o = extractJson(rawText);
  if (!o || (!o.en_full_prompt && !o.cn_full_prompt)) {
    throw new Error('反推提词返回格式异常：' + String(rawText).slice(0, 140));
  }
  return {
    title: String(o.title || '爆款复刻项目').trim(),
    mediaKind: isVideo ? 'video' : 'image',
    durationEst: String(o.duration_est || '').trim(),
    styleSummary: String(o.style_summary || '').trim(),
    soundDesign: String(o.sound_design || '').trim(),
    shots: Array.isArray(o.shots) ? o.shots.map((s) => ({
      time: String(s.time || '').trim(),
      cn: String(s.cn || '').trim(),
      en: String(s.en || '').trim(),
    })) : [],
    cnFullPrompt: String(o.cn_full_prompt || '').trim(),
    enFullPrompt: String(o.en_full_prompt || '').trim(),
    qcCriteria: String(o.qc_criteria || '').trim(),
    usedModel,
  };
}

/**
 * AI 返修导演 / 脱敏改词引擎（1~2秒，多 Key 自动轮替）：
 * - mode='revision': 把老板在质检台写的大白话中文修改意见，彻底融入原提示词，改写成一段干净、正向、画面具体、无否定词堆砌的英文电影级提示词
 * - mode='sanitize': 当平台触发安全政策拦截 (POLICY_BLOCKED) 时，保留原意与剧情，去除敏感/暴力/危险措辞，改为安全正向的视觉描述
 */
async function rewritePromptForRevision({ key, base = '', model = '', originalPrompt = '', feedback = '', stage = 'video', qcCriteria = '', mode = 'revision', fetchFn = fetch }) {
  const keys = parseKeyList(key);
  if (!keys.length) throw new Error('未配置 API Key');
  return withKeyPool(key, (singleKey) => _rewritePromptSingle({ key: singleKey, base, model, originalPrompt, feedback, stage, qcCriteria, mode, fetchFn }));
}

async function _rewritePromptSingle({ key, base, model, originalPrompt, feedback, stage, qcCriteria, mode, fetchFn }) {
  const k = String(key || '').trim();
  const isGoogle = isGoogleGeminiKey(base, k);
  const mediaWord = stage === 'image' ? 'image' : 'video';
  const taskDesc = mode === 'sanitize'
    ? `The previous ${mediaWord} prompt was blocked by the platform's safety/content policy filter (${String(feedback || 'policy filter').slice(0, 180)}).
Rewrite it into a 100% policy-safe, family-friendly, uplifting English cinematic ${mediaWord} prompt that preserves the exact core story, main adult characters, lighting, and visual emotion while STRICTLY removing/softening common AI video safety triggers:
- Replace words like "blood / blood-red / crimson / drowning / falling / terror / crying / tears / screaming / dying" with safe cinematic visual equivalents (e.g. "deep sunset-amber rushing river", "dramatic rainstorm", "heartfelt emotional relief", "gentle glistening eyes").
- Replace slavery/bondage/horror triggers like "iron chains / tightening chains / shackles / demon / collapsing in agony" with safe allegorical equivalents (e.g. "swirling dark symbolic shadow mist weighing heavily over the shoulders", "weary bowed posture carrying a heavy woven bundle", "dramatic storm-lit sky").
- Avoid explicit depictions of infants/babies/minors in distress or danger (if an infant/baby is mentioned, soften to "warm glowing swaddled bundle of light" or focus framing on the adult characters and golden props).
- Return ONLY raw plain English prose (NO JSON, NO curly braces, NO markdown fences, NO quotes).`
    : `The boss reviewed the generated ${mediaWord} and gave revision feedback (often in Chinese):
"${String(feedback || '').slice(0, 500)}"
Rewrite the prompt from scratch into ONE clean, self-contained, vivid, POSITIVE English cinematic ${mediaWord} prompt that fully satisfies the boss's feedback.
CRITICAL RULES:
1. NEVER keep raw Chinese text or "Revision notes:" prefixes.
2. Convert negative complaints (e.g. "too fake", "can't see the angel helping") into CONCRETE, VISIBLE positive visual actions, camera framing, lighting cues, and physical details (e.g. "a glowing luminous translucent angel silhouette clearly extends a radiant hand onto the stroller handle, visibly halting the rolling wheels...").
3. Keep it concise (55-120 words), self-consistent (no conflicting camera/motion instructions), and preserve character/style continuity.`;

  const promptText = `You are a senior AI ${mediaWord} prompt director for Google Flow (Veo), Muse AI, and Google Vids.
ORIGINAL PROMPT:
${String(originalPrompt || '').slice(0, 1200)}
${qcCriteria ? `\nQUALITY CRITERIA:\n${String(qcCriteria).slice(0, 400)}` : ''}

${taskDesc}

Return ONLY the final rewritten English prompt text (no quotes, no markdown fences, no explanations).`;

  let rewritten = '';
  let usedModel = model || (isGoogle ? 'gemini-3.5-flash-lite' : 'gpt-4o-mini');
  if (isGoogle) {
    const g = await callGeminiNative({
      key: k,
      base,
      model: usedModel,
      promptText,
      mediaFiles: [],
      temperature: 0.35,
      maxOutputTokens: 512,
      fetchFn,
    });
    rewritten = g.text;
    usedModel = g.usedModel;
  } else {
    const r = await fetchFn(cleanBase(base) + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: usedModel,
        max_tokens: 400,
        temperature: 0.35,
        messages: [{ role: 'user', content: promptText }],
      }),
    });
    if (!r.ok) throw new Error(formatHttpError(r.status, usedModel, await r.text().catch(() => '')));
    const j = await r.json();
    rewritten = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
  }

  rewritten = String(rewritten || '')
    .replace(/^```[a-z]*\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  // 防模型擅自包一层 JSON 外壳（如 {"prompt": "..."}），自动剥离还原纯英文提示词
  if (rewritten.startsWith('{')) {
    const parsedObj = extractJson(rewritten);
    const unwrapped = parsedObj && (parsedObj.prompt || parsedObj.rewritten_prompt || parsedObj.video_prompt || parsedObj.image_prompt || parsedObj.text);
    if (typeof unwrapped === 'string' && unwrapped.trim().length >= 16) {
      rewritten = unwrapped.trim();
    }
  }
  rewritten = rewritten.replace(/^["'“”]+|["'“”]+$/g, '').trim();
  if (rewritten.length < 20) throw new Error('改写结果过短');
  return { ok: true, prompt: rewritten, usedModel };
}

/**
 * 用 Gemini 原生听音轨，把「老板定稿台词」强制对齐到精确秒级时间轴（零额外语音 API 费用）。
 * - 严格保留原文用字（绝不胡乱改写），只标出每句起止秒数；
 * - 若整段音轨没有清晰人声对白（纯音乐/静音/反应镜头），明确返回空数组 []，不强加假字幕。
 */
async function alignSubtitlesWithAudio({ key, base = '', model = '', audioFile, text = '', duration = 0, fetchFn = fetch }) {
  const keys = parseKeyList(key);
  if (!keys.length || !audioFile || !fs.existsSync(audioFile) || !String(text || '').trim()) return null;
  return withKeyPool(key, async (singleKey) => {
    const k = String(singleKey || '').trim();
    if (!isGoogleGeminiKey(base, k)) return null;
    const promptText = `You are a precision forced-alignment subtitle timer.
Listen to the attached audio clip (total duration ~${Number(duration || 0).toFixed(2)} seconds).
The EXACT reference script intended for this clip is:
"""
${String(text).trim().slice(0, 800)}
"""

Rules:
1. If there is NO spoken speech in the audio (only music, ambient noise, or silence), return {"has_speech": false, "cues": []}.
2. If speech IS present, split the EXACT reference script into short readable subtitle lines (<= 34 chars for Latin languages, <= 16 chars for Chinese/Japanese/Korean) and assign accurate start/end timestamps in seconds (within [0, ${Number(duration || 10).toFixed(2)}]).
3. Preserve the exact spelling and wording of the reference script verbatim; do not translate or rewrite it.
4. Ensure timestamps are strictly monotonic and non-overlapping.

Return ONLY valid JSON:
{"has_speech": true, "cues": [{"start": 0.15, "end": 2.40, "text": "..."}]}`;

    const g = await callGeminiNative({
      key: k,
      base,
      model: model || 'gemini-3.5-flash-lite',
      promptText,
      mediaFiles: [{ file: audioFile, mimeType: 'audio/wav' }],
      temperature: 0.1,
      maxOutputTokens: 1200,
      fetchFn,
    });
    const o = extractJson(g.text);
    if (!o) return null;
    if (o.has_speech === false) return [];
    const cues = Array.isArray(o.cues) ? o.cues : (Array.isArray(o) ? o : null);
    if (!cues) return null;
    return cues
      .map((c) => ({ start: Number(c.start), end: Number(c.end), text: String(c.text || '').trim() }))
      .filter((c) => c.text && Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start);
  });
}

/**
 * 抗改版防线 ②：Gemini 视觉 UI 元素定位（只在常规 DOM 规则全部失效时触发，平时 0 消耗）
 * 返回页面截图内目标按钮中心的归一化坐标 [0..1000]
 */
async function locateUiElementByVision({ key, base = '', model = '', imageBase64, mimeType = 'image/jpeg', targetDescription = '', fetchFn = fetch }) {
  const keys = parseKeyList(key);
  if (!keys.length || !imageBase64 || !targetDescription) return { found: false, reason: '缺少视觉定位参数' };
  return withKeyPool(key, async (singleKey) => {
    const k = String(singleKey || '').trim();
    if (!isGoogleGeminiKey(base, k)) return { found: false, reason: '视觉定位需要 Google Gemini API Key' };
    const promptText = `You are a precision UI automation visual locator.
Look carefully at this browser screenshot and find the EXACT clickable center of the requested UI element:
TARGET: ${String(targetDescription).trim()}

Coordinate system:
- x is horizontal from 0 (left edge) to 1000 (right edge).
- y is vertical from 0 (top edge) to 1000 (bottom edge).
- Return found: false if the requested element is NOT visible on screen.

Return ONLY valid JSON:
{"found": true, "x": 920, "y": 42, "reason": "short note of what button you located"}`;
    const g = await callGeminiNative({
      key: k,
      base,
      model: model || 'gemini-3.5-flash-lite',
      promptText,
      inlineParts: [{ inlineData: { mimeType, data: imageBase64 } }],
      temperature: 0.05,
      maxOutputTokens: 256,
      fetchFn,
    });
    const o = extractJson(g.text);
    if (!o || !o.found) return { found: false, reason: String((o && o.reason) || '未在画面中识别到目标按钮') };
    return { found: true, x: Number(o.x), y: Number(o.y), reason: String(o.reason || '').trim(), usedModel: g.usedModel };
  });
}

/**
 * 爆款提词一键批量裂变（生成 2~5 套高细节二创变体，保留原爆款运镜节奏与光影基因，替换主角/场景/情绪切入点）
 */
async function fissionReversePrompts({
  key, base = '', model = '',
  title = '', styleSummary = '', soundDesign = '', cnPrompt = '', enPrompt = '', qcCriteria = '',
  directions = '', count = 3, mediaKind = 'video', fetchFn = fetch,
}) {
  const keys = parseKeyList(key);
  if (!keys.length) throw new Error('请先到「设置」配置免费 Google Gemini API Key，即可使用批量裂变！');
  const n = Math.max(2, Math.min(5, Number(count) || 3));
  return withKeyPool(key, async (singleKey) => {
    const k = String(singleKey || '').trim();
    const dirBlock = String(directions || '').trim()
      ? `USER SPECIFIED VARIATION DIRECTIONS:\n${String(directions).trim().slice(0, 800)}`
      : `Auto-design ${n} high-retention viral creative angles (distinct subjects, settings, or emotional hooks while keeping the exact proven camera rhythm, pacing, and lighting DNA of the original hit).`;
    const promptText = `You are a viral short-video creative director and prompt engineer.
Based on the master reverse-engineered ${mediaKind === 'image' ? 'IMAGE' : 'VIDEO'} prompt below, generate ${n} DISTINCT, ULTRA-DETAILED, EXECUTION-READY derivative variations.

MASTER TEMPLATE:
- Title: ${title}
- Style & Lighting DNA: ${styleSummary}
- Sound Design DNA: ${soundDesign}
- Master Chinese Prompt: ${cnPrompt}
- Master English Prompt: ${enPrompt}
- Master QC Criteria: ${qcCriteria}

${dirBlock}

REQUIREMENTS FOR EVERY VARIATION:
1. Keep the proven camera choreography, shot rhythm, lens depth, and visual punch of the master hit.
2. Replace vague adjectives with concrete, filmable visual details (subject appearance, clothing fabric/color, specific physical actions/micro-expressions, lighting angle/color temperature, foreground/background depth, and explicit "Sound:" layer).
3. Make every English prompt self-contained and immediately pasteable into Google Flow / Muse AI / Google Vids / Runway / Kling.

Return ONLY valid JSON:
{
  "variants": [
    {
      "title": "变体简短中文标题（15字以内）",
      "angle": "本变体的核心创意卖点（中文一句话）",
      "cn_prompt": "完整高细节中文版提示词（含逐镜画面动作与声音，方便老板修改）",
      "en_prompt": "Complete, ultra-detailed English generation prompt (framing, lens, concrete subject/action/lighting, Sound: layer)",
      "qc_criteria": "本变体核心防穿帮验收标准（中文一句话）"
    }
  ]
}`;
    let rawText = '';
    // 视觉质检不再默认跑在最小号 lite 上：优先标准 Flash（不可用时自动顺延到备用模型）
  let usedModel = (!model || /lite/i.test(model)) ? 'gemini-3.5-flash' : model;
    if (isGoogleGeminiKey(base, k)) {
      const g = await callGeminiNative({
        key: k, base, model: usedModel, promptText, temperature: 0.55, maxOutputTokens: 4096, fetchFn,
      });
      rawText = g.text;
      usedModel = g.usedModel;
    } else {
      const r = await fetchFn(cleanBase(base) + '/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: usedModel, max_tokens: 3500, temperature: 0.55, messages: [{ role: 'user', content: promptText }] }),
      });
      if (!r.ok) throw new Error(formatHttpError(r.status, usedModel, await r.text().catch(() => '')));
      const j = await r.json();
      rawText = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
    }
    const o = extractJson(rawText);
    const list = Array.isArray(o && o.variants) ? o.variants : (Array.isArray(o) ? o : []);
    if (!list.length) throw new Error('批量裂变返回格式异常，请重试');
    return {
      usedModel,
      variants: list.slice(0, n).map((v, idx) => ({
        id: `var_${Date.now()}_${idx}`,
        title: String(v.title || `${title || '爆款'} 变体 ${idx + 1}`).trim(),
        angle: String(v.angle || '').trim(),
        cnPrompt: String(v.cn_prompt || v.cnPrompt || '').trim(),
        enPrompt: String(v.en_prompt || v.enPrompt || '').trim(),
        qcCriteria: String(v.qc_criteria || v.qcCriteria || qcCriteria || '').trim(),
      })).filter((v) => v.enPrompt || v.cnPrompt),
    };
  });
}

module.exports = { PROVIDERS, detect, parseKeyList, clearKeyCooldowns, fetchModels, pickModel, resolve, listAvailableModels, rankCaptainGeminiModels, captainModelCandidates, storyboard, directFromAssets, demoDirectFromAssets, parseStoryboard, visualQcCheck, testVisualKey, nativeCaptainChat, reversePromptFromMedia, fissionReversePrompts, locateUiElementByVision, rewritePromptForRevision, alignSubtitlesWithAudio, formatHttpError };
