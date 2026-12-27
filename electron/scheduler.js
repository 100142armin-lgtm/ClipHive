// 调度核心（纯逻辑，无 Electron 依赖，可单测）
// 数据模型：Project → Shot → versions[]（资产版本）
// Shot.stage: image | video ; Shot.status: queued | running | review | approved | rejected | failed
const { byId, accountSupportsStage } = require('./platforms');
const { normalizeIpBucket, normalizeGoogleIdentityBucket, sameIpStaggerMs } = require('./antiRisk');

let _id = 0;
const uid = (p) => `${p}_${Date.now().toString(36)}_${(++_id).toString(36)}`;

const MAX_AUTO_RETRY = 3;

/** 派单前“三段式质检”：在线态 / 额度 / 并发。返回 {ok, reason} */
function qcAccount(acc, cost) {
  if (!acc.enabled) return { ok: false, reason: '已停用' };
  if (!acc.loggedIn) return { ok: false, reason: '未登录/登录失效' };
  if (acc.cooldownUntil && acc.cooldownUntil > Date.now()) return { ok: false, reason: '冷却中(风控节流)' };
  if (acc.credits < cost) return { ok: false, reason: '积分不足' };
  if (acc.busy) return { ok: false, reason: '并发占用' };
  return { ok: true };
}

/** 在允许的平台中挑选账号：优先剩余积分最多的账号（均衡消耗，避免单号被打爆）；
 *  全 8 平台一视同仁强制执行：
 *  1) 平台阶段能力校验（防止视频任务误派给纯生图池）
 *  2) 同 IP 同平台多号错峰锁（共用同一 IP 的同平台多号禁止并发，且轮询间隔 5~12s；配独立代理则允许并行）
 *  3) 同 Google 邮箱跨产品错峰锁（同一谷歌号在 Flow / Vids / Gemini 之间不同时并发，切换间隔 5~12s） */
function pickAccount(accounts, allowedPlatforms, stage, excludeIds = [], options = {}) {
  const { sameIpStagger = false, ipStaggerUntil = null, now = Date.now() } = options || {};
  const busyBuckets = new Set();
  const busyGoogleIds = new Set();
  const bucketCounts = new Map();
  const googleIdCounts = new Map();
  if (sameIpStagger) {
    for (const a of accounts) {
      if (!a.enabled || !a.loggedIn) continue;
      const bKey = `${a.platform}|${normalizeIpBucket(a)}`;
      bucketCounts.set(bKey, (bucketCounts.get(bKey) || 0) + 1);
      if (a.busy) busyBuckets.add(bKey);
      const gKey = normalizeGoogleIdentityBucket(a);
      if (gKey) {
        googleIdCounts.set(gKey, (googleIdCounts.get(gKey) || 0) + 1);
        if (a.busy) busyGoogleIds.add(gKey);
      }
    }
  }
  const cands = [];
  for (const acc of accounts) {
    if (excludeIds.includes(acc.id)) continue;
    if (allowedPlatforms.length && !allowedPlatforms.includes(acc.platform)) continue;
    const p = byId(acc.platform);
    if (!p) continue;
    if (!accountSupportsStage(acc, stage)) continue;
    if (sameIpStagger) {
      const bKey = `${acc.platform}|${normalizeIpBucket(acc)}`;
      if ((bucketCounts.get(bKey) || 0) >= 2) {
        if (busyBuckets.has(bKey)) continue;
        if (ipStaggerUntil && ipStaggerUntil[bKey] && ipStaggerUntil[bKey] > now) continue;
      }
      const gKey = normalizeGoogleIdentityBucket(acc);
      if (gKey && (googleIdCounts.get(gKey) || 0) >= 2) {
        if (busyGoogleIds.has(gKey)) continue;
        if (ipStaggerUntil && ipStaggerUntil[gKey] && ipStaggerUntil[gKey] > now) continue;
      }
    }
    const cost = stage === 'image' ? p.imageCost : p.videoCost;
    if (qcAccount(acc, cost).ok) cands.push({ acc, cost });
  }
  cands.sort((a, b) => b.acc.credits - a.acc.credits);
  return cands[0] || null;
}

