const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isSilentVoiceover,
  detectDialogueLanguage,
  isDialogueAlreadyEmbedded,
  enrichVideoPromptWithDialogue,
} = require('../electron/dialoguePrompt');

test('dialoguePrompt: 精准识别无台词/静音/自动占位标题', () => {
  assert.equal(isSilentVoiceover(''), true);
  assert.equal(isSilentVoiceover('无。'), true);
  assert.equal(isSilentVoiceover('No spoken dialogue.'), true);
  assert.equal(isSilentVoiceover('摩西过红海 第1段'), true);
  assert.equal(isSilentVoiceover('Em 2027, que Deus te proteja!'), false);
  assert.equal(isSilentVoiceover('May God bless and protect you always!'), false);
});

test('dialoguePrompt: 非洲葡语台词自动注入原文并禁说英文（解决模型偷懒说英文）', () => {
  const out = enrichVideoPromptWithDialogue({
    videoPrompt: 'Joseph maintains direct eye contact with the camera and delivers the exact Portuguese dialogue.',
    voiceover: 'Quando todas as portas se fecharem, não percas a esperança. Deus não te abandona.',
    langCode: 'PT',
  });
  assert.match(out, /African Portuguese \(Mozambican Portuguese\), DO NOT speak English/);
  assert.ok(out.includes('"Quando todas as portas se fecharem, não percas a esperança. Deus não te abandona."'));
});

test('dialoguePrompt: 英文受众 / 纯英文台词绝不禁用英文，且照样自动补齐英文原台词', () => {
  // 场景 A：用户设置了 EN
  const outEn = enrichVideoPromptWithDialogue({
    videoPrompt: 'The angel smiles warmly toward the camera and speaks a comforting blessing.',
    voiceover: 'Do not be afraid, God will protect your family every day.',
    langCode: 'EN',
  });
  assert.match(outEn, /Spoken dialogue in English/);
  assert.ok(!/DO NOT speak English/i.test(outEn));
  assert.ok(outEn.includes('"Do not be afraid, God will protect your family every day."'));

  // 场景 B：即使设置里默认还留着 PT，只要台词本身是纯英文，也自动识别为英文绝不误禁英文
  const outEnWithPtSetting = enrichVideoPromptWithDialogue({
    videoPrompt: 'The speaker looks warmly into the lens and delivers the blessing.',
    voiceover: 'Never lose hope, please remember that you are always protected and loved.',
    langCode: 'PT',
  });
  assert.equal(detectDialogueLanguage({ voiceover: 'Never lose hope, please remember that you are always protected and loved.', langCode: 'PT' }).isEnglish, true);
  assert.ok(!/DO NOT speak English/i.test(outEnWithPtSetting));
});

test('dialoguePrompt: 中文/西语台词自动识别，且已嵌入台词时不重复追加，无台词自动补静音声明', () => {
  const zh = enrichVideoPromptWithDialogue({
    videoPrompt: 'Santa Claus waves over Amsterdam canals.',
    voiceover: '祝你2027年平安喜乐，新年快乐！',
    langCode: 'PT',
  });
  assert.match(zh, /Mandarin Chinese, DO NOT speak English/);
  assert.ok(zh.includes('祝你2027年平安喜乐，新年快乐！'));

  const es = enrichVideoPromptWithDialogue({
    videoPrompt: 'The angel looks warmly at the viewer.',
    voiceover: '¡Gracias Señor, que Dios te bendiga!',
    langCode: 'ES',
  });
  assert.match(es, /Spanish, DO NOT speak English/);

  // 已经嵌在 videoPrompt 里时绝不重复叠加
  const already = 'Angel speaks in African Portuguese: "Em 2027, que Deus te proteja!"';
  assert.equal(isDialogueAlreadyEmbedded(already, 'Em 2027, que Deus te proteja!'), true);
  assert.equal(enrichVideoPromptWithDialogue({ videoPrompt: already, voiceover: 'Em 2027, que Deus te proteja!', langCode: 'PT' }), already);

  // 无台词镜头自动补 No spoken dialogue
  const silent = enrichVideoPromptWithDialogue({
    videoPrompt: 'Joseph walks rapidly along the cobblestone alley.',
    voiceover: 'No spoken dialogue.',
    langCode: 'PT',
  });
  assert.match(silent, /No spoken dialogue, sound effects and ambient audio only\./);
});
