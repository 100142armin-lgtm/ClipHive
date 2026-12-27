import { memo, useEffect, useState } from 'react';
import type { AppState, Project, Shot } from '../types';
import { formatClockRange, formatDuration, formatLiveClock, getProjectTimingSummary, getShotTimingSummary } from '../utils/time';

/** 独立秒表组件：仅自身每秒刷新，绝不触发父组件与 <video> 播放器重渲染 */
function LiveElapsed({ since, prefix = '已耗时' }: { since?: number; prefix?: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!since) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [since]);
  if (!since) return null;
  return <span className="tag t-running" style={{ fontVariantNumeric: 'tabular-nums' }}>⏱ {prefix} {formatLiveClock(now - since)}</span>;
}

const fileUrl = (p: string) => 'file:///' + p.replace(/\\/g, '/');
const isVideoFile = (p: string) => /\.(?:mp4|webm|mov)$/i.test(p || '');

type ZoomTarget = { src: string; title: string; isVideo: boolean };

/** 独立顶层且 memo 化的播放器组件：避免父组件刷新或打字时反复卸载重建 <video> 导致屏幕剧烈闪烁 */
const ShotPreview = memo(function ShotPreview({
  file,
  stage,
  versionNum,
  poster,
  gridFile,
  title,
  shotIndex,
  onZoom,
}: {
  file: string;
  stage: 'image' | 'video' | '';
  versionNum: number;
  poster?: string;
  gridFile?: string;
  title: string;
  shotIndex: number;
  onZoom: (z: ZoomTarget) => void;
}) {
  if (!file) return <div className="thumb" style={{ width: '16rem', height: '12rem' }}>无产出</div>;
  const src = fileUrl(file);
  if (stage === 'video' && isVideoFile(file)) {
    return (
      <div style={{ width: '16rem', display: 'flex', flexDirection: 'column', gap: '.45rem' }}>
        <video
          src={src}
          poster={poster ? fileUrl(poster) : undefined}
          controls
          playsInline
          preload="metadata"
          style={{ width: '100%', maxHeight: '18rem', borderRadius: '.7rem', background: '#000', border: '1px solid var(--line)' }}
        />
        <div className="row" style={{ gap: '.35rem' }}>
          <button className="btn ghost sm" style={{ flex: 1 }} onClick={() => onZoom({ src, title: `${title} · 镜头 ${shotIndex}`, isVideo: true })}>🔍 放大</button>
          {gridFile && (
            <button
              className="btn ghost sm"
              style={{ flex: 1 }}
              title="左上=基准人物原图，其余三格=视频早中晚三帧，一秒看是否变脸"
              onClick={() => onZoom({ src: fileUrl(gridFile), title: `${title} · 镜头 ${shotIndex}（四宫格看脸对比：左上=基准原图，其余三格=视频采样帧）`, isVideo: false })}
            >
              🖼️ 四宫格
            </button>
          )}
          <button className="btn ghost sm" style={{ flex: 1 }} onClick={() => window.hive.reveal(file)}>📂 目录</button>
        </div>
      </div>
    );
  }
  if (stage === 'image') {
    return (
      <div style={{ width: '16rem', display: 'flex', flexDirection: 'column', gap: '.45rem' }}>
        <img
          src={src}
          style={{ width: '100%', maxHeight: '14rem', objectFit: 'cover', borderRadius: '.7rem', border: '1px solid var(--line)', cursor: 'pointer' }}
          onClick={() => onZoom({ src, title: `${title} · 镜头 ${shotIndex}`, isVideo: false })}
        />
        <button className="btn ghost sm" onClick={() => window.hive.reveal(file)}>📂 打开文件夹</button>
      </div>
    );
  }
  return (
    <div className="thumb" style={{ width: '16rem', height: '10rem', cursor: 'pointer' }} onClick={() => window.hive.reveal(file)}>
      🎬 演示视频 v{versionNum}<br />点击打开所在文件夹
    </div>
  );
});

type RefOption = { label: string; file: string };

/** 收集同项目中可作为「以图锁图」参照的已出首帧图/尾帧图（供退回返工或分镜墙一键参照重画） */
function collectProjectRefOptions(p: Project, excludeShotId = ''): RefOption[] {
  const out: RefOption[] = [];
  const seen = new Set<string>();
  const add = (label: string, file?: string) => {
    const f = String(file || '').trim();
    if (!f || seen.has(f)) return;
    seen.add(f);
    out.push({ label, file: f });
  };
  for (const sh of [...(p.shots || [])].sort((a, b) => a.index - b.index)) {
    if (sh.id === excludeShotId) continue;
    const latestImg = [...(sh.versions || [])].reverse().find((v) => v.stage === 'image' && v.file)?.file;
    if (latestImg) add(`参照镜头 ${sh.index} 首帧图`, latestImg);
    else if (sh.sourceImage) add(`参照镜头 ${sh.index} 参考图`, sh.sourceImage);
    if (sh.tailFrameFile) add(`参照镜头 ${sh.index} 尾帧图`, sh.tailFrameFile);
  }
  return out;
}

/** 独立局部状态的退回修改建议框：打字只重渲染本输入框，支持选定「参照第 X 镜画面」真正传图重拍，绝不触碰整页 <video> */
function RejectNoteBox({ shotId, refOptions = [] }: { shotId: string; refOptions?: RefOption[] }) {
  const [text, setText] = useState('');
  const [refFile, setRefFile] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy) return;
    const c = text.trim();
    if (!c) {
      alert('请先在输入框写上修改建议（例如：和镜头1教堂场景一致、天使保持镜头5金甲长相），再点退回返工！');
      return;
    }
    setBusy(true);
    try {
      await window.hive.reject(shotId, c, refFile || undefined);
      setText('');
      setRefFile('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card" style={{ padding: '.65rem', background: 'var(--bg)' }}>
      <label style={{ margin: '0 0 .35rem', fontSize: '.85rem' }}>✏️ 写修改建议（AI 导演自动重写成正向英文词）</label>
      {refOptions.length > 0 && (
        <select
          value={refFile}
          onChange={(e) => setRefFile(e.target.value)}
          style={{ marginBottom: '.4rem', fontSize: '.78rem', padding: '.28rem .4rem' }}
          title="选定某一镜的高清图后，重拍时会真正把那张图上传给平台作为参考（彻底解决脸/场景不一致）"
        >
          <option value="">📎 参考图：沿用本镜原图（默认）</option>
          {refOptions.map((o) => <option key={o.file} value={o.file}>🖼️ {o.label}（以图锁图）</option>)}
        </select>
      )}
      <textarea
        style={{ minHeight: '4.5rem', fontSize: '.88rem' }}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="例：场景和镜头1教堂保持一致 / 天使长相和金甲保持和镜头5一致 / 动作更有爆发力"
      />
      <button className="btn bad sm" style={{ width: '100%', marginTop: '.45rem' }} disabled={busy} onClick={submit}>
        {busy ? '✨ AI 导演正在改写提示词…' : (refFile ? '↩ 携选定参照图退回重拍' : '↩ 带建议退回返工')}
      </button>
    </div>
  );
}

