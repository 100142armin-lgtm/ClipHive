import { useEffect, useState } from 'react';
import type { AppState } from '../types';

/** 谷歌云盘授权配置（一次性配置项，放在「设置」页）：授权 JSON / 一键登录 / 云端文件夹 ID / 本地备份目录 */
export default function CloudAuthCard({ s }: { s: AppState }) {
  const g = s.settings.gdrive;
  const [folderInput, setFolderInput] = useState<string>(g?.folderId || '');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (g?.folderId && !folderInput) setFolderInput(g.folderId);
  }, [g?.folderId]);

  const pickJson = async () => {
    setMsg('');
    try {
      const res = await window.hive.gdrivePickJson();
      if (res && res.ok) {
        setMsg(res.mode === 'oauth'
          ? '✅ 已识别为 OAuth 个人客户端 JSON！请点下方「一键授权登录谷歌账号」完成授权。'
          : `✅ 已导入服务账号 JSON！请把云盘文件夹共享给：${res.email}（设为编辑者）`);
      }
    } catch (e: unknown) {
      setMsg('❌ 导入失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const auth = async () => {
    setBusy(true);
    setMsg('🌐 已在系统浏览器打开 Google 授权页，请点击「允许」…');
    try {
      const res = await window.hive.gdriveAuth();
      setMsg(`✅ 授权成功（${res.email}）！填好文件夹 ID 后点「测试连通」即可。`);
    } catch (e: unknown) {
      setMsg('❌ 授权失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    if (!g?.hasKey) { setMsg('⚠️ 请先导入 Google 授权 JSON'); return; }
    if (!folderInput.trim()) { setMsg('⚠️ 请先粘贴云端文件夹 ID 或链接'); return; }
    setBusy(true);
    setMsg('正在连接 Google Drive 验证权限…');
    try {
      const saved = await window.hive.gdriveSetFolder(folderInput);
      if (saved.folderId) setFolderInput(saved.folderId);
      const res = await window.hive.gdriveTest();
      setMsg(`✅ 连通成功！云端文件夹：「${res.name}」，成片出炉将自动直传。`);
    } catch (e: unknown) {
      setMsg('❌ 测试失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const pickLocal = async () => {
    const dir = await window.hive.pickCloudFolder();
    if (dir) setMsg(`✅ 已绑定本地备份目录：${dir}`);
  };

  const cloudOk = !!g?.hasKey && !!g?.folderId && (g.mode !== 'oauth' || !!g.authorized);

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column' }}>
      <div className="card-head">
        <h3>☁️ 谷歌云盘授权</h3>
        <span className={`tag ${cloudOk ? 't-approved' : g?.hasKey ? 't-review' : 't-queued'}`}>
          {cloudOk ? '● 自动直传就绪' : g?.hasKey ? '待完成授权/文件夹' : '未配置'}
        </span>
      </div>
      <p className="muted" style={{ marginTop: 0 }}>一次配置，成片合成完毕自动直传云盘；手动上传与进度请到底部「交付中心」。</p>

      <div className={`auth-state ${g?.hasKey ? (g.mode === 'oauth' && !g.authorized ? 'warn' : 'ok') : ''}`}>
        {!g?.hasKey && <span className="muted">尚未导入授权文件（个人 Gmail 推荐 OAuth 客户端 JSON）</span>}
        {g?.hasKey && g.mode === 'oauth' && (
          <>
            <b className={g.authorized ? 'ok-t' : 'bad-t'}>{g.authorized ? '✅ OAuth 个人云盘已授权' : '⚠️ 已导入 JSON，待登录授权'}</b>
            {g.email && <span className="muted">{g.email}</span>}
          </>
        )}
        {g?.hasKey && g.mode !== 'oauth' && (
          <>
            <b className="ok-t">✅ 已加载服务账号 JSON</b>
            <span className="muted">{g.email}</span>
          </>
        )}
      </div>

      <div className="row" style={{ marginTop: '.7rem' }}>
        <button className="btn ghost sm" onClick={pickJson}>🔑 {g?.hasKey ? '更换授权 JSON' : '导入授权 JSON'}</button>
        {g?.hasKey && g.mode === 'oauth' && (
          <button className={`btn ${g.authorized ? 'ghost' : 'ok'} sm`} disabled={busy} onClick={auth}>
            {g.authorized ? '🔄 重新授权' : '🔓 一键授权登录'}
          </button>
        )}
        {g?.hasKey && g.mode !== 'oauth' && g.email && (
          <button className="btn ghost sm" onClick={() => { window.hive.copy(g.email || ''); setMsg('📋 已复制服务账号邮箱'); }}>复制邮箱</button>
        )}
        {g?.hasKey && <button className="btn ghost sm" onClick={() => { window.hive.gdriveClear(); setFolderInput(''); setMsg('已清除云盘授权配置'); }}>清除</button>}
      </div>

      <label>云端文件夹 ID 或链接</label>
      <div className="row" style={{ flexWrap: 'nowrap' }}>
        <input value={folderInput} onChange={(e) => setFolderInput(e.target.value)} onBlur={() => folderInput.trim() && window.hive.gdriveSetFolder(folderInput)} placeholder="粘贴 Google 云盘文件夹链接或 ID" />
        <button className="btn sm" style={{ whiteSpace: 'nowrap' }} disabled={busy} onClick={test}>测试连通</button>
      </div>

      <label>本地备份目录（可选）</label>
      <div className="row" style={{ flexWrap: 'nowrap' }}>
        <div className="path-chip" title={s.settings.cloudFolder || ''}>{s.settings.cloudFolder || '未设置：成片将额外复制一份到该目录（如 Google Drive 桌面端同步盘）'}</div>
        <button className="btn ghost sm" style={{ whiteSpace: 'nowrap' }} onClick={pickLocal}>📁 选择</button>
      </div>

      {msg && <div className="note-box">{msg}</div>}
    </div>
  );
}