function normalizeDeliveryMode(mode, imageOnly = false) {
  if (mode === 'image_only' || mode === 'clips_only' || mode === 'final_video') return mode;
  return imageOnly ? 'image_only' : 'final_video';
}

function createProject({ title, shots, platform = '', platforms = [], withImage = true, imageOnly = false, deliveryMode = '', cnText = '', origScript = '', sourceImages = [], characterProfile = '', qcCriteria = '', lockPlatform = true, strictPlatform = false, sheetUrl = '', sheetRowIndex = -1 }) {
  const id = uid('prj');
  const pool = platform ? [platform] : (platforms && platforms.length ? [platforms[0]] : []);
  const dMode = normalizeDeliveryMode(deliveryMode, imageOnly);
  const onlyImg = dMode === 'image_only';
  return {
    id, title, platform: pool[0] || '', platforms: pool, withImage: onlyImg ? true : withImage, imageOnly: onlyImg, deliveryMode: dMode, cnText, origScript, sourceImages, characterProfile,
    qcCriteria: String(qcCriteria || '').trim(),
    sheetUrl, sheetRowIndex,
    lockPlatform: pool.length > 0 ? true : lockPlatform,
    strictPlatform: Boolean(strictPlatform),
    lockedPlatform: pool[0] || null, createdAt: Date.now(), timings: { createdAt: Date.now() }, status: 'active',
    shots: shots.map((s, i) => {
      const sImgOnly = Boolean(s.imageOnly || onlyImg);
      return {
        id: uid('shot'), projectId: id, index: i + 1,
        voiceover: s.voiceover || '', imagePrompt: s.image_prompt || s.imagePrompt || '',
        videoPrompt: s.video_prompt || s.videoPrompt || '', duration: s.duration || '8s',
        qcCriteria: String(s.qcCriteria || s.qc_criteria || qcCriteria || '').trim(),
        sourceImage: s.sourceImage || '',
        anchorImage: s.anchorImage || sourceImages[0] || (i === 0 ? (s.sourceImage || '') : ''),
        useTailFrame: (sImgOnly || withImage) ? false : Boolean(s.useTailFrame),
        imageOnly: sImgOnly,
        tailFrameFile: '',
        qcStartFrameFile: '',
        qcGridFile: '',
        qcVideoFile: '',
        aiQc: null,
        visualRetries: 0,
        timings: {},
        stage: (sImgOnly || withImage) ? 'image' : 'video', status: 'queued', retries: 0,
        versions: [], feedback: [], triedAccounts: [],
      };
    }),
  };
}

