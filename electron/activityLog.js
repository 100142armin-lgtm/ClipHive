// ClipHive 运行日志：每一步用大白话记录（派单 / 员工交活 / 质检 / 返工 / 拼片 / 上云 / 总指挥指令 / 报错）
const fs = require('fs');
const path = require('path');

const MAX_KEEP = 1500;

/** 把技术报错翻译成大白话（同时保留原文供排查） */
function humanizeError(raw) {
  const s = String(raw || '').trim();
  if (!s) return '未知原因';
  const rules = [
    [/LOGIN_EXPIRED|登录态失效|登录已失效|未登录/i, '这个账号的登录过期了，请到「账号管理」点「登录」重新登录一次'],
    [/NO_CREDITS|额度已用尽|额度不足|积分不足|out of credits|usage limit|limit reached/i, '这个账号的免费额度用完了，软件会自动换本平台下一个账号接着做'],
    [/CAPTCHA|人机验证|verify you are human|recaptcha/i, '平台弹出了人机验证，这个账号先暂停 30 分钟，需要你手动打开窗口处理一下'],
    [/静止假动画|画面几乎未动/i, '平台生成的视频整段画面几乎没动（静止假动画），软件已自动丢弃并放回队列重拍'],
    [/头像加载动画/i, '拦截到平台自带的加载小动画，已自动丢弃并重拍'],
    [/未产出媒体|没有产出|no media/i, '平台只回了一段文字，没有给出视频，已放回队列重新做'],
    [/拒绝生成|policy|guideline|违规|違反|條款|条款|安全审核拦截/i, (() => {
      // 保留具体平台原话与触发原因，不再笼统一句“内容不合规”吞掉细节
      if (/平台原话|疑似触发|图片风控|安全审核拦截/.test(s)) {
        return s.length > 260 ? s.slice(0, 260) + '…' : s;
      }
      const clean = s.replace(/\s+/g, ' ').slice(0, 140);
      return `平台安全审核拦截（原话：${clean}）`;
    })()],
    [/超时|timeout|timed out/i, '等了很久平台还没出结果（可能平台卡了或排队太长），已收回重新派单'],
    [/net::ERR_|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|network/i, '网络连不上，请检查 VPN / 代理是否正常'],
    [/HTTP 401|invalid_grant|unauthorized/i, '授权失效了，需要重新授权登录'],
    [/HTTP 403|Access denied|forbidden|permission/i, '对方服务器拒绝访问（权限不够、接口没开通，或当前网络 IP 被拦）'],
    [/HTTP 404|not found/i, '要找的东西不存在（链接、文件夹 ID 或模型名可能填错了）'],
    [/HTTP 429|rate limit|too many requests/i, '请求太频繁被平台限流了，稍等一会儿会自动重试'],
    [/HTTP 5\d\d|bad gateway|service unavailable|overloaded|服务端报错|internal/i, '平台服务器自己出了问题，稍后会自动重试'],
    [/storageQuota|0 配额|do not have storage quota/i, '云盘空间不可写（服务账号没有个人空间），请改用 OAuth 授权登录个人 Gmail'],
    [/ENOSPC|no space/i, '电脑硬盘空间满了，请到「交付中心」清理缓存'],
    [/ffmpeg|ffprobe/i, '视频拼接工具 FFmpeg 处理出错（可能某个片段文件损坏）'],
    [/上传控件|发送按钮|输入框|面板|selector|未找到/i, '平台网页改版或页面没加载完，软件没找到要点的按钮，已放回重试'],
    [/参考图上传|上传参考图/i, '首帧参考图没传上去，可能网络慢，已放回重试'],
  ];
  for (const [re, plain] of rules) if (re.test(s)) return plain;
  return s.length > 120 ? s.slice(0, 120) + '…' : s;
}

class ActivityLog {
  constructor({ dir, onEntry = () => {} }) {
    this.dir = path.join(dir, 'logs');
    this.file = path.join(dir, 'activity.json');
    this.onEntry = onEntry;
    this.entries = [];
    this.seq = 0;
    this._saveTimer = null;
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch { /* ignore */ }
    try {
      const arr = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(arr)) { this.entries = arr.slice(-MAX_KEEP); this.seq = this.entries.reduce((m, e) => Math.max(m, e.id || 0), 0); }
    } catch { /* first run */ }
  }

  /**
   * @param {'info'|'ok'|'warn'|'error'} level
   * @param {'commander'|'dispatch'|'worker'|'qc'|'compose'|'cloud'|'account'|'system'} cat
   * @param {string} text 大白话描述
   * @param {string} [detail] 技术原文（可选，折叠显示）
   */
  add(level, cat, text, detail = '') {
    const e = { id: ++this.seq, at: Date.now(), level, cat, text: String(text || ''), detail: detail ? String(detail).slice(0, 2000) : '' };
    this.entries.push(e);
    if (this.entries.length > MAX_KEEP) this.entries.splice(0, this.entries.length - MAX_KEEP);
    try {
      const d = new Date(e.at);
      const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const line = `[${d.toLocaleTimeString('zh-CN', { hour12: false })}] [${level}] [${cat}] ${e.text}${e.detail ? '  |  原文：' + e.detail.replace(/\s+/g, ' ') : ''}\n`;
      fs.appendFileSync(path.join(this.dir, `${day}.txt`), line, 'utf8');
    } catch { /* ignore */ }
    this._scheduleSave();
    try { this.onEntry(e); } catch { /* ignore */ }
    return e;
  }

  /** 报错快捷方法：自动翻译成大白话，原文放进 detail */
  error(cat, prefix, raw) {
    return this.add('error', cat, `${prefix}：${humanizeError(raw)}`, String(raw || ''));
  }

  list(limit = MAX_KEEP) { return this.entries.slice(-limit); }

  clear() {
    this.entries = [];
    this._scheduleSave();
  }

  _scheduleSave() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      try { fs.writeFileSync(this.file, JSON.stringify(this.entries)); } catch { /* ignore */ }
    }, 800);
  }
}

module.exports = { ActivityLog, humanizeError };
