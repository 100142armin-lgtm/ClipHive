import { useEffect, useState } from 'react';
import type { AppState } from '../types';
import { formatDuration, getProjectTimingSummary } from '../utils/time';

type Prog = { active: boolean; fileIndex?: number; totalFiles?: number; fileName?: string; filePercent?: number; overallPercent?: number; speedMBs?: number; etaSec?: number | null };
type Cache = { totalFiles: number; totalMB: number; cleanableFiles: number; cleanableMB: number; browserCacheFiles?: number; browserCacheMB?: number; orphanCount?: number; exportsFiles?: number; exportsMB?: number; dataDir?: string };
type MergeItem = { key: string; name: string; file: string; source: 'project' | 'local' };

const formatEta = (sec?: number | null) => {
  if (sec === null || sec === undefined || sec < 0) return '计算中…';
  if (sec < 60) return `约 ${sec} 秒`;
  return `约 ${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
};

/** 交付中心：成片 → 云盘上传 → 本地素材清理 */
export default function Delivery({ s, goSettings }: { s: AppState; goSettings: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [cacheMsg, setCacheMsg] = useState('');
  const [copiedId, setCopiedId] = useState<string>('');
  const [composingId, setComposingId] = useState<string>('');
  const [listMsg, setListMsg] = useState('');
  const [mergeList, setMergeList] = useState<MergeItem[]>([]);
  const [mergeTitle, setMergeTitle] = useState('');
  const [mergeUpload, setMergeUpload] = useState(true);
  const [merging, setMerging] = useState(false);
  const [mergeMsg, setMergeMsg] = useState('');
  const [prog, setProg] = useState<Prog | null>(null);
  const [cache, setCache] = useState<Cache | null>(null);
  const g = s.settings.gdrive;
  const cloudReady = !!g?.hasKey && !!g?.folderId && (g.mode !== 'oauth' || !!g.authorized);

  const finished = s.projects.filter((p) => p.finalFile && p.finalFile !== 'composing');
  const uploaded = finished.filter((p) => p.cloudLink).length;

  const toggleProjectInMerge = (p: AppState['projects'][number]) => {
    const key = `prj:${p.id}`;
    setMergeList((prev) =>
      prev.some((x) => x.key === key)
        ? prev.filter((x) => x.key !== key)
        : [...prev, { key, name: p.title, file: p.finalFile as string, source: 'project' }]
    );
  };

  const addLocalToMerge = async () => {
    const picked = await window.hive.pickLocalVideos();
    if (!picked || !picked.length) return;
    setMergeList((prev) => [
      ...prev,
      ...picked.map((x, idx) => ({ key: `loc:${Date.now()}_${idx}_${x.path}`, name: x.name, file: x.path, source: 'local' as const })),
    ]);
    setMergeMsg('');
  };

  const moveMergeItem = (idx: number, dir: -1 | 1) => {
    setMergeList((prev) => {
      const next = [...prev];
      const target = idx + dir;
      if (target < 0 || target >= next.length) return prev;
      [next[idx], next[target]] = [next[target], next[idx]];
      return next;
    });
  };

  const doMerge = async () => {
    if (mergeList.length < 2) { setMergeMsg('⚠️ 请至少勾选或添加 2 段视频再合并'); return; }
    setMerging(true);
    setMergeMsg(`正在用 FFmpeg 智能归一化合并 ${mergeList.length} 段视频（自动统一画幅、帧率与音轨）…`);
    try {
      const res = await window.hive.mergeVideos({
        files: mergeList.map((x) => x.file),
        title: mergeTitle.trim() || `合成成片_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`,
        autoUpload: mergeUpload && cloudReady,
      });
      setMergeMsg(`✅ 合成完成：「${res.title}」（${res.count} 段无缝拼成 1 条 MP4${res.cloudLink ? '，并已自动上传谷歌云盘' : '，已加入下方成片清单'}）`);
      setMergeList([]);
      setMergeTitle('');
    } catch (e: unknown) {
      setMergeMsg('❌ 合成失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setMerging(false);
    }
  };

  const refreshCache = () => { window.hive.cacheStats().then(setCache).catch(() => {}); };
  useEffect(() => { refreshCache(); }, [s.projects.length]);
  useEffect(() => window.hive.onUploadProgress((p) => setProg(p.active ? p : null)), []);

  const uploadLocal = async () => {
    if (!cloudReady) { setMsg('⚠️ 请先到「设置 → 谷歌云盘授权」完成授权并填写文件夹 ID'); return; }
    setBusy(true); setMsg('请选择要上传的本地视频…');
    try {
      const res = await window.hive.gdriveUploadLocal();
      setMsg(res ? `✅ 已成功直传 ${res.count} 个视频：${res.files.map((f) => f.name).join('、')}` : '已取消选择');
    } catch (e: unknown) {
      setMsg('❌ 直传失败：' + (e instanceof Error ? e.message : String(e)));
    } finally { setBusy(false); }
  };

  const syncNow = async () => {
    setBusy(true); setMsg('正在检查并上传成片…');
    try {
      const res = await window.hive.syncCloud();
      if (!res.ok) setMsg(`⚠️ ${res.error}`);
      else if (res.count === 0) setMsg('ℹ️ 当前没有待上传的最终成片');
      else setMsg(`✅ 已上传/同步 ${res.count} 条成片到：${res.cloudFolder}`);
    } catch (e: unknown) {
      setMsg('❌ 上传失败：' + (e instanceof Error ? e.message : String(e)));
    } finally { setBusy(false); }
  };

  const clean = async (includeExports = false) => {
    if (includeExports && !confirm('确认连同本地 exports/ 文件夹里的全部历史成片与单镜素材包一并清空吗？\n（删除后无法恢复，请确保需要的视频已经拷走或上传云盘）')) {
      return;
    }
    setBusy(true);
    try {
      const res = await window.hive.cacheClean({ includeExports, includeBrowserCache: true });
      setCacheMsg(includeExports
        ? `🧹 已彻底清空缓存、浏览器冗余缓存与 exports 成片：共删除 ${res.deletedFiles} 个文件，释放 ${res.freedMB} MB（所有账号登录态完整保留）`
        : `🧹 已清理 ${res.deletedFiles} 个中间与浏览器冗余缓存，释放 ${res.freedMB} MB（成片与所有账号登录态完整保留）`);
      refreshCache();
    } catch (e: unknown) {
      setCacheMsg('❌ 清理失败：' + (e instanceof Error ? e.message : String(e)));
    } finally { setBusy(false); }
  };

  const autoUpload = s.settings.autoUploadCloud !== false;

  return (
    <>
      <div className="page-head">
        <h2>交付中心 <span className="muted">（本地成片 · 云盘上传 · 素材清理）</span></h2>
        <div className="row" style={{ gap: '.45rem' }}>
          <button className="btn ghost sm" onClick={() => window.hive.openCacheDir('__cloud__')}>📂 打开成片文件夹</button>
          <button className="btn ghost sm" onClick={() => window.hive.openCacheDir('assets')}>🎞️ 打开单镜素材夹</button>
        </div>
      </div>

      <div className="grid g3" style={{ marginBottom: '1rem' }}>
        <div className="card stat"><div className="muted">已出成片</div><div className="big">{finished.length}</div></div>
        <div className="card stat"><div className="muted">已上传云盘</div><div className="big">{uploaded}<small> / {finished.length}</small></div></div>
        <div className="card stat">
          <div className="muted">交付模式</div>
          <div style={{ marginTop: '.35rem' }}>
            {!cloudReady ? (
              <span className="tag t-review">未授权云盘 · 仅存本地</span>
            ) : autoUpload ? (
              <span className="tag t-approved">☁️ 合成后自动上传云盘</span>
            ) : (
              <span className="tag t-running">💾 仅存本地（手动点上传）</span>
            )}
          </div>
          {!cloudReady && <button className="btn ghost sm" style={{ marginTop: '.5rem' }} onClick={goSettings}>去设置授权 →</button>}
        </div>
      </div>

      <div className="grid g2-wide">
        <div className="card">
          <div className="card-head">
            <h3>☁️ 谷歌云盘与本地成片</h3>
            {cloudReady && (
              <label className={`toggle-pill ${autoUpload ? 'on' : ''}`} style={{ padding: '.22rem .55rem', fontSize: '.78rem' }}>
                <input type="checkbox" checked={autoUpload} onChange={(e) => window.hive.setSettings({ autoUploadCloud: e.target.checked })} />
                <span>{autoUpload ? '自动上传：开' : '自动上传：关（仅存本地）'}</span>
              </label>
            )}
          </div>
          <div className="row">
            <button className="btn sm" disabled={busy} onClick={uploadLocal}>📤 选本地视频直传</button>
            <button className="btn ghost sm" disabled={busy} onClick={syncNow}>☁️ 补传未上云成片</button>
            <button className="btn ghost sm" onClick={() => window.hive.openCacheDir('__cloud__')}>📂 打开本地成片目录</button>
          </div>
          <p className="muted" style={{ marginBottom: 0 }}>
            {s.settings.cloudFolder
              ? `本地成片目录：${s.settings.cloudFolder}（同时保留在软件 exports 目录）；关闭上方「自动上传」后成片将只留在本地，满意再点「补传」。`
              : '关闭「自动上传」后成片只留在本地 exports 目录，需要时再点「补传未上云成片」或「选本地视频直传」。'}
          </p>

          {prog && prog.active && (
            <div className="prog-box">
              <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap' }}>
                <b style={{ color: 'var(--accent)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>📤 ({prog.fileIndex}/{prog.totalFiles}) {prog.fileName}</b>
                <b>{prog.overallPercent ?? 0}%</b>
              </div>
              <div className="bar" style={{ margin: '.4rem 0' }}><i style={{ width: `${prog.overallPercent ?? 0}%`, transition: 'width .2s' }} /></div>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span className="muted">当前文件 {prog.filePercent ?? 0}% · {prog.speedMBs ?? 0} MB/s</span>
                <span className="muted">剩余 {formatEta(prog.etaSec)}</span>
              </div>
            </div>
          )}
          {msg && <div className="note-box">{msg}</div>}
        </div>

        <div className="card">
          <h3>🧹 本地缓存与磁盘瘦身（保登录态）</h3>
          <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: '.4rem', fontSize: '.86rem' }}>
            <span className="muted">业务缓存 <b>{cache?.totalMB ?? '…'} MB</b>（可清 <b style={{ color: 'var(--accent)' }}>{cache?.cleanableMB ?? '…'} MB</b>）</span>
            <span className="muted">浏览器冗余缓存 <b style={{ color: (cache?.browserCacheMB || 0) > 300 ? 'var(--warn)' : 'var(--accent)' }}>{cache?.browserCacheMB ?? '…'} MB</b></span>
            <span className="muted">成片目录 exports <b>{cache?.exportsMB ?? '0'} MB</b>（{cache?.exportsFiles ?? 0} 个）</span>
          </div>
          {cache?.dataDir && <div className="path-chip" style={{ margin: '.5rem 0' }} title={cache.dataDir}>{cache.dataDir}</div>}
          <label className="check-row">
            <input type="checkbox" checked={!!s.settings.autoCleanAssets} onChange={(e) => window.hive.setSettings({ autoCleanAssets: e.target.checked })} />
            成片合成后自动清理下载素材与中间片段（每次启动也会自动保洁超 200MB 的浏览器缓存与超 7 天旧日志）
          </label>
          <div className="row" style={{ marginTop: '.6rem', flexWrap: 'wrap', gap: '.4rem' }}>
            <button className="btn ghost sm" onClick={() => window.hive.openCacheDir('assets')}>📂 打开中间缓存</button>
            <button className="btn ghost sm" onClick={() => window.hive.openCacheDir('exports')}>📂 打开 exports 成片</button>
            <button className="btn bad sm" disabled={busy} onClick={() => clean(false)}>🗑️ 一键清缓存（保成片/保登录）</button>
            <button className="btn ghost sm" style={{ borderColor: 'var(--bad)', color: 'var(--bad)' }} disabled={busy} onClick={() => clean(true)}>🧹 清缓存+exports</button>
          </div>
          {cacheMsg && <div className="note-box">{cacheMsg}</div>}
        </div>
      </div>

      {/* ✂️ 多片段拼接成片工作台 */}
      {(mergeList.length > 0 || mergeMsg) && (
        <div className="card glow" style={{ marginTop: '1rem' }}>
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: '.55rem' }}>
            <h3 style={{ margin: 0 }}>✂️ 多片段拼接成片（已选 {mergeList.length} 段 · 自动统一画幅/帧率/音轨）</h3>
            <div className="row" style={{ gap: '.35rem' }}>
              <button className="btn ghost sm" disabled={merging} onClick={addLocalToMerge}>＋ 添加本地视频</button>
              {mergeList.length > 0 && (
                <button className="btn ghost sm" disabled={merging} onClick={() => setMergeList([])}>清空已选</button>
              )}
            </div>
          </div>

          {mergeList.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '.35rem', marginBottom: '.7rem' }}>
              {mergeList.map((item, idx) => (
                <div key={item.key} className="row" style={{ padding: '.38rem .6rem', borderRadius: '.55rem', background: 'var(--surface)', border: '1px solid var(--line)', justifyContent: 'space-between', flexWrap: 'nowrap' }}>
                  <div className="row" style={{ gap: '.45rem', minWidth: 0, flex: 1, flexWrap: 'nowrap' }}>
                    <span className="tag t-running">第 {idx + 1} 段</span>
                    <b style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '.88rem' }} title={item.file}>{item.name}</b>
                    <span className="muted" style={{ fontSize: '.74rem', whiteSpace: 'nowrap' }}>{item.source === 'local' ? '本地文件' : '已出成片'}</span>
                  </div>
                  <div className="row" style={{ gap: '.25rem', flexWrap: 'nowrap' }}>
                    <button className="btn ghost sm" style={{ padding: '.15rem .45rem' }} disabled={idx === 0 || merging} title="上移" onClick={() => moveMergeItem(idx, -1)}>↑</button>
                    <button className="btn ghost sm" style={{ padding: '.15rem .45rem' }} disabled={idx === mergeList.length - 1 || merging} title="下移" onClick={() => moveMergeItem(idx, 1)}>↓</button>
                    <button className="btn ghost sm" style={{ padding: '.15rem .45rem' }} disabled={merging} title="移除" onClick={() => setMergeList((prev) => prev.filter((x) => x.key !== item.key))}>✕</button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {mergeList.length > 0 && (
            <div className="row" style={{ gap: '.6rem', alignItems: 'center' }}>
              <input
                value={mergeTitle}
                onChange={(e) => setMergeTitle(e.target.value)}
                placeholder="输入合成后的成片名称（例：母子反应镜头完整版）"
                style={{ flex: 1, minWidth: '14rem' }}
                disabled={merging}
              />
              {cloudReady && (
                <label className="check-row" style={{ margin: 0, whiteSpace: 'nowrap' }}>
                  <input type="checkbox" checked={mergeUpload} onChange={(e) => setMergeUpload(e.target.checked)} disabled={merging} />
                  合并后自动传云盘
                </label>
              )}
              <button className="btn" disabled={merging || mergeList.length < 2} onClick={doMerge}>
                {merging ? '⏳ 正在合成中…' : `🎬 一键合成完整视频（${mergeList.length} 段）`}
              </button>
            </div>
          )}
          {mergeMsg && <div className="note-box">{mergeMsg}</div>}
        </div>
      )}

      <div className="card" style={{ marginTop: '1rem' }}>
        <div className="row" style={{ justifyContent: 'space-between', marginBottom: '.55rem' }}>
          <div className="row" style={{ gap: '.6rem' }}>
            <h3 style={{ margin: 0 }}>🎞️ 成片清单</h3>
            <span className="muted" style={{ fontSize: '.8rem' }}>（勾选左侧复选框即可把多条短片拼成 1 条长片）</span>
          </div>
          <div className="row" style={{ gap: '.4rem' }}>
            {listMsg && <span className="ok-t" style={{ fontSize: '.85rem' }}>{listMsg}</span>}
            {finished.length >= 2 && (
              <button
                className="btn ghost sm"
                onClick={() => {
                  const all = finished.map((p) => ({ key: `prj:${p.id}`, name: p.title, file: p.finalFile as string, source: 'project' as const }));
                  setMergeList(all);
                  setMergeMsg('');
                }}
              >
                ☑️ 全选加入拼接
              </button>
            )}
            <button className="btn ghost sm" onClick={addLocalToMerge}>📂 选本地视频拼接</button>
          </div>
        </div>
        {finished.length === 0 && <div className="muted">暂无成片。所有分镜质检通过后会自动合成 MP4，或点右上角「📂 选本地视频拼接」直接合并硬盘里的短片。</div>}
        {finished.map((p) => {
          const pickedIdx = mergeList.findIndex((x) => x.key === `prj:${p.id}`);
          return (
          <div key={p.id} className="done-row">
            <input
              type="checkbox"
              style={{ width: 'auto', cursor: 'pointer' }}
              checked={pickedIdx >= 0}
              title="勾选加入多段拼接"
              onChange={() => toggleProjectInMerge(p)}
            />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="row" style={{ gap: '.4rem', flexWrap: 'nowrap' }}>
                {p.platform === 'merge' && <span className="tag t-running">✂️ 合并长片</span>}
                {p.deliveryMode === 'clips_only' && <span className="tag t-review">🎞️ 单镜素材包 ({p.exportedFiles?.length || p.shots.length} 镜)</span>}
                {(p.deliveryMode === 'image_only' || p.imageOnly) && <span className="tag t-running">🖼️ 首帧图包 ({p.exportedFiles?.length || p.shots.length} 张)</span>}
                {pickedIdx >= 0 && <span className="tag t-approved">第 {pickedIdx + 1} 段</span>}
                <b style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={p.title}>{p.title}</b>
                {(() => {
                  const pt = getProjectTimingSummary(p);
                  if (!pt.totalMs && !pt.composeMs) return null;
                  return (
                    <span className="muted" style={{ fontSize: '.74rem', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }} title={pt.range ? `本机时间 ${pt.range}` : undefined}>
                      ⏱ {pt.totalMs ? `全程 ${formatDuration(pt.totalMs)}` : ''}{pt.composeMs ? `${pt.totalMs ? ' · ' : ''}拼片 ${formatDuration(pt.composeMs)}` : ''}
                    </span>
                  );
                })()}
              </div>
              {p.cloudError && <span className="bad-t" style={{ fontSize: '.82rem' }}>{p.cloudError}</span>}
            </div>
            {p.cloudLink ? <span className="tag t-approved">已上云</span> : <span className="tag t-queued">{p.deliveryMode === 'clips_only' ? '单镜已归档' : '未上云'}</span>}
            <button className="btn ghost sm" onClick={() => window.hive.reveal((p.exportedDir || p.finalFile) as string)}>
              {p.exportedDir ? '📂 打开素材夹' : '📂 本地原片'}
            </button>
            {p.deliveryMode === 'clips_only' && (
              <button
                className="btn sm"
                disabled={composingId === p.id}
                title="临时决定不进剪映？一键把这套单镜原片合成为完整成片 MP4"
                onClick={async () => {
                  setComposingId(p.id);
                  setListMsg(`⏳ 正在为「${p.title}」一键补拼完整成片…`);
                  try {
                    const r = await window.hive.composeProjectNow(p.id);
                    setListMsg(r.ok ? `✅ 「${p.title}」已补拼合成完整 MP4 成片！` : `⚠️ 补拼失败：${r.error || '未知错误'}`);
                  } finally {
                    setComposingId('');
                  }
                }}
              >
                {composingId === p.id ? '⏳ 拼片中…' : '⚡ 一键补拼成片'}
              </button>
            )}
            {p.burnedVideoFile && (
              <button className="btn ghost sm" title="打开硬烧录字幕版 MP4" onClick={() => window.hive.reveal(p.burnedVideoFile as string)}>
                🎬 字幕版
              </button>
            )}
            {p.subtitleFile && (
              <button className="btn ghost sm" title="打开同步外挂 .srt 字幕文件" onClick={() => window.hive.reveal(p.subtitleFile as string)}>
                📝 .srt
              </button>
            )}
            {p.cloudLink && (
              <button className="btn ghost sm" onClick={() => window.hive.openUrl(p.cloudLink as string)}>
                🌐 打开链接
              </button>
            )}
            {p.cloudLink && (
              <button
                className={`btn ${copiedId === p.id ? 'ok' : 'ghost'} sm`}
                onClick={async () => {
                  await window.hive.copy(p.cloudLink as string);
                  setCopiedId(p.id);
                  setListMsg(`✅ 已复制「${p.title}」的谷歌云盘链接`);
                  setTimeout(() => setCopiedId((cur) => (cur === p.id ? '' : cur)), 2000);
                }}
              >
                {copiedId === p.id ? '✅ 已复制' : '🔗 复制链接'}
              </button>
            )}
            <button
              className="btn ghost sm"
              title="从清单移除此项目"
              onClick={() => confirm(`从清单中删除「${p.title}」？`) && window.hive.removeProject(p.id)}
            >
              🗑️
            </button>
          </div>
          );
        })}
      </div>
    </>
  );
}
