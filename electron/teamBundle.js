const motionPresets = require('./motionPresets');

/**
 * 团队脱敏「配置模板包」与「一键脱敏诊断报告」工具
 * 铁律：白名单式导出，严禁包含任何 API Key、账号列表、密码、OAuth 凭据、apiToken 或本地私人路径。
 */

const TEMPLATE_KEYS = [
  'sheetUrl',
  'langCode',
  'aspectRatio',
  'teamSop',
  'motionPreset',
  'customMotionPresets',
  'trimBreath',
  'subtitleMode',
  'deliveryMode',
  'aiVisualQc',
  'autoApprove',
  'maxVisualRetries',
  'autoUploadCloud',
  'autoCleanAssets',
  'autoExecCommander',
  'autoReportCommander',
  'autoEscalateAlerts',
];

function exportTeamTemplate(settings = {}) {
  const s = settings || {};
  const data = {
    sheetUrl: typeof s.sheetUrl === 'string' && /^https?:\/\//i.test(s.sheetUrl.trim()) ? s.sheetUrl.trim() : '',
    langCode: String(s.langCode || 'PT').trim().toUpperCase().slice(0, 8),
    aspectRatio: s.aspectRatio === '16:9' ? '16:9' : '9:16',
    teamSop: String(s.teamSop || '').trim(),
    motionPreset: String(s.motionPreset || '').trim(),
    customMotionPresets: Array.isArray(s.customMotionPresets)
      ? s.customMotionPresets.filter((p) => p && p.id && p.en).map((p) => ({
        id: String(p.id),
        group: '自定义',
        name: String(p.name || ''),
        cn: String(p.cn || ''),
        en: String(p.en || ''),
        qc: String(p.qc || ''),
      }))
      : [],
    trimBreath: Boolean(s.trimBreath),
    subtitleMode: ['off', 'srt', 'dual'].includes(s.subtitleMode) ? s.subtitleMode : 'off',
    deliveryMode: ['image_only', 'clips_only', 'final_video'].includes(s.deliveryMode) ? s.deliveryMode : 'final_video',
    aiVisualQc: s.aiVisualQc !== false,
    autoApprove: Boolean(s.autoApprove),
    maxVisualRetries: Math.max(0, Math.min(5, Number.isFinite(Number(s.maxVisualRetries)) ? Number(s.maxVisualRetries) : 2)),
    autoUploadCloud: s.autoUploadCloud !== false,
    autoCleanAssets: Boolean(s.autoCleanAssets),
    autoExecCommander: Boolean(s.autoExecCommander),
    autoReportCommander: s.autoReportCommander !== false,
    autoEscalateAlerts: s.autoEscalateAlerts !== false,
  };
  return {
    app: 'ClipHive',
    kind: 'team_template',
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    settings: data,
  };
}

