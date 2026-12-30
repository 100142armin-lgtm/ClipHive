import { useEffect, useRef, useState } from 'react';
import type { AppState, BrowserEngineInfo, UpdateInfo, UpdateProgress } from '../types';
import { EyeIcon, EyeOffIcon, CopyIcon, TrashIcon } from '../icons';
import CloudAuthCard from '../components/CloudAuthCard';
import ProductionPrefsCard from '../components/ProductionPrefsCard';

type Det = { id: string; name: string; base: string; model: string; models?: string[] };

export default function Settings({
  s,
  updateInfo,
  updateProgress,
  onOpenUpdateModal,
}: {
  s: AppState;
  updateInfo?: UpdateInfo | null;
  updateProgress?: UpdateProgress | null;
  onOpenUpdateModal?: () => void;
}) {
  const [key, setKey] = useState('');
  const [show, setShow] = useState(false);
  const [det, setDet] = useState<Det | null>(null);
  const [state, setState] = useState<'idle' | 'checking' | 'none'>('idle');
  const [adv, setAdv] = useState(false);
  const [showMcpJson, setShowMcpJson] = useState(false);
  const [llmNote, setLlmNote] = useState('');
  const [testBusy, setTestBusy] = useState(false);
  const [testRes, setTestRes] = useState<{ ok: boolean; msg: string } | null>(null);
  const [showCapBrain, setShowCapBrain] = useState(false);
  const [capKey, setCapKey] = useState('');
  const [capDet, setCapDet] = useState<Det | null>(null);
  const [capNote, setCapNote] = useState('');
  const [mcpNote, setMcpNote] = useState('');
  const [api, setApi] = useState({ url: '', mcpUrl: '', token: '', pairCode: '' });
  const [appVer, setAppVer] = useState('1.0.0');
  const [updateRepo, setUpdateRepo] = useState('');
  const [showRepoEdit, setShowRepoEdit] = useState(false);
  const [checkingUpd, setCheckingUpd] = useState(false);
  const [updNote, setUpdNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [engInfo, setEngInfo] = useState<BrowserEngineInfo | null>(null);
  const saved = s.settings.llm;

  useEffect(() => { window.hive.apiInfo().then(setApi); }, [s.settings.pairCode]);
  useEffect(() => {
    window.hive.browserEngineInfo().then(setEngInfo).catch(() => {});
  }, [s.settings.browserEngine, s.settings.chromeBrowserId]);
  useEffect(() => {
    window.hive.appInfo().then((info) => {
      if (info?.version) setAppVer(info.version);
      if (info?.repo) setUpdateRepo(info.repo);
    }).catch(() => {});
  }, [s.settings.updateRepo]);

  const checkNow = async () => {
    setCheckingUpd(true);
    setUpdNote(null);
    try {
      const res = await window.hive.checkUpdate(updateRepo.trim() || undefined);
      if (res.hasUpdate) {
        setUpdNote({ ok: true, text: `✨ ${res.message}，点击右侧按钮即可一键升级！` });
      } else {
        setUpdNote({ ok: true, text: `✅ ${res.message}` });
      }
    } catch (e: any) {
      setUpdNote({ ok: false, text: `❌ ${String(e?.message || e)}` });
    } finally {
      setCheckingUpd(false);
    }
  };
  const hydratedRef = useRef(false);

  useEffect(() => {
    if (!saved?.hasKey) { hydratedRef.current = false; return; }
    if (hydratedRef.current) return;
    hydratedRef.current = true;
    window.hive.getLlmKey().then(async (k) => {
      setKey(k);
      const baseDet: Det = { id: 'saved', name: saved.provider, base: saved.base, model: saved.model };
      setDet(baseDet);
      if (k && k.trim().length >= 15) {
        const detected = await window.hive.detectKey(k.trim()).catch(() => null);
        if (detected?.models?.length) {
          const list = detected.models.includes(saved.model) ? detected.models : [saved.model, ...detected.models];
          setDet((prev) => (prev && prev.id === 'saved' ? { ...prev, models: list } : prev));
        }
      }
    });
  }, [saved?.provider, saved?.model, saved?.hasKey]);

  const flashLlm = (m: string) => { setLlmNote(m); setTimeout(() => setLlmNote(''), 3500); };
  const flashMcp = (m: string) => { setMcpNote(m); setTimeout(() => setMcpNote(''), 2500); };

  const persistLlm = async (next: Det, k: string, toast = '✅ 已自动保存，重启不会丢失') => {
    const clean = k.trim();
    if (!clean || !next.base || !next.model) return;
    await window.hive.saveLlm({ provider: next.name, base: next.base, model: next.model, key: clean });
    flashLlm(toast);
  };

  const parsedKeys = key.split(/[\r\n,;]+/).map((x) => x.trim()).filter((x) => x.length >= 8);
  const keyCount = parsedKeys.length || saved?.keyCount || 0;
  const maskedPreview = parsedKeys.map((k, i) => `#${i + 1}  ${k.slice(0, 8)}••••••••${k.slice(-4)}`).join('\n');

  const onKey = async (v: string) => {
    setKey(v); setDet(null); setTestRes(null);
    const list = v.split(/[\r\n,;]+/).map((x) => x.trim()).filter((x) => x.length >= 8);
    if (!list.length || list[0].length < 15) { setState('idle'); return; }
    setState('checking');
    const r = await window.hive.detectKey(list.join('\n'));
    setDet(r); setState(r ? 'idle' : 'none');
    if (r) {
      await persistLlm(r, list.join('\n'), `✅ 已自动识别并保存 ${list.length} 把 Key，重启不会丢失`);
    }
  };

  const runVisualTest = async () => {
    setTestBusy(true);
    setTestRes(null);
    try {
      const r = await window.hive.testVisualLlm({
        key: key.trim(),
        base: det?.base || saved?.base || '',
        model: det?.model || saved?.model || '',
      });
      const finalModel = r.usedModel || det?.model || saved?.model || 'gemini-3.5-flash-lite';
      const finalBase = r.usedBase || det?.base || saved?.base || '';
      const nextDet: Det = {
        id: 'saved',
        name: det?.name || saved?.provider || 'Google Gemini',
        base: finalBase,
        model: finalModel,
        models: det?.models ? (det.models.includes(finalModel) ? det.models : [finalModel, ...det.models]) : [finalModel],
      };
      setDet(nextDet);
      await persistLlm(nextDet, key, '✅ 测试通过并已自动保存');
      const total = r.totalKeys || 1;
      const okCnt = r.okKeys || 1;
      const detailLines = total > 1 && r.details
        ? '\n' + r.details.map((d) => d.ok ? `  • Key #${d.index} (${d.mask}): ✅ ${(Number(d.latencyMs || 0) / 1000).toFixed(2)}s` : `  • Key #${d.index} (${d.mask}): ❌ ${d.error}`).join('\n')
        : '';
      setTestRes({
        ok: true,
        msg: total > 1
          ? `✅ 多 Key 轮替池已就绪：${okCnt}/${total} 把 Key 测试通过！（模型 ${finalModel}，遇到 429 限流将 0 秒自动切下一把 Key）${detailLines}`
          : `✅ 视觉审片与内置队长通道正常！模型 ${finalModel}，响应 ${(r.latencyMs / 1000).toFixed(2)}s（${r.supportsNativeVideo ? '已启用原生整段视频防穿帮' : '四宫格对比图模式'}）`,
      });
    } catch (e: unknown) {
      const raw = String((e as { message?: string })?.message || e || '测试失败').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
      setTestRes({ ok: false, msg: `❌ 视觉审片失败：${raw}` });
    } finally {
      setTestBusy(false);
    }
  };

  const mcpSnippet = JSON.stringify({
    mcpServers: {
      cliphive: {
        url: api.mcpUrl || 'http://127.0.0.1:8765/mcp',
        headers: { Authorization: `Bearer ${api.token}` },
      },
    },
  }, null, 2);

  return (
    <>
      <div className="page-head">
        <h2>设置 <span className="muted">（一次性配置中心 · 高频质检开关已移至「质检台」）</span></h2>
      </div>
      <div className="settings-grid">
        <ProductionPrefsCard s={s} />

        <div className="card" style={{ display: 'flex', flexDirection: 'column' }}>
          <div className="card-head">
            <h3>🧠 AI 视觉审片与内置队长引擎</h3>
            {saved?.hasKey ? (
              <span className="tag t-approved">
                ● 已就绪{keyCount > 1 ? ` · ${keyCount} 把 Key 轮替` : ''} · {saved.model}
              </span>
            ) : (
              <span className="tag t-review">未配置（推荐免费 Gemini Key）</span>
            )}
          </div>
          <p className="muted" style={{ marginTop: 0 }}>
            内置队长与 AI 整段看片审片共用此 Key 池；<b>支持一行贴 1 把或多把免费 Key</b>，高并发撞限流（429）自动 0 秒轮替下一把！
          </p>

          <div className="row" style={{ justifyContent: 'space-between', marginTop: '.2rem', marginBottom: '.25rem' }}>
            <label style={{ margin: 0 }}>API Key 池（一行一个，自动识别并保存）</label>
            <span className="muted" style={{ fontSize: '.78rem' }}>{keyCount > 0 ? `当前已填 ${keyCount} 把 Key` : '可放 1~10 把'}</span>
          </div>
          <div className="keybox" style={{ alignItems: 'flex-start' }}>
            {show || !key ? (
              <textarea
                placeholder={'粘贴 1 把或多把 API Key（一行一个，自动轮替防限流）…\n例：\nAQ.Ab8RN6...（第1把）\nAQ.Ab8RN6...（第2把）'}
                value={key}
                onChange={(e) => onKey(e.target.value)}
                spellCheck={false}
                autoComplete="off"
                style={{ flex: 1, minHeight: keyCount > 1 ? '5.2rem' : '3.4rem', maxHeight: '9rem', fontFamily: 'Consolas, monospace', fontSize: '.84rem', lineHeight: 1.5 }}
              />
            ) : (
              <div
                onClick={() => setShow(true)}
                title="点击展开编辑或继续换行粘贴更多 Key"
                style={{
                  flex: 1,
                  minHeight: keyCount > 1 ? '4.5rem' : '2.6rem',
                  maxHeight: '9rem',
                  overflow: 'auto',
                  padding: '.5rem .75rem',
                  borderRadius: '.6rem',
                  border: '1px solid var(--line)',
                  background: 'var(--surface)',
                  fontFamily: 'Consolas, monospace',
                  fontSize: '.84rem',
                  lineHeight: 1.55,
                  whiteSpace: 'pre',
                  cursor: 'pointer',
                }}
              >
                {maskedPreview || '••••••••••••••'}
              </div>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '.35rem' }}>
              <button className="ico-btn sm" title={show ? '隐藏明文' : '显示明文 / 追加更多 Key'} onClick={() => setShow(!show)}>{show ? <EyeOffIcon /> : <EyeIcon />}</button>
              <button className="ico-btn sm" title="复制全部 Key" disabled={!key} onClick={() => { window.hive.copy(key); flashLlm('✅ 已复制全部 Key'); }}><CopyIcon /></button>
              <button className="ico-btn sm danger" title="清除已保存的 Key 池" disabled={!saved} onClick={async () => { if (confirm('清除已保存的全部 API Key？')) { await window.hive.clearLlm(); setKey(''); setDet(null); setTestRes(null); flashLlm('已清除 Key 池'); } }}><TrashIcon /></button>
            </div>
          </div>
          {llmNote && <div className="ok-t" style={{ fontSize: '.84rem', marginTop: '.4rem' }}>{llmNote}</div>}
          {state === 'checking' && <div className="muted" style={{ marginTop: '.4rem' }}>识别中…</div>}
          {state === 'none' && <div className="bad-t" style={{ fontSize: '.84rem', marginTop: '.4rem' }}>未能识别厂商或 Key 无效，可展开高级设置手动填写。</div>}

          {det && det.models && det.models.length > 1 && (
            <div style={{ marginTop: '.35rem' }}>
              <label>审片与导演模型（{det.name}）</label>
              <select
                value={det.model}
                onChange={async (e) => {
                  const next = { ...det, model: e.target.value };
                  setDet(next);
                  await persistLlm(next, key, `✅ 已切换并保存模型 ${e.target.value}`);
                }}
              >
                {det.models.slice(0, 30).map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
            </div>
          )}

          {adv && (
            <div className="grid g2" style={{ marginTop: '.45rem' }}>
              <div><label>Base URL</label><input value={det?.base || ''} onChange={(e) => setDet({ id: 'custom', name: det?.name || '自定义', base: e.target.value, model: det?.model || '' })} /></div>
              <div><label>模型名称</label><input value={det?.model || ''} onChange={(e) => setDet({ id: 'custom', name: det?.name || '自定义', base: det?.base || '', model: e.target.value })} /></div>
            </div>
          )}

          <div className="row" style={{ marginTop: 'auto', paddingTop: '.85rem', gap: '.5rem', flexWrap: 'wrap' }}>
            <button className="btn sm" disabled={!det || !key} onClick={async () => { await window.hive.saveLlm({ provider: det!.name, base: det!.base, model: det!.model, key: key.trim() }); flashLlm(`✅ 已保存 ${keyCount || 1} 把 Key`); }}>💾 保存</button>
            <button className="btn ghost sm" disabled={testBusy || !key.trim()} onClick={runVisualTest}>{testBusy ? '⏳ 逐个测试中…' : (keyCount > 1 ? `🧪 逐个测试全部 ${keyCount} 把 Key` : '🧪 测试视觉审片 Key')}</button>
            <div className="spacer" />
            <button className="btn ghost sm" onClick={() => setShowCapBrain(!showCapBrain)}>
              {showCapBrain ? '收起队长大脑' : `🧠 队长独立大脑${s.settings.captainLlm?.hasKey ? ' (已配)' : ''}`}
            </button>
            <button className="btn ghost sm" onClick={() => setAdv(!adv)}>{adv ? '收起高级' : '⚙ 高级设置'}</button>
          </div>
          {showCapBrain && (
            <div className="note-box" style={{ marginTop: '.65rem', display: 'flex', flexDirection: 'column', gap: '.45rem' }}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <b>🧠 内置队长独立大脑（可选 · 支持 GPT / Claude / DeepSeek / OpenRouter）</b>
                {s.settings.captainLlm?.hasKey && (
                  <button
                    className="btn ghost sm"
                    onClick={async () => {
                      await window.hive.clearCaptainLlm();
                      setCapKey(''); setCapDet(null);
                      setCapNote('✅ 已恢复复用上方免费 Gemini Key（自动挑最强 Pro/Flash）');
                    }}
                  >
                    恢复复用 Gemini Key
                  </button>
                )}
              </div>
              <span className="muted" style={{ fontSize: '.8rem' }}>
                留空则默认复用上方 Gemini Key 并自动优先最新 Pro/Flash 旗舰模型；若想让 ChatGPT / Claude / DeepSeek 单独当总导演（同时保持免费 Gemini 做视频审片），直接粘贴对应 API Key 即可：
              </span>
              <input
                value={capKey}
                placeholder={s.settings.captainLlm?.hasKey ? `已配置独立大脑：${s.settings.captainLlm.provider} · ${s.settings.captainLlm.model}（粘贴新 Key 可替换）` : '可选：粘贴 OpenAI (sk-proj-...) / OpenRouter (sk-or-...) / DeepSeek Key'}
                spellCheck={false}
                onChange={async (e) => {
                  const v = e.target.value;
                  setCapKey(v);
                  setCapNote('');
                  if (v.trim().length >= 15) {
                    const r = await window.hive.detectKey(v.trim()).catch(() => null);
                    setCapDet(r);
                  } else {
                    setCapDet(null);
                  }
                }}
              />
              {capDet && (
                <div className="row" style={{ gap: '.45rem' }}>
                  <select
                    style={{ flex: 1 }}
                    value={capDet.model}
                    onChange={(e) => setCapDet({ ...capDet, model: e.target.value })}
                  >
                    {(capDet.models && capDet.models.length ? capDet.models : [capDet.model]).slice(0, 30).map((m) => <option key={m} value={m}>{m}</option>)}
                  </select>
                  <button
                    className="btn ok sm"
                    onClick={async () => {
                      await window.hive.saveCaptainLlm({ provider: capDet.name, base: capDet.base, model: capDet.model, key: capKey.trim() });
                      setCapNote(`✅ 队长已切换至独立大脑：${capDet.name} · ${capDet.model}（AI 审片仍继续使用上方免费 Gemini）`);
                    }}
                  >
                    保存队长大脑
                  </button>
                </div>
              )}
              {capNote && <div className="ok-t" style={{ fontSize: '.8rem' }}>{capNote}</div>}
            </div>
          )}
          {testRes && (
            <div className={`note-box ${testRes.ok ? 'ok-t' : 'bad-t'}`} style={{ marginTop: '.6rem', fontSize: '.84rem', lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
              {testRes.msg}
            </div>
          )}
        </div>

        <CloudAuthCard s={s} />

        <div className="card" style={{ display: 'flex', flexDirection: 'column' }}>
          <div className="card-head">
            <h3>🚀 运行模式与网络代理</h3>
            <span className={`tag ${s.settings.mode === 'real' ? 't-approved' : 't-review'}`}>
              {s.settings.mode === 'real' ? '● 真实网页生产' : '演示模拟'}
            </span>
          </div>
          <div className="seg" style={{ alignSelf: 'flex-start', marginBottom: '.65rem' }}>
            <button className={s.settings.mode === 'demo' ? 'on' : ''} onClick={() => window.hive.setSettings({ mode: 'demo' })}>演示模式（模拟生成）</button>
            <button className={s.settings.mode === 'real' ? 'on' : ''} onClick={() => window.hive.setSettings({ mode: 'real' })}>🚀 真实网页模式</button>
          </div>
          <p className="muted" style={{ marginTop: 0 }}>真实网页模式将在后台驱动所选平台池的隔离浏览器窗口自动上传首帧/尾帧、发送提示词、等待渲染并下载成片（Muse AI、Google Flow、Google Vids 三大池已全量就绪）。</p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '.55rem', marginTop: '.4rem' }}>
            <div style={{ padding: '.6rem .75rem', borderRadius: '.65rem', background: 'var(--surface)', border: '1px solid var(--line)' }}>
              <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: '.5rem', flexWrap: 'wrap' }}>
                <div className="row" style={{ gap: '.45rem', alignItems: 'center', flexWrap: 'wrap' }}>
                  <b style={{ fontSize: '.86rem' }}>🌐 本机正版浏览器（Chromium 内核）</b>
                  <span className={`tag ${engInfo?.chromeAvailable ? 't-approved' : 't-review'}`}>
                    {engInfo?.chromeAvailable ? `● 已就绪：${engInfo.chromeName}` : '未检测到 Chrome/Edge'}
                  </span>
                </div>
                {engInfo && engInfo.detected.length > 1 && (
                  <select
                    style={{ width: 'auto', minWidth: '10.5rem', padding: '.22rem .45rem', fontSize: '.8rem' }}
                    value={s.settings.chromeBrowserId || ''}
                    onChange={(e) => window.hive.setSettings({ chromeBrowserId: e.target.value })}
                    title="选择「正版浏览器引擎」优先使用的本机 Chromium 浏览器"
                  >
                    <option value="">自动优先 Google Chrome</option>
                    {engInfo.detected.map((b) => (
                      <option key={b.id} value={b.id}>{b.name}</option>
                    ))}
                  </select>
                )}
              </div>
              <div className="muted" style={{ fontSize: '.76rem', lineHeight: 1.48, marginTop: '.35rem' }}>
                {engInfo && !engInfo.chromeAvailable ? (
                  <span style={{ color: 'var(--warn)' }}>⚠ 未检测到 Chrome / Edge / Brave，当前账号将使用内置浏览器引擎；安装 Google Chrome 后即可在登录新号时自由选用。</span>
                ) : (
                  <span>
                    已登录老号自动保持原引擎免重登；新号在「账号管理」点登录时自由二选一（正版 Chrome / 内置浏览器），同池无缝混跑，<b>100% 不碰你的私人 Chrome</b>。
                  </span>
                )}
              </div>
            </div>
            <label className="check-row" style={{ margin: 0, padding: '.55rem .7rem', borderRadius: '.6rem', background: 'var(--surface)', border: '1px solid var(--line)' }}>
              <input type="checkbox" checked={s.settings.allowSystemNetwork !== false} onChange={(e) => window.hive.setSettings({ allowSystemNetwork: e.target.checked })} />
              <span>默认兼容系统代理 / 全局 VPN（未给账号单配代理时自动走当前梯子）</span>
            </label>
            <label className="check-row" style={{ margin: 0, padding: '.55rem .7rem', borderRadius: '.6rem', background: 'var(--surface)', border: '1px solid var(--line)' }}>
              <input type="checkbox" checked={s.settings.sameIpStagger !== false} onChange={(e) => window.hive.setSettings({ sameIpStagger: e.target.checked })} />
              <span>🛡️ 同 IP 串行错峰防风控（多号共用同一网络时，同平台自动错开 5~12 秒提交；已给每个号单配独立代理可取消）</span>
            </label>
            <label className="check-row" style={{ margin: 0, padding: '.55rem .7rem', borderRadius: '.6rem', background: 'var(--surface)', border: '1px solid var(--line)' }}>
              <input type="checkbox" checked={!!s.settings.showWorkerWindow} onChange={(e) => window.hive.setSettings({ showWorkerWindow: e.target.checked })} />
              <span>👁️ 生成时主动弹出队员窗口（排查网页异常时勾选，默认后台静默运行）</span>
            </label>
          </div>
        </div>

        <div className="card settings-span-2">
          <div className="card-head">
            <h3>🔄 软件版本与一键更新</h3>
            {updateInfo?.hasUpdate ? (
              <span className="tag t-running">✨ 有新版 v{updateInfo.latestVersion}</span>
            ) : (
              <span className="tag t-approved">当前 v{appVer}</span>
            )}
          </div>
          <div className="row" style={{ gap: '.75rem', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ fontSize: '.9rem' }}>
              <div>
                当前安装版本：<b>ClipHive 影巢 v{appVer}</b>
                <span className="muted" style={{ marginLeft: '.6rem' }}>每次打开软件自动检测新版，升级完整保留账号、Key 与项目数据</span>
              </div>
            </div>
            <div className="row" style={{ gap: '.5rem', flexWrap: 'wrap' }}>
              <button className="btn ghost sm" disabled={checkingUpd} onClick={checkNow}>
                {checkingUpd ? '⏳ 正在检查新版…' : '🔄 立即检查更新'}
              </button>
              {updateInfo?.hasUpdate && (
                <button className="btn sm" onClick={() => onOpenUpdateModal && onOpenUpdateModal()}>
                  ⚡ 一键更新到 v{updateInfo.latestVersion}
                </button>
              )}
              <button className="btn ghost sm" onClick={() => setShowRepoEdit(!showRepoEdit)}>
                {showRepoEdit ? '收起更新源' : '⚙ 更新源'}
              </button>
            </div>
          </div>
          {updateProgress && updateProgress.stage === 'downloading' && (
            <div style={{ marginTop: '.6rem', fontSize: '.84rem' }}>
              ⬇️ 正在后台下载新版安装包：{updateProgress.percent}%（{updateProgress.downloadedMB} / {updateProgress.totalMB} MB）
            </div>
          )}
          {updNote && (
            <div className={`note-box ${updNote.ok ? 'ok-t' : 'bad-t'}`} style={{ marginTop: '.6rem', fontSize: '.85rem' }}>
              {updNote.text}
            </div>
          )}
          {showRepoEdit && (
            <div className="row" style={{ marginTop: '.65rem', gap: '.5rem', flexWrap: 'wrap' }}>
              <input
                style={{ flex: 1, minWidth: '16rem' }}
                value={updateRepo}
                onChange={(e) => setUpdateRepo(e.target.value)}
                placeholder="例如：100142armin-lgtm/ClipHive"
              />
              <button
                className="btn ghost sm"
                onClick={async () => {
                  await window.hive.setSettings({ updateRepo: updateRepo.trim() });
                  setUpdNote({ ok: true, text: `✅ 更新源已保存为 ${updateRepo.trim() || '默认官方仓库'}` });
                }}
              >
                💾 保存更新源
              </button>
            </div>
          )}
        </div>

        <div className="card settings-span-2">
          <div className="card-head">
            <h3>🔌 外接 AI 操控网关（原生 MCP Server + REST API）</h3>
            <span className="tag t-queued">开发者可选</span>
          </div>
          <div className="row" style={{ gap: '.75rem', flexWrap: 'wrap', justifyContent: 'space-between' }}>
            <div className="row" style={{ gap: '.8rem', flexWrap: 'wrap' }}>
              <div className="row" style={{ gap: '.35rem' }}>
                <span className="muted">MCP 地址：</span>
                <code>{api.mcpUrl || 'http://127.0.0.1:8765/mcp'}</code>
                <button className="ico-btn sm" title="复制 MCP 地址" onClick={() => { window.hive.copy(api.mcpUrl); flashMcp('✅ 已复制 MCP 地址'); }}><CopyIcon /></button>
              </div>
              <div className="row" style={{ gap: '.4rem' }}>
                <span className="muted">6 位配对码：</span>
                <b style={{ fontSize: '1.15rem', color: 'var(--accent)', letterSpacing: 2 }}>{api.pairCode || '------'}</b>
                <button className="btn ghost sm" onClick={async () => { await window.hive.refreshPairCode(); flashMcp('✅ 已刷新 6 位配对码'); }}>🔄 刷新</button>
              </div>
            </div>
            <div className="row" style={{ gap: '.45rem' }}>
              <button className="btn ghost sm" onClick={() => { window.hive.copy(mcpSnippet); flashMcp('✅ 已复制 MCP 配置 JSON，可直接粘贴到 Claude / Cursor / Antigravity'); }}>📋 复制 MCP 配置</button>
              <button className="btn ghost sm" onClick={() => setShowMcpJson(!showMcpJson)}>{showMcpJson ? '收起 JSON' : '📄 展开 JSON 配置'}</button>
            </div>
          </div>
          {mcpNote && <div className="note-box ok-t" style={{ marginTop: '.55rem' }}>{mcpNote}</div>}
          {showMcpJson && (
            <>
              <pre style={{ background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: '.6rem', padding: '.75rem', overflow: 'auto', fontSize: '.82rem', marginTop: '.65rem', marginBottom: '.45rem' }}>{mcpSnippet}</pre>
              <p className="muted" style={{ margin: 0 }}>已暴露 MCP 工具：<code>cliphive_list_quotas</code> · <code>cliphive_read_sheet</code> · <code>cliphive_create_projects</code> · <code>cliphive_list_projects</code> · <code>cliphive_review_shot</code></p>
            </>
          )}
        </div>
      </div>
    </>
  );
}
