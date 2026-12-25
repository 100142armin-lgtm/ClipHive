import { useEffect, useState } from 'react';
import type { LogEntry } from '../types';

type Filter = 'all' | 'commander' | 'worker' | 'qc' | 'cloud' | 'error';

const CAT_LABEL: Record<LogEntry['cat'], string> = {
  commander: '队长',
  dispatch: '派单',
  worker: '队员',
  qc: '质检',
  compose: '拼片',
  cloud: '云盘',
  account: '账号',
  system: '系统',
};

const LEVEL_ICON: Record<LogEntry['level'], string> = {
  info: '🔵',
  ok: '🟢',
  warn: '🟡',
  error: '🔴',
};

function fmtTime(ms: number) {
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });
}

export default function Logs() {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const [tip, setTip] = useState('');

  useEffect(() => {
    window.hive.logsList(600).then((list) => setEntries(list)).catch(() => {});
    return window.hive.onLogEntry((e) => {
      setEntries((prev) => [...prev.slice(-999), e]);
    });
  }, []);

  const filtered = entries
    .filter((e) => {
      if (filter === 'error') return e.level === 'error' || e.level === 'warn';
      if (filter === 'commander') return e.cat === 'commander' || e.cat === 'dispatch';
      if (filter === 'worker') return e.cat === 'worker' || e.cat === 'account';
      if (filter === 'qc') return e.cat === 'qc';
      if (filter === 'cloud') return e.cat === 'compose' || e.cat === 'cloud';
      return true;
    })
    .filter((e) => !q.trim() || e.text.toLowerCase().includes(q.trim().toLowerCase()) || (e.detail || '').toLowerCase().includes(q.trim().toLowerCase()))
    .slice()
    .reverse();

  const errCount = entries.filter((e) => e.level === 'error').length;

  const copyAll = async () => {
    const txt = filtered.map((e) => `[${fmtTime(e.at)}] [${CAT_LABEL[e.cat]}] ${e.text}${e.detail ? ` (原文: ${e.detail})` : ''}`).join('\n');
    await window.hive.copy(txt || '暂无日志');
    setTip('📋 已复制当前列表里的全部日志');
    setTimeout(() => setTip(''), 2500);
  };

  const copyDiagnostics = async () => {
    const report = await window.hive.buildDiagnostics();
    await window.hive.copy(report);
    setTip('🩺 已复制脱敏诊断报告（已自动打码隐藏所有 Key/邮箱/用户名，可直接发给团队长或技术支持排查）');
    setTimeout(() => setTip(''), 4000);
  };

  const syncRules = async () => {
    setTip('🔄 正在从云端同步最新抗改版平台规则…');
    try {
      const r = await window.hive.syncSelectors();
      setTip(r.ok ? `✅ 平台抗改版规则已热更新（${r.updatedAt || '最新'}），无需重装软件！` : `⚠️ 云端同步暂未成功（${r.error || '网络异常'}），继续使用内置规则`);
    } catch {
      setTip('⚠️ 规则热更新失败，继续使用内置规则');
    }
    setTimeout(() => setTip(''), 4000);
  };

  const clearAll = async () => {
    await window.hive.logsClear();
    setEntries([]);
    setTip('🗑️ 已清空界面日志（本地 txt 历史文件仍保留在日志目录）');
    setTimeout(() => setTip(''), 3000);
  };

  return (
    <>
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: '.8rem' }}>
        <h2 style={{ margin: 0 }}>运行日志 <span className="muted">（每一步都在干什么，全程大白话实时直播）</span></h2>
        <div className="row">
          <button className="btn ghost sm" title="拉取最新云端按钮规则，无需重装软件应对平台微调" onClick={syncRules}>🔄 热更平台规则</button>
          <button className="btn ghost sm" title="一键汇总系统版本、兵力状态与最近报错（自动脱敏隐藏所有 Key/邮箱）" onClick={copyDiagnostics}>🩺 复制脱敏诊断包</button>
          <button className="btn ghost sm" onClick={() => window.hive.logsOpenDir()}>📂 打开日志文件夹</button>
          <button className="btn ghost sm" onClick={copyAll}>📋 复制日志</button>
          <button className="btn ghost sm" onClick={clearAll}>🗑️ 清空列表</button>
        </div>
      </div>

      <div className="card" style={{ marginBottom: '1rem', padding: '.8rem 1rem' }}>
        <div className="row" style={{ justifyContent: 'space-between', gap: '.6rem' }}>
          <div className="chips">
            {([
              ['all', `全部 (${entries.length})`],
              ['commander', '🧠 队长与派单'],
              ['worker', '👷 队员与账号'],
              ['qc', '🔍 质检与返工'],
              ['cloud', '☁️ 成片与上云'],
              ['error', `❌ 异常与报错${errCount ? ` (${errCount})` : ''}`],
            ] as [Filter, string][]).map(([id, label]) => (
              <button key={id} className={`chip ${filter === id ? 'on' : ''}`} onClick={() => setFilter(id)}>{label}</button>
            ))}
          </div>
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜索项目名、队员邮箱或关键词…"
            style={{ width: '16rem', padding: '.4rem .7rem', fontSize: '.9rem' }}
          />
        </div>
        {tip && <div className="ok-t" style={{ marginTop: '.5rem', fontSize: '.86rem' }}>{tip}</div>}
      </div>

      <div className="card" style={{ padding: '.6rem 1rem' }}>
        {filtered.length === 0 ? (
          <div className="muted" style={{ padding: '2rem 0', textAlign: 'center' }}>
            暂无相关日志。软件派单、队员干活、质检返工或成片上云时，每一步都会实时出现在这里。
          </div>
        ) : (
          filtered.map((e) => (
            <div key={e.id} className={`log-row lv-${e.level}`}>
              <span className="log-time">{fmtTime(e.at)}</span>
              <span className="log-cat">{LEVEL_ICON[e.level]} {CAT_LABEL[e.cat]}</span>
              <div className="log-body">
                <div className={e.level === 'error' ? 'bad-t' : e.level === 'ok' ? 'ok-t' : ''}>{e.text}</div>
                {e.detail && (
                  <details style={{ marginTop: '.2rem' }}>
                    <summary className="muted" style={{ cursor: 'pointer', fontSize: '.8rem' }}>查看技术原文</summary>
                    <pre className="log-detail">{e.detail}</pre>
                  </details>
                )}
              </div>
            </div>
          ))
        )}
      </div>
    </>
  );
}