/** 首帧定妆分镜墙单张卡片：横向网格并排对照，0积分免费刷图，支持直接选「参照镜头X重画」 */
function StoryboardWallCard({
  p,
  x,
  refOptions,
  onZoom,
  onEdit,
}: {
  p: Project;
  x: Shot;
  refOptions: RefOption[];
  onZoom: (z: ZoomTarget) => void;
  onEdit: () => void;
}) {
  const [redrawOpen, setRedrawOpen] = useState(false);
  const [note, setNote] = useState('');
  const [refFile, setRefFile] = useState(() => refOptions[0]?.file || '');
  const [busy, setBusy] = useState(false);

  const imgVer = [...(x.versions || [])].reverse().find((v) => v.stage === 'image' && v.file);
  const imgFile = imgVer?.file || x.sourceImage || '';
  const isWaitingAnchor = x.stage === 'image' && x.status === 'queued' && x.index > 1 && !x.sourceImage && p.withImage && !p.imageOnly;
  const qc = x.aiQc;

  const doRedraw = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const fb = note.trim() || (refFile ? '严格参照选定参考图保持人物五官、服装、教堂建筑与光线色调高度一致' : '重新生成更具电影张力与一致性的首帧构图');
      await window.hive.reject(x.id, fb, refFile || undefined);
      setNote('');
      setRedrawOpen(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="card"
      style={{
        padding: '.6rem',
        display: 'flex',
        flexDirection: 'column',
        gap: '.42rem',
        background: 'var(--bg)',
        borderColor: x.status === 'failed' ? 'var(--bad)' : x.stage === 'video' ? 'var(--ok)' : undefined,
      }}
    >
      <div className="row" style={{ justifyContent: 'space-between', gap: '.25rem', flexWrap: 'nowrap' }}>
        <strong style={{ fontSize: '.86rem' }}>镜头 {x.index}</strong>
        <div className="row" style={{ gap: '.2rem', flexWrap: 'nowrap' }}>
          {x.stage === 'video' ? (
            <span className="tag t-approved" style={{ fontSize: '.7rem' }}>🎬 已转视频</span>
          ) : x.status === 'running' ? (
            <LiveElapsed since={x.startedAt} prefix="生图" />
          ) : isWaitingAnchor ? (
            <span className="tag t-queued" style={{ fontSize: '.68rem' }}>⏳ 等镜1定妆</span>
          ) : x.status === 'failed' ? (
            <span className="tag t-failed" style={{ fontSize: '.7rem' }}>失败</span>
          ) : x.status === 'review' ? (
            <span className="tag t-review" style={{ fontSize: '.7rem' }}>待确认</span>
          ) : (
            <span className="tag t-queued" style={{ fontSize: '.7rem' }}>{x.status === 'approved' ? '已出图' : '排队'}</span>
          )}
          {qc?.status === 'pass' && <span className="tag t-approved" style={{ fontSize: '.68rem' }}>{qc.score}/10</span>}
          {qc?.status === 'fail' && <span className="tag t-failed" style={{ fontSize: '.68rem' }}>{qc.score}/10</span>}
        </div>
      </div>

      {imgFile ? (
        <div style={{ position: 'relative' }}>
          <img
            src={fileUrl(imgFile)}
            alt={`镜头 ${x.index}`}
            style={{ width: '100%', aspectRatio: '9 / 14', objectFit: 'cover', borderRadius: '.55rem', border: '1px solid var(--line)', cursor: 'pointer', display: 'block', background: '#000' }}
            onClick={() => onZoom({ src: fileUrl(imgFile), title: `${p.title} · 镜头 ${x.index} 首帧图`, isVideo: false })}
          />
          {x.versions.filter((v) => v.stage === 'image').length > 1 && (
            <span className="tag t-running" style={{ position: 'absolute', top: '.35rem', right: '.35rem', fontSize: '.68rem' }}>
              v{x.versions.filter((v) => v.stage === 'image').length}
            </span>
          )}
        </div>
      ) : (
        <div
          className="thumb"
          style={{ width: '100%', aspectRatio: '9 / 14', fontSize: '.78rem', padding: '.6rem', textAlign: 'center' }}
        >
          {x.status === 'running' ? '🎨 正在免费生成首帧图…' : isWaitingAnchor ? '🔒 等待镜头 1 出图后\n自动继承人脸与场景参考' : '⏳ 等待排队生图'}
        </div>
      )}

      <div className="muted" style={{ fontSize: '.75rem', lineHeight: 1.4, maxHeight: '2.9rem', overflow: 'hidden' }} title={x.imagePrompt || x.voiceover}>
        {x.voiceover && x.voiceover !== '无' && x.voiceover !== '无。' ? x.voiceover : (x.imagePrompt || x.videoPrompt || '').slice(0, 72)}
      </div>

      {qc?.reason && qc.status === 'fail' && (
        <div className="bad-t" style={{ fontSize: '.73rem', lineHeight: 1.35 }}>⚠️ {qc.reason}</div>
      )}
      {x.status === 'failed' && x.lastError && (
        <div className="bad-t" style={{ fontSize: '.73rem', lineHeight: 1.35 }}>🚨 {x.lastError.slice(0, 90)}</div>
      )}

      <div className="row" style={{ gap: '.28rem', marginTop: 'auto', flexWrap: 'wrap' }}>
        {x.stage === 'image' && x.status === 'review' && (
          <button className="btn ok sm" style={{ flex: 1, fontSize: '.74rem', padding: '.22rem .35rem' }} title="锁定此首帧图并立即转入视频阶段" onClick={() => window.hive.approve(x.id)}>
            ✅ 单镜转片
          </button>
        )}
        {x.stage === 'image' && (x.status === 'review' || (x.imageOnly && x.status === 'approved')) && (
          <button
            className="btn ghost sm"
            style={{ flex: 1, fontSize: '.74rem', padding: '.22rem .35rem', borderColor: 'var(--accent)', color: 'var(--accent)' }}
            onClick={() => setRedrawOpen((v) => !v)}
          >
            🔁 参照重画
          </button>
        )}
        {x.status === 'failed' && (
          <button className="btn sm" style={{ flex: 1, fontSize: '.74rem', padding: '.22rem .35rem' }} onClick={() => window.hive.retry(x.id)}>
            🔁 重试
          </button>
        )}
        <button className="btn ghost sm" style={{ fontSize: '.74rem', padding: '.22rem .4rem' }} title="编辑本镜生图/视频提示词" onClick={onEdit}>✏️</button>
        {imgFile && (
          <button className="btn ghost sm" style={{ fontSize: '.74rem', padding: '.22rem .4rem' }} title="打开图片所在文件夹" onClick={() => window.hive.reveal(imgFile)}>📂</button>
        )}
      </div>

      {redrawOpen && (
        <div style={{ marginTop: '.2rem', padding: '.45rem', borderRadius: '.45rem', background: 'var(--surface)', border: '1px solid var(--line)', display: 'flex', flexDirection: 'column', gap: '.35rem' }}>
          {refOptions.length > 0 && (
            <select
              value={refFile}
              onChange={(e) => setRefFile(e.target.value)}
              style={{ fontSize: '.75rem', padding: '.22rem .32rem' }}
            >
              <option value="">不换参考图（仅改词重画）</option>
              {refOptions.map((o) => <option key={o.file} value={o.file}>🖼️ {o.label}</option>)}
            </select>
          )}
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="例：保持和镜头1同一座教堂和人脸，乌云更压迫"
            style={{ fontSize: '.75rem', padding: '.26rem .4rem' }}
          />
          <button className="btn sm" style={{ fontSize: '.74rem', padding: '.24rem' }} disabled={busy} onClick={doRedraw}>
            {busy ? '✨ 提交中…' : '🎨 立即 0 积分重画此首帧'}
          </button>
        </div>
      )}
    </div>
  );
}