/** 全局队列：把所有 queued 的分镜按创建顺序分配账号；支持尾帧续写依赖、同条锁平台、全局平台硬锁与同 IP 错峰保护 */
function dispatch(state, options = {}) {
  const jobs = [];
  const now = options.now || Date.now();
  const globalLock = state.settings && state.settings.lockedPlatform ? String(state.settings.lockedPlatform) : '';
  const sameIpStagger = options.sameIpStagger !== undefined
    ? Boolean(options.sameIpStagger)
    : Boolean(state.settings && state.settings.mode === 'real' && state.settings.sameIpStagger !== false);
  const ipStaggerUntil = (state._ipStaggerUntil && typeof state._ipStaggerUntil === 'object') ? state._ipStaggerUntil : null;
  for (const prj of state.projects) {
    for (let idx = 0; idx < prj.shots.length; idx++) {
      const shot = prj.shots[idx];
      if (shot.status !== 'queued') continue;
      // 全局平台硬锁：若老板在指挥台锁死了单一平台，绝不唤醒其他平台池的任何队列任务
      if (globalLock) {
        const prjPlat = prj.lockedPlatform || prj.platform || (prj.platforms && prj.platforms[0]) || '';
        if (prjPlat && prjPlat !== globalLock) continue;
      }
      // 先图后片多镜头项目：若未预传外部锚点图，先让「镜头 1」出完首帧图定下主角与主场景，再自动把镜头 1 首帧图喂给镜头 2~N 做以图锁图参考！
      if (shot.stage === 'image' && idx > 0 && prj.withImage && !prj.imageOnly && !shot.sourceImage) {
        const s0 = prj.shots[0];
        const s0Img = s0 && (
          (s0.versions || []).filter((v) => v.stage === 'image' && v.file).pop()?.file
          || s0.sourceImage
          || ''
        );
        if (!s0Img) continue;
        shot.sourceImage = s0Img;
        if (!shot.anchorImage) shot.anchorImage = s0Img;
      }
      // 尾帧续写分镜：必须等前一个分镜通过后，拿到它的尾帧图才能开工（同时继承基准人物锚点原图，绝不阻塞其他项目并行！）
      if (shot.useTailFrame && idx > 0) {
        const prev = prj.shots[idx - 1];
        if (prev.status !== 'approved') continue;
        if (prev.tailFrameFile) shot.sourceImage = prev.tailFrameFile;
        if (!shot.anchorImage) shot.anchorImage = prev.anchorImage || (prj.sourceImages && prj.sourceImages[0]) || prev.sourceImage || '';
      }
      let allowed = prj.lockPlatform && prj.lockedPlatform ? [prj.lockedPlatform] : prj.platforms;
      if (globalLock) allowed = [globalLock];
      const pickOpt = { sameIpStagger, ipStaggerUntil, now };
      let picked = pickAccount(state.accounts, allowed, shot.stage, shot.triedAccounts, pickOpt);
      // 同平台所有账号都试过了 → 清空尝试记录，允许重新轮替
      if (!picked && shot.triedAccounts.length) {
        shot.triedAccounts = [];
        picked = pickAccount(state.accounts, allowed, shot.stage, [], pickOpt);
      }
      if (!picked) continue;
      if (prj.lockPlatform && !prj.lockedPlatform) prj.lockedPlatform = picked.acc.platform;
      picked.acc.busy = true;
      picked.acc.busySince = now;
      picked.acc.currentTaskTitle = `${prj.title}·镜头${shot.index}`;
      shot.status = 'running';
      shot.currentAccount = picked.acc.id;
      shot.reservedCost = picked.cost;
      shot.triedAccounts.push(picked.acc.id);
      jobs.push({ shot, project: prj, account: picked.acc, cost: picked.cost });
    }
  }
  return jobs;
}

