// ClipHive AI 总指挥协议：
// 1. 生成「全盘实时战报」（每个员工工况、四池额度、表格待办、返工与成片状态）喂给网页版老板（ChatGPT / Gemini / Muse / Claude）
// 2. 从老板的网页回复文本中解析 ```cliphive ... ``` 指令块，转化为可执行动作列表

/** 从老板回复中提取最后一个合法的 ```cliphive ... ``` 或带 "actions" 的 JSON 指令块（自动忽略战报示例） */
function extractCommanderCommands(pageText) {
  const txt = String(pageText || '');
  const candidates = [];
  for (const m of txt.matchAll(/```(?:cliphive|json)?\s*([\s\S]*?)```/gi)) {
    candidates.push(m[1].trim());
  }
  for (let i = candidates.length - 1; i >= 0; i--) {
    let raw = candidates[i];
    if (!raw || raw.includes('把第1、2条派给Muse池')) continue;
    const s = raw.indexOf('{');
    const e = raw.lastIndexOf('}');
    if (s >= 0 && e > s) raw = raw.slice(s, e + 1);
    try {
      const parsed = JSON.parse(raw);
      const actions = Array.isArray(parsed) ? parsed : Array.isArray(parsed.actions) ? parsed.actions : parsed.action ? [parsed] : [];
      const valid = actions.filter((a) => a && typeof a.action === 'string');
      if (valid.length) {
        return {
          raw,
          summary: String(parsed.summary || ''),
          actions: valid,
        };
      }
    } catch { /* ignore malformed block */ }
  }
  return null;
}

/** 格式化队员当前工况（每一分钟是否在干活、是否冷却/限额/连败一目了然） */
function formatWorkerLine(a, now = Date.now()) {
  const coolLeftMin = a.cooldownUntil && a.cooldownUntil > now ? Math.max(1, Math.ceil((a.cooldownUntil - now) / 60000)) : 0;
  const quotaLocked = a.quotaExhaustedUntil && a.quotaExhaustedUntil > now;
  const status = !a.enabled
    ? '⏸已停用'
    : !a.loggedIn
      ? '⚠未登录'
      : quotaLocked
        ? `🔴额度已满(休眠剩${coolLeftMin}分钟)`
        : coolLeftMin > 0
          ? `🟠风控冷却(剩${coolLeftMin}分钟)`
          : a.busy
            ? `🟢工作中(${a.currentTaskTitle || '生成中'}，已跑${Math.max(1, Math.round((now - (a.busySince || now)) / 1000))}秒)`
            : `⚪空闲(已闲${Math.max(0, Math.round((now - (a.lastActiveAt || now)) / 60000))}分钟)`;
  const done = a.completedCount || 0;
  const fail = a.failedCount || 0;
  const errNote = a.lastError ? ` | 最近异常:${String(a.lastError).slice(0, 45)}` : '';
  return `- [${a.platform}] ${a.email} | ${status} | 剩余额度:${a.credits} | 完成:${done} 异常:${fail}${errNote}`;
}

/** 生成极简 1 行「实时兵力条」，附在每条执行回执末尾，让队长随时眼观六路、绝不往死池盲派 */
function formatPoolStatusBar(pools = [], accounts = [], lockedPlatform = '', now = Date.now()) {
  const parts = pools.map((p) => {
    if (p.usable > 0 && p.credits > 0) {
      return `${p.name}(${p.platform}):🟢可用${p.usable}/${p.accounts}·剩${p.credits}${p.quotaUnit || ''}`;
    }
    const accs = accounts.filter((a) => a.platform === p.platform);
    let why = '无号';
    if (accs.length) {
      const enabled = accs.filter((a) => a.enabled);
      if (!enabled.length) why = '全停用';
      else if (enabled.every((a) => !a.loggedIn)) why = '未登录';
      else if (enabled.every((a) => a.quotaExhaustedUntil && a.quotaExhaustedUntil > now)) why = '额度已满';
      else if (enabled.every((a) => a.cooldownUntil && a.cooldownUntil > now)) why = '冷却中';
      else if (p.credits <= 0) why = '剩0额';
      else why = '忙碌/受限';
    }
    return `${p.name}(${p.platform}):🔴0/${p.accounts}(${why})`;
  });
  const lockNote = lockedPlatform ? ` | 🔒已硬锁:${lockedPlatform}` : ' | 🔓自由调度';
  return `📊 实时兵力：${parts.join(' | ')}${lockNote}`;
}

