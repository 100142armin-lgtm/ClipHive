/**
 * 实战运镜预设库（借鉴 FlowCue camera_motions 的「验证过低出错」思路，重写为英文正向描述 + 中文验收标准）。
 * 选中后：① 自动补进每个视频镜头的英文提示词；② 自动写入验收标准交给 AI 审片官；③ 同步告知队长。
 */

const BUILTIN_MOTION_PRESETS = [
  // —— 口播呼吸稳定 ——
  {
    id: 'oral_breathing', group: '口播稳定', name: '口播·轻微手持呼吸感',
    cn: '轻微手持呼吸感，人物面部微表情清晰稳定，一镜到底',
    en: 'Very subtle handheld camera with a natural breathing feel, the speaker\'s face stays clear, centered and stable with natural micro-expressions, one continuous shot with no cuts and no jump frames.',
    qc: '镜头只有轻微呼吸感晃动，人物面部清晰稳定，一镜到底，无切镜、无跳帧',
  },
  {
    id: 'oral_dolly', group: '口播稳定', name: '口播·缓慢滑动变焦',
    cn: '缓慢滑动变焦，背景轻微透视压缩，人物始终清晰居中',
    en: 'Slow dolly-zoom effect, the background perspective compresses gently while the speaker remains sharp and centered in frame, one continuous real-camera shot with no cuts.',
    qc: '人物始终清晰居中，背景有轻微透视变化，无突然变焦与切镜',
  },
  {
    id: 'oral_follow_rhythm', group: '口播稳定', name: '口播·跟随说话节奏运镜',
    cn: '随说话节奏缓慢推近、轻微拉远，近景与中景自然切换',
    en: 'The camera follows the speaking rhythm naturally: slow push-in and slight pull-out, smoothly alternating between medium and close-up framing, documentary-style realism.',
    qc: '运镜随说话节奏自然推拉，近景中景切换平滑，整体真实克制',
  },
  // —— 电影缓推运镜 ——
  {
    id: 'cine_slow_push', group: '电影运镜', name: '电影·慢速推进',
    cn: '慢速推进，一镜到底不跳帧不加转场',
    en: 'Slow cinematic push-in toward the subject, smooth and steady, one continuous shot, no cuts, no transitions, real camera feel.',
    qc: '镜头缓慢平滑推进，一镜到底，无转场、无跳帧',
  },
  {
    id: 'cine_fast_push', group: '电影运镜', name: '电影·快速推进',
    cn: '快速推进强调情绪爆点，一镜到底',
    en: 'A confident fast push-in that lands on the emotional beat, smooth motion with no shaking, one continuous shot, no cuts.',
    qc: '推进动作干脆平滑，落点在主体，无抖动与切镜',
  },
  {
    id: 'cine_pan_follow', group: '电影运镜', name: '电影·平移追踪',
    cn: '水平缓慢平移追踪人物，保持主体始终在画面内',
    en: 'Slow horizontal tracking pan that follows the subject, keeping the subject and key props within frame at all times, smooth real-camera movement, one continuous shot.',
    qc: '镜头平稳横移追踪，主体始终在画面内，无突兀摇镜',
  },
  {
    id: 'cine_medium_to_close', group: '电影运镜', name: '电影·中景缓推到特写',
    cn: '从中景缓慢推到紧凑特写，捕捉手势与情绪',
    en: 'Start from a medium shot and slowly push into a tight close-up, capturing gestures and emotion, restrained and smooth, one continuous shot.',
    qc: '景别由中景平滑过渡到特写，动作克制自然，无跳变',
  },
  {
    id: 'cine_walk_follow', group: '电影运镜', name: '电影·人物前行镜头后退',
    cn: '人物向前走，镜头同步缓慢后退追踪，人物朝向行进方向',
    en: 'The subject walks forward toward the camera while the camera glides backward at the same pace, the subject faces the direction of travel, natural walking physics, one continuous shot.',
    qc: '人物行进方向与朝向一致（向前走），镜头同步后退，无倒着走、无悬空',
  },
  // —— 反应镜头 ——
  {
    id: 'react_audience', group: '反应镜头', name: '反应·观众自然反应穿插',
    cn: '穿插观众认真聆听、微微点头、会心微笑的克制反应镜头',
    en: 'Intercut restrained, cinematic audience reaction shots: attentive listening, a slight nod, a knowing smile, authentic and understated, never distracting from the main subject, no rapid flashing cuts.',
    qc: '观众反应自然克制，不夸张不抢主体，无快速闪切',
  },
  {
    id: 'react_closeup_expression', group: '反应镜头', name: '反应·特写微表情',
    cn: '固定特写，眨眼、挑眉、歪头、微笑等细腻微表情',
    en: 'Locked-off close-up on the face with rich but subtle micro-expressions: blinking, a raised eyebrow, a small head tilt, a developing smile; the person is visibly alive, never a static image.',
    qc: '人物有明显且细腻的表情与小动作，不是静态图缩放',
  },
  {
    id: 'react_wide_audience', group: '反应镜头', name: '反应·大远景带观众',
    cn: '全程保持大远景，不拉近舞台人物，偶尔切观众反应',
    en: 'Keep a wide establishing view throughout without pushing in on the speaker, occasionally cutting to calm audience reactions that stay in sync with the speech, no fast cuts.',
    qc: '全程大远景，人物外貌一致，观众反应与内容同步且克制',
  },
  // —— 一镜到底防跳帧 ——
  {
    id: 'stable_fixed_minor', group: '一镜到底', name: '稳定·固定机位微平移',
    cn: '固定机位，仅轻微左右平移，不切镜头不跳帧',
    en: 'Locked camera position with only a very slight lateral drift, one continuous shot, no cuts, no jump frames, no transitions, real camera.',
    qc: '机位基本固定仅轻微移动，一镜到底，无切镜跳帧',
  },
  {
    id: 'stable_general', group: '一镜到底', name: '稳定·通用低出错',
    cn: '多角度多景别但幅度小，不跳帧、不转场、不虚化',
    en: 'Gentle camera movement with moderate variation in angle and framing, never aggressive; no jump frames, no transitions, no blur or defocus, real camera footage.',
    qc: '镜头运动幅度小，无跳帧、无转场、无异常虚化',
  },
  {
    id: 'stable_prayer_track', group: '一镜到底', name: '稳定·线性轨道侧脸',
    cn: '稳定线性轨道水平移动，特写侧脸，双手静止',
    en: 'Steady linear dolly track moving horizontally past a close-up of the face in profile, hands remain still and relaxed, one continuous shot, no cuts.',
    qc: '轨道移动平稳，侧脸清晰，手部稳定无畸变',
  },
];

