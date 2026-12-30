const fs = require('fs');
const path = require('path');
const S = require('./scheduler');
const { PLATFORMS, byId } = require('./platforms');
const motionPresets = require('./motionPresets');

function fmtDur(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 1000) return `${Math.round(n)}ms`;
  const sec = n / 1000;
  if (sec < 60) return sec < 10 ? `${sec.toFixed(1)}s` : `${Math.round(sec)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return s > 0 ? `${m}m${s}s` : `${m}m`;
}

/** 分析平台内容安全审核拦截的具体诱因（区分文字敏感词 vs Vids 传图风控），让日志和质检台一眼看清根因 */
function diagnosePolicyBlock({ platform = '', hasRefImg = false, prompt = '', rawMessage = '', alreadySanitized = false }) {
  const pName = byId(platform)?.name || platform || '平台';
  const text = String(prompt || '');
  const rawClean = String(rawMessage || '')
    .replace(/^Google\s*Vids\s*内容安全审核拦截[：:]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
  const triggers = [];
  if (/\b(?:infant|baby|newborn|toddler|child|children|kid|minor)\b|婴儿|宝宝|小孩|儿童/i.test(text)) {
    triggers.push('含婴儿/儿童元素（企业版风控极易拦截）');
  }
  if (/\b(?:blood|blood-red|crimson|gore|wound|drown|drowning|falling|cliff|kill|dead|death)\b|血色|血红|坠入|溺水|死亡/i.test(text)) {
    triggers.push('含血色/遇险/灾难类高敏词');
  }
  if (/\b(?:terror|panic|desperate|scream|crying|tears|sob|suffering|agony)\b|惊恐|绝望|哭泣|泪水/i.test(text)) {
    triggers.push('含强烈惊恐/哭泣痛苦情绪词');
  }
  if (/\b(?:chain|chains|shackle|shackles|bondage|enslave|slave|torture|abuse|demon)\b|铁链|锁链|捆绑|束缚|虐待|恶魔/i.test(text)) {
    triggers.push('含铁链/捆绑/恶魔等易被欧美安全模型误判为奴役或暴力束缚的词');
  }
  if (/^\s*\{\s*"prompt"/i.test(text)) {
    triggers.push('提示词误包了 JSON 外壳');
  }
  if (hasRefImg && platform === 'vids') {
    triggers.push(alreadySanitized
      ? '已脱敏仍被拒，极高概率是上传的首帧参考图本身触发了 Google Vids 图片风控（如包含写实婴儿/儿童人脸）'
      : '当前携带本地首帧参考图上传至 Google Vids（若图内含婴儿/儿童正脸会触发 Vids 图片硬拦截）');
  }
  if (!triggers.length) {
    triggers.push(hasRefImg ? '参考图画面或提示词语义触发平台自动内容过滤' : '提示词中部分画面描述触发平台自动内容过滤');
  }
  const advice = (hasRefImg && platform === 'vids')
    ? '建议：换给 Google Flow / Muse 拍以保留原图，或在质检台点「去图纯文生重拍」绕过 Vids 传图风控'
    : '建议：在质检台微调提示词去掉敏感/危险描述后重拍，或切换至宽容度更高的平台池';
  const summary = `[${pName}] 安全审核拦截 · 平台原话：「${rawClean || '違反相關條款 / Policy Violation'}」· 疑似触发：${triggers.join('；')} · ${advice}`;
  return { pName, rawClean, triggers, advice, summary };
}

/** 引擎：持久化状态 + 调度循环。driver 可插拔（demo 模拟 / real 网页自动化）。 */
class Engine {
  constructor({ dataDir, driver, onChange = () => {}, onFinalVideo = null, onIncident = () => {}, visualQcFn = null, rewritePromptFn = null, log = null, tickMs = 1500 }) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'state.json');
    this.driver = driver;
    this.onChange = onChange;
    this.onFinalVideo = onFinalVideo;
    this.onIncident = onIncident;
    this.visualQcFn = visualQcFn;
    this.rewritePromptFn = rewritePromptFn;
    this.log = log || { add: () => {}, error: () => {} };
    this.tickMs = tickMs;
    this._poolAlertAt = {};
    this._runSeq = 0;
    fs.mkdirSync(dataDir, { recursive: true });
    this.state = this.load();
    this.timer = null;
    // 启动防误跑保护：若上次关闭前留有未完成的排队任务，重启后默认暂停派单，等你确认或交给队长清理后再开工
    const leftoverQueued = this.state.projects.reduce((n, p) => n + p.shots.filter((sh) => sh.status === 'queued').length, 0);
    this.paused = leftoverQueued > 0;
    this.pausedReason = leftoverQueued > 0 ? 'startup' : '';
  }

  load() {
    const genPair = () => String(Math.floor(100000 + Math.random() * 900000));
    try {
      const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      // 崩溃恢复：重启后把 running 全部回滚为 queued，避免“做一半脱节”
      // 无痛升级兼容：升级前在内置浏览器已登录的老账号自动归属 builtin，绝不强迫老号重输账号密码！
      for (const a of s.accounts) {
        a.busy = false;
        a.busySince = 0;
        a.currentTaskTitle = '';
        if (a.loggedIn && !a.sessionEngine) a.sessionEngine = 'builtin';
      }
      for (const p of s.projects) for (const sh of p.shots) if (sh.status === 'running') { sh.status = 'queued'; sh.currentAccount = null; }
      s.settings = s.settings || {};
      if (!s.settings.apiToken) s.settings.apiToken = require('crypto').randomBytes(16).toString('hex');
      if (!s.settings.pairCode) s.settings.pairCode = genPair();
      if (s.settings.allowSystemNetwork === undefined) s.settings.allowSystemNetwork = true;
      if (s.settings.autoApprove === undefined) s.settings.autoApprove = false;
      if (s.settings.autoUploadCloud === undefined) s.settings.autoUploadCloud = true;
      if (s.settings.aiVisualQc === undefined) s.settings.aiVisualQc = true;
      if (s.settings.lockedPlatform === undefined) s.settings.lockedPlatform = '';
      if (!s.settings.aspectRatio) s.settings.aspectRatio = '9:16';
      if (s.settings.cloudFolder === undefined) s.settings.cloudFolder = '';
      if (s.settings.autoExecCommander === undefined) s.settings.autoExecCommander = false;
      if (s.settings.autoReportCommander === undefined) s.settings.autoReportCommander = true;
      if (s.settings.autoEscalateAlerts === undefined) s.settings.autoEscalateAlerts = true;
      if (s.settings.showWorkerWindow === undefined) s.settings.showWorkerWindow = false;
      if (!s.settings.bossId) s.settings.bossId = 'native';
      if (s.settings.teamSop === undefined) s.settings.teamSop = '';
      if (s.settings.motionPreset === undefined) s.settings.motionPreset = '';
      if (!Array.isArray(s.settings.customMotionPresets)) s.settings.customMotionPresets = [];
      if (s.settings.trimBreath === undefined) s.settings.trimBreath = false;
      if (s.settings.subtitleMode === undefined) s.settings.subtitleMode = 'off';
      if (!['image_only', 'clips_only', 'final_video'].includes(s.settings.deliveryMode)) s.settings.deliveryMode = 'final_video';
      if (!['auto', 't2v', 'i2v'].includes(s.settings.genMode)) s.settings.genMode = 'auto';
      if (s.settings.maxVisualRetries === undefined) s.settings.maxVisualRetries = 2;
      if (s.settings.autoCleanAssets === undefined) s.settings.autoCleanAssets = false;
      if (s.settings.sameIpStagger === undefined) s.settings.sameIpStagger = true;
      if (!['chrome', 'builtin'].includes(s.settings.browserEngine)) s.settings.browserEngine = 'chrome';
      if (s.settings.chromeBrowserId === undefined) s.settings.chromeBrowserId = '';
      if (s.settings.gdrive === undefined) s.settings.gdrive = null;
      if (!s.metrics || typeof s.metrics !== 'object') s.metrics = {};
      return s;
    } catch {
      return {
        accounts: [],
        projects: [],
        metrics: {},
        settings: {
          theme: 'dark',
          fontScale: 'normal',
          mode: 'real',
          llm: null,
          captainLlm: null,
          captainModel: '',
          scriptBible: '',
          agreementVersion: '',
          allowSystemNetwork: true,
          autoApprove: false,
          autoUploadCloud: true,
          aiVisualQc: true,
          lockedPlatform: '',
          aspectRatio: '9:16',
          cloudFolder: '',
          autoExecCommander: false,
          autoReportCommander: true,
          autoEscalateAlerts: true,
          showWorkerWindow: false,
          bossId: 'native',
          teamSop: '',
          motionPreset: '',
          customMotionPresets: [],
          trimBreath: false,
          subtitleMode: 'off',
          deliveryMode: 'final_video',
          genMode: 'auto',
          maxVisualRetries: 2,
          autoCleanAssets: false,
          sameIpStagger: true,
          browserEngine: 'chrome',
          chromeBrowserId: '',
          gdrive: null,
          apiToken: require('crypto').randomBytes(16).toString('hex'),
          pairCode: genPair(),
        },
      };
    }
  }

  save() {
    const payload = JSON.stringify(this.state);
    try {
      fs.writeFileSync(this.file + '.tmp', payload);
      fs.renameSync(this.file + '.tmp', this.file);
    } catch {
      // Windows 杀毒软件瞬时占用目标文件时 renameSync 可能抛 EPERM，直接回退覆盖写入防崩溃
      fs.writeFileSync(this.file, payload);
      try { if (fs.existsSync(this.file + '.tmp')) fs.unlinkSync(this.file + '.tmp'); } catch { /* ignore */ }
    }
    this.onChange(this.snapshot());
  }

  snapshot() {
    const accounts = this.state.accounts.map(({ password, totp, ...rest }) => ({ ...rest, hasTotp: !!totp })); // 不外泄密码与2FA密钥
    const { key, ...llmRest } = this.state.settings.llm || {};
    const { key: capKey, ...capRest } = this.state.settings.captainLlm || {};
    const { keyEnc, secretEnc, refreshTokenEnc, ...gdRest } = this.state.settings.gdrive || {};
    const settings = {
      ...this.state.settings,
      llm: this.state.settings.llm ? { ...llmRest, hasKey: !!key } : null,
      captainLlm: this.state.settings.captainLlm ? { ...capRest, hasKey: !!capKey } : null,
      gdrive: this.state.settings.gdrive
        ? { ...gdRest, hasKey: !!(keyEnc || secretEnc), authorized: Boolean(keyEnc || refreshTokenEnc) }
        : null,
    };
    return { ...this.state, accounts, settings, paused: !!this.paused, pausedReason: this.pausedReason || '' };
  }

  setPaused(paused, reason = 'manual') {
    this.paused = !!paused;
    this.pausedReason = this.paused ? reason : '';
    this.log.add(this.paused ? 'warn' : 'ok', 'system', this.paused ? '⏸ 已暂停全部新任务派单（正在运行中的镜头完成后会自动停下，不会再消耗额度）' : '▶ 已恢复全自动派单开工');
    this.onChange(this.snapshot());
    return this.paused;
  }

  start() { this.timer = setInterval(() => this.tick().catch(console.error), this.tickMs); }
  stop() { clearInterval(this.timer); }

  refreshDaily() {
    const day = new Date().toDateString();
    for (const a of this.state.accounts) {
      if (['muse', 'vids', 'flow', 'dreamina', 'vidu'].includes(a.platform) && a.quota && a.quota.readAt) continue; // 以实测额度为准
      if (a.refreshDay !== day) {
        const p = byId(a.platform);
        const def = p ? p.dailyFree : 0;
        // 日滚动池（Gemini / ChatGPT / Dola）新的一天仅补充低于每日基础额度的免费号，绝不把付费 Pro/Plus 高额度覆盖回降
        if (a.credits < def) a.credits = def;
        a.refreshDay = day;
      }
    }
  }

  async tick() {
    this.refreshDaily();
    const reaped = S.reapStuck(this.state);
    if (reaped > 0) {
      this.log.add('warn', 'dispatch', `发现 ${reaped} 个镜头跑了超过 10 分钟还没动静，已自动收回并放回队列重新派单`);
      this.onIncident({ kind: 'stuck_reaped', message: `有 ${reaped} 个镜头执行超 10 分钟卡死，已自动收回重派` });
      this.save();
    }
    if (this.paused) {
      for (const prj of this.state.projects) {
        if (!prj.finalFile && S.readyToCompose(prj)) await this.compose(prj);
      }
      return;
    }
    const jobs = S.dispatch(this.state);
    for (const j of jobs) {
      const started = Date.now();
      j.shot.startedAt = started;
      j.shot.timings = j.shot.timings || {};
      if (!j.shot.timings.firstStartedAt) j.shot.timings.firstStartedAt = started;
      j.project.timings = j.project.timings || { createdAt: j.project.createdAt || started };
      if (!j.project.timings.firstStartedAt) j.project.timings.firstStartedAt = started;
      const platName = byId(j.account.platform)?.name || j.account.platform;
      const actType = j.shot.feedback && j.shot.feedback.length ? '返工重拍' : (j.shot.stage === 'image' ? '生成图片' : (j.shot.useTailFrame ? '尾帧续写' : '生成视频'));
      this.log.add('info', 'dispatch', `派单给队员：把「${j.project.title} · 镜头 ${j.shot.index}」（${actType}）交给 [${platName}] 队员 ${j.account.email} 去做了`);
      this.run(j);
    }
    // 主动巡检：检测是否有平台池“还有排队任务，但池内已无任何可用/健康队员”，立即主动上报队长应变！
    const now = Date.now();
    const globalLock = this.state.settings.lockedPlatform || '';
    const blockedByPool = {};
    const strictOnlyByPool = {};
    const mixedOnlyByPool = {};
    for (const prj of this.state.projects) {
      const pool = prj.lockedPlatform || prj.platform || (prj.platforms && prj.platforms[0]) || '';
      if (!pool) continue;
      if (globalLock && pool !== globalLock) continue; // 被全局硬锁搁置的其他平台池不发堵塞告警
      const qCount = prj.shots.filter((sh) => sh.status === 'queued').length;
      if (qCount > 0) {
        blockedByPool[pool] = (blockedByPool[pool] || 0) + qCount;
        if (strictOnlyByPool[pool] === undefined) strictOnlyByPool[pool] = true;
        if (!prj.strictPlatform) strictOnlyByPool[pool] = false;
        const isMidLong = prj.shots.length > 1 && prj.shots.some((sh) => sh.status === 'approved');
        if (mixedOnlyByPool[pool] === undefined) mixedOnlyByPool[pool] = true;
        if (!isMidLong) mixedOnlyByPool[pool] = false;
      }
    }
    for (const [pool, qCount] of Object.entries(blockedByPool)) {
      const pMeta = byId(pool);
      const cost = pMeta ? (pMeta.supportsVideo === false ? (pMeta.imageCost || 1) : (pMeta.videoCost || 1)) : 1;
      const poolAccs = this.state.accounts.filter((a) => a.platform === pool);
      const anyBusy = poolAccs.some((a) => a.busy);
      const anyReady = poolAccs.some((a) => S.qcAccount(a, cost).ok);
      if (!anyBusy && !anyReady) {
        const lastAt = this._poolAlertAt[pool] || 0;
        if (now - lastAt > 3 * 60 * 1000) {
          this._poolAlertAt[pool] = now;
          const isGlobalStrict = Boolean(globalLock);
          let hint;
          if (isGlobalStrict) {
            hint = `🔒 老板已开启平台硬锁（仅限 ${pMeta?.name || pool}），严禁私自转池给其他平台！请直接汇报老板等待冷却恢复或补充该平台账号。`;
          } else {
            const needVideo = !pMeta || pMeta.supportsVideo !== false;
            const healthyOthers = this.quotas().filter((q) => q.platform !== pool && q.adapterReady && q.usable > 0 && q.credits > 0 && (!needVideo || q.supportsVideo !== false));
            const relayNote = mixedOnlyByPool[pool] ? '（已拍前段的镜头会自动携带尾帧与人物基准图接力）' : '';
            hint = healthyOthers.length
              ? `当前池已彻底无可用额度号可接力${relayNote}，可用备用池：${healthyOthers.map((q) => `${q.name}(${q.platform}, 剩${q.credits}${q.quotaUnit})`).join('、')}，建议队长用 reassign_pool 将剩余任务转池继续完成！`
              : '当前其他平台池也暂无可用队员，需要补充账号或重新登录。';
          }
          const text = `[${pMeta?.name || pool}] 池还有 ${qCount} 个镜头排队，但池内已无可用健康队员（额度耗尽/冷却/未登录）。${hint}`;
          this.log.add('warn', 'dispatch', text);
          this.onIncident({ kind: 'pool_blocked', platform: pool, message: text });
        }
      }
    }
    for (const prj of this.state.projects) {
      if (!prj.finalFile && S.readyToCompose(prj)) await this.compose(prj);
    }
    if (jobs.length) this.save();
  }

  async run(job) {
    let result;
    const label = `「${job.project.title} · 镜头 ${job.shot.index}」`;
    const who = job.account.email;
    const runToken = ++this._runSeq;
    job.shot._runToken = runToken;
    job.account._runToken = runToken;
    const isStale = () => (
      !this.state.projects.some((p) => p.id === job.project.id) ||
      job.shot._runToken !== runToken ||
      job.shot.status !== 'running'
    );
    try {
      const baseTask = job.account.currentTaskTitle || `${job.project.title}·镜头${job.shot.index}`;
      const onStep = (stepText) => {
        if (isStale() || job.account._runToken !== runToken) return;
        job.account.currentTaskTitle = `${baseTask} · ${stepText}`;
        this.onChange(this.snapshot());
      };
      result = await this.driver.generate({
        account: job.account,
        project: job.project,
        stage: job.shot.stage,
        shot: job.shot,
        dataDir: this.dataDir,
        aspectRatio: this.state.settings.aspectRatio || '9:16',
        langCode: this.state.settings.langCode || '',
        showWindow: !!this.state.settings.showWorkerWindow,
        onStep,
        isCancelled: isStale,
      });
    }
    catch (e) { result = { ok: false, code: 'ERROR', message: String(e.message || e) }; }
    // 防幽灵任务串台：如果该任务运行期间已被删除/清空/手动重拍，彻底丢弃旧结果，绝不误释放新任务占用的队员，也绝不给已删项目跑幽灵质检！
    if (isStale()) return;
    // 若平台因安全审核政策拦截 (POLICY_BLOCKED)：执行三段式战略应对（1.先精准文字脱敏保原图重拍 2.若 Vids 带图二次仍拒且 Flow/Muse 有额度则保图自动转池 3.无退路则写清详细原因停质检台供一键去图重拍）
    let policyDiag = null;
    if (!result.ok && result.code === 'POLICY_BLOCKED') {
      const pKey = job.shot.stage === 'image' ? 'imagePrompt' : 'videoPrompt';
      const hasRefImg = Boolean(job.shot.sourceImage);
      const alreadySanitized = (job.shot.policyRetries || 0) >= 1;
      policyDiag = diagnosePolicyBlock({
        platform: job.account.platform,
        hasRefImg,
        prompt: job.shot[pKey] || job.shot.voiceover || '',
        rawMessage: result.message || '',
        alreadySanitized,
      });
      job.shot.policyBlockedOn = job.account.platform;
      job.shot.policyReason = policyDiag.summary;
      result.message = policyDiag.summary;

      const canSanitize = Boolean(this.rewritePromptFn && this.state.settings.llm && !alreadySanitized);
      if (canSanitize) {
        job.shot.policyRetries = (job.shot.policyRetries || 0) + 1;
        try {
          const rw = await Promise.race([
            this.rewritePromptFn({
              originalPrompt: job.shot[pKey] || job.shot.voiceover || '',
              feedback: policyDiag.rawClean || result.message || 'safety policy filter',
              stage: job.shot.stage,
              qcCriteria: job.shot.qcCriteria || job.project.qcCriteria || '',
              mode: 'sanitize',
            }),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 12000)),
          ]);
          if (rw && rw.prompt) {
            job.shot[pKey] = rw.prompt;
            result.keepQueued = true;
            this.log.add(
              'warn',
              'qc',
              `🛡️ [${policyDiag.pName}] 安全审核拦截${label}（未惩罚健康账号 ${who}）· 平台原话：「${policyDiag.rawClean || '违反平台条款'}」· 疑似触发：${policyDiag.triggers.join('；')} → AI 导演已自动脱敏改词（保留原图）并重新排队重拍`,
              `原提示词：${String(job.shot[pKey] || '').slice(0, 300)}\n参考图：${job.shot.sourceImage || '无'}`
            );
          }
        } catch { /* 脱敏失败则按常规 POLICY_BLOCKED 处理 */ }
      } else if (hasRefImg && job.account.platform === 'vids' && !this.state.settings.lockedPlatform && !job.project.strictPlatform) {
        // Vids 带图二次仍被拒：实锤是参考图撞了 Vids 图片风控 → 若 Flow/Muse 有健康可用额度，自动保图转池接力！
        const altPools = this.quotas()
          .filter((q) => ['flow', 'muse'].includes(q.platform) && q.adapterReady && q.usable > 0 && q.credits > 0)
          .sort((a, b) => (b.usable - a.usable) || (b.credits - a.credits));
        if (altPools.length) {
          const best = altPools[0];
          job.project.platform = best.platform;
          job.project.lockedPlatform = best.platform;
          job.project.platforms = [best.platform];
          job.shot.policyRetries = 0;
          job.shot.triedAccounts = [];
          result.keepQueued = true;
          this.log.add(
            'warn',
            'dispatch',
            `🔀 [Google Vids] 带图脱敏后仍拦截${label}（平台原话：「${policyDiag.rawClean || '违反条款'}」· 判定为参考图触发 Vids 图片风控），已保留原图自动转派至宽容度更高的 [${best.name}] 池接力！`,
            `参考图：${job.shot.sourceImage}`
          );
        }
      }
    }
    S.complete(this.state, job, result);
    if (result.ok) {
      const lastVer = job.shot.versions && job.shot.versions[job.shot.versions.length - 1];
      const genDurTag = lastVer && lastVer.durationMs ? `（耗时 ${fmtDur(lastVer.durationMs)}）` : '';
      // 队员账号此刻已在 S.complete 中立刻释放，可马上去接下一单！AI 视觉四维审片在后台异步并行跑（覆盖首帧图查脸 + 整段视频防穿帮），零拖慢效率
      const isVideoQcReady = Boolean(job.shot.stage === 'video' && (result.qcVideoFile || result.qcGridFile));
      const isImageQcReady = Boolean(
        job.shot.stage === 'image' &&
        result.file &&
        (job.shot.anchorImage || job.shot.sourceImage || (job.project.sourceImages && job.project.sourceImages.length) || job.project.characterProfile || job.shot.qcCriteria || job.project.qcCriteria)
      );
      const canAiQc = Boolean(
        this.visualQcFn &&
        this.state.settings.aiVisualQc !== false &&
        this.state.settings.llm &&
        job.shot.status === 'review' &&
        (isVideoQcReady || isImageQcReady)
      );
      if (canAiQc) {
        const isImg = job.shot.stage === 'image';
        job.shot.aiQc = { status: 'checking', reason: isImg ? 'AI 视觉审图中（正在逐项核对人物五官、服装与道具一致性）…' : 'AI 视觉审片中（正在检查人物一致性、动作与穿帮）…', startedAt: Date.now(), at: Date.now() };
        this.log.add('info', 'qc', `队员交活：${who} 做好了${label}${genDurTag}，已释放该队员接下一单，后台同步启动 AI ${isImg ? '首帧图查脸' : '整段视频防穿帮'}审片…`);
        this.save();
        this._runAsyncVisualQc(job.project, job.shot);
        return;
      }
      if (this.state.settings.autoApprove && job.shot.status === 'review') {
        S.approve(this.state, job.shot.id);
        this.log.add('ok', 'worker', `队员交活：${who} 做好了${label}${genDurTag}，已自动质检放行`);
      } else {
        this.log.add('ok', 'worker', `队员交活：${who} 做好了${label}${genDurTag}，已送到「质检台」等你审片`);
      }
    } else {
      const nextStep = job.shot.status === 'failed' ? '已重试多次仍失败，请到质检台点「重新生成」' : '已放回队列，软件会自动换号重试';
      const detail = [result.message || result.code, result.pageSnapshot || ''].filter(Boolean).join('\n\n--- 失败时页面按钮快照 ---\n');
      this.log.error('worker', `队员 ${who} 做${label}没成功（${nextStep}）`, detail);
      if (result.code === 'NO_CREDITS') {
        this.onIncident({ kind: 'no_credits', platform: job.account.platform, email: who, message: `队员 [${job.account.platform}] ${who} 触发额度上限，已自动休眠 6 小时避坑，任务已退回队列换号` });
      } else if (result.code === 'LOGIN_EXPIRED') {
        this.onIncident({ kind: 'login_expired', platform: job.account.platform, email: who, message: `队员 [${job.account.platform}] ${who} 登录已失效，需重新登录` });
      } else if (result.code === 'CAPTCHA') {
        this.onIncident({ kind: 'captcha', platform: job.account.platform, email: who, message: `队员 [${job.account.platform}] ${who} 触发人机验证，已自动冷却 30 分钟` });
      } else if (result.code === 'POLICY_BLOCKED' && !result.keepQueued) {
        this.onIncident({ kind: 'policy_blocked', platform: job.account.platform, email: who, message: `${label} ${policyDiag ? policyDiag.summary : '触发平台内容安全审核拦截'}（健康账号 ${who} 未受影响）` });
      } else if (job.account.consecutiveFails >= 3) {
        this.onIncident({ kind: 'circuit_break', platform: job.account.platform, email: who, message: `队员 [${job.account.platform}] ${who} 连续失败 ${job.account.consecutiveFails} 次，已自动熔断冷却 5 分钟防风控` });
      } else if (job.shot.status === 'failed') {
        this.onIncident({ kind: 'shot_failed', platform: job.account.platform, email: who, message: `${label} 多次重试仍失败（原因：${result.message || result.code}），需要队长决定转池或修改提示词` });
      }
    }
    this.save();
  }

  async compose(prj) {
    const composeStartedAt = Date.now();
    prj.finalFile = 'composing';
    const dMode = prj.deliveryMode || (prj.imageOnly ? 'image_only' : 'final_video');
    const startMsg = dMode === 'image_only'
      ? `导出成图：「${prj.title}」已质检通过，正在归档高清图片…`
      : dMode === 'clips_only'
        ? `归档单镜：「${prj.title}」全部分镜已通过，正在按序无损归档单镜原片（不拼片）…`
        : `开始拼片：「${prj.title}」全部分镜都通过了，正在用 FFmpeg 合成最终成片…`;
    this.log.add('info', 'compose', startMsg);
    try {
      const composed = await this.driver.compose({
        project: prj,
        dataDir: this.dataDir,
        settings: this.state.settings,
        log: (lv, msg) => this.log.add(lv === 'warn' ? 'warn' : 'info', 'compose', msg),
      });
      if (composed && typeof composed === 'object') {
        prj.finalFile = composed.finalFile || null;
        prj.subtitleFile = composed.subtitleFile || null;
        prj.burnedVideoFile = composed.burnedVideoFile || null;
        prj.exportedDir = composed.exportedDir || composed.bundledDir || null;
        prj.exportedFiles = Array.isArray(composed.exportedFiles) ? composed.exportedFiles : (prj.finalFile ? [prj.finalFile] : []);
        if (composed.deliveryMode) prj.deliveryMode = composed.deliveryMode;
        if (Array.isArray(composed.postProcessNotes) && composed.postProcessNotes.length) {
          this.log.add('info', 'compose', `后处理完成：「${prj.title}」· ${composed.postProcessNotes.join('；')}`);
        }
      } else {
        prj.finalFile = composed;
        prj.exportedDir = null;
        prj.exportedFiles = composed ? [composed] : [];
      }
      const composeFinishedAt = Date.now();
      const composeMs = Math.max(0, composeFinishedAt - composeStartedAt);
      prj.timings = prj.timings || { createdAt: prj.createdAt || composeStartedAt };
      prj.timings.composeStartedAt = composeStartedAt;
      prj.timings.composeFinishedAt = composeFinishedAt;
      prj.timings.composeMs = composeMs;
      prj.timings.completedAt = composeFinishedAt;
      const startRef = prj.timings.firstStartedAt || prj.createdAt || composeStartedAt;
      prj.timings.totalMs = Math.max(composeMs, composeFinishedAt - startRef);
      const effMode = prj.deliveryMode || dMode;
      const durInfo = `（${effMode === 'final_video' ? '拼片' : '归档'} ${fmtDur(composeMs)} · 全程 ${fmtDur(prj.timings.totalMs)}）`;
      const doneHeadline = effMode === 'image_only'
        ? `成图出炉：「${prj.title}」已归档 ${(prj.exportedFiles || []).length || 1} 张高清图片`
        : effMode === 'clips_only'
          ? `单镜素材包出炉：「${prj.title}」已无损归档 ${(prj.exportedFiles || []).length} 个分镜原片（未拼片，可直接拖入剪映/PR）`
          : `成片出炉：「${prj.title}」已合成完整 MP4 视频`;
      this.log.add('ok', 'compose', doneHeadline + durInfo, prj.exportedDir || prj.finalFile || '');
      // 1. 若绑定了本地同步盘目录（如 Google Drive 桌面端），自动复制一份成片或整套单镜/首帧素材包
      const cloudDir = this.state.settings.cloudFolder;
      if (cloudDir && prj.finalFile && fs.existsSync(prj.finalFile)) {
        try {
          const allExportFiles = Array.isArray(prj.exportedFiles) && prj.exportedFiles.length > 1
            ? prj.exportedFiles.filter((f) => f && fs.existsSync(f))
            : [];
          const extras = [prj.subtitleFile, prj.burnedVideoFile].filter((f) => f && fs.existsSync(f));
          const needSubFolder = allExportFiles.length > 1 || extras.length > 0;
          const safeTitle = String(prj.title || path.parse(prj.finalFile).name).replace(/[\\/:*?"<>|]/g, '_').replace(/\.+/g, (m) => (m.length > 1 ? '_' : m)).replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120) || 'output';
          const cloudRoot = path.resolve(cloudDir);
          const candidateDir = needSubFolder ? path.resolve(cloudRoot, safeTitle) : cloudRoot;
          const targetDir = needSubFolder && candidateDir.startsWith(cloudRoot + path.sep) ? candidateDir : cloudRoot;
          fs.mkdirSync(targetDir, { recursive: true });
          if (allExportFiles.length > 1) {
            for (const ef of allExportFiles) {
              try { fs.copyFileSync(ef, path.join(targetDir, path.basename(ef))); } catch { /* ignore */ }
            }
            prj.cloudFile = targetDir;
          } else {
            const dest = path.join(targetDir, path.basename(prj.finalFile));
            fs.copyFileSync(prj.finalFile, dest);
            prj.cloudFile = dest;
            for (const extra of extras) {
              try { fs.copyFileSync(extra, path.join(targetDir, path.basename(extra))); } catch { /* ignore */ }
            }
          }
          this.log.add(
            'ok',
            'cloud',
            needSubFolder
              ? `已把「${prj.title}」自动归档到本地同名文件夹`
              : `已把成片「${prj.title}」自动备份到本地目录`,
            needSubFolder ? targetDir : prj.cloudFile
          );
        } catch (ce) {
          prj.cloudError = String(ce.message || ce);
          this.log.error('cloud', `成片「${prj.title}」备份到本地目录失败`, prj.cloudError);
        }
      }
      // 2. 若配置了 Google Drive API 授权文件与云端文件夹 ID，且开启了「自动上传云盘」，仅对完整成片或单张成图自动直传上云（多镜素材包留本地供剪映精剪）
      const canAutoUploadSingle = effMode === 'final_video' || (effMode === 'image_only' && (prj.exportedFiles || []).length <= 1);
      if (canAutoUploadSingle && this.onFinalVideo && this.state.settings.autoUploadCloud !== false && prj.finalFile && fs.existsSync(prj.finalFile)) {
        try {
          this.log.add('info', 'cloud', `正在把成片「${prj.title}」自动上传到谷歌云盘…`);
          const up = await this.onFinalVideo(prj);
          if (up && up.ok && up.webViewLink) {
            prj.cloudLink = up.webViewLink;
            prj.cloudError = null;
            this.log.add('ok', 'cloud', `成片「${prj.title}」已成功上传到谷歌云盘`, up.webViewLink);
          }
        } catch (ue) {
          prj.cloudError = String(ue.message || ue);
          this.log.error('cloud', `成片「${prj.title}」自动上传谷歌云盘失败`, prj.cloudError);
        }
      } else if (this.state.settings.autoUploadCloud === false && prj.finalFile && fs.existsSync(prj.finalFile)) {
        this.log.add('info', 'cloud', `「${prj.title}」已仅保存在本地（已关闭自动上传云盘，需要时可在「交付中心」一键补传）`, prj.exportedDir || prj.cloudFile || prj.finalFile);
      }
      // 3. 若勾选了「成片后自动清理本地素材」，自动删除该项目的下载原图与分镜中间片段（绝不删除 exports/ 中的最终成片与归档素材包）
      if (this.state.settings.autoCleanAssets && prj.finalFile && prj.finalFile !== 'composing') {
        const cleaned = this.cleanProjectAssets(prj);
        if (cleaned.deletedFiles > 0) {
          this.log.add('info', 'system', `已自动清理「${prj.title}」的 ${cleaned.deletedFiles} 个下载素材与中间片段，释放 ${(cleaned.freedBytes / (1024 * 1024)).toFixed(2)} MB`);
        }
      }
      this.onIncident({
        kind: 'project_done',
        platform: prj.platform,
        message: effMode === 'clips_only'
          ? `🎞️ 单镜素材包「${prj.title}」已无损归档至本地文件夹（${(prj.exportedFiles || []).length} 个分镜，未拼片）`
          : effMode === 'image_only'
            ? `🖼️ 首帧图包「${prj.title}」已归档完成（${(prj.exportedFiles || []).length || 1} 张）`
            : `🎉 成片「${prj.title}」已完成合成${prj.cloudLink ? `并已自动上传谷歌云盘（${prj.cloudLink}）` : '（已保存到本地 exports 目录）'}`,
      });
    }
    catch (e) {
      prj.finalFile = null;
      prj.composeError = String(e.message || e);
      this.log.error('compose', `成片「${prj.title}」处理失败`, prj.composeError);
    }
    this.save();
  }

  /** 收集所有“尚未出成片”的活跃项目正在引用的文件路径，清理时绝不误删 */
  _activeAssetSet() {
    const keep = new Set();
    for (const p of this.state.projects) {
      if (p.finalFile && p.finalFile !== 'composing') continue;
      for (const img of p.sourceImages || []) if (img) keep.add(path.resolve(img));
      for (const sh of p.shots || []) {
        if (sh.sourceImage) keep.add(path.resolve(sh.sourceImage));
        if (sh.anchorImage) keep.add(path.resolve(sh.anchorImage));
        if (sh.tailFrameFile) keep.add(path.resolve(sh.tailFrameFile));
        if (sh.qcStartFrameFile) keep.add(path.resolve(sh.qcStartFrameFile));
        if (sh.qcGridFile) keep.add(path.resolve(sh.qcGridFile));
        if (sh.qcVideoFile) keep.add(path.resolve(sh.qcVideoFile));
        for (const v of sh.versions || []) {
          if (v.file) keep.add(path.resolve(v.file));
          if (v.qcGridFile) keep.add(path.resolve(v.qcGridFile));
          if (v.qcVideoFile) keep.add(path.resolve(v.qcVideoFile));
        }
      }
    }
    return keep;
  }

  /** 清理单个已成片项目的下载素材与中间分镜片段（保留最终成片 finalFile） */
  cleanProjectAssets(prj) {
    const keep = this._activeAssetSet();
    const candidates = new Set();
    for (const img of prj.sourceImages || []) if (img) candidates.add(path.resolve(img));
    for (const sh of prj.shots || []) {
      if (sh.sourceImage) candidates.add(path.resolve(sh.sourceImage));
      if (sh.anchorImage) candidates.add(path.resolve(sh.anchorImage));
      if (sh.tailFrameFile) candidates.add(path.resolve(sh.tailFrameFile));
      if (sh.qcStartFrameFile) candidates.add(path.resolve(sh.qcStartFrameFile));
      if (sh.qcGridFile) candidates.add(path.resolve(sh.qcGridFile));
      if (sh.qcVideoFile) candidates.add(path.resolve(sh.qcVideoFile));
      for (const v of sh.versions || []) {
        if (v.file) candidates.add(path.resolve(v.file));
        if (v.qcGridFile) candidates.add(path.resolve(v.qcGridFile));
        if (v.qcVideoFile) candidates.add(path.resolve(v.qcVideoFile));
      }
    }
    const finalAbs = prj.finalFile && prj.finalFile !== 'composing' ? path.resolve(prj.finalFile) : '';
    let deleted = 0;
    let freedBytes = 0;
    for (const f of candidates) {
      if (!f || f === finalAbs || keep.has(f)) continue;
      try {
        if (fs.existsSync(f) && fs.statSync(f).isFile()) {
          freedBytes += fs.statSync(f).size;
          fs.unlinkSync(f);
          deleted++;
        }
      } catch { /* ignore */ }
    }
    prj.assetsCleaned = true;
    return { deletedFiles: deleted, freedBytes };
  }

  /** 统计本地缓存（assets/imports/media/postprocess/updates）与最终成片目录（exports/）的真实磁盘占用 */
  getCacheStats() {
    const keep = this._activeAssetSet();
    const cacheDirs = ['assets', 'imports', 'media', 'postprocess', 'updates', 'cache', 'tmp_downloads'].map((d) => path.join(this.dataDir, d));
    let totalFiles = 0, totalBytes = 0, cleanableFiles = 0, cleanableBytes = 0;
    const walk = (d, onFile) => {
      if (!fs.existsSync(d)) return;
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) walk(full, onFile);
        else if (ent.isFile()) onFile(full, fs.statSync(full).size);
      }
    };
    for (const d of cacheDirs) {
      walk(d, (full, sz) => {
        totalFiles++; totalBytes += sz;
        if (!keep.has(path.resolve(full))) { cleanableFiles++; cleanableBytes += sz; }
      });
    }
    let exportsFiles = 0, exportsBytes = 0;
    walk(path.join(this.dataDir, 'exports'), (_full, sz) => {
      exportsFiles++; exportsBytes += sz;
    });
    return {
      totalFiles,
      totalMB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
      cleanableFiles,
      cleanableMB: Number((cleanableBytes / (1024 * 1024)).toFixed(2)),
      exportsFiles,
      exportsMB: Number((exportsBytes / (1024 * 1024)).toFixed(2)),
    };
  }

  /** 一键清理所有非活跃项目的本地下载素材与中间缓存（includeExports:true 时一并清空 exports/ 历史成片目录） */
  cleanAllUnusedAssets({ includeExports = false } = {}) {
    const keep = this._activeAssetSet();
    const dirs = ['assets', 'imports', 'media', 'postprocess', 'updates', 'cache', 'tmp_downloads'].map((d) => path.join(this.dataDir, d));
    if (includeExports) dirs.push(path.join(this.dataDir, 'exports'));
    let deletedFiles = 0, freedBytes = 0;
    const walkClean = (d, isRoot = false) => {
      if (!fs.existsSync(d)) return;
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) {
          walkClean(full, false);
          try { if (fs.readdirSync(full).length === 0) fs.rmdirSync(full); } catch { /* ignore */ }
        } else if (ent.isFile()) {
          if (keep.has(path.resolve(full))) continue;
          try {
            const sz = fs.statSync(full).size;
            fs.unlinkSync(full);
            deletedFiles++;
            freedBytes += sz;
          } catch { /* ignore */ }
        }
      }
    };
    for (const d of dirs) walkClean(d, true);
    for (const p of this.state.projects) {
      if (p.finalFile && p.finalFile !== 'composing') {
        p.assetsCleaned = true;
        if (includeExports && !fs.existsSync(p.finalFile)) {
          p.finalFile = null;
          p.exportedDir = null;
          p.exportedFiles = [];
        }
      }
    }
    this.save();
    return { ok: true, deletedFiles, freedBytes, freedMB: Number((freedBytes / (1024 * 1024)).toFixed(2)), includeExports: !!includeExports };
  }

  syncAllToCloud() {
    const cloudDir = this.state.settings.cloudFolder;
    if (!cloudDir) return { ok: false, error: '尚未绑定本地同步目录', count: 0, files: [] };
    fs.mkdirSync(cloudDir, { recursive: true });
    const files = [];
    for (const p of this.state.projects) {
      if (p.finalFile && p.finalFile !== 'composing' && fs.existsSync(p.finalFile)) {
        const extras = [p.subtitleFile, p.burnedVideoFile].filter((f) => f && fs.existsSync(f));
        const safeTitle = String(p.title || path.parse(p.finalFile).name).replace(/[\\/:*?"<>|]/g, '_').replace(/\.+/g, (m) => (m.length > 1 ? '_' : m)).replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120) || 'output';
        const cloudRoot = path.resolve(cloudDir);
        const candidateDir = extras.length > 0 ? path.resolve(cloudRoot, safeTitle) : cloudRoot;
        const targetDir = extras.length > 0 && candidateDir.startsWith(cloudRoot + path.sep) ? candidateDir : cloudRoot;
        fs.mkdirSync(targetDir, { recursive: true });
        const dest = path.join(targetDir, path.basename(p.finalFile));
        fs.copyFileSync(p.finalFile, dest);
        for (const extra of extras) {
          try { fs.copyFileSync(extra, path.join(targetDir, path.basename(extra))); } catch { /* ignore */ }
        }
        p.cloudFile = dest;
        files.push(dest);
      }
    }
    this.save();
    return { ok: true, count: files.length, cloudFolder: cloudDir, files };
  }

  // ---- 对外操作（IPC / HTTP 共用） ----
  addAccount({ platform = 'muse', email, password = '', totp = '', proxy = '', note = '', displayName = '', avatar = '', flowModel = '', flowProject = '', geminiAllowVideo = false }) {
    const p = byId(platform);
    if (!p) throw new Error('未知平台：' + platform);
    const acc = {
      id: S.uid('acc'),
      platform: p.id,
      email: String(email || '').trim(),
      displayName: String(displayName || '').trim(),
      avatar: String(avatar || '').trim(),
      password: password || '',
      totp: totp || '',
      proxy: proxy || '',
      note: note || '',
      flowModel: String(flowModel || '').trim().slice(0, 100),
      flowProject: String(flowProject || '').trim().slice(0, 300),
      geminiAllowVideo: Boolean(geminiAllowVideo),
      enabled: true,
      loggedIn: false,
      credits: p.dailyFree,
      quota: null,
      refreshDay: new Date().toDateString(),
      busy: false,
      busySince: 0,
      currentTaskTitle: '',
      lastActiveAt: Date.now(),
      completedCount: 0,
      failedCount: 0,
    };
    this.state.accounts.push(acc); this.save(); return acc.id;
  }
  addAccountsBulk({ platform = 'muse', entries = [] }) {
    const p = byId(platform);
    if (!p) throw new Error('未知平台：' + platform);
    const existing = new Set(
      this.state.accounts
        .filter((a) => a.platform === p.id)
        .map((a) => String(a.email || '').trim().toLowerCase())
    );
    const addedIds = [];
    const skipped = [];
    for (const raw of Array.isArray(entries) ? entries : []) {
      const email = String(raw && raw.email ? raw.email : '').trim();
      if (!email) continue;
      const key = email.toLowerCase();
      if (existing.has(key)) {
        skipped.push(email);
        continue;
      }
      existing.add(key);
      const id = S.uid('acc');
      this.state.accounts.push({
        id,
        platform: p.id,
        email,
        displayName: String(raw.displayName || '').trim(),
        avatar: String(raw.avatar || '').trim(),
        password: '',
        totp: '',
        proxy: String(raw.proxy || '').trim(),
        note: String(raw.note || '').trim(),
        flowModel: String(raw.flowModel || '').trim().slice(0, 100),
        flowProject: String(raw.flowProject || '').trim().slice(0, 300),
        geminiAllowVideo: Boolean(raw.geminiAllowVideo),
        enabled: true,
        loggedIn: false,
        credits: p.dailyFree,
        quota: null,
        refreshDay: new Date().toDateString(),
        busy: false,
        busySince: 0,
        currentTaskTitle: '',
        lastActiveAt: Date.now(),
        completedCount: 0,
        failedCount: 0,
      });
      addedIds.push(id);
    }
    if (addedIds.length) this.save();
    return { addedIds, addedCount: addedIds.length, skipped };
  }
  updateAccount(id, patch) { Object.assign(this.state.accounts.find((a) => a.id === id) || {}, patch); this.save(); }
  removeAccount(id) { this.state.accounts = this.state.accounts.filter((a) => a.id !== id); this.save(); }

  /** 查找队列中是否已有同名「尚未完工」的活跃项目，防止队长重复下达同一指令导致双倍烧额度 */
  findActiveDuplicate(title) {
    const norm = String(title || '').trim().toLowerCase();
    if (!norm) return null;
    return this.state.projects.find((p) =>
      (!p.finalFile || p.finalFile === 'composing') &&
      String(p.title || '').trim().toLowerCase() === norm
    ) || null;
  }

  createProjects(list, { platform = '', platforms = [], withImage = true, imageOnly = false, deliveryMode = '', lockPlatform = true, strictPlatform = false } = {}) {
    const targetPlatform = platform || (platforms && platforms[0]) || '';
    const globalLock = this.state.settings.lockedPlatform || '';
    const globalDelivery = this.state.settings.deliveryMode || 'final_video';
    const activeMotion = motionPresets.getPreset(this.state.settings.motionPreset, this.state.settings.customMotionPresets);
    const ids = list.map((it) => {
      const effMode = (it.deliveryMode && ['image_only', 'clips_only', 'final_video'].includes(it.deliveryMode))
        ? it.deliveryMode
        : (deliveryMode && ['image_only', 'clips_only', 'final_video'].includes(deliveryMode))
          ? deliveryMode
          : ((it.imageOnly !== undefined ? it.imageOnly : imageOnly) ? 'image_only' : globalDelivery);
      const isImg = effMode === 'image_only';
      const mergedPrjQc = (!isImg && activeMotion) ? motionPresets.mergeQc(it.qcCriteria || '', activeMotion) : (it.qcCriteria || '');
      const enhancedShots = (!isImg && activeMotion && Array.isArray(it.shots))
        ? it.shots.map((sh) => ({
            ...sh,
            video_prompt: motionPresets.applyToPrompt(sh.video_prompt || sh.videoPrompt || sh.prompt || '', activeMotion),
            qcCriteria: motionPresets.mergeQc(sh.qcCriteria || '', activeMotion),
          }))
        : it.shots;
      const p = S.createProject({
        title: it.title,
        shots: enhancedShots,
        platform: it.platform || targetPlatform,
        platforms: it.platform ? [it.platform] : (targetPlatform ? [targetPlatform] : platforms),
        withImage: it.withImage !== undefined ? it.withImage : withImage,
        imageOnly: isImg,
        deliveryMode: effMode,
        cnText: it.cnText || '',
        origScript: it.origScript || '',
        sourceImages: it.sourceImages || [],
        characterProfile: it.characterProfile || '',
        qcCriteria: mergedPrjQc,
        lockPlatform: it.lockPlatform !== undefined ? it.lockPlatform : lockPlatform,
        strictPlatform: Boolean(it.strictPlatform !== undefined ? it.strictPlatform : (strictPlatform || globalLock)),
        sheetUrl: it.sheetUrl || '',
        sheetRowIndex: it.sheetRowIndex !== undefined ? it.sheetRowIndex : -1,
      });
      this.state.projects.push(p);
      return p.id;
    });
    this.save(); return ids;
  }
  removeProject(id) {
    const p = this.state.projects.find((x) => x.id === id);
    if (p) {
      for (const s of p.shots) {
        s._runToken = -1; // 立即作废正在后台跑的旧任务句柄，阻止其回来串台
        const a = this.state.accounts.find((x) => x.id === s.currentAccount);
        if (a) { a.busy = false; a.busySince = 0; a.currentTaskTitle = ''; a._runToken = -1; }
      }
    }
    this.state.projects = this.state.projects.filter((x) => x.id !== id); this.save();
  }
  clearProjects() {
    for (const p of [...this.state.projects]) this.removeProject(p.id);
    // 清空队列时同步解除旧项目的「已锁剧本」，防止后续发新剧本时队长继续拿着上一部片子的旧剧本串台！
    if (this.state.settings && this.state.settings.scriptBible) {
      this.state.settings.scriptBible = '';
      this.log.add('info', 'system', '已同步解除旧项目「已锁剧本」，方便干净开启新剧本');
      this.save();
    }
  }
  approve(shotId) {
    const s = S.findShot(this.state, shotId);
    const r = S.approve(this.state, shotId);
    if (r && s) {
      const prj = this.state.projects.find((p) => p.id === s.projectId);
      this.log.add('ok', 'qc', `质检通过：「${prj?.title || '项目'} · 镜头 ${s.index}」已放行`);
    }
    this.save();
    return r;
  }
  reject(shotId, comment, refImageFile = '') {
    const s = S.findShot(this.state, shotId);
    if (!s || !['review', 'approved'].includes(s.status)) return false;
    const prj = this.state.projects.find((p) => p.id === s.projectId);
    let cleanRef = '';
    if (refImageFile && typeof refImageFile === 'string') {
      const resolvedRef = path.resolve(refImageFile);
      const isImgExt = /\.(?:png|jpe?g|webp|gif|bmp)$/i.test(resolvedRef);
      const dataRoot = path.resolve(this.dataDir) + path.sep;
      const inDataDir = resolvedRef.toLowerCase().startsWith(dataRoot.toLowerCase());
      const knownInProject = Boolean(prj && (
        (Array.isArray(prj.sourceImages) && prj.sourceImages.some((f) => f && path.resolve(f) === resolvedRef))
        || (Array.isArray(prj.shots) && prj.shots.some((sh) =>
          (sh.sourceImage && path.resolve(sh.sourceImage) === resolvedRef)
          || (sh.anchorImage && path.resolve(sh.anchorImage) === resolvedRef)
          || (Array.isArray(sh.versions) && sh.versions.some((v) => v.file && path.resolve(v.file) === resolvedRef))
        ))
      ));
      if (isImgExt && (inDataDir || knownInProject) && fs.existsSync(resolvedRef)) {
        cleanRef = resolvedRef;
      }
    }
    const finish = (rewrittenPrompt) => {
      const r = S.reject(this.state, shotId, comment, rewrittenPrompt, cleanRef);
      if (r) {
        const tag = rewrittenPrompt ? '（AI 返修导演已将意见重写为正向英文词）' : '';
        const refTag = cleanRef ? `（已绑定参照图 ${path.basename(cleanRef)} 以图锁图重拍）` : '';
        this.log.add('warn', 'qc', `退回返工：「${prj?.title || '项目'} · 镜头 ${s.index}」已退回给队员重拍${tag}${refTag}，修改建议：${comment || '无'}`);
      }
      this.save();
      return r;
    };
    const canRewrite = Boolean(this.rewritePromptFn && this.state.settings.llm && String(comment || '').trim());
    if (!canRewrite) return finish(undefined);
    const pKey = s.stage === 'image' ? 'imagePrompt' : 'videoPrompt';
    const fbWithRef = cleanRef
      ? `${String(comment || '').trim()} (IMPORTANT: A visual reference image from the target shot is attached—strictly match its character face, wardrobe, architecture, and lighting!)`
      : String(comment || '').trim();
    return Promise.race([
      this.rewritePromptFn({
        originalPrompt: s[pKey] || s.voiceover || '',
        feedback: fbWithRef,
        stage: s.stage,
        qcCriteria: s.qcCriteria || prj?.qcCriteria || '',
        mode: 'revision',
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 12000)),
    ]).then((rw) => finish(rw && rw.prompt ? rw.prompt : undefined))
      .catch(() => finish(undefined));
  }
  /** 首帧定妆分镜墙「一键开闸转拍视频」：把该项目所有已出图待确认（或纯生图已过审）的首帧图全部锁定绑定，统一转入视频阶段开拍！ */
  launchProjectVideos(projectId, targetPlatform = '') {
    const prj = this.state.projects.find((p) => p.id === projectId);
    if (!prj) return { ok: false, count: 0, error: '项目不存在' };
    const globalLock = this.state.settings.lockedPlatform || '';
    const wantPlat = String(targetPlatform || '').trim();
    if (wantPlat && globalLock && wantPlat !== globalLock) {
      return { ok: false, count: 0, error: `当前已开启全局平台硬锁（仅限 ${byId(globalLock)?.name || globalLock}），无法指定其他视频池` };
    }
    if (wantPlat && byId(wantPlat)) {
      prj.platform = wantPlat;
      prj.lockedPlatform = wantPlat;
      prj.platforms = [wantPlat];
      prj.strictPlatform = false;
    } else {
      // 若项目原本在纯生图池（ChatGPT 或未开视频开关的 Gemini），开闸转拍视频时自动接力给当前最健康的视频池
      const curId = prj.lockedPlatform || prj.platform || '';
      const curMeta = byId(curId);
      const curCanVideo = curMeta && (curMeta.supportsVideo !== false || (curMeta.id === 'gemini' && this.state.accounts.some((a) => a.platform === 'gemini' && a.enabled && a.loggedIn && a.geminiAllowVideo)));
      if (!curCanVideo) {
        const bestVid = this.quotas()
          .filter((q) => q.adapterReady && q.supportsVideo !== false && q.usable > 0 && q.credits > 0 && (!globalLock || q.platform === globalLock))
          .sort((a, b) => b.credits - a.credits)[0];
        if (!bestVid) {
          return { ok: false, count: 0, error: '当前项目所在池为纯生图池，请先在右侧下拉框选择目标视频池（如 Flow / Muse / Vids / Dreamina / Dola / Vidu），或登录一个有额度的视频池账号' };
        }
        prj.platform = bestVid.platform;
        prj.lockedPlatform = bestVid.platform;
        prj.platforms = [bestVid.platform];
        prj.strictPlatform = false;
      }
    }
    let count = 0;
    for (const sh of prj.shots) {
      const latestImg = (sh.versions || []).filter((v) => v.stage === 'image' && v.file).pop();
      const imgFile = (latestImg && latestImg.file) || sh.sourceImage || '';
      if (sh.stage === 'image' && imgFile && (sh.status === 'review' || (sh.imageOnly && sh.status === 'approved'))) {
        sh.imageOnly = false;
        sh.sourceImage = imgFile;
        if (!sh.anchorImage) sh.anchorImage = imgFile;
        sh.stage = 'video';
        sh.status = 'queued';
        sh.retries = 0;
        sh.triedAccounts = [];
        sh.aiQc = null;
        sh.visualRetries = 0;
        sh.lastError = null;
        count++;
      }
    }
    if (count > 0) {
      prj.imageOnly = false;
      if (prj.deliveryMode === 'image_only') {
        const gMode = this.state.settings.deliveryMode || 'final_video';
        prj.deliveryMode = gMode === 'clips_only' ? 'clips_only' : 'final_video';
      }
      prj.finalFile = null;
      prj.exportedDir = null;
      prj.exportedFiles = [];
      const platName = byId(prj.lockedPlatform || prj.platform || '')?.name || prj.platform || '默认池';
      this.log.add('ok', 'qc', `🚀 首帧定妆墙开闸：「${prj.title}」已锁定 ${count} 张首帧图，正式转入 [${platName}] 池开始生成视频！`);
      if (this.paused) this.setPaused(false, 'launch_videos');
      this.save();
      return { ok: true, count, platform: prj.lockedPlatform || prj.platform || '' };
    }
    return { ok: false, count: 0, error: '该项目暂无已出图可转视频的镜头' };
  }
  /** 交付中心后悔药：把「仅出单镜」项目一键补拼为完整成片 MP4 */
  async composeProjectNow(projectId) {
    const prj = this.state.projects.find((p) => p.id === projectId);
    if (!prj) return { ok: false, error: '项目不存在' };
    if (prj.finalFile === 'composing') return { ok: false, error: '该项目正在拼片中，请稍候' };
    const readyClips = (prj.shots || []).filter((sh) => (sh.versions || []).some((v) => v.stage === 'video' && v.file && fs.existsSync(v.file)));
    if (!readyClips.length) return { ok: false, error: '未找到可用的本地分镜原片（可能已被清理）' };
    prj.deliveryMode = 'final_video';
    prj.imageOnly = false;
    await this.compose(prj);
    return { ok: !!(prj.finalFile && prj.finalFile !== 'composing'), finalFile: prj.finalFile, error: prj.composeError || '' };
  }
  retryFailed(shotId) {
    const s = S.findShot(this.state, shotId);
    if (!s || !['failed', 'running', 'queued'].includes(s.status)) return false;
    s._runToken = -1;
    if (s.currentAccount) {
      const a = this.state.accounts.find((x) => x.id === s.currentAccount);
      if (a) { a.busy = false; a.busySince = 0; a.currentTaskTitle = ''; a._runToken = -1; }
    }
    s.status = 'queued';
    s.currentAccount = null;
    s.retries = 0;
    s.triedAccounts = [];
    s.lastError = null;
    const prj = this.state.projects.find((p) => p.id === s.projectId);
    this.log.add('info', 'qc', `手动重拍：「${prj?.title || '项目'} · 镜头 ${s.index}」已重新放回队列等待队员接单`);
    this.save();
    return true;
  }
  /** 去掉触发传图风控的参考图，改用纯文生视频重拍（自动保留人物文字描述，绕过 Google Vids 等平台的参考图人脸拦截） */
  async retryWithoutImage(shotId) {
    const s = S.findShot(this.state, shotId);
    if (!s) return false;
    s._runToken = -1;
    if (s.currentAccount) {
      const a = this.state.accounts.find((x) => x.id === s.currentAccount);
      if (a) { a.busy = false; a.busySince = 0; a.currentTaskTitle = ''; a._runToken = -1; }
    }
    const prj = this.state.projects.find((p) => p.id === s.projectId);
    const prevImg = s.sourceImage || '';
    s.sourceImage = '';
    s.useTailFrame = false;
    s.policyRetries = 0;
    s.policyBlockedOn = '';
    s.policyReason = '';
    // 若同时存在可能触发文字风控的词，顺手用 AI 导演脱敏清洗成纯文生友好描述
    const pKey = s.stage === 'image' ? 'imagePrompt' : 'videoPrompt';
    if (this.rewritePromptFn && this.state.settings.llm) {
      try {
        const rw = await Promise.race([
          this.rewritePromptFn({
            originalPrompt: s[pKey] || s.voiceover || '',
            feedback: 'Switch to pure text-to-video without reference image; avoid any infant/baby/blood/danger triggers while keeping full adult character appearance and scene continuity.',
            stage: s.stage,
            qcCriteria: s.qcCriteria || prj?.qcCriteria || '',
            mode: 'sanitize',
          }),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 10000)),
        ]);
        if (rw && rw.prompt) s[pKey] = rw.prompt;
      } catch { /* keep existing prompt cleanly */ }
    }
    s.status = 'queued';
    s.currentAccount = null;
    s.retries = 0;
    s.triedAccounts = [];
    s.lastError = null;
    this.log.add('info', 'qc', `🔁 已去掉参考图改走纯文生重拍：「${prj?.title || '项目'} · 镜头 ${s.index}」（绕过平台传图风控）`, prevImg ? `已移除原参考图：${prevImg}` : '');
    this.save();
    return true;
  }
  editShot(shotId, { voiceover, imagePrompt, videoPrompt, duration, requeue = true } = {}) {
    const s = S.findShot(this.state, shotId);
    if (!s) return false;
    if (voiceover !== undefined) s.voiceover = String(voiceover);
    if (imagePrompt !== undefined) s.imagePrompt = String(imagePrompt);
    if (videoPrompt !== undefined) s.videoPrompt = String(videoPrompt);
    if (duration !== undefined) s.duration = String(duration);
    if (requeue) {
      s._runToken = -1;
      if (s.currentAccount) {
        const a = this.state.accounts.find((x) => x.id === s.currentAccount);
        if (a) { a.busy = false; a.busySince = 0; a.currentTaskTitle = ''; a._runToken = -1; }
      }
      s.status = 'queued';
      s.currentAccount = null;
      s.retries = 0;
      s.triedAccounts = [];
      s.lastError = null;
    }
    const prj = this.state.projects.find((p) => p.id === s.projectId);
    this.log.add('info', 'qc', `编辑镜头：「${prj?.title || '项目'} · 镜头 ${s.index}」提示词已修改${requeue ? '并重新排队生成' : ''}`);
    this.save();
    return true;
  }
  setSettings(patch) {
    Object.assign(this.state.settings, patch);
    // 当老板点「自由」解除全局平台硬锁时，同步释放所有未完成排队项目的旧硬锁标记，避免队长转池一直被旧锁拦截
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'lockedPlatform') && !patch.lockedPlatform) {
      let released = 0;
      for (const p of this.state.projects) {
        if (p.finalFile && p.finalFile !== 'composing') continue;
        if (p.strictPlatform) {
          p.strictPlatform = false;
          released++;
        }
      }
      this._poolAlertAt = {};
      if (released > 0) {
        this.log.add('info', 'dispatch', `🔓 已同步释放 ${released} 条排队中旧项目的平台硬锁，现在队长可以自由转池调度`);
      }
    }
    this.save();
  }

  /** 后台异步 AI 视觉四维质检（覆盖首帧图查脸 + 整段视频防穿帮：人物一致 + 真人真动 + 物理/道具防穿帮 + 老板验收标准）；100% 遵循 autoApprove 开关 */
  async _runAsyncVisualQc(prj, shot) {
    const label = `「${prj.title} · 镜头 ${shot.index}」`;
    const isImgStage = shot.stage === 'image';
    const latestVer = (shot.versions || []).filter((v) => v.stage === shot.stage && v.file).pop();
    const qcStartedAt = Date.now();
    try {
      const qc = await this.visualQcFn({
        stage: shot.stage,
        imageFile: isImgStage && latestVer ? latestVer.file : '',
        videoFile: isImgStage ? '' : (shot.qcVideoFile || ''),
        startFrameFile: isImgStage ? '' : (shot.qcStartFrameFile || ''),
        anchorImage: shot.anchorImage || shot.sourceImage || '',
        anchorImages: Array.isArray(prj.sourceImages) ? prj.sourceImages : [],
        gridImage: isImgStage ? '' : (shot.qcGridFile || ''),
        prompt: isImgStage ? (shot.imagePrompt || shot.videoPrompt || shot.voiceover || '') : (shot.videoPrompt || shot.voiceover || ''),
        characterProfile: prj.characterProfile || '',
        qcCriteria: shot.qcCriteria || prj.qcCriteria || '',
        voiceover: shot.voiceover || '',
        hasAnchor: Boolean(shot.anchorImage || shot.sourceImage || (prj.sourceImages && prj.sourceImages.length)),
      });
      // 若期间用户已手动通过/退回或删除项目，不再覆盖状态或写日志
      if (!this.state.projects.some((p) => p.id === prj.id) || shot.status !== 'review') return;
      const qcFinishedAt = Date.now();
      const qcDurationMs = Math.max(0, qcFinishedAt - qcStartedAt);
      shot.timings = shot.timings || {};
      shot.timings[isImgStage ? 'imageQc' : 'videoQc'] = { startedAt: qcStartedAt, finishedAt: qcFinishedAt, durationMs: qcDurationMs };
      if (latestVer) {
        latestVer.qcStartedAt = qcStartedAt;
        latestVer.qcFinishedAt = qcFinishedAt;
        latestVer.qcDurationMs = qcDurationMs;
      }
      if (qcDurationMs > 0 && qcDurationMs <= 5 * 60 * 1000) {
        this.state.metrics = this.state.metrics || {};
        const qm = this.state.metrics._qc || (this.state.metrics._qc = { totalMs: 0, count: 0 });
        qm.totalMs = (qm.totalMs || 0) + qcDurationMs;
        qm.count = (qm.count || 0) + 1;
      }
      shot.aiQc = {
        status: qc.pass ? 'pass' : 'fail',
        score: qc.score,
        consistent: qc.consistent,
        animated: qc.animated,
        physicsOk: qc.physicsOk,
        matchesRequirement: qc.matchesRequirement,
        mode: qc.mode || (isImgStage ? 'image' : (shot.qcVideoFile ? 'video' : 'grid')),
        reason: qc.reason,
        startedAt: qcStartedAt,
        durationMs: qcDurationMs,
        at: qcFinishedAt,
      };
      const modeTag = shot.aiQc.mode === 'image' ? '首帧图查脸' : shot.aiQc.mode === 'video' ? '看片' : '看图';
      const qcDurTag = ` · 审片 ${fmtDur(qcDurationMs)}`;
      if (qc.pass) {
        if (this.state.settings.autoApprove) {
          S.approve(this.state, shot.id);
          this.log.add('ok', 'qc', `AI 视觉${modeTag}审片通过（${qc.score}/10${qcDurTag} · ${qc.reason}）：${label} 已自动放行${isImgStage && !shot.imageOnly ? '并自动携该首帧图转拍视频' : '并解锁后续推进'}`);
        } else {
          this.log.add('ok', 'qc', `AI 视觉${modeTag}审片通过（${qc.score}/10${qcDurTag} · ${qc.reason}）：${label} 已标绿留在质检台待确认`);
        }
      } else {
        const used = shot.visualRetries || 0;
        const maxRetries = Math.max(0, Math.min(5, Number.isFinite(Number(this.state.settings.maxVisualRetries)) ? Number(this.state.settings.maxVisualRetries) : 2));
        const kindTag = qc.physicsOk === false
          ? '[物理穿帮拦截]'
          : qc.animated === false
            ? '[静止假动画拦截]'
            : qc.matchesRequirement === false
              ? '[未达老板要求]'
              : '[人物/画质拦截]';
        if (used < maxRetries) {
          shot.visualRetries = used + 1;
          const note = qc.revisionNote || qc.reason || 'Keep exact same character face, clothing, realistic physics and vivid natural motion.';
          const cleanRewrite = qc.rewrittenPrompt && qc.rewrittenPrompt.length >= 24 ? qc.rewrittenPrompt : undefined;
          S.reject(this.state, shot.id, `${kindTag}[AI质检 ${qc.score}/10] ${qc.reason} — ${note}`, cleanRewrite);
          this.log.add('warn', 'qc', `AI 视觉${modeTag}审片${kindTag}（${qc.score}/10${qcDurTag} · ${qc.reason}）：${label} 已${cleanRewrite ? '由 AI 干净重写无冲突提示词并' : '自动写入纠偏意见'}退回重拍（第 ${shot.visualRetries}/${maxRetries} 次）`);
        } else {
          this.log.add('warn', 'qc', `AI 视觉复检达到预算上限（${maxRetries} 次）仍未达标${kindTag}（${qc.score}/10${qcDurTag} · ${qc.reason}）：${label} 已保留在质检台等待队长/人工拍板，绝不继续烧积分`);
          this.onIncident({ kind: 'visual_qc_failed', platform: prj.platform, message: `${label} 已达最大自动返工上限（${maxRetries} 次）仍未通过 AI 视觉质检（${kindTag} ${qc.score}/10 · ${qc.reason}），已止损留在质检台，请队长改写提示词或向老板汇报确认！` });
        }
      }
      this.save();
    } catch (e) {
      if (!this.state.projects.some((p) => p.id === prj.id) || shot.status !== 'review') return;
      const errMsg = String(e && e.message ? e.message : e).replace(/\s+/g, ' ').trim();
      // 严守防穿帮铁律：开启了 AI 视觉质检却接口报错时，绝不盲目自动通过并上传云盘！统一留在质检台等修复 Key 或人工确认
      shot.aiQc = { status: 'error', reason: errMsg.slice(0, 220), at: Date.now() };
      this.log.error('qc', `AI 视觉审片接口报错，已拦截 ${label} 自动放行（未通过审片的视频绝不自动上云；请到「设置」测试或更换视觉 API Key）`, errMsg);
      this.onIncident({
        kind: 'visual_qc_error',
        platform: prj.platform,
        message: `⚠️ AI 视觉审片接口报错（${errMsg.slice(0, 140)}），已拦截 ${label} 留在质检台不放行上云！请老板到「设置」点「测试视觉审片 Key」排查或更换可用 Key。`,
      });
      this.save();
    }
  }

  /** 判断某个平台池是否仍有可接力的健康/在跑账号（同平台有额度时只在同平台轮询，严禁提前切池） */
  poolHasRelayAccount(platform) {
    if (!platform) return false;
    const pMeta = byId(platform);
    const cost = pMeta ? (pMeta.supportsVideo === false ? (pMeta.imageCost || 1) : (pMeta.videoCost || 1)) : 1;
    const accs = this.state.accounts.filter((a) => a.platform === platform);
    return accs.some((a) => a.busy || S.qcAccount(a, cost).ok);
  }

  /** 将受阻平台池中排队/失败的项目迁移到健康备用池：
   *  铁律：① 全局硬锁或单项目硬锁绝不跨池；
   *       ② 原平台池内仍有可用额度/可接力账号时，必须在原平台轮询，绝不提前切平台；
   *       ③ 只有原平台所有账号积分全部耗尽/冷却、彻底无号可接力时，才允许切到其他健康平台接力完成剩余镜头！ */
  reassignPool({ fromPlatform = '', toPlatform = '', titleContains = '', force = false } = {}) {
    const dest = byId(toPlatform);
    if (!dest) throw new Error('目标平台不存在：' + toPlatform);
    const globalLock = this.state.settings.lockedPlatform || '';
    if (globalLock && dest.id !== globalLock) {
      const lockName = byId(globalLock)?.name || globalLock;
      this.log.add('warn', 'dispatch', `🔒 已拦截跨池转单：老板当前已锁死平台「${lockName}」，禁止将任务转往 [${dest.name}] 池`);
      return { movedProjects: 0, movedShots: 0, skippedMixed: 0, skippedStrict: 0, skippedHasCredits: 0, blockedByLock: true, lockedPlatform: globalLock, lockedName: lockName, toPlatform: dest.id, toName: dest.name };
    }
    let movedProjects = 0;
    let movedShots = 0;
    let skippedMixed = 0;
    let skippedStrict = 0;
    let skippedHasCredits = 0;
    for (const p of this.state.projects) {
      if (p.finalFile && p.finalFile !== 'composing') continue;
      const curPool = p.lockedPlatform || p.platform || '';
      if (fromPlatform && curPool !== fromPlatform) continue;
      if (titleContains && !String(p.title || '').includes(titleContains)) continue;
      const movable = p.shots.filter((sh) => sh.status === 'queued' || sh.status === 'failed');
      if (!movable.length) continue;
      // 能力防误迁：包含视频阶段待拍镜头的项目绝不允许迁移到纯生图池（如 ChatGPT 或未开视频开关的 Gemini）
      const hasVideoPending = movable.some((sh) => sh.stage === 'video');
      const destCanVideo = dest.supportsVideo !== false
        || (dest.id === 'gemini' && this.state.accounts.some((a) => a.platform === 'gemini' && a.enabled && a.loggedIn && a.geminiAllowVideo));
      if (hasVideoPending && !destCanVideo) continue;
      const curHasRelay = curPool ? this.poolHasRelayAccount(curPool) : false;
      // 同平台仍有可用额度账号时：优先保护单平台指定任务与同池轮询，严禁提前跨池；
      // 若老板明确授权强转（force:true）或原池已彻底无任何可接力额度号（!curHasRelay），允许切到健康平台接力完成！
      if (curHasRelay && !force) {
        if (p.strictPlatform && curPool && curPool !== dest.id) {
          skippedStrict++;
        } else if (p.shots.length > 1 && p.shots.some((sh) => sh.status === 'approved')) {
          skippedMixed++;
        } else {
          skippedHasCredits++;
        }
        continue;
      }
      p.platform = dest.id;
      p.lockedPlatform = dest.id;
      p.platforms = [dest.id];
      p.strictPlatform = false;
      for (const sh of movable) {
        sh.status = 'queued';
        sh.retries = 0;
        sh.triedAccounts = [];
        sh.lastError = null;
        movedShots++;
      }
      movedProjects++;
    }
    if (movedProjects) {
      this.log.add('ok', 'dispatch', `跨池急救转单：原池已无可用额度账号，已将 ${movedProjects} 个项目（${movedShots} 个剩余镜头）迁移到 [${dest.name}] 池接力开跑${skippedStrict ? `（另有 ${skippedStrict} 条指定单平台任务受硬锁保护未转）` : ''}${skippedHasCredits ? `（另有 ${skippedHasCredits} 条原池仍有可用额度号继续同池轮询）` : ''}${skippedMixed ? `（另有 ${skippedMixed} 条原池仍有号可接力的长片留在原池）` : ''}`);
      this.save();
    }
    return { movedProjects, movedShots, skippedMixed, skippedStrict, skippedHasCredits, blockedByLock: false, toPlatform: dest.id, toName: dest.name };
  }

  /** 一键重试所有失败镜头 */
  retryAllFailed(platform = '') {
    let count = 0;
    for (const p of this.state.projects) {
      const curPool = p.lockedPlatform || p.platform || '';
      if (platform && curPool !== platform) continue;
      for (const sh of p.shots) {
        if (sh.status === 'failed') {
          sh.status = 'queued';
          sh.retries = 0;
          sh.triedAccounts = [];
          sh.lastError = null;
          count++;
        }
      }
    }
    if (count) {
      this.log.add('info', 'dispatch', `已将 ${count} 个失败镜头重新放回队列重试`);
      this.save();
    }
    return count;
  }

  quotas() {
    const now = Date.now();
    return PLATFORMS.map((p) => {
      const accs = this.state.accounts.filter((a) => a.platform === p.id);
      const minCost = Math.max(1, p.supportsVideo === false ? (p.imageCost || 1) : (p.videoCost || 1));
      const usable = accs.filter((a) => a.enabled && a.loggedIn && a.credits >= minCost && (!a.cooldownUntil || a.cooldownUntil <= now));
      return {
        platform: p.id,
        name: p.name,
        adapterReady: !!p.adapterReady,
        supportsImage: p.supportsImage !== false,
        supportsVideo: p.supportsVideo !== false,
        quotaUnit: p.quotaUnit || '积分',
        accounts: accs.length,
        usable: usable.length,
        busy: accs.filter((a) => a.busy).length,
        credits: usable.reduce((t, a) => t + a.credits, 0),
      };
    });
  }
}

module.exports = { Engine };
