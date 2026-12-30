// 全语种视频台词自动注入护栏（纯逻辑，零外部依赖，适配全部 6 大视频平台）
// 解决痛点：
// 1) 当队长把原语种台词只写进 voiceover、而在 videoPrompt 里仅写 "delivers the Portuguese dialogue" 虚话时，
//    视频模型收不到任何原语种词，就会全部说成英文。
// 2) 自动按「台词实际文字脚本 > 提示词声明语种 > 葡/西语特征词 > 设置语言代码」识别语种：
//    - 英文受众 / 英文台词：注入英文原台词，绝不加禁说英文！
//    - 非英文语种（非洲葡语 / 西语 / 中文 / 法语 / 菲律宾语 / 斯瓦希里语等）：注入原语种台词原文 + 明确禁止说英文！
// 3) 无台词镜头自动补齐「No spoken dialogue」，避免模型在纯动作镜头里自己瞎配英文旁白。

const SILENT_RE = /^(?:无|無|没有|沒有|无旁白|无台词|無旁白|無台詞|静音|靜音|纯音乐|純音樂|纯画面|純畫面|none|null|n\/a|silent|silence|no\s+(?:spoken\s+)?dialogue|no\s+speech|no\s+voice(?:over)?|music\s+only|sfx\s+only)[\s.。!！]*$/i;
const PLACEHOLDER_RE = /^.{1,40}\s*第\s*\d+\s*[段镜鏡]$|^镜头\s*\d+$/i;

const LANG_CODE_MAP = {
  EN: { label: 'English', isEnglish: true },
  'EN-US': { label: 'English', isEnglish: true },
  'EN-GB': { label: 'English', isEnglish: true },
  PT: { label: 'African Portuguese (Mozambican Portuguese)', isEnglish: false },
  'PT-MZ': { label: 'African Portuguese (Mozambican Portuguese)', isEnglish: false },
  'PT-AO': { label: 'African Portuguese (Angolan Portuguese)', isEnglish: false },
  'PT-PT': { label: 'European Portuguese', isEnglish: false },
  'PT-BR': { label: 'Brazilian Portuguese', isEnglish: false },
  ES: { label: 'Spanish', isEnglish: false },
  FR: { label: 'French', isEnglish: false },
  ZH: { label: 'Mandarin Chinese', isEnglish: false },
  CN: { label: 'Mandarin Chinese', isEnglish: false },
  FIL: { label: 'Filipino (Tagalog)', isEnglish: false },
  TL: { label: 'Filipino (Tagalog)', isEnglish: false },
  PH: { label: 'Filipino (Tagalog)', isEnglish: false },
  SW: { label: 'Swahili', isEnglish: false },
  AR: { label: 'Arabic', isEnglish: false },
  DE: { label: 'German', isEnglish: false },
  IT: { label: 'Italian', isEnglish: false },
  JA: { label: 'Japanese', isEnglish: false },
  JP: { label: 'Japanese', isEnglish: false },
  KO: { label: 'Korean', isEnglish: false },
  KR: { label: 'Korean', isEnglish: false },
  RU: { label: 'Russian', isEnglish: false },
  ID: { label: 'Indonesian', isEnglish: false },
  VI: { label: 'Vietnamese', isEnglish: false },
  TH: { label: 'Thai', isEnglish: false },
  HI: { label: 'Hindi', isEnglish: false },
};

/** 判断 voiceover 是否为空、静音声明或自动占位标题（无真实台词） */
function isSilentVoiceover(voiceover = '') {
  const s = String(voiceover || '').trim();
  if (!s) return true;
  if (SILENT_RE.test(s)) return true;
  if (PLACEHOLDER_RE.test(s)) return true;
  return false;
}