const GROUP_ORDER = ['口播稳定', '电影运镜', '反应镜头', '一镜到底', '自定义'];

/** 自定义预设文本格式（每行一条）：名称｜英文运镜词｜可选验收标准 */
function parseCustomPresets(text) {
  const out = [];
  const seen = new Set();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(/[｜|]/).map((s) => s.trim());
    const name = parts[0];
    const en = parts[1] || '';
    if (!name || !en) continue;
    let id = `custom_${name.replace(/\s+/g, '_').slice(0, 24)}`;
    let n = 2;
    while (seen.has(id)) id = `custom_${name.replace(/\s+/g, '_').slice(0, 20)}_${n++}`;
    seen.add(id);
    out.push({ id, group: '自定义', name: `⭐ ${name}`, cn: '团队自定义运镜', en, qc: parts[2] || '' });
  }
  return out;
}

function serializeCustomPresets(list) {
  return (Array.isArray(list) ? list : [])
    .map((p) => [String(p.name || '').replace(/^⭐\s*/, ''), p.en || '', p.qc || ''].join('｜').replace(/｜+$/, ''))
    .join('\n');
}

function listPresets(customList = []) {
  const custom = Array.isArray(customList) ? customList.filter((p) => p && p.id && p.en) : [];
  const all = [...BUILTIN_MOTION_PRESETS, ...custom];
  return all.sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group));
}

function getPreset(id, customList = []) {
  if (!id) return null;
  return listPresets(customList).find((p) => p.id === id) || null;
}

/** 把运镜词补进英文提示词（已包含则不重复，保持幂等） */
function applyToPrompt(prompt, preset) {
  const base = String(prompt || '').trim();
  if (!preset || !preset.en) return base;
  if (base.includes(preset.en)) return base;
  return `${base}${base ? ' ' : ''}Camera & motion: ${preset.en}`.trim();
}

/** 把运镜验收条款并入验收标准（幂等） */
function mergeQc(qc, preset) {
  const base = String(qc || '').trim();
  if (!preset || !preset.qc) return base;
  if (base.includes(preset.qc)) return base;
  return `${base}${base ? '；' : ''}运镜要求：${preset.qc}`;
}

/** 给队长简报用的一行说明 */
function briefingLine(preset) {
  if (!preset) return '';
  return `老板已选定「运镜预设」：【${preset.name}】——${preset.cn || preset.qc || ''}。系统会自动把以下英文运镜词补进每个视频镜头提示词，你在写词时请与之保持一致、不要写出相冲突的运镜：${preset.en}`;
}

module.exports = {
  BUILTIN_MOTION_PRESETS,
  GROUP_ORDER,
  parseCustomPresets,
  serializeCustomPresets,
  listPresets,
  getPreset,
  applyToPrompt,
  mergeQc,
  briefingLine,
};
