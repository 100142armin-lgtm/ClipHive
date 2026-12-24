import { useEffect, useState } from 'react';
import type { AppState, Platform } from '../types';
import { DownloadIcon, TrashIcon } from '../icons';

const STATUS: Record<string, string> = { queued: '排队中', running: '生成中', review: '待质检', approved: '已通过', failed: '失败' };
type DraftShot = { voiceover: string; image_prompt: string; video_prompt: string; duration: string; sourceImage?: string; useTailFrame?: boolean };
type Draft = { title: string; cnText?: string; origScript?: string; sourceImages?: string[]; failedImages?: string[]; characterProfile?: string; fromSheet?: boolean; shots: DraftShot[] };
type SheetData = { headers: string[]; rows: string[][]; guessed: { foreignCol: number; cnCol: number; imageCol: number } };

const fileUrl = (p: string) => 'file:///' + p.replace(/\\/g, '/');

function firstCn(text: string) {
  const s = String(text || '').trim().replace(/^[\s「」『』“”"'【】\[\]0-9.、]+/, '');
  if (!s) return '未命名';
  const part = s.split(/[。！？!?\r\n；;]/)[0].trim() || s;
  return (part.replace(/[\\/:*?"<>|\s]/g, '').replace(/[，,、]+$/, '') || '未命名').slice(0, 24);
}
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}
function previewName(userName: string, cnText: string, langCode: string) {
  const u = userName.trim().replace(/[\\/:*?"<>|\s]/g, '');
  const l = langCode.trim().toUpperCase().replace(/[\\/:*?"<>|\s]/g, '') || 'LANG';
  return `ZB-${u}${firstCn(cnText)}-${todayStr()}-${l}`;
}
function countUrls(cell: string) {
  return (String(cell || '').match(/https?:\/\/[^\s,，;；"'<>]+/g) || []).length;
}

export default function Dashboard({ s, plats, goAccounts, goSettings }: { s: AppState; plats: Platform[]; goAccounts: () => void; goSettings: () => void }) {
  const [inputTab, setInputTab] = useState<'sheet' | 'manual'>('sheet');
  const [targetPlatform, setTargetPlatform] = useState<string>('muse');
  const [withImage, setWithImage] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [tip, setTip] = useState('');
  const [checkingPool, setCheckingPool] = useState<string | null>(null);

  // 表格导入相关状态
  const [userName, setUserName] = useState(s.settings.userName || '');
  const [langCode, setLangCode] = useState(s.settings.langCode || 'PT');
  const [sheetUrl, setSheetUrl] = useState(s.settings.sheetUrl || '');
  const [sheet, setSheet] = useState<SheetData | null>(null);
  const [cols, setCols] = useState({ foreignCol: 0, cnCol: 1, imageCol: 2 });
  const [checkedRows, setCheckedRows] = useState<number[]>([]);

  // 手动主题输入状态
  const [topic, setTopic] = useState('');

  useEffect(() => {
    if (s.settings.userName && !userName) setUserName(s.settings.userName);
    if (s.settings.langCode && !langCode) setLangCode(s.settings.langCode);
    if (s.settings.sheetUrl && !sheetUrl) setSheetUrl(s.settings.sheetUrl);
  }, [s.settings.userName, s.settings.langCode, s.settings.sheetUrl]);

  const quota = (id: string) => {
    const a = s.accounts.filter((x) => x.platform === id);
    const usable = a.filter((x) => x.enabled && x.loggedIn);
    return { n: a.length, usable: usable.length, busy: usable.filter((x) => x.busy).length, credits: usable.reduce((t, x) => t + x.credits, 0) };
  };
  const currentPlat = plats.find((p) => p.id === targetPlatform) || plats[0];
  const clean = (e: any) => String(e.message || e).replace(/^Error invoking remote method '[^']+': Error: /, '');
  const doExport = async (ids?: string[]) => { const r = await window.hive.exportProjects(ids); if (r.ok || r.msg !== '已取消') { setTip(r.ok ? '✅ ' + r.msg : r.msg); setTimeout(() => setTip(''), 3000); } };

  const applySheet = (data: SheetData) => {
    setSheet(data);
    setCols(data.guessed);
    const valid = data.rows.map((r, i) => ({ r, i })).filter(({ r }) => String(r[data.guessed.foreignCol] || '').trim()).map(({ i }) => i);
    setCheckedRows(valid);
    setMsg(`✅ 已读取表格：共 ${data.rows.length} 行（已自动勾选 ${valid.length} 条有效文案）`);
  };

  const loadGoogleSheet = async () => {
    if (!sheetUrl.trim()) return;
    setBusy(true); setMsg('正在读取 Google 表格…');
    try {
      await window.hive.setSettings({ sheetUrl: sheetUrl.trim(), userName: userName.trim(), langCode: langCode.trim().toUpperCase() });
      const data = await window.hive.loadSheet(sheetUrl.trim());
      applySheet(data);
    } catch (e: any) { setMsg('❌ ' + clean(e)); } finally { setBusy(false); }
  };

  const loadLocalCsv = async () => {
    setBusy(true); setMsg('');
    try {
      const data = await window.hive.loadCsv();
      if (data) applySheet(data);
    } catch (e: any) { setMsg('❌ ' + clean(e)); } finally { setBusy(false); }
  };

  const prepareFromSheet = async (useAiDirector: boolean) => {
    if (!sheet || !checkedRows.length) return;
    setBusy(true);
    await window.hive.setSettings({ userName: userName.trim(), langCode: langCode.trim().toUpperCase() });
    const out: Draft[] = [];
    try {
      for (let k = 0; k < checkedRows.length; k++) {
        const ri = checkedRows[k];
        const row = sheet.rows[ri] || [];
        const foreignText = String(row[cols.foreignCol] || '').trim();
        const cnText = String(row[cols.cnCol] || '').trim();
        const imageCell = String(row[cols.imageCol] || '').trim();
        if (!foreignText) continue;
        const title = await window.hive.formatExportName({ userName, cnText, langCode });
        setMsg(`⏳ 正在处理第 ${k + 1}/${checkedRows.length} 条：下载云盘原图并${useAiDirector ? '调用 AI 精修运镜词' : '本地无损切句直发'}…`);
        const res = await window.hive.prepareSheetRow({ rowIndex: ri + 1, title, foreignText, cnText, imageCell, langCode: langCode.trim().toUpperCase(), segmentSec: 8, useAiDirector });
        out.push({ ...res, fromSheet: true });
      }
      setDrafts(out);
      setMsg(`✅ 已准备 ${out.length} 条素材（${useAiDirector ? 'AI 导演精修' : '免 Key 直发模式'}），请在下方核对后点确认直接送入【${currentPlat?.name || targetPlatform}】！`);
    } catch (e: any) { setMsg('❌ ' + clean(e)); } finally { setBusy(false); }
  };

  const writeManualScripts = async () => {
    const topics = topic.split('\n').map((t) => t.trim()).filter(Boolean);
    if (!topics.length) return;
    setBusy(true); setMsg('');
    try {
      const list: Draft[] = [];
      for (const t of topics) list.push(await window.hive.storyboard(t));
      setDrafts(list);
    } catch (e: any) { setMsg('❌ ' + clean(e)); } finally { setBusy(false); }
  };

  const setShot = (di: number, si: number, k: keyof DraftShot, v: string) =>
    setDrafts((d) => d.map((x, i) => (i !== di ? x : { ...x, shots: x.shots.map((sh, j) => (j !== si ? sh : { ...sh, [k]: v })) })));

  const confirmDrafts = async () => {
    const isSheet = drafts.some((d) => d.fromSheet);
    const useImgStage = isSheet || targetPlatform === 'vids' ? false : withImage;
    await window.hive.createProjects(
      drafts.map((d) => ({ ...d, platform: targetPlatform, withImage: d.fromSheet || targetPlatform === 'vids' ? false : withImage, lockPlatform: true })),
      { platform: targetPlatform, withImage: useImgStage, lockPlatform: true },
    );
    setMsg(`✅ 已确认 ${drafts.length} 个项目，进入【${currentPlat?.name || targetPlatform}】独立账号池轮替生产`);
    setDrafts([]);
    setTopic('');
  };

  const total = s.projects.reduce((n, p) => n + p.shots.length, 0);
  const done = s.projects.reduce((n, p) => n + p.shots.filter((x) => x.status === 'approved').length, 0);

  const refreshPool = async (pid: string) => {
    setCheckingPool(pid);
    const pname = plats.find((p) => p.id === pid)?.name || pid;
    setMsg(`⏳ 正在后台检测【${pname}】账号池的真实剩余额度…`);
    try {
      const res = await window.hive.checkAllQuotas(pid);
      const ok = res.filter((r) => r.ok).length;
      setMsg(res.length ? `✅ 【${pname}】额度刷新完成：成功 ${ok}/${res.length} 个账号` : `⚠ 【${pname}】池内还没有启用中的账号`);
    } catch (e: any) {
      setMsg('❌ 刷新额度失败：' + clean(e));
    } finally {
      setCheckingPool(null);
    }
  };

  return (
    <>
      <h2>工作台 <span className="muted">（四大平台严格独立分池，额度仅在本平台多账号间轮替，绝不串池）</span></h2>
      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(15rem, 1fr))' }}>
        {plats.map((p) => {
          const q = quota(p.id);
          const active = targetPlatform === p.id;
          return (
            <div
              key={p.id}
              className={`card ${active ? 'glow' : ''}`}
              style={{ cursor: 'pointer', borderColor: active ? 'var(--accent)' : undefined, borderWidth: active ? 2 : 1 }}
              onClick={() => setTargetPlatform(p.id)}
            >
              <div className="row">
                <b>{p.name}</b>
                <div className="spacer" />
                {p.adapterReady ? <span className="tag t-approved">已就绪</span> : <span className="tag t-queued">待联调</span>}
              </div>
              <div className="big" style={{ marginTop: '.35rem' }}>
                {q.credits}<span className="muted" style={{ fontSize: '.9rem', marginLeft: 4 }}>{p.quotaUnit || '积分'}</span>
              </div>
              <div className="muted">本池可用 {q.usable}/{q.n} 号 · 工作中 {q.busy}</div>
              <div className="row" style={{ marginTop: '.7rem' }} onClick={(e) => e.stopPropagation()}>
                <button className={`chip ${active ? 'on' : ''}`} onClick={() => setTargetPlatform(p.id)}>{active ? '✓ 当前出片池' : '选此池出片'}</button>
                {p.adapterReady && q.n > 0 && (
                  <button className="btn ghost sm" disabled={checkingPool === p.id} onClick={() => refreshPool(p.id)}>{checkingPool === p.id ? '测中…' : '🔄 测额度'}</button>
                )}
                {q.n === 0 && <button className="btn ghost sm" onClick={goAccounts}>＋加号</button>}
              </div>
            </div>
          );
        })}
      </div>

      <div className="grid g2" style={{ marginTop: '1.2rem' }}>
        <div className="card">
          <div className="row" style={{ marginBottom: '.7rem' }}>
            <h3 style={{ margin: 0 }}>① 导入定稿素材</h3>
            <div className="spacer" />
            <div className="seg" title="视频画幅比例">
              <button className={(s.settings.aspectRatio || '9:16') === '9:16' ? 'on' : ''} onClick={() => window.hive.setSettings({ aspectRatio: '9:16' })}>📱 9:16 竖屏</button>
              <button className={s.settings.aspectRatio === '16:9' ? 'on' : ''} onClick={() => window.hive.setSettings({ aspectRatio: '16:9' })}>🖥 16:9 横屏</button>
            </div>
            <div className="seg">
              <button className={inputTab === 'sheet' ? 'on' : ''} onClick={() => setInputTab('sheet')}>📊 Google 表格</button>
              <button className={inputTab === 'manual' ? 'on' : ''} onClick={() => setInputTab('manual')}>✍️ 手动主题</button>
            </div>
          </div>

          {inputTab === 'sheet' ? (
            <>
              <div className="grid g2">
                <div>
                  <label style={{ marginTop: 0 }}>你的名字（用于成片命名）</label>
                  <input value={userName} placeholder="例：小明" onChange={(e) => setUserName(e.target.value)} />
                </div>
                <div>
                  <label style={{ marginTop: 0 }}>语言代码（手动填）</label>
                  <input value={langCode} placeholder="例：PT / EN / ES" onChange={(e) => setLangCode(e.target.value)} />
                </div>
              </div>
              <div className="muted" style={{ marginTop: 4 }}>成片命名预览：<code>{previewName(userName, '中文文案第一句', langCode)}</code></div>
              <label>Google 表格链接（需设为「知道链接的任何人可查看」）</label>
              <div className="row">
                <input style={{ flex: 1 }} value={sheetUrl} placeholder="https://docs.google.com/spreadsheets/d/..." onChange={(e) => setSheetUrl(e.target.value)} />
                <button className="btn" disabled={busy || !sheetUrl.trim()} onClick={loadGoogleSheet}>{busy ? '读取中…' : '📥 一键读取表格'}</button>
                <button className="btn ghost" disabled={busy} onClick={loadLocalCsv}>📂 本地 CSV</button>
              </div>
              <div className="muted" style={{ marginTop: '.6rem' }}>
                🎯 当前锁定目标平台池：<b style={{ color: 'var(--accent)' }}>{currentPlat?.name || targetPlatform}</b>（只在该平台池内多账号间轮替免费额度，绝不跨平台串池）
              </div>
              {!s.settings.llm && <button className="btn ghost sm" style={{ marginTop: 8 }} onClick={goSettings}>先配置文案/视觉 AI Key</button>}
            </>
          ) : (
            <>
              <textarea value={topic} onChange={(e) => setTopic(e.target.value)} placeholder={'每行一个主题：\n例：一只会唱歌跳舞的猫\n例：夏日海边咖啡馆氛围短片'} />
              <div className="row" style={{ margin: '.7rem 0' }}>
                <label style={{ margin: 0 }}><input type="checkbox" style={{ width: 'auto' }} checked={withImage} onChange={(e) => setWithImage(e.target.checked)} /> 先出分镜图，质检后再生成视频</label>
              </div>
              <div className="row">
                <button className="btn" disabled={busy || !topic.trim()} onClick={writeManualScripts}>{busy ? '✍️ AI 正在写文案…' : '✍️ 生成文案'}</button>
                {!s.settings.llm && <button className="btn ghost" onClick={goSettings}>先配置文案引擎</button>}
              </div>
            </>
          )}
          {msg && <p style={{ marginBottom: 0 }}>{msg}</p>}
        </div>

        <div className="card">
          <div className="row">
            <h3 style={{ margin: 0 }}>总体进度</h3>
            <div className="spacer" />
            <label style={{ margin: 0, fontSize: '.88rem', cursor: 'pointer' }} title="开启后每段视频通过软件自动技术质检（文件完整/画面有效/时长达标）即自动放行续写与拼片，无需人工逐段点击；仍可随时在质检台抽查退回">
              <input type="checkbox" style={{ width: 'auto' }} checked={!!s.settings.autoApprove} onChange={(e) => window.hive.setSettings({ autoApprove: e.target.checked })} /> 🤖 自动质检放行（无人值守连跑成片）
            </label>
          </div>
          <div className="big" style={{ marginTop: '.4rem' }}>{done}<span className="muted"> / {total} 个分镜已通过</span></div>
          <div className="bar" style={{ margin: '.6rem 0' }}><i style={{ width: total ? `${(done / total) * 100}%` : 0 }} /></div>
          <div className="muted">排队 {count(s, 'queued')} · 生成中 {count(s, 'running')} · 待质检 {count(s, 'review')} · 失败 {count(s, 'failed')}</div>
          <p className="muted" style={{ marginTop: '1rem' }}>
            💡 <b>定稿表格流程</b>：一键读表 → 自动下载 Google 云盘原图（支持单图/多图/文件夹）→ AI 看图写运镜与尾帧续写词（原文一字不改）→ 音画同步直出 → 双语质检成片。
          </p>
        </div>
      </div>

      {inputTab === 'sheet' && sheet && (
        <div className="card glow" style={{ marginTop: '1.2rem' }}>
          <div className="row">
            <h3 style={{ margin: 0 }}>📋 表格预览（共 {sheet.rows.length} 行，已勾选 {checkedRows.length} 条）</h3>
            <div className="spacer" />
            <button className="btn ghost sm" onClick={() => setCheckedRows(checkedRows.length === sheet.rows.length ? [] : sheet.rows.map((_, i) => i))}>
              {checkedRows.length === sheet.rows.length ? '取消全选' : '全选全部'}
            </button>
            <button className="btn ok" disabled={busy || !checkedRows.length} onClick={() => prepareFromSheet(false)} title="完全不需要第三方 API Key，自动下载原图并按句切分直接发给 Muse / Vids / Flow">
              {busy ? '处理中…' : `⚡ 免 Key 直发拆单（${checkedRows.length}条）`}
            </button>
            {s.settings.llm && (
              <button className="btn ghost" disabled={busy || !checkedRows.length} onClick={() => prepareFromSheet(true)} title="使用设置里配置的 Gemini/LLM Key 看图精修运镜词">
                🎬 用 AI Key 精修运镜
              </button>
            )}
          </div>
          <div className="grid" style={{ gridTemplateColumns: '1fr 1fr 1fr', margin: '.8rem 0' }}>
            <div><label style={{ marginTop: 0 }}>原始外语文案列（用于制作）</label>
              <select value={cols.foreignCol} onChange={(e) => setCols({ ...cols, foreignCol: Number(e.target.value) })}>
                {sheet.headers.map((h, i) => <option key={i} value={i}>{h}</option>)}
              </select></div>
            <div><label style={{ marginTop: 0 }}>中文对照列（仅供查看与命名）</label>
              <select value={cols.cnCol} onChange={(e) => setCols({ ...cols, cnCol: Number(e.target.value) })}>
                {sheet.headers.map((h, i) => <option key={i} value={i}>{h}</option>)}
              </select></div>
            <div><label style={{ marginTop: 0 }}>Google 云盘图片列（单/多图）</label>
              <select value={cols.imageCol} onChange={(e) => setCols({ ...cols, imageCol: Number(e.target.value) })}>
                {sheet.headers.map((h, i) => <option key={i} value={i}>{h}</option>)}
              </select></div>
          </div>
          <div style={{ maxHeight: '18rem', overflow: 'auto' }}>
            <table>
              <thead><tr><th style={{ width: 42 }}>选</th><th>自动成片名</th><th>中文参考（仅自看）</th><th>外语原文（制作不改）</th><th>图片链接</th></tr></thead>
              <tbody>
                {sheet.rows.map((r, i) => {
                  const fTxt = String(r[cols.foreignCol] || '').trim();
                  const cTxt = String(r[cols.cnCol] || '').trim();
                  const iTxt = String(r[cols.imageCol] || '').trim();
                  const checked = checkedRows.includes(i);
                  return (
                    <tr key={i}>
                      <td><input type="checkbox" style={{ width: 'auto' }} checked={checked} onChange={() => setCheckedRows((p) => (checked ? p.filter((x) => x !== i) : [...p, i]))} /></td>
                      <td><code>{previewName(userName, cTxt, langCode)}</code></td>
                      <td className="muted">{cTxt.slice(0, 32)}{cTxt.length > 32 ? '…' : ''}</td>
                      <td>{fTxt.slice(0, 48)}{fTxt.length > 48 ? '…' : ''}</td>
                      <td><span className="tag t-running">{countUrls(iTxt)} 个链接</span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {drafts.length > 0 && (
        <div className="card glow" style={{ marginTop: '1.2rem' }}>
          <h3>② 运镜与续写提示词审阅 — 核对无误后点确认即进入视频生成队列</h3>
          {drafts.map((d, di) => (
            <div key={di} style={{ marginBottom: '1.2rem', paddingBottom: '1rem', borderBottom: '1px solid var(--line)' }}>
              <label>成片名称（可微调）</label>
              <input value={d.title} onChange={(e) => setDrafts((x) => x.map((y, i) => (i === di ? { ...y, title: e.target.value } : y)))} />
              {d.cnText && <div className="muted" style={{ marginTop: '.4rem' }}>🇨🇳 中文参考（仅供自看）：{d.cnText}</div>}
              {d.characterProfile && <div className="muted" style={{ marginTop: '.3rem' }}>🎭 人物与声线锚定：{d.characterProfile}</div>}
              {d.sourceImages && d.sourceImages.length > 0 && (
                <div className="row" style={{ marginTop: '.6rem' }}>
                  {d.sourceImages.map((img, k) => (
                    <div key={k} style={{ textAlign: 'center' }}>
                      <img src={fileUrl(img)} className="thumb" style={{ width: '7.5rem', height: '4.5rem' }} />
                      <div className="muted" style={{ fontSize: '.75rem' }}>原图 {k + 1}</div>
                    </div>
                  ))}
                  {d.failedImages && d.failedImages.length > 0 && <span className="bad-t">⚠ {d.failedImages.length} 张云盘图下载失败（请检查云盘共享权限）</span>}
                </div>
              )}
              {d.shots.map((sh, si) => (
                <div key={si} className="card" style={{ marginTop: '.6rem', background: 'var(--bg)' }}>
                  <div className="row">
                    <b>镜头 {si + 1}</b> <span className="muted">· {sh.duration}</span>
                    {sh.useTailFrame ? <span className="tag t-review">🔗 尾帧续写（接镜头 {si} 尾帧）</span> : sh.sourceImage ? <span className="tag t-approved">🖼 使用定稿原图</span> : null}
                  </div>
                  <label>外语台词（严格忠于原文）</label>
                  <textarea style={{ minHeight: '3.2rem' }} value={sh.voiceover} onChange={(e) => setShot(di, si, 'voiceover', e.target.value)} />
                  {!d.fromSheet && (
                    <>
                      <label>分镜图提示词（英文）</label>
                      <textarea style={{ minHeight: '3.2rem' }} value={sh.image_prompt} onChange={(e) => setShot(di, si, 'image_prompt', e.target.value)} />
                    </>
                  )}
                  <label>视频运镜与音画演绎提示词（英文）</label>
                  <textarea style={{ minHeight: '4rem' }} value={sh.video_prompt} onChange={(e) => setShot(di, si, 'video_prompt', e.target.value)} />
                </div>
              ))}
            </div>
          ))}
          <div className="row">
            <button className="btn ok" onClick={confirmDrafts}>✅ 确认提示词，进入批量生产队列</button>
            <button className="btn ghost" onClick={() => setDrafts([])}>清空审阅区</button>
          </div>
        </div>
      )}

      <div className="card" style={{ marginTop: '1.2rem' }}>
        <div className="row">
          <h3 style={{ margin: 0 }}>③ 项目队列（点击项目名展开查看）</h3>
          <div className="spacer" />
          {tip && <span className="ok-t">{tip}</span>}
          <button className="btn ghost sm" disabled={!s.projects.length} onClick={() => doExport()}><span className="i"><DownloadIcon /></span>一键导出全部</button>
          <button className="btn ghost sm" disabled={!s.projects.length} onClick={() => confirm(`清空全部 ${s.projects.length} 个项目？此操作不可恢复（建议先导出）`) && window.hive.clearProjects()}><span className="i"><TrashIcon /></span>清空全部</button>
        </div>
        {s.projects.length === 0 && <div className="muted" style={{ marginTop: '.5rem' }}>还没有项目。</div>}
        {s.projects.map((p) => (
          <div key={p.id} style={{ borderBottom: '1px solid var(--line)', padding: '.6rem 0' }}>
            <div className="row">
              <b style={{ cursor: 'pointer' }} onClick={() => setOpen(open === p.id ? null : p.id)}>{open === p.id ? '▼' : '▶'} {p.title}</b>
              {(p.platform || p.lockedPlatform) && <span className="tag t-running">{plats.find((x) => x.id === (p.platform || p.lockedPlatform))?.name || p.platform || p.lockedPlatform}</span>}
              <div className="spacer" />
              <button className="ico-btn sm" title="导出该主题文案" onClick={() => doExport([p.id])}><DownloadIcon /></button>
              <button className="ico-btn sm danger" title="删除该主题" onClick={() => confirm(`删除「${p.title}」？`) && window.hive.removeProject(p.id)}><TrashIcon /></button>
              {p.finalFile && p.finalFile !== 'composing' ? <button className="btn sm" onClick={() => window.hive.reveal(p.finalFile!)}>📂 成片</button> : p.finalFile === 'composing' ? <span className="muted">合成中…</span> : null}
            </div>
            <div style={{ marginTop: 4 }}>{p.shots.map((x) => <span key={x.id} className={`tag t-${x.status}`} style={{ marginRight: 4 }}>{x.index}{x.useTailFrame ? '续' : x.stage === 'image' ? '图' : '视'}·{STATUS[x.status]}</span>)}</div>
            {open === p.id && (
              <div style={{ marginTop: '.6rem' }}>
                {p.cnText && <div className="muted" style={{ marginBottom: '.4rem' }}>🇨🇳 中文参考：{p.cnText}</div>}
                {p.sourceImages && p.sourceImages.length > 0 && (
                  <div className="row" style={{ marginBottom: '.5rem' }}>
                    {p.sourceImages.map((img, idx) => <img key={idx} src={fileUrl(img)} className="thumb" style={{ width: '6rem', height: '3.6rem' }} />)}
                  </div>
                )}
                {p.shots.map((x) => (
                  <div key={x.id} className="card" style={{ marginTop: '.4rem', background: 'var(--bg)' }}>
                    <b>镜头 {x.index}</b> <span className="muted">· {x.duration}{x.useTailFrame ? ' · 尾帧续写' : ''}</span>
                    <div>🎙 {x.voiceover}</div>
                    {x.imagePrompt && <div className="muted">🖼 {x.imagePrompt}</div>}
                    <div className="muted">🎬 {x.videoPrompt}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </>
  );
}

const count = (s: AppState, st: string) => s.projects.reduce((n, p) => n + p.shots.filter((x) => x.status === st).length, 0);