/** 检测本镜头真实台词的目标语种（英文受众绝不误标为非英文） */
function detectDialogueLanguage({ voiceover = '', videoPrompt = '', langCode = '' } = {}) {
  const vo = String(voiceover || '').trim();
  const vp = String(videoPrompt || '').trim();
  const code = String(langCode || '').trim().toUpperCase();

  // 1. 先看台词本身的文字脚本（100% 确定，不被错误 langCode 误导）
  if (/[\u3040-\u30ff]/.test(vo)) return { label: 'Japanese', isEnglish: false };
  if (/[\uac00-\ud7af]/.test(vo)) return { label: 'Korean', isEnglish: false };
  if (/[\u4e00-\u9fff]/.test(vo)) return { label: 'Mandarin Chinese', isEnglish: false };
  if (/[\u0600-\u06ff]/.test(vo)) return { label: 'Arabic', isEnglish: false };
  if (/[\u0400-\u04ff]/.test(vo)) return { label: 'Russian', isEnglish: false };
  if (/[\u0e00-\u0e7f]/.test(vo)) return { label: 'Thai', isEnglish: false };

  // 2. 再看 videoPrompt 里明确声明的目标语种
  if (/mozambic|african\s+portuguese|portugu[eê]s\s+de\s+mo[cç]ambique/i.test(vp)) {
    return { label: 'African Portuguese (Mozambican Portuguese)', isEnglish: false };
  }
  if (/angolan\s+portuguese/i.test(vp)) return { label: 'African Portuguese (Angolan Portuguese)', isEnglish: false };
  if (/brazilian\s+portuguese/i.test(vp)) return { label: 'Brazilian Portuguese', isEnglish: false };
  if (/\bportuguese\b|portugu[eê]s/i.test(vp)) {
    return code === 'PT-BR'
      ? { label: 'Brazilian Portuguese', isEnglish: false }
      : { label: 'African Portuguese (Mozambican Portuguese)', isEnglish: false };
  }
  if (/\bspanish\b|espa[nñ]ol/i.test(vp)) return { label: 'Spanish', isEnglish: false };
  if (/\bfrench\b|fran[cç]ais/i.test(vp)) return { label: 'French', isEnglish: false };
  if (/\bfilipino\b|\btagalog\b/i.test(vp)) return { label: 'Filipino (Tagalog)', isEnglish: false };
  if (/\bswahili\b/i.test(vp)) return { label: 'Swahili', isEnglish: false };
  if (/\bgerman\b|deutsch/i.test(vp)) return { label: 'German', isEnglish: false };
  if (/\bitalian\b|italiano/i.test(vp)) return { label: 'Italian', isEnglish: false };
  if (/\bin\s+english\b|\benglish\s+(?:dialogue|blessing|voice|narration|speech|line)\b/i.test(vp)) {
    return { label: 'English', isEnglish: true };
  }

  // 3. 看拉丁字母台词本身的葡语 / 西语 / 法语特征词与重音符（即使设置里的 langCode 留空或写错也能识别）
  if (/[ãõç]|\b(?:não|você|obrigad[oa]|abençoe|deus|proteja|abrigo|grávida|embora|comigo|esperança|abandona|senhor|precisamos)\b/i.test(vo)) {
    return code === 'PT-BR'
      ? { label: 'Brazilian Portuguese', isEnglish: false }
      : { label: 'African Portuguese (Mozambican Portuguese)', isEnglish: false };
  }
  if (/[¿¡ñ]|\b(?:gracias|señor|corazón|protección|dios|bendiga|esperanza|por\s+favor\s+ayúdanos)\b/i.test(vo)) {
    return { label: 'Spanish', isEnglish: false };
  }
  if (/\b(?:bonjour|merci|seigneur|dieu\s+te\s+bénisse|s'il\s+vous\s+plaît)\b/i.test(vo)) {
    return { label: 'French', isEnglish: false };
  }

  // 4. 若台词是明显纯英文常见词句（且不含葡/西/法特征），即便设置里默认挂着 PT，也自动识别为英文绝不误禁英文！
  const voNoSpeaker = vo.replace(/\b[A-Za-z][A-Za-z\s]{0,18}:\s*/g, '').trim();
  const hasEnglishFunctionWords = /\b(?:the|you|your|god|bless|never|give|up|please|help|thank|love|will|with|for|this|that|are|not|don't|we|our|my|his|her)\b/i.test(voNoSpeaker);
  const hasNonAsciiLatin = /[àáâãäçèéêëìíîïñòóôõöùúûüý]/i.test(voNoSpeaker);
  if (hasEnglishFunctionWords && !hasNonAsciiLatin && (!code || code === 'EN' || code.startsWith('EN-'))) {
    return { label: 'English', isEnglish: true };
  }
  // 即使设置里默认留着 PT，如果台词里连着出现 >= 3 个典型英文实词且无任何非 ASCII 重音符，也判定为英文
  if (!hasNonAsciiLatin) {
    const enHits = (voNoSpeaker.match(/\b(?:the|you|your|please|thank|bless|never|always|hope|faith|protect|help|with|from|will|have|this|that|don't|can't|won't)\b/gi) || []).length;
    if (enHits >= 3) return { label: 'English', isEnglish: true };
  }

  // 5. 按用户设置里的语言代码兜底
  if (code && LANG_CODE_MAP[code]) return LANG_CODE_MAP[code];
  const baseCode = code.split('-')[0];
  if (baseCode && LANG_CODE_MAP[baseCode]) return LANG_CODE_MAP[baseCode];

  return { label: 'the exact language of the quoted line', isEnglish: true };
}

/** 检查台词核心句是否已经写在 videoPrompt 里（避免重复叠加） */
function isDialogueAlreadyEmbedded(videoPrompt = '', voiceover = '') {
  const vp = String(videoPrompt || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const vo = String(voiceover || '').replace(/\s+/g, ' ').trim();
  if (!vp || !vo) return false;
  // 去掉说话人标签（如 "Joseph: " / "Homeowner: "）提取所有实际对白段
  const cleaned = vo.replace(/(?:^|\s)[A-Za-z\u4e00-\u9fff][A-Za-z0-9\s\u4e00-\u9fff]{0,18}[:：]\s*/g, ' ').replace(/\s+/g, ' ').trim();
  const probe = (cleaned || vo).toLowerCase();
  if (!probe) return false;
  if (vp.includes(probe)) return true;
  // 若台词较长，检查前 18 个字符是否已原样出现在提示词中
  if (probe.length >= 16 && vp.includes(probe.slice(0, 18))) return true;
  return false;
}

/** 为视频提示词自动补齐精准的原语种台词原文（或无声镜头声明），全 6 个视频平台统一生效且不修改原 shot 对象 */
function enrichVideoPromptWithDialogue({ videoPrompt = '', voiceover = '', langCode = '' } = {}) {
  const base = String(videoPrompt || '').trim();
  const vo = String(voiceover || '').replace(/\s+/g, ' ').trim();
  if (!base) return vo;

  if (isSilentVoiceover(vo)) {
    if (/no\s+(?:spoken\s+)?dialogue|without\s+(?:spoken\s+)?dialogue|silent\s+scene|no\s+speech/i.test(base)) {
      return base;
    }
    return `${base}${/[.!?。！？]$/.test(base) ? '' : '.'} No spoken dialogue, sound effects and ambient audio only.`;
  }

  if (isDialogueAlreadyEmbedded(base, vo)) {
    return base;
  }

  const lang = detectDialogueLanguage({ voiceover: vo, videoPrompt: base, langCode });
  const quoted = vo.replace(/"/g, "'");
  const sep = /[.!?。！？]$/.test(base) ? ' ' : '. ';
  if (lang.isEnglish) {
    return `${base}${sep}Spoken dialogue in ${lang.label} (deliver verbatim with natural lip synchronization): "${quoted}"`;
  }
  return `${base}${sep}Spoken dialogue strictly in ${lang.label}, DO NOT speak English (deliver verbatim with natural lip synchronization): "${quoted}"`;
}

module.exports = {
  isSilentVoiceover,
  detectDialogueLanguage,
  isDialogueAlreadyEmbedded,
  enrichVideoPromptWithDialogue,
};