function parseTeamTemplate(raw) {
  const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!obj || typeof obj !== 'object') throw new Error('模板文件格式无效');
  const src = obj.settings && typeof obj.settings === 'object' ? obj.settings : obj;
  const patch = {};
  if (typeof src.sheetUrl === 'string' && (!src.sheetUrl.trim() || /^https?:\/\//i.test(src.sheetUrl.trim()))) patch.sheetUrl = src.sheetUrl.trim();
  if (typeof src.langCode === 'string' && src.langCode.trim()) patch.langCode = src.langCode.trim().toUpperCase().slice(0, 8);
  if (src.aspectRatio === '9:16' || src.aspectRatio === '16:9') patch.aspectRatio = src.aspectRatio;
  if (typeof src.teamSop === 'string') patch.teamSop = src.teamSop.trim().slice(0, 4000);
  if (typeof src.motionPreset === 'string') patch.motionPreset = src.motionPreset.trim().slice(0, 64);
  if (Array.isArray(src.customMotionPresets)) {
    const cleanText = motionPresets.serializeCustomPresets(src.customMotionPresets);
    patch.customMotionPresets = motionPresets.parseCustomPresets(cleanText);
  }
  if (typeof src.trimBreath === 'boolean') patch.trimBreath = src.trimBreath;
  if (['off', 'srt', 'dual'].includes(src.subtitleMode)) patch.subtitleMode = src.subtitleMode;
  if (['image_only', 'clips_only', 'final_video'].includes(src.deliveryMode)) patch.deliveryMode = src.deliveryMode;
  if (typeof src.aiVisualQc === 'boolean') patch.aiVisualQc = src.aiVisualQc;
  if (typeof src.autoApprove === 'boolean') patch.autoApprove = src.autoApprove;
  if (src.maxVisualRetries !== undefined && Number.isFinite(Number(src.maxVisualRetries))) {
    patch.maxVisualRetries = Math.max(0, Math.min(5, Math.round(Number(src.maxVisualRetries))));
  }
  if (typeof src.autoUploadCloud === 'boolean') patch.autoUploadCloud = src.autoUploadCloud;
  if (typeof src.autoCleanAssets === 'boolean') patch.autoCleanAssets = src.autoCleanAssets;
  if (typeof src.autoExecCommander === 'boolean') patch.autoExecCommander = src.autoExecCommander;
  if (typeof src.autoReportCommander === 'boolean') patch.autoReportCommander = src.autoReportCommander;
  if (typeof src.autoEscalateAlerts === 'boolean') patch.autoEscalateAlerts = src.autoEscalateAlerts;
  if (!Object.keys(patch).length) throw new Error('模板中未发现可导入的团队配置项');
  return patch;
}

/** 强脱敏：掩码所有 API Key、Bearer Token、个人邮箱用户名及系统用户名路径 */
function redactSensitiveText(input) {
  let s = String(input || '');
  s = s.replace(/\b(?:AIza[0-9A-Za-z_-]{16,}|AQ\.[0-9A-Za-z._-]{16,}|sk-[0-9A-Za-z_-]{16,}|ghp_[0-9A-Za-z]{16,})\b/g, '[KEY_REDACTED]');
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._-]{10,}/gi, '$1[TOKEN_REDACTED]');
  s = s.replace(/\b([A-Za-z0-9._%+-]{2})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, '$1***@$2');
  s = s.replace(/([A-Za-z]:\\Users\\)[^\\\s"']+/gi, '$1[USER]');
  s = s.replace(/(\/Users\/)[^/\s"']+/g, '$1[USER]');
  return s;
}

function buildSanitizedDiagnostics({
  version = '1.2.0',
  platform = process.platform,
  arch = process.arch,
  mode = 'real',
  selectorSync = null,
  ffmpegStatus = null,
  pools = [],
  accounts = [],
  projects = [],
  recentLogs = [],
} = {}) {
  const lines = [
    `=== ClipHive 影巢 脱敏诊断报告 (${new Date().toISOString()}) ===`,
    `版本: v${version} | 系统: ${platform}/${arch} | 模式: ${mode}`,
    `规则热更: ${selectorSync ? `${selectorSync.source || 'builtin'} (${selectorSync.updatedAt || '-'})` : 'builtin'} | FFmpeg: ${ffmpegStatus && ffmpegStatus.path ? `就绪(${ffmpegStatus.source})` : '未就绪'}`,
    '',
    '--- 平台兵力池 ---',
    ...(pools.length
      ? pools.map((p) => `- ${p.name}(${p.platform}): 可用 ${p.usable}/${p.accounts} | 忙碌 ${p.busy} | 剩余 ${p.credits} ${p.quotaUnit || ''}`)
      : ['- 无']),
    '',
    '--- 账号健康摘要（已脱敏）---',
    ...(accounts.length
      ? accounts.map((a) => `- [${a.platform}] ${redactSensitiveText(a.email)} | 在线:${a.loggedIn ? '是' : '否'} | 启用:${a.enabled ? '是' : '否'} | 剩余:${a.credits} | 异常:${redactSensitiveText((a.quota && a.quota.error) || a.lastError || '无')}`)
      : ['- 无账号']),
    '',
    `--- 项目队列: 共 ${projects.length} 个（已完成 ${projects.filter((p) => p.finalFile && p.finalFile !== 'composing').length} 个）---`,
    '',
    '--- 最近异常与关键日志（最多 40 条，已自动脱敏）---',
    ...(recentLogs.length
      ? recentLogs.slice(-40).map((e) => {
        const ts = e.at ? new Date(e.at).toTimeString().slice(0, 8) : '--:--:--';
        const det = e.detail ? ` | ${String(e.detail).replace(/\s+/g, ' ').slice(0, 220)}` : '';
        return `[${ts}] [${e.level || 'info'}] [${e.cat || 'sys'}] ${redactSensitiveText((e.text || '') + det)}`;
      })
      : ['- 暂无日志']),
  ];
  return redactSensitiveText(lines.join('\n'));
}

module.exports = {
  TEMPLATE_KEYS,
  exportTeamTemplate,
  parseTeamTemplate,
  redactSensitiveText,
  buildSanitizedDiagnostics,
};