/** 计算单个分镜的最新活跃时间（通过时间 > 更新时间 > 最新版本产出时间 > 开跑时间 > 项目创建时间），用于最新置顶排序 */
function shotSortTime(x: Shot, p: Project) {
  const lastVerAt = x.versions.length ? (x.versions[x.versions.length - 1].at || 0) : 0;
  const lastFbAt = x.feedback.length ? (x.feedback[x.feedback.length - 1].at || 0) : 0;
  return Math.max(x.approvedAt || 0, x.updatedAt || 0, lastVerAt, lastFbAt, x.startedAt || 0, p.createdAt || 0);
}

function groupByProject(entries: { p: Project; x: Shot }[]) {
  const map = new Map<string, { p: Project; shots: Shot[]; latestAt: number }>();
  for (const { p, x } of entries) {
    let g = map.get(p.id);
    if (!g) { g = { p, shots: [], latestAt: 0 }; map.set(p.id, g); }
    g.shots.push(x);
    const t = shotSortTime(x, p);
    if (t > g.latestAt) g.latestAt = t;
  }
  const groups = Array.from(map.values());
  for (const g of groups) {
    g.shots.sort((a, b) => (shotSortTime(b, g.p) - shotSortTime(a, g.p)) || (b.index - a.index));
  }
  groups.sort((a, b) => (b.latestAt - a.latestAt) || ((b.p.createdAt || 0) - (a.p.createdAt || 0)));
  return groups;
}

