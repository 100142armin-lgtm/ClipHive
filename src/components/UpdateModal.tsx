import { useState } from 'react';
import type { UpdateInfo, UpdateProgress } from '../types';

type Props = {
  info: UpdateInfo;
  progress: UpdateProgress | null;
  downloadedFile: string;
  onDownloaded: (file: string) => void;
  onClose: () => void;
};

export default function UpdateModal({ info, progress, downloadedFile, onDownloaded, onClose }: Props) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const sizeMB = info.assetSize ? `${(info.assetSize / (1024 * 1024)).toFixed(1)} MB` : '';

  const startOneClickUpgrade = async () => {
    setErr('');
    if (downloadedFile) {
      setBusy(true);
      try {
        await window.hive.installUpdate(downloadedFile);
      } catch (e: any) {
        setErr(String(e?.message || e));
        setBusy(false);
      }
      return;
    }
    if (!info.downloadUrl) {
      if (info.releaseUrl) window.hive.openUrl(info.releaseUrl);
      return;
    }
    setBusy(true);
    try {
      const r = await window.hive.downloadUpdate({
        downloadUrl: info.downloadUrl,
        assetName: info.assetName,
        version: info.latestVersion,
      });
      onDownloaded(r.file);
      // 下载完自动拉起新版安装向导并安全退出旧版，真正做到小白一键升级
      await window.hive.installUpdate(r.file);
    } catch (e: any) {
      setErr(String(e?.message || e));
      setBusy(false);
    }
  };

  return (
    <div
      style={{
        position: 'fixed', inset: 0, zIndex: 1200,
        background: 'rgba(15, 23, 42, .52)', backdropFilter: 'blur(4px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.2rem',
      }}
      onClick={() => { if (!busy) onClose(); }}
    >
      <div
        className="card"
        style={{ width: 'min(34rem, 96vw)', padding: '1.3rem 1.4rem', boxShadow: '0 24px 60px rgba(0,0,0,.28)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: '.6rem' }}>
          <div className="row" style={{ gap: '.5rem' }}>
            <span style={{ fontSize: '1.35rem' }}>✨</span>
            <div>
              <h3 style={{ margin: 0 }}>发现 ClipHive 影巢新版本</h3>
              <div className="muted" style={{ fontSize: '.85rem' }}>
                当前 v{info.currentVersion} → 最新 <b style={{ color: 'var(--accent)' }}>v{info.latestVersion}</b>
                {sizeMB ? ` · 安装包约 ${sizeMB}` : ''}
              </div>
            </div>
          </div>
          {!busy && <button className="btn ghost sm" onClick={onClose}>稍后再说</button>}
        </div>

        <div
          style={{
            marginTop: '.75rem', padding: '.75rem .9rem', borderRadius: '.65rem',
            background: 'var(--bg)', border: '1px solid var(--line)',
            maxHeight: '13rem', overflowY: 'auto', fontSize: '.9rem', lineHeight: 1.6, whiteSpace: 'pre-wrap',
          }}
        >
          {info.releaseNotes || '包含最新功能增强与稳定性修复，建议团队全员升级到最新版。'}
        </div>

        <div className="note-box ok-t" style={{ marginTop: '.75rem', fontSize: '.84rem' }}>
          🛡️ <b>安心升级保障</b>：一键更新会自动保留你的全部队员账号登录态、API Key、云盘授权与本地成片数据，升级完成后打开即用。
        </div>

        {progress && (progress.stage === 'downloading' || busy) && (
          <div style={{ marginTop: '.85rem' }}>
            <div className="row" style={{ justifyContent: 'space-between', fontSize: '.84rem', marginBottom: '.3rem' }}>
              <span>{progress.stage === 'ready' ? '✅ 下载完成，正在启动新版安装程序…' : `⬇️ 正在下载新版安装包… ${progress.percent}%`}</span>
              <span className="muted">
                {progress.downloadedMB} MB{progress.totalMB > 0 ? ` / ${progress.totalMB} MB` : ''}
                {progress.speedMBs > 0 ? ` · ${progress.speedMBs} MB/s` : ''}
              </span>
            </div>
            <div style={{ height: '.55rem', borderRadius: 99, background: 'var(--line)', overflow: 'hidden' }}>
              <div
                style={{
                  width: `${Math.max(4, progress.percent)}%`,
                  height: '100%',
                  background: 'var(--accent)',
                  transition: 'width .2s ease',
                }}
              />
            </div>
          </div>
        )}

        {err && <div className="note-box bad-t" style={{ marginTop: '.7rem', fontSize: '.85rem' }}>❌ {err}</div>}

        <div className="row" style={{ marginTop: '1rem', gap: '.6rem', justifyContent: 'flex-end' }}>
          {info.releaseUrl && (
            <button className="btn ghost sm" disabled={busy} onClick={() => window.hive.openUrl(info.releaseUrl!)}>
              🌐 查看发布页
            </button>
          )}
          <button className="btn" disabled={busy} onClick={startOneClickUpgrade} style={{ minWidth: '12rem' }}>
            {busy
              ? '⏳ 正在自动下载并升级…'
              : downloadedFile
                ? '🚀 立即安装新版并重启'
                : info.downloadUrl
                  ? '⚡ 一键下载并安装新版'
                  : '🌐 前往下载新版'}
          </button>
        </div>
      </div>
    </div>
  );
}
