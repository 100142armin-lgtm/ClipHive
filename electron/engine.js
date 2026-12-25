const fs = require('fs');
const path = require('path');
const S = require('./scheduler');
const { PLATFORMS, byId } = require('./platforms');
const motionPresets = require('./motionPresets');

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
      for (const a of s.accounts) { a.busy = false; a.busySince = 0; a.currentTaskTitle = ''; }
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
      if (s.settings.maxVisualRetries === undefined) s.settings.maxVisualRetries = 2;
      if (s.settings.autoCleanAssets === undefined) s.settings.autoCleanAssets = false;
      if (s.settings.gdrive === undefined) s.settings.gdrive = null;
      return s;
    } catch {
      return {
        accounts: [],
        projects: [],
        settings: {
          theme: 'dark',
          fontScale: 'normal',
          mode: 'real',
          llm: null,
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
          maxVisualRetries: 2,
          autoCleanAssets: false,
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
    const { keyEnc, secretEnc, refreshTokenEnc, ...gdRest } = this.state.settings.gdrive || {};
    const settings = {
      ...this.state.settings,
      llm: this.state.settings.llm ? { ...llmRest, hasKey: !!key } : null,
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
      if (['muse', 'vids', 'flow'].includes(a.platform) && a.quota && a.quota.readAt) continue; // 以实测额度为准
      if (a.refreshDay !== day) { const p = byId(a.platform); a.credits = p ? p.dailyFree : 0; a.refreshDay = day; }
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
      j.shot.startedAt = Date.now();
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
      const cost = pMeta ? pMeta.videoCost : 1;
      const poolAccs = this.state.accounts.filter((a) => a.platform === pool);
      const anyBusy = poolAccs.some((a) => a.busy);
      const anyReady = poolAccs.some((a) => S.qcAccount(a, cost).ok);
      if (!anyBusy && !anyReady) {
        const lastAt = this._poolAlertAt[pool] || 0;
        if (now - lastAt > 3 * 60 * 1000) {
          this._poolAlertAt[pool] = now;
          const isStrict = Boolean(globalLock || strictOnlyByPool[pool]);
          let hint;
          if (isStrict) {
            hint = `🔒 老板已开启平台硬锁（仅限 ${pMeta?.name || pool}），严禁私自转池给其他平台！请直接汇报老板等待冷却恢复或补充该平台账号。`;
          } else if (mixedOnlyByPool[pool]) {
            hint = `⚠️ 该池排队的多镜头长片已拍完前段，为保人物一致不可半路跨池转移，请勿调用 reassign_pool，直接向老板汇报等待冷却恢复或排查该平台异常。`;
          } else {
            const healthyOthers = this.quotas().filter((q) => q.platform !== pool && q.adapterReady && q.usable > 0 && q.credits > 0);
            hint = healthyOthers.length
              ? `可用备用池：${healthyOthers.map((q) => `${q.name}(${q.platform}, 剩${q.credits}${q.quotaUnit})`).join('、')}，建议队长用 reassign_pool 将积压任务转池！`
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
        showWindow: !!this.state.settings.showWorkerWindow,
        onStep,
        isCancelled: isStale,
      });
    }
    catch (e) { result = { ok: false, code: 'ERROR', message: String(e.message || e) }; }
    // 防幽灵任务串台：如果该任务运行期间已被删除/清空/手动重拍，彻底丢弃旧结果，绝不误释放新任务占用的队员，也绝不给已删项目跑幽灵质检！
    if (isStale()) return;
    // 若平台因安全审核政策拦截 (POLICY_BLOCKED) 且尚有 1 次自动脱敏机会，让 AI 导演秒级脱敏改词重派，不惩罚健康账号！
    if (!result.ok && result.code === 'POLICY_BLOCKED') {
      const canSanitize = Boolean(this.rewritePromptFn && this.state.settings.llm && (job.shot.policyRetries || 0) < 1);
      if (canSanitize) {
        job.shot.policyRetries = (job.shot.policyRetries || 0) + 1;
        const pKey = job.shot.stage === 'image' ? 'imagePrompt' : 'videoPrompt';
        try {
          const rw = await Promise.race([
            this.rewritePromptFn({
              originalPrompt: job.shot[pKey] || job.shot.voiceover || '',
              feedback: result.message || 'safety policy filter',
              stage: job.shot.stage,
              qcCriteria: job.shot.qcCriteria || job.project.qcCriteria || '',
              mode: 'sanitize',
            }),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 12000)),
          ]);
          if (rw && rw.prompt) {
            job.shot[pKey] = rw.prompt;
            result.keepQueued = true;
            this.log.add('warn', 'qc', `🛡️ 平台安全审核拦截${label}（未惩罚健康账号 ${who}），AI 导演已自动脱敏改词并重新排队重拍`);
          }
        } catch { /* 脱敏失败则按常规 POLICY_BLOCKED 停在失败态等老板改词 */ }
      }
    }
    S.complete(this.state, job, result);
    if (result.ok) {
      // 队员账号此刻已在 S.complete 中立刻释放，可马上去接下一单！AI 视觉四维审片在后台异步并行跑（1~3秒），零拖慢效率
      const canAiQc = Boolean(
        this.visualQcFn &&
        this.state.settings.aiVisualQc !== false &&
        this.state.settings.llm &&
        job.shot.stage === 'video' &&
        job.shot.status === 'review' &&
        (result.qcVideoFile || result.qcGridFile)
      );
      if (canAiQc) {
        job.shot.aiQc = { status: 'checking', reason: 'AI 视觉审片中（正在检查动作与穿帮）…', at: Date.now() };
        this.log.add('info', 'qc', `队员交活：${who} 做好了${label}，已释放该队员接下一单，后台同步启动 AI 视觉防穿帮审片…`);
        this.save();
        this._runAsyncVisualQc(job.project, job.shot);
        return;
      }
      if (this.state.settings.autoApprove && job.shot.status === 'review') {
        S.approve(this.state, job.shot.id);
        this.log.add('ok', 'worker', `队员交活：${who} 做好了${label}，已自动质检放行`);
      } else {
        this.log.add('ok', 'worker', `队员交活：${who} 做好了${label}，已送到「质检台」等你审片`);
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
        this.onIncident({ kind: 'policy_blocked', platform: job.account.platform, email: who, message: `${label} 触发平台内容安全审核拦截（账号 ${who} 健康未受影响），请在质检台调整提示词或由队长脱敏改写后重拍` });
      } else if (job.account.consecutiveFails >= 3) {
        this.onIncident({ kind: 'circuit_break', platform: job.account.platform, email: who, message: `队员 [${job.account.platform}] ${who} 连续失败 ${job.account.consecutiveFails} 次，已自动熔断冷却 5 分钟防风控` });
      } else if (job.shot.status === 'failed') {
        this.onIncident({ kind: 'shot_failed', platform: job.account.platform, email: who, message: `${label} 多次重试仍失败（原因：${result.message || result.code}），需要队长决定转池或修改提示词` });
      }
    }
    this.save();
  }

  async compose(prj) {
    prj.finalFile = 'composing';
    this.log.add('info', 'compose', prj.imageOnly ? `导出成图：「${prj.title}」已质检通过，正在导出最终高清图片…` : `开始拼片：「${prj.title}」全部分镜都通过了，正在用 FFmpeg 合成最终成片…`);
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
        if (Array.isArray(composed.postProcessNotes) && composed.postProcessNotes.length) {
          this.log.add('info', 'compose', `后处理完成：「${prj.title}」· ${composed.postProcessNotes.join('；')}`);
        }
      } else {
        prj.finalFile = composed;
      }
      this.log.add('ok', 'compose', prj.imageOnly ? `成图出炉：「${prj.title}」已导出高清图片` : `成片出炉：「${prj.title}」已合成完整 MP4 视频`, prj.finalFile || '');
      // 1. 若绑定了本地同步盘目录（如 Google Drive 桌面端），自动复制一份成片（若附带 .srt 字幕或硬烧录字幕版则自动建立同名子文件夹打包）
      const cloudDir = this.state.settings.cloudFolder;
      if (cloudDir && prj.finalFile && fs.existsSync(prj.finalFile)) {
        try {
          const extras = [prj.subtitleFile, prj.burnedVideoFile].filter((f) => f && fs.existsSync(f));
          const safeTitle = String(prj.title || path.parse(prj.finalFile).name).replace(/[\\/:*?"<>|]/g, '_').replace(/\.+/g, (m) => (m.length > 1 ? '_' : m)).replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120) || 'output';
          const cloudRoot = path.resolve(cloudDir);
          const candidateDir = extras.length > 0 ? path.resolve(cloudRoot, safeTitle) : cloudRoot;
          const targetDir = extras.length > 0 && candidateDir.startsWith(cloudRoot + path.sep) ? candidateDir : cloudRoot;
          fs.mkdirSync(targetDir, { recursive: true });
          const dest = path.join(targetDir, path.basename(prj.finalFile));
          fs.copyFileSync(prj.finalFile, dest);
          prj.cloudFile = dest;
          for (const extra of extras) {
            try { fs.copyFileSync(extra, path.join(targetDir, path.basename(extra))); } catch { /* ignore */ }
          }
          this.log.add(
            'ok',
            'cloud',
            extras.length > 0
              ? `已把成片「${prj.title}」连同字幕自动归档到本地同名文件夹`
              : `已把成片「${prj.title}」自动备份到本地目录`,
            extras.length > 0 ? targetDir : dest
          );
        } catch (ce) {
          prj.cloudError = String(ce.message || ce);
          this.log.error('cloud', `成片「${prj.title}」备份到本地目录失败`, prj.cloudError);
        }
      }
      // 2. 若配置了 Google Drive API 授权文件与云端文件夹 ID，且开启了「自动上传云盘」，才自动将成片直传上云
      if (this.onFinalVideo && this.state.settings.autoUploadCloud !== false && prj.finalFile && fs.existsSync(prj.finalFile)) {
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
        this.log.add('info', 'cloud', `成片「${prj.title}」已仅保存在本地（已关闭自动上传云盘，需要时可在「交付中心」一键补传）`, prj.cloudFile || prj.finalFile);
      }
      // 3. 若勾选了「成片后自动清理本地素材」，自动删除该项目的下载原图与分镜中间片段（保留最终成片）
      if (this.state.settings.autoCleanAssets && prj.finalFile && prj.finalFile !== 'composing') {
        const cleaned = this.cleanProjectAssets(prj);
        if (cleaned.deletedFiles > 0) {
          this.log.add('info', 'system', `已自动清理「${prj.title}」的 ${cleaned.deletedFiles} 个下载素材与中间片段，释放 ${(cleaned.freedBytes / (1024 * 1024)).toFixed(2)} MB`);
        }
      }
      this.onIncident({
        kind: 'project_done',
        platform: prj.platform,
        message: `🎉 成片「${prj.title}」已完成合成${prj.cloudLink ? `并已自动上传谷歌云盘（${prj.cloudLink}）` : '（已保存到本地 exports 目录）'}`,
      });
    }
    catch (e) {
      prj.finalFile = null;
      prj.composeError = String(e.message || e);
      this.log.error('compose', `成片「${prj.title}」拼接失败`, prj.composeError);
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

  /** 统计本地下载素材（imports/）与分镜中间缓存（media/）的磁盘占用 */
  getCacheStats() {
    const keep = this._activeAssetSet();
    const dirs = [path.join(this.dataDir, 'imports'), path.join(this.dataDir, 'media')];
    let totalFiles = 0, totalBytes = 0, cleanableFiles = 0, cleanableBytes = 0;
    const walk = (d) => {
      if (!fs.existsSync(d)) return;
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile()) {
          const sz = fs.statSync(full).size;
          totalFiles++; totalBytes += sz;
          if (!keep.has(path.resolve(full))) { cleanableFiles++; cleanableBytes += sz; }
        }
      }
    };
    for (const d of dirs) walk(d);
    return {
      totalFiles,
      totalMB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
      cleanableFiles,
      cleanableMB: Number((cleanableBytes / (1024 * 1024)).toFixed(2)),
    };
  }

  /** 一键清理所有非活跃项目的本地下载素材与中间缓存（绝不删除最终成片 exports/） */
  cleanAllUnusedAssets() {
    const keep = this._activeAssetSet();
    const dirs = [path.join(this.dataDir, 'imports'), path.join(this.dataDir, 'media')];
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
      if (p.finalFile && p.finalFile !== 'composing') p.assetsCleaned = true;
    }
    this.save();
    return { ok: true, deletedFiles, freedBytes, freedMB: Number((freedBytes / (1024 * 1024)).toFixed(2)) };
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
  addAccount({ platform = 'muse', email, password = '', totp = '', proxy = '', note = '', displayName = '', avatar = '' }) {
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

  createProjects(list, { platform = '', platforms = [], withImage = true, imageOnly = false, lockPlatform = true, strictPlatform = false } = {}) {
    const targetPlatform = platform || (platforms && platforms[0]) || '';
    const globalLock = this.state.settings.lockedPlatform || '';
    const activeMotion = motionPresets.getPreset(this.state.settings.motionPreset, this.state.settings.customMotionPresets);
    const ids = list.map((it) => {
      const isImg = it.imageOnly !== undefined ? it.imageOnly : imageOnly;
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
  clearProjects() { for (const p of [...this.state.projects]) this.removeProject(p.id); }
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
  reject(shotId, comment) {
    const s = S.findShot(this.state, shotId);
    if (!s || !['review', 'approved'].includes(s.status)) return false;
    const prj = this.state.projects.find((p) => p.id === s.projectId);
    const finish = (rewrittenPrompt) => {
      const r = S.reject(this.state, shotId, comment, rewrittenPrompt);
      if (r) {
        const tag = rewrittenPrompt ? '（AI 返修导演已将意见重写为正向英文词）' : '';
        this.log.add('warn', 'qc', `退回返工：「${prj?.title || '项目'} · 镜头 ${s.index}」已退回给队员重拍${tag}，修改建议：${comment || '无'}`);
      }
      this.save();
      return r;
    };
    const canRewrite = Boolean(this.rewritePromptFn && this.state.settings.llm && String(comment || '').trim());
    if (!canRewrite) return finish(undefined);
    const pKey = s.stage === 'image' ? 'imagePrompt' : 'videoPrompt';
    return Promise.race([
      this.rewritePromptFn({
        originalPrompt: s[pKey] || s.voiceover || '',
        feedback: String(comment || '').trim(),
        stage: s.stage,
        qcCriteria: s.qcCriteria || prj?.qcCriteria || '',
        mode: 'revision',
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 12000)),
    ]).then((rw) => finish(rw && rw.prompt ? rw.prompt : undefined))
      .catch(() => finish(undefined));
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
  setSettings(patch) { Object.assign(this.state.settings, patch); this.save(); }

  /** 后台异步 AI 视觉四维质检（人物一致 + 真人真动 + 物理/道具防穿帮 + 老板验收标准）：不占队员名额；接口报错时严禁盲目放行上云！ */
  async _runAsyncVisualQc(prj, shot) {
    const label = `「${prj.title} · 镜头 ${shot.index}」`;
    try {
      const qc = await this.visualQcFn({
        videoFile: shot.qcVideoFile || '',
        anchorImage: shot.anchorImage || shot.sourceImage || '',
        gridImage: shot.qcGridFile || '',
        prompt: shot.videoPrompt || shot.voiceover || '',
        qcCriteria: shot.qcCriteria || prj.qcCriteria || '',
        voiceover: shot.voiceover || '',
        hasAnchor: Boolean(shot.anchorImage || shot.sourceImage),
      });
      // 若期间用户已手动通过/退回或删除项目，不再覆盖状态或写日志
      if (!this.state.projects.some((p) => p.id === prj.id) || shot.status !== 'review') return;
      shot.aiQc = {
        status: qc.pass ? 'pass' : 'fail',
        score: qc.score,
        consistent: qc.consistent,
        animated: qc.animated,
        physicsOk: qc.physicsOk,
        matchesRequirement: qc.matchesRequirement,
        mode: qc.mode || (shot.qcVideoFile ? 'video' : 'grid'),
        reason: qc.reason,
        at: Date.now(),
      };
      const modeTag = shot.aiQc.mode === 'video' ? '看片' : '看图';
      if (qc.pass) {
        if (this.state.settings.autoApprove) {
          S.approve(this.state, shot.id);
          this.log.add('ok', 'qc', `AI 视觉${modeTag}审片通过（${qc.score}/10 · ${qc.reason}）：${label} 已自动放行并解锁后续尾帧续写`);
        } else {
          this.log.add('ok', 'qc', `AI 视觉${modeTag}审片通过（${qc.score}/10 · ${qc.reason}）：${label} 已标绿留在质检台待确认`);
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
          this.log.add('warn', 'qc', `AI 视觉${modeTag}审片${kindTag}（${qc.score}/10 · ${qc.reason}）：${label} 已${cleanRewrite ? '由 AI 干净重写无冲突提示词并' : '自动写入纠偏意见'}退回重拍（第 ${shot.visualRetries}/${maxRetries} 次）`);
        } else {
          this.log.add('warn', 'qc', `AI 视觉复检达到预算上限（${maxRetries} 次）仍未达标${kindTag}（${qc.score}/10 · ${qc.reason}）：${label} 已保留在质检台等待队长/人工拍板，绝不继续烧积分`);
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

  /** 将受阻平台池中排队/失败的项目一键迁移到健康备用池（铁律：全局硬锁、单项目指定锁、或已拍前段的多镜头长片均绝不跨池！） */
  reassignPool({ fromPlatform = '', toPlatform = '', titleContains = '' } = {}) {
    const dest = byId(toPlatform);
    if (!dest) throw new Error('目标平台不存在：' + toPlatform);
    const globalLock = this.state.settings.lockedPlatform || '';
    if (globalLock && dest.id !== globalLock) {
      const lockName = byId(globalLock)?.name || globalLock;
      this.log.add('warn', 'dispatch', `🔒 已拦截跨池转单：老板当前已锁死平台「${lockName}」，禁止将任务转往 [${dest.name}] 池`);
      return { movedProjects: 0, movedShots: 0, skippedMixed: 0, skippedStrict: 0, blockedByLock: true, lockedPlatform: globalLock, lockedName: lockName, toPlatform: dest.id, toName: dest.name };
    }
    let movedProjects = 0;
    let movedShots = 0;
    let skippedMixed = 0;
    let skippedStrict = 0;
    for (const p of this.state.projects) {
      if (p.finalFile && p.finalFile !== 'composing') continue;
      const curPool = p.lockedPlatform || p.platform || '';
      if (fromPlatform && curPool !== fromPlatform) continue;
      if (titleContains && !String(p.title || '').includes(titleContains)) continue;
      // 保护老板口头指定的单一平台任务：strictPlatform 为真绝不允许私自跨池
      if (p.strictPlatform && curPool && curPool !== dest.id) {
        skippedStrict++;
        continue;
      }
      // 保护同一条多镜头长片人物一致：已有通过镜头的项目不半路切平台，防止前后段换脸
      if (p.shots.length > 1 && p.shots.some((sh) => sh.status === 'approved')) {
        skippedMixed++;
        continue;
      }
      const movable = p.shots.filter((sh) => sh.status === 'queued' || sh.status === 'failed');
      if (!movable.length) continue;
      p.platform = dest.id;
      p.lockedPlatform = dest.id;
      p.platforms = [dest.id];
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
      this.log.add('ok', 'dispatch', `跨池急救转单：已将 ${movedProjects} 个完整项目（${movedShots} 个镜头）迁移到 [${dest.name}] 池立即开跑${skippedStrict ? `（另有 ${skippedStrict} 条指定单平台任务受硬锁保护未转）` : ''}${skippedMixed ? `（另有 ${skippedMixed} 条已拍前段的多镜头长片为保人物一致未拆池）` : ''}`);
      this.save();
    }
    return { movedProjects, movedShots, skippedMixed, skippedStrict, blockedByLock: false, toPlatform: dest.id, toName: dest.name };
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
      const usable = accs.filter((a) => a.enabled && a.loggedIn && (!a.cooldownUntil || a.cooldownUntil <= now));
      return {
        platform: p.id,
        name: p.name,
        adapterReady: !!p.adapterReady,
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