export default function Review({ s, goSettings }: { s: AppState; goSettings?: () => void }) {
  const [zoomed, setZoomed] = useState<ZoomTarget | null>(null);
  const [editing, setEditing] = useState<{ id: string; title: string; stage: 'image' | 'video'; voiceover: string; imagePrompt: string; videoPrompt: string; duration: string } | null>(null);
  const [viewTab, setViewTab] = useState<'all' | 'wall' | 'pending' | 'working' | 'approved'>('all');
  const [launchPlatByPrj, setLaunchPlatByPrj] = useState<Record<string, string>>({});
  const [wallMsg, setWallMsg] = useState('');
  const items = s.projects.flatMap((p) => p.shots.filter((x) => x.status === 'review' || x.status === 'failed').map((x) => ({ p, x })));
  const working = s.projects
    .flatMap((p) => p.shots.filter((x) => x.status === 'running' || (x.status === 'queued' && x.feedback.length > 0)).map((x) => ({ p, x })))
    .sort((a, b) => (shotSortTime(b.x, b.p) - shotSortTime(a.x, a.p)) || (b.x.index - a.x.index));
  const approved = s.projects.flatMap((p) => p.shots.filter((x) => x.status === 'approved').map((x) => ({ p, x })));
  const wallProjects = [...s.projects]
    .filter((p) => p.shots.some((sh) => sh.stage === 'image' || sh.versions.some((v) => v.stage === 'image' && v.file)))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const wallImageShotsCount = wallProjects.reduce((n, p) => n + p.shots.filter((sh) => sh.stage === 'image').length, 0);
  const accEmail = (id?: string | null) => s.accounts.find((a) => a.id === id)?.email || '';

  const row = (p: Project, x: Shot, allowReject: boolean) => {
    const latestV = x.versions[x.versions.length - 1];
    const gridFile = x.qcGridFile || latestV?.qcGridFile;
    const qc = x.aiQc;
    return (
      <div key={x.id} style={{ display: 'grid', gridTemplateColumns: '16rem 1fr 16rem', gap: '1.1rem', alignItems: 'start', padding: '1rem 0', borderBottom: '1px solid var(--line)' }}>
        <ShotPreview
          file={latestV?.file || ''}
          stage={latestV?.stage || ''}
          versionNum={latestV?.v || 0}
          poster={x.sourceImage}
          gridFile={gridFile}
          title={p.title}
          shotIndex={x.index}
          onZoom={setZoomed}
        />
        <div style={{ minWidth: 0 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '.3rem' }}>
            <b>{p.title}</b> · 镜头 {x.index} · {x.stage === 'image' ? '分镜图' : x.useTailFrame ? '尾帧续写视频' : '音画视频'}
            <span className={`tag t-${x.status}`}>{x.status === 'failed' ? '失败' : x.status === 'review' ? '待质检' : '已通过'}</span>
            {x.versions.length > 1 && <span className="tag t-running">🆕 返工新版 v{x.versions.length}</span>}
            {qc?.status === 'checking' && <span className="tag t-running">🧠 AI 视觉审片中…</span>}
            {qc?.status === 'checking' && qc.startedAt && <LiveElapsed since={qc.startedAt} prefix="审片" />}
            {qc?.status === 'pass' && <span className="tag t-approved" title={qc.reason}>✅ AI {qc.mode === 'image' ? '看图' : qc.mode === 'video' ? '看片' : '看图'} {qc.score ?? '-'}/10</span>}
            {qc?.status === 'fail' && <span className="tag t-failed" title={qc.reason}>⚠️ AI 拦截 {qc.score ?? '-'}/10</span>}
            {qc?.status === 'error' && <span className="tag t-failed" title={qc.reason}>❌ 视觉Key异常（已拦截上云）</span>}
            {qc?.physicsOk === false && <span className="tag t-failed">🚫 物理/穿帮拦截</span>}
            {qc?.animated === false && <span className="tag t-failed">🚫 静止假动画</span>}
          </div>
          {(() => {
            const tm = getShotTimingSummary(x);
            if (!tm.steps.length && !tm.totalMs) return null;
            const chain = tm.steps.map((st) => `${st.label} ${formatDuration(st.ms)}`).join(' → ');
            const tip = [
              ...tm.steps.map((st) => `${st.label}：${formatDuration(st.ms)}${st.range ? ` (${st.range})` : ''}`),
              tm.totalMs ? `全程：${formatDuration(tm.totalMs)}${tm.totalRange ? ` (${tm.totalRange})` : ''}` : '',
            ].filter(Boolean).join('\n');
            return (
              <details style={{ marginTop: '.32rem' }}>
                <summary
                  style={{ cursor: 'pointer', fontSize: '.78rem', color: 'var(--muted)', display: 'inline-flex', alignItems: 'center', gap: '.35rem', flexWrap: 'wrap', listStyle: 'none' }}
                  title={tip}
                >
                  <span style={{ padding: '.12rem .48rem', borderRadius: '99px', background: 'var(--bg)', border: '1px solid var(--line)', fontVariantNumeric: 'tabular-nums' }}>
                    ⏱ {chain || `耗时 ${formatDuration(tm.totalMs)}`}{tm.steps.length > 1 && tm.totalMs ? ` · 合计 ${formatDuration(tm.totalMs)}` : ''}
                  </span>
                  {tm.totalRange && <span style={{ fontSize: '.74rem', opacity: .78 }}>({tm.totalRange})</span>}
                </summary>
                <div style={{ marginTop: '.3rem', padding: '.4rem .55rem', borderRadius: '.45rem', background: 'var(--bg)', border: '1px solid var(--line)', fontSize: '.77rem', color: 'var(--muted)', lineHeight: 1.6 }}>
                  {tm.steps.map((st, idx) => (
                    <div key={idx}>• {st.label}：<b>{formatDuration(st.ms)}</b>{st.range ? `（本机时间 ${st.range}）` : ''}</div>
                  ))}
                  {x.versions.length > 1 && (
                    <div style={{ marginTop: '.22rem', borderTop: '1px dashed var(--line)', paddingTop: '.22rem' }}>
                      历史版本耗时：{x.versions.map((v) => `v${v.v}(${v.platform} ${v.stage === 'image' ? '图' : '片'} ${formatDuration(v.durationMs) || '-'}${v.qcDurationMs ? `/审${formatDuration(v.qcDurationMs)}` : ''}${v.startedAt && v.at ? ` ${formatClockRange(v.startedAt, v.at)}` : ''})`).join(' · ')}
                    </div>
                  )}
                </div>
              </details>
            );
          })()}
          {qc?.reason && qc.status !== 'checking' && (
            <div style={{ marginTop: '.35rem', fontSize: '.84rem', color: (qc.status === 'fail' || qc.status === 'error') ? 'var(--bad)' : 'var(--ok)' }}>
              🧠 AI 质检结论：{qc.reason}
              {qc.status === 'error' && '（请到「设置」测试或更换可用 Key；确认画面没问题也可直接点右侧「质检通过」）'}
            </div>
          )}
          {(x.qcCriteria || p.qcCriteria) && (
            <div style={{ marginTop: '.35rem', fontSize: '.83rem', color: 'var(--accent)' }}>
              🎯 验收标准：{x.qcCriteria || p.qcCriteria}
            </div>
          )}
          <div style={{ marginTop: '.4rem' }}><b>🎙 原文台词：</b>{x.voiceover}</div>
          {p.cnText && (
            <details style={{ marginTop: '.35rem' }}>
              <summary className="muted" style={{ cursor: 'pointer' }}>🇨🇳 中文参考：{p.cnText.slice(0, 48)}{p.cnText.length > 48 ? '…（点击展开全文）' : ''}</summary>
              <div className="muted" style={{ marginTop: '.3rem', whiteSpace: 'pre-wrap' }}>{p.cnText}</div>
            </details>
          )}
          <details style={{ marginTop: '.35rem' }}>
            <summary className="muted" style={{ cursor: 'pointer' }}>🎬 查看英文提示词</summary>
            <div className="muted" style={{ marginTop: '.3rem' }}>{x.stage === 'image' ? x.imagePrompt : x.videoPrompt}</div>
          </details>
          {(x.anchorImage || x.sourceImage || gridFile) && (
            <div className="row" style={{ marginTop: '.5rem', gap: '.7rem', flexWrap: 'wrap' }}>
              {x.anchorImage && (
                <div className="row" style={{ gap: '.35rem', cursor: 'pointer' }} onClick={() => setZoomed({ src: fileUrl(x.anchorImage!), title: `${p.title} · 基准人物原图`, isVideo: false })}>
                  <img src={fileUrl(x.anchorImage)} style={{ width: '3.2rem', height: '3.2rem', objectFit: 'cover', borderRadius: '.4rem', border: '2px solid var(--accent)' }} />
                  <span className="muted" style={{ fontSize: '.82rem' }}>基准人物原图</span>
                </div>
              )}
              {x.sourceImage && x.sourceImage !== x.anchorImage && (
                <div className="row" style={{ gap: '.35rem', cursor: 'pointer' }} onClick={() => setZoomed({ src: fileUrl(x.sourceImage!), title: `${p.title} · 镜头 ${x.index} 参考首帧`, isVideo: false })}>
                  <img src={fileUrl(x.sourceImage)} style={{ width: '3.2rem', height: '3.2rem', objectFit: 'cover', borderRadius: '.4rem', border: '1px solid var(--line)' }} />
                  <span className="muted" style={{ fontSize: '.82rem' }}>{x.useTailFrame ? '上段尾帧' : '参考首帧'}</span>
                </div>
              )}
              {gridFile && (
                <div className="row" style={{ gap: '.35rem', cursor: 'pointer' }} onClick={() => setZoomed({ src: fileUrl(gridFile), title: `${p.title} · 镜头 ${x.index} 四宫格看脸对比`, isVideo: false })}>
                  <img src={fileUrl(gridFile)} style={{ width: '4.2rem', height: '3.2rem', objectFit: 'cover', borderRadius: '.4rem', border: '1px solid var(--line)' }} />
                  <span className="muted" style={{ fontSize: '.82rem' }}>四宫格对比图</span>
                </div>
              )}
            </div>
          )}
          {x.versions.length > 0 && (
            <div className="muted" style={{ marginTop: '.35rem' }}>
              版本 v{x.versions.length}（{x.versions[x.versions.length - 1].platform}）
              {x.feedback.length > 0 && ` · 已退回返工 ${x.feedback.length} 次（上次意见：${x.feedback[x.feedback.length - 1].comment}）`}
            </div>
          )}
          {x.status === 'failed' && x.lastError && (
            <div className="bad-t" style={{ marginTop: '.35rem', padding: '.4rem .55rem', borderRadius: '.45rem', background: 'color-mix(in srgb, var(--bad) 8%, var(--bg))', border: '1px solid color-mix(in srgb, var(--bad) 28%, var(--line))', fontSize: '.82rem', lineHeight: 1.55 }}>
              🚨 {x.lastError}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '.55rem' }}>
          {x.status === 'review' && (
            <button className="btn ok" style={{ width: '100%' }} onClick={() => window.hive.approve(x.id)}>✅ 质检通过</button>
          )}
          {x.status === 'failed' && (
            <button className="btn" style={{ width: '100%' }} onClick={() => window.hive.retry(x.id)}>🔁 重新生成</button>
          )}
          {x.status === 'failed' && x.sourceImage && (x.policyBlockedOn || /安全审核|风控|違反|條款|policy/i.test(x.lastError || '')) && (
            <button
              className="btn ghost sm"
              style={{ width: '100%', borderColor: 'var(--warn)', color: 'var(--warn)' }}
              title="撤掉当前触发平台传图风控的首帧参考图，由 AI 自动脱敏并改走纯文生视频重拍"
              onClick={() => window.hive.retryNoImage(x.id)}
            >
              🖼️ 去图纯文生重拍（绕过风控）
            </button>
          )}
          <button
            className="btn ghost sm"
            style={{ width: '100%' }}
            onClick={() => setEditing({ id: x.id, title: `${p.title} · 镜头 ${x.index}`, stage: x.stage, voiceover: x.voiceover, imagePrompt: x.imagePrompt || '', videoPrompt: x.videoPrompt || x.imagePrompt, duration: x.duration || '8s' })}
          >
            ✏️ 编辑提示词 / 重跑
          </button>
          {allowReject && x.versions.length > 0 && <RejectNoteBox shotId={x.id} refOptions={collectProjectRefOptions(p, x.id)} />}
        </div>
      </div>
    );
  };

  const renderGrouped = (entries: { p: Project; x: Shot }[], allowReject: boolean) =>
    groupByProject(entries).map(({ p, shots }) => {
      const doneCnt = p.shots.filter((sh) => sh.status === 'approved').length;
      const plat = p.lockedPlatform || p.platform || (p.platforms && p.platforms[0]) || '';
      return (
        <div key={p.id} style={{ marginTop: '.75rem' }}>
          <div
            className="row"
            style={{
              padding: '.45rem .7rem',
              borderRadius: '.55rem',
              background: 'var(--bg)',
              border: '1px solid var(--line)',
              justifyContent: 'space-between',
              fontSize: '.86rem',
            }}
          >
            <div className="row" style={{ gap: '.45rem', flexWrap: 'wrap' }}>
              <strong>🎞️ {p.title}</strong>
              {plat && <span className="tag t-queued">🔒 池：{plat}</span>}
              <span className="muted">共 {p.shots.length} 镜头 · 已通过 {doneCnt}/{p.shots.length}</span>
              {(() => {
                const pt = getProjectTimingSummary(p);
                if (!pt.totalMs && !pt.avgShotMs && !pt.composeMs) return null;
                return (
                  <span className="tag t-queued" style={{ fontVariantNumeric: 'tabular-nums' }} title={pt.range ? `本机时间 ${pt.range}` : undefined}>
                    ⏱ {pt.totalMs ? `全程 ${formatDuration(pt.totalMs)}` : ''}{pt.avgShotMs ? `${pt.totalMs ? ' · ' : ''}均镜 ${formatDuration(pt.avgShotMs)}` : ''}{pt.composeMs ? ` · 拼片 ${formatDuration(pt.composeMs)}` : ''}
                  </span>
                );
              })()}
            </div>
            <div className="row" style={{ gap: '.35rem' }}>
              {p.finalFile && p.finalFile !== 'composing' && (
                <button className="btn ok sm" style={{ padding: '.15rem .55rem', fontSize: '.78rem' }} onClick={() => window.hive.reveal(p.finalFile!)}>
                  🎬 查看已拼完整成片
                </button>
              )}
              <button
                className="btn ghost sm"
                style={{ padding: '.15rem .55rem', fontSize: '.78rem' }}
                title="仅删除这一条项目及其所有分镜"
                onClick={async () => {
                  if (confirm(`确认删除项目「${p.title}」（共 ${p.shots.length} 镜头）？`)) {
                    await window.hive.removeProject(p.id);
                  }
                }}
              >
                🗑️ 删此项目
              </button>
            </div>
          </div>
          {shots.map((x) => row(p, x, allowReject))}
        </div>
      );
    });

  return (
    <>
      <div className="page-head">
        <h2>质检台 <span className="muted">（AI 后台异步整段看片防穿帮 + 四宫格一键对照）</span></h2>
        <div className="seg">
          <button className={viewTab === 'all' ? 'on' : ''} onClick={() => setViewTab('all')}>全部 ({items.length + working.length + approved.length})</button>
          <button className={viewTab === 'wall' ? 'on' : ''} onClick={() => setViewTab('wall')}>🖼️ 首帧定妆墙 ({wallImageShotsCount || wallProjects.length})</button>
          <button className={viewTab === 'pending' ? 'on' : ''} onClick={() => setViewTab('pending')}>待处理 ({items.length})</button>
          <button className={viewTab === 'working' ? 'on' : ''} onClick={() => setViewTab('working')}>生成/返工 ({working.length})</button>
          <button className={viewTab === 'approved' ? 'on' : ''} onClick={() => setViewTab('approved')}>已通过 ({approved.length})</button>
        </div>
      </div>

      <div className="qc-toolbar" style={{ flexDirection: 'column', alignItems: 'stretch', gap: '.55rem', padding: '.7rem .85rem' }}>
        {/* 第 1 排：交付终点与输出方式 */}
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: '.6rem', flexWrap: 'wrap' }}>
          <div className="row" style={{ gap: '.55rem', alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="muted" style={{ fontSize: '.78rem', fontWeight: 700, letterSpacing: '.02em', minWidth: '4.1rem' }}>🎯 交付终点</span>
            <div
              className="seg"
              title="自由选择新项目的交付终点（也可直接口头告诉队长覆盖单项目终点）"
              style={{ display: 'inline-flex', background: 'var(--bg)', padding: '.16rem', borderRadius: '.65rem', border: '1px solid var(--line)', gap: '.15rem' }}
            >
              {([
                { id: 'image_only', label: '🖼️ 仅出图', tip: '生图过审即归档至文件夹并结束（0视频额度）' },
                { id: 'clips_only', label: '🎞️ 仅出单镜', tip: '逐镜出视频后不拼片，无损单镜归档供剪映/PR精剪' },
                { id: 'final_video', label: '🎬 完整成片', tip: '全部分镜通过后自动用 FFmpeg 拼成完整 MP4' },
              ] as const).map((opt) => {
                const active = (s.settings.deliveryMode || 'final_video') === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    title={opt.tip}
                    onClick={() => window.hive.setSettings({ deliveryMode: opt.id })}
                    style={{
                      border: 'none',
                      borderRadius: '.5rem',
                      padding: '.28rem .65rem',
                      fontSize: '.8rem',
                      fontWeight: active ? 700 : 500,
                      cursor: 'pointer',
                      background: active ? 'var(--accent)' : 'transparent',
                      color: active ? '#fff' : 'var(--fg)',
                      transition: 'all .15s',
                    }}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            {(s.settings.deliveryMode || 'final_video') === 'final_video' ? (
              <>
                <span style={{ width: '1px', height: '1.1rem', background: 'var(--line)' }} />
                <label className={`toggle-pill ${s.settings.trimBreath ? 'on' : ''}`} style={{ padding: '.24rem .6rem', fontSize: '.8rem' }} title="口播模式推荐：拼片前自动裁掉每段头尾超过 0.3s 的空白气口（故事片/配乐片建议关闭）">
                  <input
                    type="checkbox"
                    checked={!!s.settings.trimBreath}
                    onChange={(e) => window.hive.setSettings({ trimBreath: e.target.checked })}
                  />
                  <span>✂️ 去气口</span>
                </label>
                <label className={`toggle-pill ${s.settings.subtitleMode && s.settings.subtitleMode !== 'off' ? 'on' : ''}`} style={{ padding: '.22rem .55rem', fontSize: '.8rem' }} title="成片自动配字幕：复用 Gemini Key 对齐音轨时间轴">
                  <span>📝 字幕</span>
                  <select
                    value={s.settings.subtitleMode || 'off'}
                    style={{ width: 'auto', padding: '.06rem .28rem', fontSize: '.78rem', border: 'none', background: 'transparent', fontWeight: 700, cursor: 'pointer' }}
                    onChange={(e) => window.hive.setSettings({ subtitleMode: e.target.value as 'off' | 'srt' | 'dual' })}
                  >
                    <option value="off">关</option>
                    <option value="srt">仅 .srt</option>
                    <option value="dual">双备份</option>
                  </select>
                </label>
              </>
            ) : (
              <span className="muted" style={{ fontSize: '.78rem' }}>
                {(s.settings.deliveryMode === 'image_only')
                  ? '→ 过图即按序归档至文件夹（随时可在分镜墙一键转拍视频）'
                  : '→ 逐镜无损归档不拼片（随时可在交付中心一键补拼成片）'}
              </span>
            )}
          </div>

          <div className="row" style={{ gap: '.45rem', alignItems: 'center' }}>
            <label className={`toggle-pill ${s.settings.autoUploadCloud !== false ? 'on' : ''}`} style={{ padding: '.24rem .6rem', fontSize: '.8rem' }} title="开启后成片自动上传谷歌云盘；关闭则仅保存在本地目录">
              <input
                type="checkbox"
                checked={s.settings.autoUploadCloud !== false}
                onChange={(e) => window.hive.setSettings({ autoUploadCloud: e.target.checked })}
              />
              <span>{s.settings.autoUploadCloud !== false ? '☁️ 自动上云' : '💾 仅存本地'}</span>
            </label>
            {s.projects.length > 0 && (
              <button
                className="btn ghost sm"
                style={{ fontSize: '.78rem', padding: '.28rem .6rem' }}
                onClick={async () => {
                  if (confirm(`确认一键清空质检台里的全部 ${s.projects.length} 个项目队列？\n（已合成导出的成片文件不会被删除）`)) {
                    await window.hive.clearProjects();
                  }
                }}
              >
                🗑️ 清空队列 ({s.projects.length})
              </button>
            )}
          </div>
        </div>

        {/* 第 2 排：AI 质检与放行策略 */}
        <div className="row" style={{ gap: '.55rem', alignItems: 'center', flexWrap: 'wrap', paddingTop: '.5rem', borderTop: '1px dashed var(--line)' }}>
          <span className="muted" style={{ fontSize: '.78rem', fontWeight: 700, letterSpacing: '.02em', minWidth: '4.1rem' }}>🧠 质检策略</span>
          <label className={`toggle-pill ${s.settings.aiVisualQc !== false ? 'on' : ''}`} style={{ padding: '.24rem .6rem', fontSize: '.8rem' }} title="队员交片后后台异步看完整视频，抓倒走/悬空穿帮/变脸/静止假动画，异常绝不放行上云">
            <input
              type="checkbox"
              checked={s.settings.aiVisualQc !== false}
              onChange={(e) => window.hive.setSettings({ aiVisualQc: e.target.checked })}
            />
            <span>AI 看片防穿帮</span>
            {s.settings.llm?.hasKey ? (
              <span className="tag t-approved" style={{ fontSize: '.7rem' }}>{s.settings.llm.model}</span>
            ) : (
              <button
                type="button"
                className="tag t-review"
                style={{ cursor: 'pointer', fontSize: '.7rem' }}
                onClick={(e) => { e.preventDefault(); goSettings && goSettings(); }}
              >
                ⚠ 去配 Key
              </button>
            )}
          </label>
          <label className={`toggle-pill ${s.settings.autoApprove ? 'on' : ''}`} style={{ padding: '.24rem .6rem', fontSize: '.8rem' }} title="开启后：AI 看片通过即自动放行并推进下一阶段；关闭则停在质检台等你人工确认">
            <input
              type="checkbox"
              checked={!!s.settings.autoApprove}
              onChange={(e) => window.hive.setSettings({ autoApprove: e.target.checked })}
            />
            <span>🤖 通过自动放行</span>
          </label>
          <label className="toggle-pill" style={{ padding: '.22rem .55rem', fontSize: '.8rem' }} title="积分预算安全阀：单镜头被 AI 质检打回时最多自动重拍几次，超限立刻止损转人工">
            <span>🛡️ 自动返工</span>
            <select
              value={s.settings.maxVisualRetries ?? 2}
              style={{ width: 'auto', padding: '.06rem .25rem', fontSize: '.78rem', border: 'none', background: 'transparent', fontWeight: 700, cursor: 'pointer' }}
              onChange={(e) => window.hive.setSettings({ maxVisualRetries: Number(e.target.value) })}
            >
              <option value={0}>0次(仅人工)</option>
              <option value={1}>1次(省点数)</option>
              <option value={2}>2次(默认)</option>
              <option value={3}>3次</option>
            </select>
          </label>
        </div>
      </div>
      {(viewTab === 'wall' || (viewTab === 'all' && wallImageShotsCount > 0)) && (
        <div className="card glow" style={{ marginBottom: '1rem' }}>
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: '.5rem', flexWrap: 'wrap' }}>
            <div>
              <h3 style={{ margin: 0 }}>🖼️ 首帧定妆分镜墙 <span className="muted" style={{ fontSize: '.82rem', fontWeight: 400 }}>（横向并排一眼对照人脸与场景 · 0 积分免费刷图 · 全满意再开闸花额度拍视频）</span></h3>
            </div>
            {wallMsg && <span className="ok-t" style={{ fontSize: '.82rem' }}>{wallMsg}</span>}
          </div>
          {wallProjects.length === 0 ? (
            <div className="muted">暂无带首帧图定妆的项目。向队长发剧本要求「先图后片（withImage）」或「免费生成首帧图」后，所有镜头首帧图会自动并排铺在这里供你对照锁定！</div>
          ) : (
            wallProjects.map((p) => {
              const sortedShots = [...p.shots].sort((a, b) => a.index - b.index);
              const readyImgs = sortedShots.filter((sh) => sh.versions.some((v) => v.stage === 'image' && v.file) || sh.sourceImage).length;
              const launchable = sortedShots.filter((sh) => sh.stage === 'image' && (sh.status === 'review' || (sh.imageOnly && sh.status === 'approved')) && (sh.versions.some((v) => v.stage === 'image' && v.file) || sh.sourceImage)).length;
              const chosenPlat = launchPlatByPrj[p.id] ?? '';
              return (
                <div key={p.id} style={{ marginTop: '.75rem', paddingTop: '.65rem', borderTop: '1px solid var(--line)' }}>
                  <div className="row" style={{ justifyContent: 'space-between', marginBottom: '.65rem', gap: '.5rem', flexWrap: 'wrap' }}>
                    <div className="row" style={{ gap: '.45rem', flexWrap: 'wrap' }}>
                      <strong>🎞️ {p.title}</strong>
                      <span className="tag t-approved">已出首帧 {readyImgs}/{p.shots.length}</span>
                      {launchable > 0 && <span className="muted" style={{ fontSize: '.8rem' }}>（未扣任何视频额度，确认全镜一致后再点右侧开闸）</span>}
                    </div>
                    <div className="row" style={{ gap: '.4rem', flexWrap: 'wrap' }}>
                      {launchable > 0 && (
                        <>
                          <select
                            value={chosenPlat}
                            onChange={(e) => setLaunchPlatByPrj((prev) => ({ ...prev, [p.id]: e.target.value }))}
                            style={{ width: 'auto', fontSize: '.78rem', padding: '.26rem .45rem' }}
                            title="选择接下来拍视频要使用的平台池"
                          >
                            <option value="">视频池：自动接力 ({p.lockedPlatform || p.platform || '默认'})</option>
                            <option value="muse">视频池：Muse AI</option>
                            <option value="flow">视频池：Google Flow</option>
                            <option value="vids">视频池：Google Vids</option>
                            <option value="dreamina">视频池：Dreamina (即梦国际)</option>
                            <option value="dola">视频池：Dola (Seedance)</option>
                            <option value="vidu">视频池：Vidu</option>
                          </select>
                          <button
                            className="btn ok sm"
                            onClick={async () => {
                              const r = await window.hive.launchProjectVideos(p.id, chosenPlat);
                              if (r.ok) {
                                setWallMsg(`🚀 「${p.title}」已锁定 ${r.count} 张首帧图，正式开闸转拍视频！`);
                                setTimeout(() => setWallMsg(''), 5000);
                              } else if (r.error) {
                                alert(r.error);
                              }
                            }}
                          >
                            🚀 全部首帧满意，一键转拍视频（{launchable} 镜）
                          </button>
                        </>
                      )}
                      <button
                        className="btn ghost sm"
                        onClick={async () => {
                          if (confirm(`确认删除项目「${p.title}」？`)) await window.hive.removeProject(p.id);
                        }}
                      >
                        🗑️ 删项目
                      </button>
                    </div>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(13.8rem, 1fr))', gap: '.75rem' }}>
                    {sortedShots.map((sh) => (
                      <StoryboardWallCard
                        key={sh.id}
                        p={p}
                        x={sh}
                        refOptions={collectProjectRefOptions(p, sh.id)}
                        onZoom={setZoomed}
                        onEdit={() => setEditing({ id: sh.id, title: `${p.title} · 镜头 ${sh.index}`, stage: sh.stage, voiceover: sh.voiceover, imagePrompt: sh.imagePrompt || '', videoPrompt: sh.videoPrompt || sh.imagePrompt, duration: sh.duration || '8s' })}
                      />
                    ))}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}
      {(viewTab === 'all' || viewTab === 'working') && working.length > 0 && (
        <div className="card glow" style={{ marginBottom: '1rem' }}>
          <h3>🔄 正在生成 / 返工修复中（{working.length}）</h3>
          {working.map(({ p, x }) => {
            const lastFb = x.feedback[x.feedback.length - 1];
            const who = accEmail(x.currentAccount);
            return (
              <div key={x.id} className="row" style={{ padding: '.6rem 0', borderBottom: '1px solid var(--line)', justifyContent: 'space-between' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <b>{p.title}</b> · 镜头 {x.index}{' '}
                  <span className={`tag t-${x.status}`}>{x.status === 'running' ? '⚡ AI 正在重拍生成中…' : '⏳ 排队等待队员接单'}</span>{' '}
                  {x.status === 'running' && x.startedAt && <LiveElapsed since={x.startedAt} />}
                  {who && <span className="muted" style={{ marginLeft: '.5rem' }}>执行队员：{who}</span>}
                  {lastFb && <div className="muted" style={{ marginTop: '.25rem' }}>📝 本次返工建议：{lastFb.comment}（当前已有 {x.versions.length} 个历史版本，完成后将出 v{x.versions.length + 1}）</div>}
                  {x.lastError && <div className="bad-t" style={{ marginTop: '.2rem', fontSize: '.85rem' }}>上次异常：{x.lastError}</div>}
                </div>
                <div className="row" style={{ gap: '.35rem' }}>
                  <button className="btn ghost sm" onClick={() => setEditing({ id: x.id, title: `${p.title} · 镜头 ${x.index}`, stage: x.stage, voiceover: x.voiceover, imagePrompt: x.imagePrompt || '', videoPrompt: x.videoPrompt || x.imagePrompt, duration: x.duration || '8s' })}>✏️ 编辑</button>
                  <button className="btn ghost sm" onClick={() => window.hive.retry(x.id)}>🔁 立即重拍</button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {(viewTab === 'all' || viewTab === 'pending') && (
        <div className="card">
          <h3>待处理 {items.length}</h3>
          {items.length === 0 && <div className="muted">暂无待质检内容 🎉</div>}
          {renderGrouped(items, true)}
        </div>
      )}
      {(viewTab === 'all' || viewTab === 'approved') && (
        <div className="card" style={{ marginTop: viewTab === 'all' ? '1rem' : 0 }}>
          <h3>已通过 {approved.length}（发现问题仍可写建议退回）</h3>
          {approved.length === 0 && <div className="muted">暂无已通过片段</div>}
          {renderGrouped(approved, true)}
        </div>
      )}

      {editing && (
        <div className="modal" onClick={() => setEditing(null)}>
          <div className="card" onClick={(e) => e.stopPropagation()}>
            <h3>✏️ 编辑镜头参数：{editing.title}</h3>
            <label>原文台词 / 标题</label>
            <input value={editing.voiceover} onChange={(e) => setEditing({ ...editing, voiceover: e.target.value })} />
            {editing.stage === 'image' && (
              <>
                <label>首帧生图提示词（Image Prompt）</label>
                <textarea style={{ minHeight: '5.5rem' }} value={editing.imagePrompt} onChange={(e) => setEditing({ ...editing, imagePrompt: e.target.value })} />
              </>
            )}
            <label>视频生成提示词（Video Prompt）</label>
            <textarea style={{ minHeight: '5.5rem' }} value={editing.videoPrompt} onChange={(e) => setEditing({ ...editing, videoPrompt: e.target.value })} />
            <label>时长</label>
            <input value={editing.duration} onChange={(e) => setEditing({ ...editing, duration: e.target.value })} placeholder="例：8s" />
            <div className="row" style={{ marginTop: '.9rem', justifyContent: 'flex-end' }}>
              <button className="btn ghost sm" onClick={() => setEditing(null)}>取消</button>
              <button
                className="btn sm"
                onClick={async () => {
                  await window.hive.editShot(editing.id, {
                    voiceover: editing.voiceover,
                    ...(editing.stage === 'image' ? { imagePrompt: editing.imagePrompt } : {}),
                    videoPrompt: editing.videoPrompt,
                    duration: editing.duration,
                    requeue: true,
                  });
                  setEditing(null);
                }}
              >
                💾 保存并重新排队生成
              </button>
            </div>
          </div>
        </div>
      )}

      {zoomed && (
        <div className="modal" onClick={() => setZoomed(null)}>
          <div className="card" style={{ width: 'min(52rem, 94vw)' }} onClick={(e) => e.stopPropagation()}>
            <div className="row" style={{ marginBottom: '.6rem' }}>
              <h3 style={{ margin: 0 }}>{zoomed.title}</h3>
              <div className="spacer" />
              <button className="btn ghost sm" onClick={() => setZoomed(null)}>✕ 关闭</button>
            </div>
            {zoomed.isVideo ? (
              <video src={zoomed.src} controls autoPlay style={{ width: '100%', maxHeight: '75vh', borderRadius: '.7rem', background: '#000' }} />
            ) : (
              <img src={zoomed.src} style={{ width: '100%', maxHeight: '75vh', objectFit: 'contain', borderRadius: '.7rem' }} />
            )}
          </div>
        </div>
      )}
    </>
  );
}
