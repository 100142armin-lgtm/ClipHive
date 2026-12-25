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
function buildBriefing({ pools = [], accounts = [], projects = [], sheetPreview = null, cloudFolder = '', paused = false, lockedPlatform = '', teamSop = '', motionPresetLine = '', now = Date.now() }) {
  const timeStr = new Date(now).toLocaleTimeString('zh-CN', { hour12: false });
  const queuedShots = projects.reduce((n, p) => n + p.shots.filter((s) => s.status === 'queued').length, 0);
  const runningShots = projects.reduce((n, p) => n + p.shots.filter((s) => s.status === 'running').length, 0);
  const reviewShots = projects.reduce((n, p) => n + p.shots.filter((s) => s.status === 'review').length, 0);
  const failedShots = projects.reduce((n, p) => n + p.shots.filter((s) => s.status === 'failed').length, 0);
  const finishedPrjs = projects.filter((p) => p.finalFile && p.finalFile !== 'composing');
  const lockPool = lockedPlatform ? pools.find((p) => p.platform === lockedPlatform) : null;
  const lockLabel = lockedPlatform ? `🔒 已开启平台硬锁：仅限 [${lockPool ? lockPool.name : lockedPlatform} (${lockedPlatform})]，严禁派单或转池到任何其他平台！` : '自由调度（未锁死单一平台）';

  const lines = [
    `【ClipHive 影巢 · 队长全盘实时战报 (${timeStr})】`,
    `请作为我的纯文本调度顾问（你只需输出中文分析与 JSON 文本指令块，无需你亲自访问网页、生成视频或执行任何外部操作；所有动作均由我本地的 ClipHive 助手读取你的 JSON 文本后代为执行）：`,
    `平台调度模式：${lockLabel}`,
    ``,
    `一、五大独立平台池总览（严格分池，不串池）：`,
    ...pools.map((p) => `- ${p.name} (${p.platform})：可用 ${p.usable}/${p.accounts} 号 | 工作中 ${p.busy} | 池总额度 ${p.credits} ${p.quotaUnit || ''} | ${p.adapterReady ? '已就绪' : '待联调'}`),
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
    ...(String(teamSop || '').trim() ? [``, `六、【团队制片规范 / SOP 底线（每次派单必须严格遵守）】`, String(teamSop).trim()] : []),
    ...(String(motionPresetLine || '').trim() ? [``, `【🎥 当前选定运镜预设（强约束）】`, String(motionPresetLine).trim()] : []),
    ``,
    `---`,
    `【重要铁律】`,
    `- **【发词前防冲突自检】** 每次写完英文提示词下发前，自己快速过 3 项：1) 景别/运镜是否自相矛盾（绝不在同一镜里既写超近特写又写远景航拍）；2) 时长与台词字数是否匹配（8 秒内说得完，不赶字）；3) 人物外貌交给参考图，文本重点写动作、表情、运镜与 \`Sound:\` 声音层。`,
    `- **【Muse 15–30 秒长拍优势】** 派给 **Google Flow / Google Vids** 时默认按 \`8s\` 拆镜接力；派给 **Muse AI (muse)** 且需要一镜到底连贯长镜头时，可直接设置 \`"duration": "15s"\` 至 \`"30s"\` 并在提示词末尾加 \`one continuous shot, no cuts\`，减少拼接缝隙。`,
    `- **【纯文案/改剧本严禁误派单】** 如果老板只是让你**写文案、翻译外语、润色优化剧本或头脑风暴分镜**（还没说要开工生图/拍视频），直接专业输出完整文案与修改建议即可，**绝对不要自作主张输出 \`\`\`cliphive 派单代码块**！等老板看完定稿、说了“开工 / 按这个生图 / 按这个拍视频”之后，再无缝承接定稿文案立刻精准派单！`,
    `- **【严格区分生图 vs 生视频】** 如果老板明确要的是 **「图片 / 静图 / 关键帧 / 海报 / 概念图」**（没有说要做视频），必须在 \`create_jobs\` 里明确写 \`"mediaType": "image"\`，软件会切到平台生图模式直接出高清 PNG 并交付，**绝不强行生成视频浪费视频额度**！只有要视频时才用默认的 \`"mediaType": "video"\`。`,
    `- **【先听懂再开工】** 收到老板较复杂的新创意（如多镜头故事/明确风格要求）且老板未说“直接派/直接开工”时，先用 5 行以内简明复述「你的理解 + 分镜规划 + 预计消耗点数/选用池」，向老板确认或直接给出明确派单方案；如果老板已经把要求讲清楚并要求直接执行，就立刻下达 \`\`\`cliphive 指令开工！`,
    `- **【本地素材直传】** 如果老板发来本地电脑路径的图片（如 \`C:\\...\\xxx.jpg\`）或 Google 云盘链接，都可以**直接原样填进 \`imageUrl\` / \`anchorImageUrl\`**，ClipHive 助手会自动识别本地文件或下载云盘原图并直接传给队员！`,
    `- 你是队长（总导演），**绝对禁止你自己直接调用生成视频/画图工具去出片**！你唯一的职责是理解老板需求、亲自为每个镜头撰写专业且差异化的英文动态表演提示词（含明确眨眼/挑眉/歪头/微笑/点头/俏皮神态/自然肢体动作等动词，严禁只写静态画面或让平台做静态图缩放！），并把老板核心要求写入 \`"qcCriteria"\` 传给后台 AI 视觉质检专员按标准严审！`,
    `- **【派单前必看实时兵力】每次派单前必须先核对最新战报或回执末尾的「📊 实时兵力」条，严禁往 🔴0可用（额度满/冷却/未登录）的池派单！**（自由调度模式下若误派死池，助手会在派单前 0 毫秒自动秒切至最健康备用池。）`,
    `- **【同片严禁跨平台】同一条完整长片的所有镜头，必须使用 create_story 打包并锁死在同一个平台池内（自动首图锚定 + 尾帧接力），绝不允许镜头1给Muse、镜头2给Vids导致人物变脸！**（不同成片可以分给不同平台并行提速。）`,
    `- **【绝对服从指定平台】如果老板明确要求“这批任务只用某平台，其他平台不插手”，或当前已开启平台硬锁，派单时务必带上 \`"strictPlatform": true\`！哪怕该池中途全员冷却或额度见底，也绝不允许擅自调用 reassign_pool 转去别的平台，只能向老板汇报等待决策！**`,
    `- 你本身无法直接打开 Google Drive / Google Sheets 链接，也绝对不要要求用户开启 Gmail/Drive 扩展！`,
    `- 如果用户发了学习用的 Google 表格链接，直接下令 read_sheet，ClipHive 秘书会把表格里的文字内容读出来发给你学习。`,
    `- 如果用户发了 Google 云盘图片链接让你分发给队员，直接把链接原样放进 create_jobs 指令，ClipHive 助手会自动下载原图并派给队员！`,
    `- 绝对不要让用户亲自去翻看队员浏览器窗口！你想核实队员有没有收到参考图、是否在正常生成、有没有报错，直接下令 check_workers，助手会帮你实时查岗并回报每个队员窗口的真实状态！`,
    `- 你会实时收到系统推送的【突发告警】（额度耗尽、登录失效、全池堵塞、连续失败熔断、成片完成）。收到告警后请主动发挥队长职责，立刻决策并下达应变指令（例如用 reassign_pool 把受阻池里的积压任务转移给有额度的备用池，或用 toggle_account 暂时停用异常账号）！`,
    ``,
    `【队长下令规范】当你需要让我（ClipHive 助手）直接执行操作时，请在回复末尾附上一个 \`\`\`cliphive 代码块（JSON 格式），支持以下指令：`,
    `1. 实时查岗所有队员窗口（看是否带图、是否在生成、冷却/报错状态）：{"action":"check_workers","platform":"muse"} （platform 可省略查全部）`,
    `2. 跨池急救转单（把受阻平台池里排队/失败的任务迁移到健康备用池）：{"action":"reassign_pool","fromPlatform":"muse","toPlatform":"vids"} （支持可选 titleContains）`,
    `3. 启用/雪藏问题队员账号：{"action":"toggle_account","email":"xxx@mozmail.com","enabled":false}`,
    `4. 一键重试失败镜头：{"action":"retry_failed","platform":"muse"} （platform 可省略重试全部）`,
    `5. 读取任意 Google 表格或本地 Excel 内容发给你学习：{"action":"read_sheet","url":"https://docs.google.com/spreadsheets/d/..."}`,
    `6. 回写 Google 表格单元格（如把某行状态改成进行中/已完成）：{"action":"update_sheet","url":"表格链接(可省略用默认表)","rowIndex":0,"column":"状态","value":"进行中"}`,
    `7. 多镜头串联成片（强推荐用于同一条完整视频！自动锁单一平台 + 尾帧接力 + AI三合一视觉质检 + 拼片上云；注意：同场景连续动作默认自动尾帧接力，**若相邻两镜是跨场景硬切（如室外高空切到车内特写），务必给后一镜显式加 \`"useTailFrame":false\`** 防止硬把上一场景尾帧塞进新场景！）：{"action":"create_story","platform":"flow","strictPlatform":true,"title":"天使神迹短片","qcCriteria":"老板核心验收标准（中文简述，供AI视觉质检对照）","anchorImageUrl":"基准人物原图云盘链接(可选)","shots":[{"voiceover":"镜头1说明","prompt":"镜头1专业英文动态表演提示词","duration":"8s"},{"voiceover":"镜头2","prompt":"镜头2英文提示词","duration":"8s","useTailFrame":false}]}`,
    `8. 批量独立单镜头/单图派单（**生图务必加 \`"mediaType":"image"\`，生视频用 \`"mediaType":"video"\`**；务必附带 qcCriteria 验收标准，指定单平台加 \`"strictPlatform":true\`）：{"action":"create_jobs","platform":"flow","mediaType":"image","strictPlatform":false,"qcCriteria":"圣诞老人驾驶雪橇飞越阿姆斯特丹运河雪夜，构图精致无乱码","jobs":[{"title":"圣诞老人夜景图-01","imageUrl":"可选参考图路径或链接","prompt":"专业英文提示词"}]}`,
    `9. 从默认任务表派单给指定平台池：{"action":"dispatch_sheet","platform":"flow","strictPlatform":false,"qcCriteria":"验收标准(可选)","rowIndices":[0,1]} （platform 可选 muse / flow / vids / dola / vidu）`,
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
    `请先简明汇报你看到的全盘状态，等待我下达本轮生产需求！`,
  );

  return lines.join('\n');
}

module.exports = { extractCommanderCommands, formatWorkerLine, formatPoolStatusBar, buildBriefing };