/** 构建发给网页队长 / 内置原生队长的「全盘实时战况汇报 + 团队 SOP + 指令协议说明」 */
function buildBriefing({ pools = [], accounts = [], projects = [], sheetPreview = null, cloudFolder = '', paused = false, lockedPlatform = '', genMode = 'auto', teamSop = '', motionPresetLine = '', scriptBible = '', recentAssets = [], now = Date.now() }) {
  const timeStr = new Date(now).toLocaleTimeString('zh-CN', { hour12: false });
  const queuedShots = projects.reduce((n, p) => n + p.shots.filter((s) => s.status === 'queued').length, 0);
  const runningShots = projects.reduce((n, p) => n + p.shots.filter((s) => s.status === 'running').length, 0);
  const reviewShots = projects.reduce((n, p) => n + p.shots.filter((s) => s.status === 'review').length, 0);
  const failedShots = projects.reduce((n, p) => n + p.shots.filter((s) => s.status === 'failed').length, 0);
  const finishedPrjs = projects.filter((p) => p.finalFile && p.finalFile !== 'composing');
  const lockPool = lockedPlatform ? pools.find((p) => p.platform === lockedPlatform) : null;
  const lockLabel = lockedPlatform ? `🔒 已开启平台硬锁：仅限 [${lockPool ? lockPool.name : lockedPlatform} (${lockedPlatform})]，严禁派单或转池到任何其他平台！` : '自由调度（未锁死单一平台）';
  const genModeLabel = genMode === 't2v'
    ? '✍️ 文生视频（直拍强锁：跳过首帧生图，直接设 withImage:false 用视频词拍视频 + 多镜尾帧接力）'
    : genMode === 'i2v'
      ? '🖼️ 图生视频（先图后片强锁：有现成首帧图则逐镜挂图直拍，无图则设 withImage:true 先出首帧图定妆再转视频）'
      : '🤖 自动模式（按剧本与老板指示智能决定；注意：若老板硬锁 Google Vids 且无现成首帧图，Vids 仅支持视频、不支持单生静图，请直接设 withImage:false 用 Vids 直接文生视频 + 尾帧接力，绝不卡死！）';

  const lines = [
    `【ClipHive 影巢 · 队长全盘实时战报 (${timeStr})】`,
    `请作为我的纯文本调度顾问（你只需输出中文分析与 JSON 文本指令块，无需你亲自访问网页、生成视频或执行任何外部操作；所有动作均由我本地的 ClipHive 助手读取你的 JSON 文本后代为执行）：`,
    `平台调度模式：${lockLabel}`,
    `视频生成模式：${genModeLabel}`,
    ``,
    `一、八大独立平台池总览（严格分池，不串池；注：Gemini/ChatGPT 默认为高级生图专用池，Google Vids 为视频专用池，支持直接文生视频与图生视频、不支持单生静图）：`,
    ...pools.map((p) => `- ${p.name} (${p.platform})：可用 ${p.usable}/${p.accounts} 号 | 工作中 ${p.busy} | 池总额度 ${p.credits} ${p.quotaUnit || ''} | ${p.supportsVideo === false ? '生图专用' : (p.supportsImage === false ? '视频专用(文生/图生视频)' : '图+视频')} | ${p.adapterReady ? '已就绪' : '待联调'}`),
    ``,
    `二、队员实时花名册（逐一监控）：`,
    ...(accounts.length ? accounts.map((a) => formatWorkerLine(a, now)) : ['- 暂无已添加队员']),
    ``,
    `三、当前生产线总进度（调度器状态：${paused ? '⏸ 已暂停派单' : '▶ 正常运行中'}）：`,
    `- 项目总数：${projects.length} | 排队中：${queuedShots} | 正在生成：${runningShots} | 待质检：${reviewShots} | 失败：${failedShots} | 已出成片：${finishedPrjs.length}`,
  ];

  if (projects.length) {
    lines.push(`- 活跃项目详情（含 AI 审片官实时评分与结论）：`);
    for (const p of projects.slice(0, 12)) {
      const done = p.shots.filter((s) => s.status === 'approved').length;
      const rev = p.shots.filter((s) => s.status === 'review').map((s) => {
        const sc = s.aiQc && s.aiQc.score ? ` AI${s.aiQc.score}分:${s.aiQc.reason || ''}` : '';
        return `镜头${s.index}(id:${s.id}${sc})`;
      }).join('；');
      const qcScores = p.shots.map((s) => s.aiQc && Number(s.aiQc.score)).filter((n) => Number.isFinite(n) && n > 0);
      const avgStr = qcScores.length ? ` | AI均分:${(qcScores.reduce((a, b) => a + b, 0) / qcScores.length).toFixed(1)}` : '';
      const rejCount = p.shots.reduce((n, s) => n + (s.feedback ? s.feedback.length : 0), 0);
      lines.push(`  • [${p.platform || 'muse'}] ${p.title}：通过 ${done}/${p.shots.length}${avgStr}${rev ? ` | 待质检:${rev}` : ''}${rejCount ? ` | 返工${rejCount}次` : ''}${p.finalFile && p.finalFile !== 'composing' ? ` | ✅成片:${p.finalFile}` : ''}`);
    }
  }

  if (sheetPreview && sheetPreview.rows && sheetPreview.rows.length) {
    lines.push(``, `四、工作台 Google 表格任务清单（共 ${sheetPreview.totalRows} 行，展示前 ${sheetPreview.rows.length} 行，行号从 0 开始）：`);
    for (const r of sheetPreview.rows) {
      lines.push(`  • 行 ${r.index}：${r.cnPreview || r.foreignPreview}（图片链接 ${r.imageCount} 个）`);
    }
  }

  lines.push(
    ``,
    `五、成片云端同步目录：${cloudFolder || '未指定（可在设置/总指挥页绑定 Google Drive 同步文件夹，成片自动入云）'}`,
    ...(Array.isArray(recentAssets) && recentAssets.length
      ? [
          ``,
          `五·补充【历史本地图片路径（严禁擅自复用！仅在老板明确说「复用上次的图 / 直接用已出首帧图」时才允许引用；当老板发来新剧本、修改版剧本或要求按 First-Frame Image Prompt 重新生图时，必须彻底忽略下方旧图，老实先生成全新首帧图！）】`,
          ...recentAssets.slice(0, 24).map((f) => `  • ${f}`),
        ]
      : []),
    ...(String(scriptBible || '').trim()
      ? [``, `📌【当前定稿剧本（剧本圣经 · 最高执行依据 · 严禁漏镜/严禁篡改原语种旁白/严格锁定全部人物与道具资产）】`, String(scriptBible).trim().slice(0, 12000)]
      : []),
    ...(String(teamSop || '').trim() ? [``, `六、【团队制片规范 / SOP 底线（每次派单必须严格遵守）】`, String(teamSop).trim()] : []),
    ...(String(motionPresetLine || '').trim() ? [``, `【🎥 当前选定运镜预设（强约束）】`, String(motionPresetLine).trim()] : []),
    ``,
    `---`,
    `【重要铁律 · 老板与队长的默契制片流】`,
    `- **【双模式默契识别】** ① 若老板发的是**一句话单镜短片需求**（如“阿姆斯特丹上空飞翔的圣诞老人说中文新年好，9:16 4K”），立刻补全电影级画面、动作、音效与原声台词，用 4 行亮出简明方案（选用池、预计消耗），问一句“直接拍视频，还是先出 1 张首帧图？”（老板说了直接拍则 1 秒开工）；② 若老板发的是**一句话多镜头史诗/故事大片需求**（如“还原圣经摩西带领以色列人过红海”），**绝不盲目直接派单烧额度**！先以顶级电影导演水准写出《固定人物与道具资产表 + 5~8 镜完整分镜剧本（含景别、焦段、英文词、原语种旁白与音效）》，顺口确认 1 句（旁白语种 / 画幅 / 是否先出首帧图定妆）；老板一点头，立刻用 \`save_script\` 把定稿剧本永久钉进「📌 当前定稿剧本」，再按确认节奏推进！`,
    `- **【严守完整剧本 3 铁律】** ① **镜数严禁缩水**：剧本有 8 镜就必须完整建 8 镜（01→08 一镜不漏，绝不因为中途返工了某几镜就丢掉前几镜）；② **原语种旁白一字不改且必须嵌进 \`video_prompt\`**：剧本指定非洲葡语 / 西语 / 菲律宾语 / 中文 / 英语对白时，\`voiceover\` 必须原封不动照抄原文，同时**在 \`video_prompt\` 里用引号直接写出原语种台词原文与语种声明**（例如 \`speaking in African Portuguese (NOT English): "Em 2027, que Deus te proteja!"\`），严禁只写 \`speaks the Portuguese dialogue\` 这种不含台词原文的空壳句！③ **逐镜挂首帧图 + 传 characterProfile**：已有每镜首帧图（见上方本地路径清单）时必须逐镜填进 \`shots[i].imageUrl\` 并设 \`useTailFrame:false\`；若是新剧本要求「先出每镜首帧图，再按剧本转视频」，直接用 1 条 \`create_story\` 带 \`"withImage":true\` 和 \`"characterProfile"\` 打包全片，让软件先全镜生首帧图并走 AI 查脸审片，通过后自动原地图转视频（Google Flow 生图 0 点数免费，最省额度；Google Vids 不支持单生静图）！`,
    `- **【发词前防冲突自检】** 每次写完英文提示词下发前，自己快速过 3 项：1) 景别/运镜是否自相矛盾（绝不在同一镜里既写超近特写又写远景航拍）；2) 时长与台词字数是否匹配（8 秒内说得完，不赶字）；3) 人物外貌交给参考图，文本重点写动作、表情、运镜与 \`Sound:\` 声音层。`,
    `- **【Muse 15–30 秒长拍优势】** 派给 **Google Flow / Google Vids** 时默认按 \`8s\` 拆镜接力；派给 **Muse AI (muse)** 且需要一镜到底连贯长镜头时，可直接设置 \`"duration": "15s"\` 至 \`"30s"\` 并在提示词末尾加 \`one continuous shot, no cuts\`，减少拼接缝隙。`,
    `- **【纯文案/改剧本严禁误派单】** 如果老板只是让你**写文案、翻译外语、润色优化剧本或头脑风暴分镜**（还没说要开工生图/拍视频），直接专业输出完整文案与修改建议即可，**绝对不要自作主张输出 \`\`\`cliphive 派单代码块**！等老板看完定稿、说了“开工 / 按这个生图 / 按这个拍视频”之后，再无缝承接定稿文案立刻精准派单！`,
    `- **【严格区分生图 vs 生视频 & 能力路由】** 如果老板明确要的是 **「图片 / 静图 / 关键帧 / 海报 / 概念图」**（没有说要做视频），必须在 \`create_jobs\` 里明确写 \`"mediaType": "image"\`（可派给 **Google Flow / Gemini / ChatGPT / Muse / Dreamina / Vidu**，其中 **Gemini 与 ChatGPT 为高级生图专用池**，尤其适合复杂动作与文字道具首帧图），软件会直接出高清 PNG 并交付，**绝不强行生成视频浪费视频额度**！视频任务（\`"mediaType": "video"\`）请派给 **Muse / Flow / Vids / Dreamina / Dola / Vidu**，切勿派给纯生图池 ChatGPT！`,
    `- **【先听懂再开工】** 收到老板较复杂的新创意（如多镜头故事/明确风格要求）且老板未说“直接派/直接开工”时，先用 5 行以内简明复述「你的理解 + 分镜规划 + 预计消耗点数/选用池」，向老板确认或直接给出明确派单方案；如果老板已经把要求讲清楚并要求直接执行，就立刻下达 \`\`\`cliphive 指令开工！`,
    `- **【本地素材直传】** 如果老板发来本地电脑路径的图片（如 \`C:\\...\\xxx.jpg\`）或 Google 云盘链接，都可以**直接原样填进 \`imageUrl\` / \`anchorImageUrl\`**，ClipHive 助手会自动识别本地文件或下载云盘原图并直接传给队员！`,
    `- 你是队长（总导演），**绝对禁止你自己直接调用生成视频/画图工具去出片**！你唯一的职责是理解老板需求、亲自为每个镜头撰写专业且差异化的英文动态表演提示词（含明确眨眼/挑眉/歪头/微笑/点头/俏皮神态/自然肢体动作等动词，严禁只写静态画面或让平台做静态图缩放！），并把老板核心要求写入 \`"qcCriteria"\` 传给后台 AI 视觉质检专员按标准严审！`,
    `- **【派单前必看实时兵力】每次派单前必须先核对最新战报或回执末尾的「📊 实时兵力」条，严禁往 🔴0可用（额度满/冷却/未登录）的池派单！**（自由调度模式下若误派死池，助手会在派单前 0 毫秒自动秒切至最健康备用池。）`,
    `- **【严防重复建单烧额度】派单前必看「三、当前项目进度」！队列里若已有同名未完成项目正在推进，绝对禁止再次下发 create_story / create_jobs 重复建单（会导致同一条片拍两遍白烧双倍额度）；如需重拍必须先用 clear_projects 删除旧任务再建新单！且复杂新角色/风格务必先出 1 张基准图让老板点头，再批量拍视频！**`,
    `- **【平台分工与风控避坑铁律】Google Vids（企业版）风控极严，严禁上传含「写实婴儿/儿童正脸」的参考图，且对 blood/drowning/tears 等词敏感；遇到含婴儿或强灾难剧情的镜头优先派给宽容度更高的 Google Flow 或 Muse AI；把 Vids 海量秒数优先用于大景、天国之门、道具特写（如 2027 邀请函特写）或不含婴儿正脸的镜头！**`,
    `- **【同平台优先轮询 · 彻底耗尽才切平台接力】同一条长片默认使用 create_story 锁定单一平台池，只要该平台池内还有任何有可用额度的账号，就在本平台内自动轮询换号接力，严禁提前跨池切平台！只有当该平台所有账号的积分全部消耗完、彻底没有可接力的健康账号时（且老板未开启平台硬锁），队长才可以用 reassign_pool 把剩余未拍镜头切换到其他有额度的健康平台（自动携带尾帧与基准图）继续完成任务！**`,
    `- **【绝对服从指定平台】如果老板明确要求“这批任务只用某平台，其他平台不插手”，或当前已开启平台硬锁，派单时务必带上 \`"strictPlatform": true\`！哪怕该池中途全员冷却或额度见底，也绝不允许擅自调用 reassign_pool 转去别的平台，只能向老板汇报等待决策！**`,
    `- 你本身无法直接打开 Google Drive / Google Sheets 链接，也绝对不要要求用户开启 Gmail/Drive 扩展！`,
    `- 如果用户发了学习用的 Google 表格链接，直接下令 read_sheet，ClipHive 秘书会把表格里的文字内容读出来发给你学习。`,
    `- 如果用户发了 Google 云盘图片链接让你分发给队员，直接把链接原样放进 create_jobs 指令，ClipHive 助手会自动下载原图并派给队员！`,
    `- 绝对不要让用户亲自去翻看队员浏览器窗口！你想核实队员有没有收到参考图、是否在正常生成、有没有报错，直接下令 check_workers，助手会帮你实时查岗并回报每个队员窗口的真实状态！`,
    `- 你会实时收到系统推送的【突发告警】（额度耗尽、登录失效、全池堵塞、连续失败熔断、成片完成）。收到告警后请主动发挥队长职责，立刻决策并下达应变指令（例如用 reassign_pool 把受阻池里的积压任务转移给有额度的备用池，或用 toggle_account 暂时停用异常账号）！`,
    ``,
    `【队长下令规范】当你需要让我（ClipHive 助手）直接执行操作时，请在回复末尾附上一个 \`\`\`cliphive 代码块（JSON 格式），支持以下指令：`,
    `1. 实时查岗所有队员窗口（看是否带图、是否在生成、冷却/报错状态）：{"action":"check_workers","platform":"muse"} （platform 可省略查全部）`,
    `2. 跨池急救转单（把受阻平台池里排队/失败的任务迁移到健康备用池；若老板明确口头批准“可以转/换池”，务必附带 \`"force":true\` 解除旧锁；若项目已全部通过 7/7 无需再转）：{"action":"reassign_pool","fromPlatform":"muse","toPlatform":"vids","force":false} （支持可选 titleContains）`,
    `3. 启用/雪藏问题队员账号：{"action":"toggle_account","email":"xxx@mozmail.com","enabled":false}`,
    `4. 一键重试失败镜头：{"action":"retry_failed","platform":"muse"} （platform 可省略重试全部）`,
    `5. 读取任意 Google 表格或本地 Excel 内容发给你学习：{"action":"read_sheet","url":"https://docs.google.com/spreadsheets/d/..."}`,
    `6. 回写 Google 表格单元格（如把某行状态改成进行中/已完成）：{"action":"update_sheet","url":"表格链接(可省略用默认表)","rowIndex":0,"column":"状态","value":"进行中"}`,
    `7. 多镜头串联建片（支持 \`"deliveryMode"\` 指定交付终点：\`"image_only"\` 仅出首帧图包不转视频 / \`"clips_only"\` 仅出无损单镜原片不拼片供剪映剪辑 / \`"final_video"\` 自动拼成完整成片，不填则沿用老板当前设置！支持 \`"withImage":true\` 原生「先全镜生首帧图 → 过图自动原地图转视频」，并请把剧本固定人物与道具规范填入 \`"characterProfile"\` 供 AI 审片官铁面查脸）：{"action":"create_story","platform":"flow","withImage":true,"deliveryMode":"final_video","strictPlatform":false,"title":"摩西过红海-完整版","characterProfile":"固定人物与道具资产清单","qcCriteria":"老板核心验收标准（中文简述）","anchorImageUrl":"基准人物原图本地路径或云盘链接(可选)","shots":[{"voiceover":"必须原封不动照抄本镜原语种旁白原文","image_prompt":"本镜首帧图电影级英文生图词","video_prompt":"本镜电影级英文动态视频词","duration":"8s"}]}`,
    `7b. 锁定/更新当前定稿剧本（与老板定稿完整剧本后务必调用，永久钉进「📌 剧本圣经」防遗忘）：{"action":"save_script","script":"完整定稿剧本（含固定人物资产与全部分镜）"}`,
    `8. 批量独立单镜头/单图派单（**生图务必加 \`"mediaType":"image"\`，生视频用 \`"mediaType":"video"\`**；务必附带 qcCriteria 验收标准，指定单平台加 \`"strictPlatform":true\`）：{"action":"create_jobs","platform":"flow","mediaType":"image","strictPlatform":false,"qcCriteria":"圣诞老人驾驶雪橇飞越阿姆斯特丹运河雪夜，构图精致无乱码","jobs":[{"title":"圣诞老人夜景图-01","imageUrl":"可选参考图路径或链接","prompt":"专业英文提示词"}]}`,
    `9. 从默认任务表派单给指定平台池：{"action":"dispatch_sheet","platform":"flow","strictPlatform":false,"qcCriteria":"验收标准(可选)","rowIndices":[0,1]} （platform 可选 muse / flow / vids / dreamina / dola / vidu）`,
    `10. 质检通过某镜头：{"action":"approve_shot","shotId":"shot_xxx"}`,
    `11. 写意见退回某镜头返工：{"action":"reject_shot","shotId":"shot_xxx","comment":"动作幅度大一些，语速更热情"}`,
    `12. 全员测额度：{"action":"check_quotas","platform":"muse"}`,
    `13. 开关自动质检放行：{"action":"set_auto_qc","enabled":true}`,
    `14. 将已出成片同步到谷歌云盘与本地目录：{"action":"sync_cloud"}`,
    `15. 删除旧任务或清空队列：{"action":"clear_projects","titleContains":"总指挥任务"} （或 {"action":"clear_projects","all":true} 清空全部）`,
    `16. 暂停或恢复全部任务派单：{"action":"pause_queue","paused":true} （设为 false 恢复开工）`,
    `17. 将多条已出成片无缝合并为 1 条完整视频并自动上云：{"action":"merge_videos","title":"母子反应完整版","titleContains":"母子反应"} （也支持指定 "projectIds":["prj_1","prj_2"]）`,
    `示例：`,
    '```cliphive',
    '{"summary":"把第1、2条派给Muse池，第3条派给Google Vids池","actions":[{"action":"dispatch_sheet","platform":"muse","rowIndices":[0,1]},{"action":"dispatch_sheet","platform":"vids","rowIndices":[2]}]}',
    '```',
    `（注：以上仅为当前实时背景战报。若老板本轮已发出具体剧本、修改要求或明确指令，请直接针对老板最新消息回应并推进，绝不要机械复读背景战报！）`,
  );

  return lines.join('\n');
}

module.exports = { extractCommanderCommands, formatWorkerLine, formatPoolStatusBar, buildBriefing };