/** 任务完成回调：成功→待人工质检；失败→按错误类型回滚重派（防脱节），并记录同 IP 错峰冷却时间 */
function complete(state, job, result) {
  const { shot, account } = job;
  const now = Date.now();
  account.busy = false;
  account.busySince = 0;
  account.currentTaskTitle = '';
  account.lastActiveAt = now;
  if (state && state.settings && state.settings.mode === 'real' && state.settings.sameIpStagger !== false) {
    if (!state._ipStaggerUntil || typeof state._ipStaggerUntil !== 'object') {
      Object.defineProperty(state, '_ipStaggerUntil', { value: {}, writable: true, enumerable: false, configurable: true });
    }
    const gap = sameIpStaggerMs();
    const bKey = `${account.platform}|${normalizeIpBucket(account)}`;
    state._ipStaggerUntil[bKey] = now + gap;
    const gKey = normalizeGoogleIdentityBucket(account);
    if (gKey) state._ipStaggerUntil[gKey] = now + gap;
  }
  if (result.ok) {
    const finishedAt = Date.now();
    const startedAt = shot.startedAt || finishedAt;
    const durationMs = Math.max(0, finishedAt - startedAt);
    account.completedCount = (account.completedCount || 0) + 1;
    account.consecutiveFails = 0;
    account.lastError = '';
    account.credits = Math.max(0, account.credits - job.cost);
    shot.versions.push({
      v: shot.versions.length + 1,
      stage: shot.stage,
      file: result.file,
      qcGridFile: result.qcGridFile || '',
      qcVideoFile: result.qcVideoFile || '',
      account: account.id,
      platform: account.platform,
      prompt: shot.stage === 'image' ? shot.imagePrompt : shot.videoPrompt,
      startedAt,
      at: finishedAt,
      durationMs,
    });
    shot.timings = shot.timings || {};
    if (!shot.timings.firstStartedAt) shot.timings.firstStartedAt = startedAt;
    shot.timings[shot.stage === 'image' ? 'image' : 'video'] = { startedAt, finishedAt, durationMs };
    // 记录分平台真实出片速度样本（供「队员雷达」实时统计各平台平均出片速度）
    if (durationMs > 0 && durationMs <= 30 * 60 * 1000) {
      state.metrics = state.metrics || {};
      const pm = state.metrics[account.platform] || (state.metrics[account.platform] = { videoMs: 0, videoCount: 0, imageMs: 0, imageCount: 0 });
      if (shot.stage === 'image') {
        pm.imageMs = (pm.imageMs || 0) + durationMs;
        pm.imageCount = (pm.imageCount || 0) + 1;
      } else {
        pm.videoMs = (pm.videoMs || 0) + durationMs;
        pm.videoCount = (pm.videoCount || 0) + 1;
      }
    }
    shot.updatedAt = finishedAt;
    if (result.tailFrameFile) shot.tailFrameFile = result.tailFrameFile;
    if (result.qcStartFrameFile) shot.qcStartFrameFile = result.qcStartFrameFile;
    if (result.qcGridFile) shot.qcGridFile = result.qcGridFile;
    if (result.qcVideoFile) shot.qcVideoFile = result.qcVideoFile;
    shot.status = 'review';
    shot.currentAccount = null;
    shot.lastError = null;
    return;
  }
  // 精准区分「平台内容政策拦截」vs「账号故障」：提示词被审核拦了绝不冤枉扣健康账号的连续失败次数，也不触发账号熔断！
  if (result.code === 'POLICY_BLOCKED') {
    shot.retries += 1;
    shot.currentAccount = null;
    shot.lastError = result.message || '提示词触发平台内容安全审核拦截';
    shot.status = result.keepQueued ? 'queued' : 'failed';
    return;
  }
  // 失败处理与风控熔断
  account.failedCount = (account.failedCount || 0) + 1;
  account.consecutiveFails = (account.consecutiveFails || 0) + 1;
  account.lastError = result.message || result.code || '生成失败';
  if (result.code === 'NO_CREDITS') {
    account.credits = 0;
    account.quotaExhaustedUntil = Date.now() + 6 * 60 * 60 * 1000; // 6小时防误复活冷却
    account.cooldownUntil = Math.max(account.cooldownUntil || 0, account.quotaExhaustedUntil);
  }
  if (result.code === 'LOGIN_EXPIRED') {
    account.loggedIn = false;
    account.needsAttention = true;
  }
  if (result.code === 'CAPTCHA') {
    account.cooldownUntil = Date.now() + 30 * 60 * 1000;
    account.needsAttention = true;
  }
  // 渐进式风控退避（全 8 平台一视同仁）：连败 2 次轻度冷却 2 分钟；连败 3 次熔断 10 分钟防封号
  if (account.consecutiveFails >= 3 && (!account.cooldownUntil || account.cooldownUntil < Date.now() + 10 * 60 * 1000)) {
    account.cooldownUntil = Date.now() + 10 * 60 * 1000;
    account.needsAttention = true;
  } else if (account.consecutiveFails === 2 && (!account.cooldownUntil || account.cooldownUntil < Date.now() + 2 * 60 * 1000)) {
    account.cooldownUntil = Date.now() + 2 * 60 * 1000;
  }
  shot.retries += 1;
  shot.currentAccount = null;
  shot.lastError = result.message || result.code;
  shot.status = shot.retries > MAX_AUTO_RETRY ? 'failed' : 'queued'; // 回到队列，换号继续
}

