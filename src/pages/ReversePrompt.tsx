import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import type { AppState } from '../types';
import { formatLiveClock } from '../utils/time';

type ReverseShot = { time: string; cn: string; en: string };
type FissionVariant = { id: string; title: string; angle: string; cnPrompt: string; enPrompt: string; qcCriteria: string };
type HistoryItem = {
  id: string;
  at: number;
  sourceLabel: string;
  mediaKind: 'video' | 'image';
  title: string;
  durationEst: string;
  styleSummary: string;
  soundDesign: string;
  shots: ReverseShot[];
  cnFullPrompt: string;
  enFullPrompt: string;
  qcCriteria: string;
  usedModel: string;
};

const STORAGE_KEY = 'cliphive_reverse_prompt_history_v1';
const SPLIT_STORAGE_KEY = 'cliphive_reverse_prompt_left_pct_v1';

function loadSplitPct(): number {
  try {
    const n = Number(localStorage.getItem(SPLIT_STORAGE_KEY));
    if (Number.isFinite(n) && n >= 24 && n <= 62) return n;
  } catch { /* ignore */ }
  return 38;
}

function loadHistory(): HistoryItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.slice(0, 18) : [];
  } catch {
    return [];
  }
}

export default function ReversePrompt({
  s,
  onSendToCaptain,
  goSettings,
}: {
  s: AppState;
  onSendToCaptain: (payloadText: string) => void;
  goSettings: () => void;
}) {
  const [picked, setPicked] = useState<{ path: string; name: string; mediaType: 'video' | 'image' } | null>(null);
  const [mediaUrl, setMediaUrl] = useState('');
  const [mediaKind, setMediaKind] = useState<'video' | 'image'>('video');
  const [hint, setHint] = useState('');
  const [busy, setBusy] = useState(false);
  const [busySince, setBusySince] = useState(0);
  const [busyNow, setBusyNow] = useState(0);
  const [stepMsg, setStepMsg] = useState('');
  const [err, setErr] = useState('');
  const [copied, setCopied] = useState('');

  const [engineInfo, setEngineInfo] = useState<{ installed: boolean; source: string } | null>(null);
  const [installingEngine, setInstallingEngine] = useState(false);
  const [engineMsg, setEngineMsg] = useState('');

  const [title, setTitle] = useState('');
  const [durationEst, setDurationEst] = useState('');
  const [styleSummary, setStyleSummary] = useState('');
  const [soundDesign, setSoundDesign] = useState('');
  const [shots, setShots] = useState<ReverseShot[]>([]);
  const [cnPrompt, setCnPrompt] = useState('');
  const [enPrompt, setEnPrompt] = useState('');
  const [qcCriteria, setQcCriteria] = useState('');
  const [usedModel, setUsedModel] = useState('');
  const [history, setHistory] = useState<HistoryItem[]>(() => loadHistory());
  const [fissionDir, setFissionDir] = useState('');
  const [fissionCount, setFissionCount] = useState(3);
  const [fissionBusy, setFissionBusy] = useState(false);
  const [fissionErr, setFissionErr] = useState('');
  const [variants, setVariants] = useState<FissionVariant[]>([]);
  const [leftPct, setLeftPct] = useState<number>(() => loadSplitPct());
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [draggingSplit, setDraggingSplit] = useState(false);
  const [expandedField, setExpandedField] = useState<'cn' | 'en' | 'qc' | null>(null);
  const splitRef = useRef<HTMLDivElement | null>(null);

  const startSplitDrag = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const wrap = splitRef.current;
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    setDraggingSplit(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    const onMove = (ev: MouseEvent) => {
      if (rect.width <= 0) return;
      const pct = Math.max(24, Math.min(62, Math.round(((ev.clientX - rect.left) / rect.width) * 100)));
      setLeftPct(pct);
      try { localStorage.setItem(SPLIT_STORAGE_KEY, String(pct)); } catch { /* ignore */ }
    };
    const onUp = () => {
      setDraggingSplit(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const resetSplit = () => {
    setLeftPct(38);
    try { localStorage.setItem(SPLIT_STORAGE_KEY, '38'); } catch { /* ignore */ }
  };

  const hasKey = !!s.settings.llm?.hasKey;
  const fileUrl = (p: string) => 'file:///' + p.replace(/\\/g, '/');

  useEffect(() => {
    window.hive.reverseEngineStatus().then(setEngineInfo).catch(() => {});
    const off = window.hive.onReverseProgress?.((p) => {
      setStepMsg(p?.step || '');
    });
    return () => { if (off) off(); };
  }, []);

  useEffect(() => {
    if (!busy || !busySince) return;
    setBusyNow(Date.now());
    const t = setInterval(() => setBusyNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [busy, busySince]);

  const saveHistory = (next: HistoryItem[]) => {
    const trimmed = next.slice(0, 18);
    setHistory(trimmed);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed)); } catch { /* ignore */ }
  };

  const installEngine = async () => {
    setInstallingEngine(true);
    setEngineMsg('⏳ 正在下载官方单文件社媒视频解析引擎（约 15 MB，走系统代理）…');
    setErr('');
    try {
      const r = await window.hive.installReverseEngine();
      setEngineInfo({ installed: true, source: 'builtin' });
      setEngineMsg(`✅ 内置社媒解析引擎已就绪（${r.sizeMB} MB）！现在可以直接粘贴 Facebook Reel / TikTok / YouTube / Instagram 链接一键提词！`);
    } catch (e: unknown) {
      const raw = String((e as { message?: string })?.message || e || '安装失败').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
      setEngineMsg('❌ 安装失败：' + raw);
    } finally {
      setInstallingEngine(false);
    }
  };

  const pickMedia = async () => {
    setErr('');
    const res = await window.hive.commanderPickReverseMedia();
    if (!res) return;
    setPicked(res);
    setMediaUrl('');
    setMediaKind(res.mediaType);
  };

  const applyItem = (item: HistoryItem) => {
    setMediaKind(item.mediaKind);
    setTitle(item.title);
    setDurationEst(item.durationEst);
    setStyleSummary(item.styleSummary);
    setSoundDesign(item.soundDesign);
    setShots(item.shots || []);
    setCnPrompt(item.cnFullPrompt);
    setEnPrompt(item.enFullPrompt);
    setQcCriteria(item.qcCriteria);
    setUsedModel(item.usedModel);
    setErr('');
  };

  const runReverse = async () => {
    if (!hasKey) {
      setErr('请先到「设置」粘贴免费 Google Gemini API Key，即可解锁爆款反推提词！');
      return;
    }
    if (!picked && !mediaUrl.trim()) {
      setErr('请先选择本地视频/图片，或粘贴在线视频链接');
      return;
    }
    setBusy(true);
    setBusySince(Date.now());
    setBusyNow(Date.now());
    setStepMsg(picked ? '正在准备本地素材并送入 Gemini 逐镜反推…' : '1/4 正在启动多通道抓片引擎（自动接入系统代理）…');
    setErr('');
    try {
      const r = await window.hive.commanderReversePrompt({
        filePath: picked?.path || '',
        mediaUrl: picked ? '' : mediaUrl.trim(),
        userHint: hint,
      });
      const d = r.result;
      const item: HistoryItem = {
        id: `rev_${Date.now()}`,
        at: Date.now(),
        sourceLabel: picked ? picked.name : mediaUrl.trim().slice(0, 60),
        mediaKind: r.mediaType,
        title: d.title,
        durationEst: d.durationEst,
        styleSummary: d.styleSummary,
        soundDesign: d.soundDesign,
        shots: d.shots || [],
        cnFullPrompt: d.cnFullPrompt,
        enFullPrompt: d.enFullPrompt,
        qcCriteria: d.qcCriteria,
        usedModel: d.usedModel,
      };
      applyItem(item);
      saveHistory([item, ...history]);
    } catch (e: unknown) {
      const raw = String((e as { message?: string })?.message || e || '提词失败').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
      setErr('❌ 反推提词失败：' + raw);
    } finally {
      setBusy(false);
      setBusySince(0);
      setStepMsg('');
    }
  };

  const copyText = async (txt: string, tag: string) => {
    await window.hive.copy(txt);
    setCopied(tag);
    setTimeout(() => setCopied(''), 2000);
  };

  const buildOptimizeCopyText = (item: { title: string; cn: string; en: string; qc: string }) => {
    const isImg = mediaKind === 'image';
    return [
      `请作为顶级商业影视导演与 AI ${isImg ? '生图' : '视频'}提示词专家，帮我深度精修优化下面这套「${item.title || '爆款复刻'}」提示词，让最终生成成片最大程度还原甚至超越参考爆款的质感与表现力：`,
      `优化要求：`,
      `1. 告别空洞大框词，补足具体的镜头焦段/景别变化、人物外貌服装材质锚点、细微表情与物理动作轨迹、主光/逆光色温与前景/背景景深层次；`,
      `2. ${isImg ? '确保画面构图张力、材质细节与光影层次可直接用于高质量生图。' : '拆分成清晰可执行的时间线分镜（每段 4-8 秒），并补全每一镜的 Sound: 声音/拟音/语气层，确保直接粘贴到 Google Flow / Muse AI / Google Vids 就能稳定出片不穿帮。'}`,
      `3. 先给我输出精修后的【中文分镜说明】+【可直接生成的英文提示词】，等我确认满意后再讨论派单！`,
      '',
      item.cn ? `【当前中文提示词】\n${item.cn}` : '',
      item.en ? `【当前英文提示词】\n${item.en}` : '',
      item.qc ? `【当前验收标准】${item.qc}` : '',
    ].filter(Boolean).join('\n');
  };

  const sendForPolish = (item: { title: string; cn: string; en: string; qc: string }) => {
    if (!item.en.trim() && !item.cn.trim()) return;
    const payload = buildOptimizeCopyText(item) + '\n\n（重要：现在先和我一起打磨优化剧本与提示词细节，暂时不要派单开工，等我说“定稿开工”再派单！）';
    onSendToCaptain(payload);
  };

  const sendToBoss = () => {
    if (!enPrompt && !cnPrompt) return;
    const isImg = mediaKind === 'image';
    const lines = [
      `【爆款反推提词定稿 · ${title || picked?.name || '参考复刻'}】`,
      `目标类型：${isImg ? '参考生图（请务必使用 mediaType: "image" 仅生图）' : '参考拍视频（建议按下方时间线分镜高还原拍摄）'}`,
      cnPrompt ? `\n中文分镜与画面要求（我已修改定稿）：\n${cnPrompt}` : '',
      enPrompt ? `\n英文高还原提示词（可直接用于生成）：\n${enPrompt}` : '',
      qcCriteria ? `\n验收标准（qcCriteria）：${qcCriteria}` : '',
      `\n请队长根据以上我定稿的提示词，结合当前可用兵力，帮我${isImg ? '生图' : '拆解成串联分镜'}并确认或立即派单！`,
    ].filter(Boolean).join('\n');
    onSendToCaptain(lines);
  };

  const runFission = async () => {
    if (!enPrompt.trim() && !cnPrompt.trim()) return;
    setFissionBusy(true);
    setFissionErr('');
    try {
      const r = await window.hive.commanderFissionPrompts({
        title,
        styleSummary,
        soundDesign,
        cnPrompt,
        enPrompt,
        qcCriteria,
        directions: fissionDir,
        count: fissionCount,
        mediaKind,
      });
      setVariants(r.variants || []);
    } catch (e: unknown) {
      setFissionErr(String((e as { message?: string })?.message || e || '批量裂变失败').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, ''));
    } finally {
      setFissionBusy(false);
    }
  };

  const sendVariantToBoss = (v: FissionVariant) => {
    const isImg = mediaKind === 'image';
    const text = [
      `【爆款裂变二创定稿 · ${v.title}】`,
      `创意切入点：${v.angle}`,
      `目标类型：${isImg ? '参考生图（请使用 mediaType: "image"）' : '参考拍视频'}`,
      v.cnPrompt ? `\n中文分镜提示词：\n${v.cnPrompt}` : '',
      v.enPrompt ? `\n英文高细节提示词：\n${v.enPrompt}` : '',
      v.qcCriteria ? `\n验收标准（qcCriteria）：${v.qcCriteria}` : '',
      `\n请队长按以上二创变体提示词，结合可用兵力规划并派单开工！`,
    ].filter(Boolean).join('\n');
    onSendToCaptain(text);
  };

  const sendAllVariantsToBoss = () => {
    if (!variants.length) return;
    const isImg = mediaKind === 'image';
    const blocks = variants.map((v, i) => [
      `=== 变体 ${i + 1}：${v.title}（${v.angle}）===`,
      `中文：${v.cnPrompt}`,
      `英文：${v.enPrompt}`,
      `验收标准：${v.qcCriteria}`,
    ].join('\n')).join('\n\n');
    onSendToCaptain(`【爆款批量裂变 · 共 ${variants.length} 套二创方案】\n目标类型：${isImg ? '批量生图（mediaType: "image"）' : '批量拍视频'}\n\n${blocks}\n\n请队长先复述每条变体的派单池分配方案，或直接并行派发给可用平台池开工！`);
  };

  return (
    <>
      <div className="page-head">
        <h2>✨ 爆款反推提词工作室 <span className="muted">（逐镜还原 90%+ 提示词 · 中间竖线可左右拖宽窄）</span></h2>
        <div className="row" style={{ gap: '.45rem' }}>
          {leftCollapsed && (
            <button className="btn ghost sm" onClick={() => setLeftCollapsed(false)}>
              ▶ 展开左侧导入栏
            </button>
          )}
          {engineInfo?.installed ? (
            <span className="tag t-approved" title="已支持直贴 Facebook / TikTok / YouTube / Instagram / B站 / Google 云盘链接">
              ● 社媒链接直抓引擎已就绪
            </span>
          ) : (
            <button className="btn sm" disabled={installingEngine} onClick={installEngine}>
              {installingEngine ? '⏳ 正在启用内置解析引擎…' : '⚡ 一键启用社媒链接直抓引擎（免外部软件）'}
            </button>
          )}
          {!hasKey && (
            <button className="btn ghost sm" onClick={goSettings}>⚠ 去设置配 Gemini Key →</button>
          )}
        </div>
      </div>

      {engineMsg && (
        <div className={`note-box ${engineMsg.startsWith('✅') ? 'ok-t' : engineMsg.startsWith('❌') ? 'bad-t' : ''}`} style={{ marginBottom: '1rem' }}>
          {engineMsg}
        </div>
      )}

      <div
        ref={splitRef}
        className={`rp-split ${leftCollapsed ? 'collapsed' : ''}`}
        style={leftCollapsed ? undefined : { gridTemplateColumns: `minmax(270px, ${leftPct}%) 14px minmax(360px, 1fr)` }}
      >
        {/* 左侧：爆款素材接入舱 */}
        {!leftCollapsed && (
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '.7rem', minWidth: 0 }}>
          <div className="card-head">
            <h3>1. 导入爆款参考</h3>
            <div className="row" style={{ gap: '.35rem' }}>
              {picked && (
                <span className="tag t-running">
                  {picked.mediaType === 'video' ? '🎬 视频' : '🖼️ 图片'} · {picked.name}
                </span>
              )}
              <button
                className="btn ghost sm"
                title="收起左侧导入栏，让右侧提示词编辑框铺满全屏宽度"
                onClick={() => setLeftCollapsed(true)}
              >
                ◀ 收起
              </button>
            </div>
          </div>

          <div>
            <label style={{ marginTop: 0 }}>🌐 粘贴在线视频/图片链接（支持 Facebook Reel / TikTok / YouTube / Instagram / Google 云盘 / 直链）</label>
            <div className="row" style={{ flexWrap: 'nowrap', gap: '.45rem' }}>
              <input
                value={mediaUrl}
                onChange={(e) => { setMediaUrl(e.target.value); if (e.target.value.trim()) setPicked(null); }}
                placeholder="直接粘贴 https://www.facebook.com/reel/... 或 TikTok / YouTube / 云盘链接"
                disabled={busy}
              />
              {mediaUrl && (
                <button className="btn ghost sm" disabled={busy} onClick={() => setMediaUrl('')}>清空</button>
              )}
            </div>
          </div>

          <div className="row" style={{ justifyContent: 'space-between' }}>
            <span className="muted" style={{ fontSize: '.82rem' }}>或从电脑选择本地爆款文件：</span>
            <button className="btn ghost sm" disabled={busy} onClick={pickMedia}>
              📂 {picked ? '更换本地文件' : '选择本地视频 / 图片'}
            </button>
          </div>

          {picked ? (
            picked.mediaType === 'video' ? (
              <video
                src={fileUrl(picked.path)}
                controls
                style={{ width: '100%', maxHeight: '20rem', borderRadius: '.7rem', background: '#000', border: '1px solid var(--line)' }}
              />
            ) : (
              <img
                src={fileUrl(picked.path)}
                alt={picked.name}
                style={{ width: '100%', maxHeight: '20rem', objectFit: 'contain', borderRadius: '.7rem', background: 'var(--bg)', border: '1px solid var(--line)' }}
              />
            )
          ) : (
            <div
              onClick={pickMedia}
              style={{
                height: '11.5rem',
                borderRadius: '.75rem',
                border: '2px dashed var(--line)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
                background: 'var(--surface)',
                gap: '.35rem',
                padding: '1rem',
                textAlign: 'center',
              }}
            >
              <span style={{ fontSize: '1.9rem' }}>🎬</span>
              <b>{mediaUrl.trim() ? '已填入在线链接，直接点下方按钮即可自动抓取并提词' : '点击选择本地爆款视频（MP4/MOV）或图片'}</b>
              <span className="muted" style={{ fontSize: '.8rem' }}>
                {engineInfo?.installed
                  ? '内置解析引擎已就绪：贴 Facebook / TikTok / YouTube / Instagram 链接直接免下载反推！'
                  : '点右上角「⚡ 一键启用社媒链接直抓引擎」即可直接贴社交平台链接，免找外部下载软件！'}
              </span>
            </div>
          )}

          <div>
            <label style={{ marginTop: 0 }}>✏️ 二创改编要求（可选：想替换主角、产品或台词风格）</label>
            <input
              value={hint}
              onChange={(e) => setHint(e.target.value)}
              placeholder="留空 = 原汁原味 90%+ 还原；也可写：保留运镜和暖金夜景光影，把主角换成小熊猫"
              disabled={busy}
            />
          </div>

          <button className="btn" style={{ width: '100%', padding: '.68rem 1rem' }} disabled={busy || (!picked && !mediaUrl.trim())} onClick={runReverse}>
            {busy
              ? `🧠 正在反推中（已耗时 ${formatLiveClock(Math.max(0, busyNow - busySince))} · 可放心切去其他页）…`
              : '✨ 一键反推 90%+ 还原提示词'}
          </button>

          {busy && stepMsg && (
            <div className="note-box" style={{ fontSize: '.82rem', lineHeight: 1.5, borderColor: 'var(--accent)', color: 'var(--accent)' }}>
              ⏳ {stepMsg}
            </div>
          )}

          {err && (
            <div className="note-box bad-t" style={{ fontSize: '.84rem', lineHeight: 1.55 }}>
              {err}
              {!engineInfo?.installed && /解析引擎|加密/.test(err) && (
                <div style={{ marginTop: '.5rem' }}>
                  <button className="btn sm" disabled={installingEngine} onClick={installEngine}>
                    {installingEngine ? '⏳ 正在启用…' : '⚡ 立即一键启用内置社媒解析引擎'}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
        )}

        {/* 中间可拖动分隔条（左右拉宽窄，双击复位） */}
        {!leftCollapsed && (
          <div
            className={`rp-splitter ${draggingSplit ? 'dragging' : ''}`}
            title="按住左右拖动调整两栏宽窄（双击恢复默认比例）"
            onMouseDown={startSplitDrag}
            onDoubleClick={resetSplit}
          >
            <span />
          </div>
        )}

        {/* 右侧：专业导演提词编辑台 */}
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '.72rem', minWidth: 0 }}>
          <div className="card-head">
            <h3>2. 导演级反推提示词（自由修改 → 一键发队长）</h3>
            <div className="row" style={{ gap: '.35rem' }}>
              {copied && <span className="ok-t" style={{ fontSize: '.8rem' }}>✅ 已复制{copied}</span>}
              {usedModel && <span className="tag t-queued">{usedModel}</span>}
            </div>
          </div>

          {!enPrompt && !cnPrompt ? (
            <div className="muted" style={{ padding: '4.5rem 1.2rem', textAlign: 'center', border: '1px solid var(--line)', borderRadius: '.75rem', background: 'var(--surface)', lineHeight: 1.8 }}>
              <div style={{ fontSize: '1.8rem', marginBottom: '.4rem' }}>🎞️</div>
              <b>提词结果将完整呈现在这里</b><br />
              ① 画面风格、光影色调与声音拆解<br />
              ② 逐镜时间线 <code>[0-4s] / [4-8s]</code> 详细分镜<br />
              ③ 中文大白话版（方便直接修改细节）<br />
              ④ 英文 90%+ 还原生成词 + AI 验收标准
            </div>
          ) : (
            <>
              <div className="row" style={{ gap: '.4rem', flexWrap: 'wrap' }}>
                <span className="tag t-approved">{title}</span>
                {durationEst && <span className="tag t-running">{durationEst}</span>}
                <span className="tag t-queued">{mediaKind === 'image' ? '🖼️ 参考生图' : '🎬 参考拍视频'}</span>
              </div>

              {(styleSummary || soundDesign) && (
                <div style={{ padding: '.55rem .75rem', borderRadius: '.6rem', background: 'var(--surface)', border: '1px solid var(--line)', fontSize: '.82rem', lineHeight: 1.55 }}>
                  {styleSummary && <div><b>🎨 风格与镜头质感：</b>{styleSummary}</div>}
                  {soundDesign && <div><b>🔊 声音与节奏拆解：</b>{soundDesign}</div>}
                </div>
              )}

              {shots.length > 0 && (
                <details open={shots.length <= 4}>
                  <summary className="muted" style={{ cursor: 'pointer', fontSize: '.84rem', fontWeight: 600 }}>🎞️ 逐镜时间线拆解（共 {shots.length} 镜）</summary>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '.4rem', marginTop: '.45rem', maxHeight: '11rem', overflow: 'auto' }}>
                    {shots.map((sh, i) => (
                      <div key={i} style={{ padding: '.45rem .65rem', borderRadius: '.5rem', background: 'var(--bg)', border: '1px solid var(--line)', fontSize: '.8rem' }}>
                        <div><b>[{sh.time || `镜头 ${i + 1}`}]</b> {sh.cn}</div>
                        <div className="muted" style={{ marginTop: '.18rem', fontSize: '.76rem' }}>{sh.en}</div>
                      </div>
                    ))}
                  </div>
                </details>
              )}

              <div>
                <div className="rp-editor-head">
                  <label style={{ margin: 0 }}>🇨🇳 中文反推提示词（可直接修改主角、场景、台词 · 右下角可自由拖高）</label>
                  <button
                    className="btn ghost sm"
                    onClick={() => setExpandedField(expandedField === 'cn' ? null : 'cn')}
                  >
                    {expandedField === 'cn' ? '🗕 收起' : '⛶ 展开全览'}
                  </button>
                </div>
                <textarea
                  className="rp-textarea"
                  style={{ minHeight: expandedField === 'cn' ? 'clamp(22rem, 48vh, 40rem)' : 'clamp(10.5rem, 22vh, 22rem)', fontSize: '.92rem', lineHeight: 1.68 }}
                  value={cnPrompt}
                  onChange={(e) => setCnPrompt(e.target.value)}
                />
              </div>

              <div>
                <div className="rp-editor-head">
                  <label style={{ margin: 0 }}>🎬 英文高还原提示词（直接喂给 Flow / Muse / Vids · 右下角可自由拖高）</label>
                  <button
                    className="btn ghost sm"
                    onClick={() => setExpandedField(expandedField === 'en' ? null : 'en')}
                  >
                    {expandedField === 'en' ? '🗕 收起' : '⛶ 展开全览'}
                  </button>
                </div>
                <textarea
                  className="rp-textarea"
                  style={{ minHeight: expandedField === 'en' ? 'clamp(26rem, 54vh, 44rem)' : 'clamp(12.5rem, 26vh, 26rem)', fontSize: '.88rem', lineHeight: 1.62, fontFamily: 'Consolas, "Cascadia Mono", monospace' }}
                  value={enPrompt}
                  onChange={(e) => setEnPrompt(e.target.value)}
                />
              </div>

              <div>
                <div className="rp-editor-head">
                  <label style={{ margin: 0 }}>🎯 AI 审片验收标准（发给队长后自动传递给质检台）</label>
                  <button
                    className="btn ghost sm"
                    onClick={() => setExpandedField(expandedField === 'qc' ? null : 'qc')}
                  >
                    {expandedField === 'qc' ? '🗕 收起' : '⛶ 展开全览'}
                  </button>
                </div>
                <textarea
                  className="rp-textarea"
                  style={{ minHeight: expandedField === 'qc' ? 'clamp(10rem, 22vh, 18rem)' : 'clamp(4.6rem, 9vh, 9rem)', fontSize: '.88rem', lineHeight: 1.58 }}
                  value={qcCriteria}
                  onChange={(e) => setQcCriteria(e.target.value)}
                />
              </div>

              <div className="row" style={{ marginTop: '.35rem', gap: '.45rem', flexWrap: 'wrap' }}>
                <button className="btn ghost sm" onClick={() => copyText(enPrompt, '英文提示词')}>📋 复制英文词</button>
                <button className="btn ghost sm" onClick={() => copyText(`【中文】\n${cnPrompt}\n\n【英文】\n${enPrompt}`, '中英全套')}>📋 复制中英全套</button>
                <button
                  className="btn ghost sm"
                  title="复制带专业导演精修指令的完整文本，直接粘贴到 ChatGPT / 网页版 Gemini / Claude 或其他软件继续打磨细节"
                  onClick={() => copyText(buildOptimizeCopyText({ title, cn: cnPrompt, en: enPrompt, qc: qcCriteria }), '带优化指令版（可直接粘到其他 AI 软件精修）')}
                >
                  ✨ 复制「带优化指令」
                </button>
                <div className="spacer" />
                <button
                  className="btn ghost sm"
                  title="先送到指挥台让队长帮你润色补充更细腻的画面与动作，暂不直接派单"
                  onClick={() => sendForPolish({ title, cn: cnPrompt, en: enPrompt, qc: qcCriteria })}
                >
                  💬 发指挥先打磨
                </button>
                <button className="btn ok" onClick={sendToBoss}>🚀 直接发队长成片</button>
              </div>
            </>
          )}
        </div>
      </div>

      {/* 中下区：爆款一键批量裂变 N 个高细节二创变体 */}
      {(enPrompt || cnPrompt) && (
        <div className="card" style={{ marginTop: '1.1rem' }}>
          <div className="card-head">
            <h3>🧬 爆款一键批量裂变（保留爆款运镜与光影基因，一次衍生多套高细节二创）</h3>
            {variants.length > 0 && (
              <div className="row" style={{ gap: '.4rem' }}>
                <button
                  className="btn ghost sm"
                  onClick={() => copyText(variants.map((v, i) => `【变体 ${i + 1} · ${v.title}】\n${v.angle}\n\n中文：\n${v.cnPrompt}\n\n英文：\n${v.enPrompt}`).join('\n\n---\n\n'), `全部 ${variants.length} 套裂变词`)}
                >
                  📋 一键复制全部变体
                </button>
                <button className="btn ok sm" onClick={sendAllVariantsToBoss}>
                  🚀 打包 {variants.length} 套发队长
                </button>
              </div>
            )}
          </div>
          <div className="row" style={{ gap: '.55rem', alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              style={{ flex: 1, minWidth: '18rem' }}
              value={fissionDir}
              onChange={(e) => setFissionDir(e.target.value)}
              disabled={fissionBusy}
              placeholder="可选：指定裂变方向（例：1. 换成圣诞老人 2. 换成小熊猫 3. 换成金毛犬；留空则由 AI 自动策划多角度爆款变体）"
            />
            <select
              value={fissionCount}
              disabled={fissionBusy}
              style={{ width: 'auto', padding: '.48rem .65rem' }}
              onChange={(e) => setFissionCount(Number(e.target.value))}
            >
              <option value={2}>裂变 2 套</option>
              <option value={3}>裂变 3 套</option>
              <option value={4}>裂变 4 套</option>
              <option value={5}>裂变 5 套</option>
            </select>
            <button className="btn" disabled={fissionBusy} onClick={runFission}>
              {fissionBusy ? '🧠 正在裂变高细节变体…' : `🧬 一键裂变 ${fissionCount} 套`}
            </button>
          </div>
          {fissionErr && <div className="note-box bad-t" style={{ marginTop: '.6rem' }}>{fissionErr}</div>}

          {variants.length > 0 && (
            <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(22rem, 1fr))', gap: '.85rem', marginTop: '.9rem' }}>
              {variants.map((v, idx) => (
                <div key={v.id} style={{ padding: '.8rem .9rem', borderRadius: '.75rem', border: '1px solid var(--line)', background: 'var(--surface)', display: 'flex', flexDirection: 'column', gap: '.45rem' }}>
                  <div className="row" style={{ justifyContent: 'space-between', gap: '.4rem' }}>
                    <strong style={{ fontSize: '.92rem' }}>#{idx + 1} {v.title}</strong>
                    <span className="tag t-approved">二创变体</span>
                  </div>
                  {v.angle && <div className="muted" style={{ fontSize: '.8rem' }}>💡 {v.angle}</div>}
                  <label style={{ margin: '.15rem 0 0', fontSize: '.76rem' }}>🇨🇳 中文高细节提示词（可改）</label>
                  <textarea
                    className="rp-textarea"
                    style={{ minHeight: '6.5rem', fontSize: '.84rem', lineHeight: 1.55 }}
                    value={v.cnPrompt}
                    onChange={(e) => setVariants((prev) => prev.map((x) => (x.id === v.id ? { ...x, cnPrompt: e.target.value } : x)))}
                  />
                  <label style={{ margin: '.1rem 0 0', fontSize: '.76rem' }}>🎬 英文执行提示词（可改）</label>
                  <textarea
                    className="rp-textarea"
                    style={{ minHeight: '7.5rem', fontSize: '.8rem', lineHeight: 1.5, fontFamily: 'Consolas, "Cascadia Mono", monospace' }}
                    value={v.enPrompt}
                    onChange={(e) => setVariants((prev) => prev.map((x) => (x.id === v.id ? { ...x, enPrompt: e.target.value } : x)))}
                  />
                  <div className="row" style={{ gap: '.35rem', flexWrap: 'wrap', marginTop: '.2rem' }}>
                    <button className="btn ghost sm" onClick={() => copyText(v.enPrompt, `变体 #${idx + 1} 英文词`)}>📋 复制英文</button>
                    <button
                      className="btn ghost sm"
                      onClick={() => copyText(buildOptimizeCopyText({ title: v.title, cn: v.cnPrompt, en: v.enPrompt, qc: v.qcCriteria }), `变体 #${idx + 1} 带优化指令版`)}
                    >
                      ✨ 复制优化版
                    </button>
                    <button
                      className="btn ghost sm"
                      onClick={() => sendForPolish({ title: v.title, cn: v.cnPrompt, en: v.enPrompt, qc: v.qcCriteria })}
                    >
                      💬 指挥打磨
                    </button>
                    <div className="spacer" />
                    <button className="btn ok sm" onClick={() => sendVariantToBoss(v)}>🚀 发队长</button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 底部：最近提词历史库（永久保存在本地，随时复用改词） */}
      {history.length > 0 && (
        <div className="card" style={{ marginTop: '1.1rem' }}>
          <div className="card-head">
            <h3>🕘 最近爆款提词库（{history.length} 条 · 点击随时回看/二次修改）</h3>
            <button
              className="btn ghost sm"
              onClick={() => { if (confirm('清空全部本地提词历史？')) saveHistory([]); }}
            >
              🗑️ 清空历史
            </button>
          </div>
          <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(17rem, 1fr))', gap: '.7rem' }}>
            {history.map((h) => (
              <div
                key={h.id}
                onClick={() => applyItem(h)}
                style={{
                  padding: '.65rem .8rem',
                  borderRadius: '.65rem',
                  border: '1px solid var(--line)',
                  background: 'var(--surface)',
                  cursor: 'pointer',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '.25rem',
                }}
              >
                <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap', gap: '.3rem' }}>
                  <strong style={{ fontSize: '.86rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{h.title}</strong>
                  <span className="tag t-queued" style={{ fontSize: '.68rem' }}>{h.mediaKind === 'image' ? '图' : '视频'}</span>
                </div>
                <div className="muted" style={{ fontSize: '.76rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {h.cnFullPrompt || h.styleSummary}
                </div>
                <div className="row" style={{ justifyContent: 'space-between', fontSize: '.7rem' }}>
                  <span className="muted">{new Date(h.at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
                  <span style={{ color: 'var(--accent)', fontWeight: 600 }}>点击载入 →</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
}