/** 人工质检：通过（纯生图任务 imageOnly 通过即完工交付，不再强行转拍视频！） */
function approve(state, shotId) {
  const shot = findShot(state, shotId);
  if (!shot || shot.status !== 'review') return false;
  if (shot.stage === 'image' && !shot.imageOnly) {
    // 关键闭环：首帧图质检通过后，自动把这张通过的高清首帧图绑定到 shot.sourceImage 再转入视频阶段！
    const latestImg = (shot.versions || []).filter((v) => v.stage === 'image' && v.file).pop();
    if (latestImg && latestImg.file) {
      shot.sourceImage = latestImg.file;
      if (!shot.anchorImage) shot.anchorImage = latestImg.file;
    }
    shot.stage = 'video'; shot.status = 'queued'; shot.retries = 0; shot.triedAccounts = [];
    shot.aiQc = null; shot.visualRetries = 0;
  } else {
    shot.status = 'approved';
    shot.approvedAt = Date.now();
    shot.updatedAt = shot.approvedAt;
    shot.timings = shot.timings || {};
    shot.timings.approvedAt = shot.approvedAt;
    if (shot.timings.firstStartedAt) {
      shot.timings.totalMs = Math.max(0, shot.approvedAt - shot.timings.firstStartedAt);
    }
  }
  return true;
}

/** 人工质检：带意见退回，仅重跑这个分镜；支持显式指定参照某一镜的高清图（以图锁图重画/重拍！） */
function reject(state, shotId, comment, rewrite, refImageFile = '') {
  const shot = findShot(state, shotId);
  if (!shot || !['review', 'approved'].includes(shot.status)) return false;
  if (refImageFile && typeof refImageFile === 'string') {
    shot.sourceImage = refImageFile;
    shot.anchorImage = refImageFile;
  }
  shot.feedback.push({ stage: shot.stage, comment, at: Date.now() });
  const key = shot.stage === 'image' ? 'imagePrompt' : 'videoPrompt';
  // 去掉上一次返工叠加的旧 Revision notes，防止多次返工后提示词越滚越长、前后矛盾导致平台拒生成
  const base = String(shot[key] || '').replace(/\s*\.\s*Revision notes:[\s\S]*$/i, '').trim();
  // rewrite 为可选的 LLM 优化函数结果；没有则把最新意见干净附加为单条约束
  shot[key] = rewrite || `${base}. Revision notes: ${comment}`;
  shot.status = 'queued'; shot.retries = 0; shot.triedAccounts = [];
  shot.aiQc = null;
  return true;
}

/** 项目是否全部分镜通过 → 可成片 */
function readyToCompose(prj) {
  return prj.shots.length > 0 && prj.shots.every((s) => s.status === 'approved');
}

/** 卡死检测：running 超时的任务回滚（防止“做一半卡住”） */
function reapStuck(state, timeoutMs = 10 * 60 * 1000) {
  const now = Date.now();
  let n = 0;
  for (const prj of state.projects) for (const shot of prj.shots) {
    if (shot.status === 'running' && shot.startedAt && now - shot.startedAt > timeoutMs) {
      const acc = state.accounts.find((a) => a.id === shot.currentAccount);
      if (acc) {
        acc.busy = false;
        acc.busySince = 0;
        acc.currentTaskTitle = '';
        acc.lastActiveAt = now;
        acc.failedCount = (acc.failedCount || 0) + 1;
      }
      shot.retries += 1;
      shot.currentAccount = null;
      shot.lastError = '任务执行超 10 分钟无响应，已自动收回';
      shot.status = shot.retries > MAX_AUTO_RETRY ? 'failed' : 'queued';
      n++;
    }
  }
  return n;
}

function findShot(state, shotId) {
  for (const p of state.projects) for (const s of p.shots) if (s.id === shotId) return s;
  return null;
}

module.exports = { qcAccount, pickAccount, createProject, dispatch, complete, approve, reject, readyToCompose, reapStuck, findShot, uid };
