import { useEffect, useMemo, useState } from 'react';
import type { Account, AppState, BrowserEngineInfo, Platform } from '../types';
import PlatformLogo from '../components/PlatformLogo';

const AVATAR_GRADIENTS = [
  'linear-gradient(135deg, #2563eb, #4f46e5)',
  'linear-gradient(135deg, #0891b2, #2563eb)',
  'linear-gradient(135deg, #059669, #0d9488)',
  'linear-gradient(135deg, #7c3aed, #db2777)',
  'linear-gradient(135deg, #d97706, #ea580c)',
  'linear-gradient(135deg, #4f46e5, #06b6d4)',
];

function avatarGradient(seed: string) {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return AVATAR_GRADIENTS[h % AVATAR_GRADIENTS.length];
}

function avatarInitial(displayName?: string, email?: string) {
  const s = (displayName || email || '?').trim();
  return s ? s[0].toUpperCase() : '?';
}

/** 解析多行批量粘贴的邮箱列表（支持：每行一个邮箱，或「邮箱 备注昵称」/「邮箱 | 备注昵称」，自动去重） */
function parseBulkEmails(raw: string): { email: string; displayName: string }[] {
  const seen = new Set<string>();
  const out: { email: string; displayName: string }[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // 兼容用逗号/分号隔开的同一行多个纯邮箱
    const parts = trimmed.includes('@') && /[;,]/.test(trimmed) && !/\s+\|\s+/.test(trimmed)
      ? trimmed.split(/[;,]/).map((x) => x.trim()).filter(Boolean)
      : [trimmed];
    for (const item of parts) {
      const m = item.match(/([^\s|,:;]+@[^\s|,:;]+)/);
      if (m) {
        const email = m[1].trim();
        const key = email.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const rest = item.replace(m[1], '').replace(/^[\s|,:：-]+|[\s|,:：-]+$/g, '').trim();
        out.push({ email, displayName: rest });
      } else if (item.length >= 2) {
        // 也允许直接输入自定义账号代号（不含 @）
        const segs = item.split(/\s+|\|/).map((x) => x.trim()).filter(Boolean);
        const email = segs[0];
        const key = email.toLowerCase();
        if (!email || seen.has(key)) continue;
        seen.add(key);
        out.push({ email, displayName: segs.slice(1).join(' ') });
      }
    }
  }
  return out;
}

function formatQuotaParts(a: Account, p?: Platform): { main: string; sub: string; pct: number } {
  const q = a.quota;
  const unit = p?.quotaUnit || '积分';
  const maxCap = p?.id === 'muse' ? 100 : p?.id === 'vids' ? 500 : p?.id === 'flow' ? 1000 : p?.id === 'dreamina' ? 500 : p?.id === 'gemini' ? 20 : p?.id === 'chatgpt' ? 10 : 10;
  const pct = Math.max(0, Math.min(100, Math.round(((a.credits || 0) / Math.max(1, maxCap)) * 100)));
  if (!p?.adapterReady) return { main: `默认 ${a.credits} ${unit}`, sub: '待联调', pct };
  if (a.platform === 'vids' && q && typeof q.remainingSec === 'number') {
    return { main: `还剩 ${q.remainingSec} 秒`, sub: `约 ${Math.floor(q.remainingSec / 10)} 条 10s 短片`, pct: Math.min(100, Math.round((q.remainingSec / 500) * 100)) };
  }
  if (a.platform === 'flow' && q && typeof q.remainingCredits === 'number') {
    return { main: `剩余 ${q.remainingCredits} 点`, sub: q.resetsOn ? `重置 ${q.resetsOn}` : 'Google Flow 点数', pct: Math.min(100, Math.round((q.remainingCredits / Math.max(50, q.remainingCredits > 100 ? 1000 : 100)) * 100)) };
  }
  if ((a.platform === 'dreamina' || a.platform === 'vidu') && q && typeof q.remainingCredits === 'number') {
    return { main: `剩余 ${q.remainingCredits} 积分`, sub: q.plan || p.name, pct };
  }
  if ((a.platform === 'gemini' || a.platform === 'chatgpt' || a.platform === 'dola') && q && q.remainingLabel) {
    return { main: q.remainingLabel, sub: q.plan || p.name, pct };
  }
  if (!q || q.usedPercent === undefined || q.usedPercent === null) {
    return { main: `预估剩余 ${a.credits} ${unit}`, sub: '点右侧「测额度」刷新实时余额', pct };
  }
  const subParts: string[] = [];
  if (q.resetsOn) subParts.push(`重置 ${q.resetsOn}`);
  if (q.additional && q.additional.remainingLabel) subParts.push(`额外：${q.additional.remainingLabel}`);
  return {
    main: `本周已用 ${q.usedPercent}%`,
    sub: subParts.join(' · ') || (q.plan || '免费版'),
    pct: Math.max(0, Math.min(100, 100 - q.usedPercent)),
  };
}

const FLOW_MODEL_PRESETS = [
  { value: '', label: '跟随 Flow 平台默认' },
  { value: 'Veo 3.1 - Lite [Lower Priority]', label: 'Veo 3.1 - Lite [Lower Priority]（推荐 · 0 点数）' },
  { value: 'Veo 3.1 - Lite', label: 'Veo 3.1 - Lite' },
  { value: 'Omni 1.2 Flash', label: 'Omni 1.2 Flash' },
  { value: 'Veo 3.1 - Fast', label: 'Veo 3.1 - Fast' },
  { value: 'Veo 3.1 - Quality', label: 'Veo 3.1 - Quality' },
];

export default function Accounts({ s, plats }: { s: AppState; plats: Platform[] }) {
  const [poolTab, setPoolTab] = useState<string>('all');
  const [addPlat, setAddPlat] = useState<string>(plats[0]?.id || 'muse');
  const [bulkText, setBulkText] = useState('');
  const [bulkProxy, setBulkProxy] = useState('');
  const [showBulkProxy, setShowBulkProxy] = useState(false);
  const [tip, setTip] = useState('');
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [checkingAll, setCheckingAll] = useState(false);
  const [editing, setEditing] = useState<Account | null>(null);
  const [ef, setEf] = useState({ email: '', displayName: '', proxy: '', totp: '', clearTotp: false, flowModelPreset: '', flowModelCustom: '', flowProject: '', geminiAllowVideo: false, engineOverride: '' as '' | 'chrome' | 'builtin' });
  const [engInfo, setEngInfo] = useState<BrowserEngineInfo | null>(null);
  const [loginPickAcc, setLoginPickAcc] = useState<Account | null>(null);
  const [pendingLoginIds, setPendingLoginIds] = useState<Record<string, boolean>>({});
  const [finishingLoginId, setFinishingLoginId] = useState<string | null>(null);
  const [clearingCache, setClearingCache] = useState(false);

  // 批量添加表单默认在无账号时自动展开，有账号时可一键展开
  const [showAddForm, setShowAddForm] = useState(s.accounts.length === 0);
  const [showLauncher, setShowLauncher] = useState(false);
  const [browsers, setBrowsers] = useState<{ id: string; name: string }[]>([]);
  const [presets, setPresets] = useState<{ id: string; name: string; url: string }[]>([]);
  const [browserId, setBrowserId] = useState('');
  const [winCount, setWinCount] = useState(2);
  const [zoomPct, setZoomPct] = useState(80);
  const [selectedPresets, setSelectedPresets] = useState<string[]>(['muse']);
  const [proxyLines, setProxyLines] = useState('');
  const [showProxyBox, setShowProxyBox] = useState(false);

  useEffect(() => {
    window.hive.launcherInfo().then((info) => {
      setBrowsers(info.browsers);
      setPresets(info.presets);
      if (info.browsers[0]) setBrowserId(info.browsers[0].id);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    window.hive.browserEngineInfo().then(setEngInfo).catch(() => {});
  }, [s.settings.browserEngine, s.settings.chromeBrowserId]);

  // 账号自动上线后清掉「待确认登录完成」按钮状态
  useEffect(() => {
    setPendingLoginIds((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of Object.keys(next)) {
        const acc = s.accounts.find((x) => x.id === id);
        if (!acc || acc.loggedIn) { delete next[id]; changed = true; }
      }
      return changed ? next : prev;
    });
  }, [s.accounts]);

  const parsedEntries = useMemo(() => parseBulkEmails(bulkText), [bulkText]);
  const curPlat = plats.find((x) => x.id === addPlat);
  const visibleAccounts = poolTab === 'all' ? s.accounts : s.accounts.filter((a) => a.platform === poolTab);
  const flash = (m: string) => { setTip(m); setTimeout(() => setTip(''), 5500); };

  const togglePreset = (id: string) => setSelectedPresets((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  const launchMultiReg = async () => {
    const urls = presets.filter((x) => selectedPresets.includes(x.id)).map((x) => x.url);
    if (!urls.length) { flash('⚠ 请先勾选至少一个要打开的平台注册页'); return; }
    try {
      const proxies = proxyLines.split('\n').map((l) => l.trim()).filter(Boolean);
      const r = await window.hive.launchIncognito({ browserId, count: winCount, urls, zoomPct, proxies });
      flash(`✅ 已用 ${r.browser} 启动 ${r.count} 个独立无痕注册窗口（自动网格排布，关闭即清理临时数据）`);
    } catch (e: any) {
      flash('❌ 启动失败：' + String(e.message || e).replace(/^Error invoking remote method '[^']+': Error: /, ''));
    }
  };

  const handleBulkAdd = async () => {
    if (!parsedEntries.length) return;
    const res = await window.hive.addAccountsBulk({
      platform: addPlat,
      entries: parsedEntries.map((x) => ({ email: x.email, displayName: x.displayName, proxy: bulkProxy.trim() })),
    });
    setBulkText('');
    setBulkProxy('');
    setPoolTab(addPlat);
    const skipTxt = res.skipped.length ? `（已自动跳过 ${res.skipped.length} 个重复邮箱）` : '';
    flash(`✅ 已批量添加 ${res.addedCount} 个账号到【${curPlat?.name || addPlat}】池${skipTxt}，点击下方每个账号的「🔑 登录」即可在独立网页登录并自动抓头像昵称！`);
  };

  const copyTotp = async (a: Account) => {
    const r = await window.hive.getTotp(a.id);
    if (!r) { flash('⚠ 二步验证密钥格式有误，请点「编辑」重新填写 Base32 密钥'); return; }
    await window.hive.copy(r.code);
    flash(`✅ 已复制 ${a.email} 的 2FA 动态码：${r.code}（剩余 ${r.remainSec} 秒有效）`);
  };

  const checkOne = async (a: Account) => {
    setCheckingId(a.id);
    try {
      const r = await window.hive.checkQuota(a.id);
      const detail = a.platform === 'vids' && r.quota?.remainingSec != null
        ? `还剩 ${r.quota.remainingSec} 秒`
        : a.platform === 'flow' && r.quota?.remainingCredits != null
          ? `剩余 ${r.quota.remainingCredits} 点`
          : (a.platform === 'dreamina' || a.platform === 'vidu') && r.quota?.remainingCredits != null
            ? `剩余 ${r.quota.remainingCredits} 积分`
            : r.quota?.remainingLabel
              ? r.quota.remainingLabel
              : `本周已用 ${r.quota?.usedPercent ?? 0}%`;
      flash(r.ok ? `✅ ${a.displayName || a.email} 额度与头像已刷新（${detail}）` : `⚠ ${a.email}：${r.error}`);
    } finally { setCheckingId(null); }
  };

  const checkPool = async () => {
    setCheckingAll(true);
    try {
      const res = await window.hive.checkAllQuotas(poolTab === 'all' ? '' : poolTab);
      const ok = res.filter((x) => x.ok).length;
      flash(`✅ 额度检测完成：${ok}/${res.length} 个账号读取成功`);
    } finally { setCheckingAll(false); }
  };

  const effectiveEngine = (a: Account): 'chrome' | 'builtin' => {
    if (a.engineOverride === 'chrome' || a.engineOverride === 'builtin') {
      return a.engineOverride === 'chrome' && engInfo && !engInfo.chromeAvailable ? 'builtin' : a.engineOverride;
    }
    if (a.sessionEngine === 'chrome' || a.sessionEngine === 'builtin') {
      return a.sessionEngine === 'chrome' && engInfo && !engInfo.chromeAvailable ? 'builtin' : a.sessionEngine;
    }
    return a.loggedIn ? 'builtin' : (engInfo?.active || 'builtin');
  };

  const launchLoginWithEngine = async (a: Account, chosenEngine?: 'chrome' | 'builtin') => {
    setLoginPickAcc(null);
    try {
      const r = await window.hive.loginAccount(a.id, chosenEngine);
      if (r && r.mode === 'chrome_pure_login') {
        setPendingLoginIds((p) => ({ ...p, [a.id]: true }));
        flash(`🌐 已启动正版 ${r.browserName || 'Chrome'} 独立隔离窗口（不碰你的私人浏览器）。登录完直接关闭该 Chrome 窗口即自动上线，或点右侧「✅ 我已登完」立即识别！`);
      } else if (r && r.mode === 'chrome_worker_shown') {
        flash(`🌐 已把正在干活的正版 ${r.browserName || 'Chrome'} 队员窗口拉回屏幕中央，可直接查看进度或人工过验证！`);
      }
    } catch (e: any) {
      flash('❌ 打开登录窗口失败：' + String(e?.message || e).replace(/^Error invoking remote method '[^']+': Error: /, ''));
    }
  };

  const handleLoginClick = async (a: Account) => {
    // 未登录的新号/掉线号：弹出清晰二选一，让用户自由选择用「正版 Chrome」还是「内置浏览器」登录
    if (!a.loggedIn) {
      setLoginPickAcc(a);
      return;
    }
    // 已在线的老号：直接按该号原归属引擎打开原窗口，绝不强迫重输账号密码！
    await launchLoginWithEngine(a);
  };

  const handleFinishLogin = async (a: Account) => {
    setFinishingLoginId(a.id);
    try {
      const r = await window.hive.finishAccountLogin(a.id);
      setPendingLoginIds((p) => { const n = { ...p }; delete n[a.id]; return n; });
      if (r && r.loggedIn) {
        flash(`✅ 已识别 ${a.email} 登录上线并同步头像/额度！`);
      } else if (r && r.error) {
        flash(`⚠ 自动检测未通过：${r.error}`);
      } else {
        flash(`⚠ 尚未检测到 ${a.email} 完成登录（请确认网页已进入主界面后再关闭 Chrome 窗口）`);
      }
    } catch (e: any) {
      flash('❌ 检测失败：' + String(e?.message || e).replace(/^Error invoking remote method '[^']+': Error: /, ''));
    } finally {
      setFinishingLoginId(null);
    }
  };

  const openEdit = (a: Account) => {
    setEditing(a);
    const savedModel = String(a.flowModel || '').trim();
    const isPreset = FLOW_MODEL_PRESETS.some((x) => x.value === savedModel);
    setEf({
      email: a.email,
      displayName: a.displayName || '',
      proxy: a.proxy || '',
      totp: '',
      clearTotp: false,
      flowModelPreset: isPreset ? savedModel : '__custom__',
      flowModelCustom: isPreset ? '' : savedModel,
      flowProject: a.flowProject || '',
      geminiAllowVideo: !!a.geminiAllowVideo,
      engineOverride: (a.engineOverride === 'chrome' || a.engineOverride === 'builtin') ? a.engineOverride : '',
    });
  };

  const saveEdit = async () => {
    if (!editing) return;
    const patch: Partial<Account> & { totp?: string } = {
      email: ef.email.trim(),
      displayName: ef.displayName.trim(),
      proxy: ef.proxy.trim(),
      engineOverride: ef.engineOverride,
    };
    if (editing.platform === 'flow') {
      patch.flowModel = (ef.flowModelPreset === '__custom__' ? ef.flowModelCustom : ef.flowModelPreset).trim();
      patch.flowProject = ef.flowProject.trim();
    }
    if (editing.platform === 'gemini') {
      patch.geminiAllowVideo = !!ef.geminiAllowVideo;
    }
    if (ef.clearTotp) patch.totp = '';
    else if (ef.totp.trim()) patch.totp = ef.totp.trim();
    await window.hive.updateAccount(editing.id, patch);
    setEditing(null);
    flash('✅ 账号信息已更新');
  };

  return (
    <>
      <div className="page-head">
        <h2>多平台独立账号池管理 <span className="muted">（免存密码 · 批量贴邮箱 · 全 8 平台统一防风控隔离）</span></h2>
        <div className="row">
          <button className="btn sm" onClick={() => setShowAddForm(!showAddForm)}>{showAddForm ? '收起批量添加' : '＋ 批量添加队员'}</button>
          <button className="btn ghost sm" onClick={() => setShowLauncher(!showLauncher)}>{showLauncher ? '收起多开器' : '🚀 多开无痕注册器'}</button>
        </div>
      </div>

      {/* 八大平台池紧凑概览卡（不挤占首屏账号列表空间） */}
      <div className="pool-grid">
        {plats.map((p) => {
          const list = s.accounts.filter((a) => a.platform === p.id);
          const ready = list.filter((a) => a.enabled && a.loggedIn && (!a.cooldownUntil || a.cooldownUntil <= Date.now())).length;
          const totalCredits = list.reduce((n, a) => n + (a.enabled ? a.credits : 0), 0);
          const maxCap = Math.max(1, list.length * (p.id === 'muse' ? 100 : p.id === 'vids' ? 500 : p.id === 'flow' ? 1000 : p.id === 'dreamina' ? 500 : p.id === 'gemini' ? 20 : p.id === 'chatgpt' ? 10 : 10));
          const pctBar = list.length ? Math.min(100, Math.round((totalCredits / maxCap) * 100)) : 0;
          const sharedIpCounts = new Map<string, number>();
          for (const a of list) {
            if (!a.enabled) continue;
            const k = (a.proxy || '').trim().toLowerCase() || '__system__';
            sharedIpCounts.set(k, (sharedIpCounts.get(k) || 0) + 1);
          }
          const maxSameIp = Math.max(0, ...Array.from(sharedIpCounts.values()));
          const active = poolTab === p.id;
          return (
            <div
              key={p.id}
              className={`pool-mini-card ${active ? 'on' : ''} ${list.length === 0 ? 'empty' : ''}`}
              onClick={() => { setPoolTab(active ? 'all' : p.id); setAddPlat(p.id); }}
              title={maxSameIp >= 4 ? `${p.name}：${maxSameIp} 个启用账号共用同 IP（已自动串行错峰，建议配独立代理）` : `点击筛选 ${p.name} 账号池`}
            >
              <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap', gap: '.3rem' }}>
                <span className="row" style={{ gap: '.36rem', flexWrap: 'nowrap', minWidth: 0 }}>
                  <PlatformLogo id={p.id} size={16} />
                  <strong style={{ fontSize: '.82rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.name}</strong>
                </span>
                <span className={`tag ${ready > 0 ? 't-approved' : 't-queued'}`} style={{ fontSize: '.68rem', padding: '.05rem .38rem', flexShrink: 0 }}>
                  {ready}/{list.length}
                </span>
              </div>
              <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'nowrap', gap: '.3rem' }}>
                <div className="pool-mini-num">
                  {totalCredits}<small>{p.quotaUnit || '积分'}</small>
                </div>
                <span className="muted" style={{ fontSize: '.69rem', whiteSpace: 'nowrap' }}>
                  {maxSameIp >= 4 ? `⚠ ${maxSameIp}号同IP` : (p.supportsVideo === false ? '🖼️ 生图' : (p.supportsImage === false ? '🎬 视频' : '🎬 图+片'))}
                </span>
              </div>
              <div className={`qbar ${pctBar <= 15 ? 'low' : pctBar <= 35 ? 'mid' : ''}`} style={{ height: '3px', marginTop: '.05rem' }}>
                <i style={{ width: `${pctBar}%` }} />
              </div>
            </div>
          );
        })}
      </div>

      {showLauncher && (
        <div className="card glow" style={{ marginBottom: '1rem' }}>
          <div className="row">
            <div>
              <h3 style={{ margin: 0 }}>🚀 一键多开无痕注册浏览器（真 Chrome / Edge，防风控、关闭即焚）</h3>
              <div className="muted">注册新号专用：独立临时目录 + 无痕模式 + 自动九宫格排布，注册完把邮箱批量贴到下方即可</div>
            </div>
            <div className="spacer" />
            <button className="btn ghost sm" onClick={() => setShowLauncher(false)}>收起</button>
          </div>
          <div style={{ marginTop: '.85rem' }}>
            <label style={{ marginTop: 0 }}>① 选择要一键直达的官方注册/入口（可多选，每个窗口自动打开对应标签页）</label>
            <div className="chips" style={{ marginBottom: '.8rem' }}>
              {presets.map((pr) => (
                <button key={pr.id} type="button" className={`chip ${selectedPresets.includes(pr.id) ? 'on' : ''}`} onClick={() => togglePreset(pr.id)}>
                  {selectedPresets.includes(pr.id) ? '✓ ' : ''}{pr.name}
                </button>
              ))}
            </div>
            <div className="grid" style={{ gridTemplateColumns: '1.2fr 1.2fr 1fr', alignItems: 'end' }}>
              <div>
                <label style={{ marginTop: 0 }}>② 打开窗口数量（自动九宫格）</label>
                <div className="seg">
                  {[1, 2, 3, 4, 6, 9].map((n) => (
                    <button key={n} type="button" className={winCount === n ? 'on' : ''} onClick={() => setWinCount(n)}>{n}窗</button>
                  ))}
                </div>
              </div>
              <div>
                <label style={{ marginTop: 0 }}>③ 浏览器（自动识别本机）</label>
                <select value={browserId} onChange={(e) => setBrowserId(e.target.value)}>
                  {browsers.length ? browsers.map((b) => <option key={b.id} value={b.id}>{b.name}</option>) : <option value="">未检测到 Chrome/Edge</option>}
                </select>
              </div>
              <div>
                <label style={{ marginTop: 0 }}>页面缩放</label>
                <select value={zoomPct} onChange={(e) => setZoomPct(Number(e.target.value))}>
                  {[50, 65, 80, 90, 100].map((z) => <option key={z} value={z}>{z}%{z === 80 ? '（推荐）' : ''}</option>)}
                </select>
              </div>
            </div>
            <div className="row" style={{ marginTop: '.85rem' }}>
              <button className="btn" disabled={!browsers.length || !selectedPresets.length} onClick={launchMultiReg}>🚀 一键多开 {winCount} 个无痕注册窗口</button>
              <button className="btn ghost sm" onClick={async () => { await window.hive.closeIncognito(); flash('✅ 已关闭并清理全部临时无痕注册窗口'); }}>🧹 一键关闭并清理</button>
              <button className="btn ghost sm" onClick={() => setShowProxyBox(!showProxyBox)}>{showProxyBox ? '收起代理设置' : '可选：按窗口分配代理端口'}</button>
            </div>
            {showProxyBox && (
              <div style={{ marginTop: '.6rem' }}>
                <label>每行填一个代理（留空则全部走系统网络；填多行时窗口 1/2/3 依次轮流绑定）</label>
                <textarea style={{ minHeight: '4.5rem' }} value={proxyLines} placeholder={'http://127.0.0.1:7891\nhttp://127.0.0.1:7892'} onChange={(e) => setProxyLines(e.target.value)} />
              </div>
            )}
          </div>
        </div>
      )}

      {showAddForm && (
        <div className="card glow" style={{ marginBottom: '1rem' }}>
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: '.65rem' }}>
            <div>
              <h3 style={{ margin: 0 }}>＋ 批量添加队员账号（免填密码 · 选平台后直接粘贴邮箱）</h3>
              <div className="muted" style={{ fontSize: '.84rem', marginTop: '.15rem' }}>
                软件不收集也不保存任何账号密码；添加后点下方每个账号的「🔑 登录」直接在独立官方网页登录，登录完成会自动抓回头像和昵称。
              </div>
            </div>
            <button className="btn ghost sm" onClick={() => setShowAddForm(false)}>收起</button>
          </div>

          <div style={{ marginBottom: '.7rem' }}>
            <label style={{ marginTop: 0 }}>① 选择归属平台池</label>
            <div className="chips">
              {plats.map((x) => (
                <button
                  key={x.id}
                  type="button"
                  className={`chip ${addPlat === x.id ? 'on' : ''}`}
                  onClick={() => setAddPlat(x.id)}
                >
                  {addPlat === x.id ? '✓ ' : ''}{x.name}{x.adapterReady ? '' : '（待联调）'}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: '.3rem' }}>
              <label style={{ margin: 0 }}>② 粘贴账号邮箱（每行一个，支持一次粘贴 10~50 个，自动去重）</label>
              <span className={`tag ${parsedEntries.length > 0 ? 't-approved' : 't-queued'}`}>
                已识别 {parsedEntries.length} 个账号
              </span>
            </div>
            <textarea
              style={{ minHeight: '6.8rem', fontFamily: 'Consolas, "Microsoft YaHei", monospace', fontSize: '.9rem', lineHeight: 1.55 }}
              value={bulkText}
              onChange={(e) => setBulkText(e.target.value)}
              placeholder={'每行粘贴一个邮箱，也可在邮箱后空格加备注名：\naccount1@mozmail.com\naccount2@mozmail.com  主力号2\naccount3@gmail.com'}
            />
          </div>

          <div className="row" style={{ marginTop: '.75rem', gap: '.6rem', flexWrap: 'wrap' }}>
            <button className="btn" disabled={!parsedEntries.length} onClick={handleBulkAdd}>
              ＋ 一键添加到【{curPlat?.name || addPlat}】池{parsedEntries.length > 0 ? `（${parsedEntries.length} 个）` : ''}
            </button>
            <button className="btn ghost sm" type="button" onClick={() => setShowBulkProxy(!showBulkProxy)}>
              {showBulkProxy ? '收起代理设置' : '⚙ 可选：统一绑定代理端口'}
            </button>
            {bulkText && (
              <button className="btn ghost sm" type="button" onClick={() => setBulkText('')}>清空输入</button>
            )}
          </div>

          {showBulkProxy && (
            <div style={{ marginTop: '.6rem' }}>
              <label style={{ marginTop: 0 }}>统一独立代理（留空则默认走系统代理 / VPN；单号不同代理可在下方列表点「编辑」单独改）</label>
              <input value={bulkProxy} placeholder="例：http://127.0.0.1:7891 或 socks5://127.0.0.1:1080" onChange={(e) => setBulkProxy(e.target.value)} />
            </div>
          )}
        </div>
      )}

      <div className="card">
        <div className="row" style={{ marginBottom: '.8rem', flexWrap: 'wrap', gap: '.5rem' }}>
          <div className="seg">
            <button className={poolTab === 'all' ? 'on' : ''} onClick={() => setPoolTab('all')}>全部 ({s.accounts.length})</button>
            {plats.map((p) => {
              const cnt = s.accounts.filter((a) => a.platform === p.id).length;
              const active = poolTab === p.id;
              return (
                <button
                  key={p.id}
                  className={`pool-logo-tab ${active ? 'on' : ''}`}
                  data-tip={`${p.name} (${cnt})`}
                  title={`${p.name} (${cnt})`}
                  aria-label={`${p.name} (${cnt})`}
                  onClick={() => { setPoolTab(p.id); setAddPlat(p.id); }}
                >
                  <PlatformLogo id={p.id} size={18} active={active} />
                  <span style={{ fontSize: '.78rem', fontWeight: 700, opacity: active ? 1 : 0.8 }}>{cnt}</span>
                </button>
              );
            })}
          </div>
          <div className="spacer" />
          <button
            className="btn ghost sm"
            onClick={async () => {
              for (const a of visibleAccounts) {
                if (!a.enabled) await window.hive.updateAccount(a.id, { enabled: true });
                if ((a.cooldownUntil && a.cooldownUntil > Date.now()) || a.needsAttention || a.quota?.error || a.lastError) {
                  await window.hive.clearCooldown(a.id);
                }
              }
              flash('✅ 已将当前列表全部账号一键启用、解除冷却并清除历史报错红点！');
            }}
          >
            🔓 全部启用解封
          </button>
          <button className="btn ghost sm" disabled={checkingAll || !visibleAccounts.length} onClick={checkPool}>{checkingAll ? '检测中…' : '🔄 刷新当前池额度'}</button>
        </div>
        {tip && <div className="note-box ok-t" style={{ marginBottom: '.75rem' }}>{tip}</div>}

        <div className="acc-list">
          {visibleAccounts.map((a) => {
            const p = plats.find((x) => x.id === a.platform);
            const cool = Boolean(a.cooldownUntil && a.cooldownUntil > Date.now());
            const coolMin = cool ? Math.max(1, Math.ceil(((a.cooldownUntil || 0) - Date.now()) / 60000)) : 0;
            const eng = effectiveEngine(a);
            const qp = formatQuotaParts(a, p);
            const stateClass = !a.enabled ? 'is-disabled' : a.busy ? 'is-busy' : cool ? 'is-cool' : !a.loggedIn ? 'is-offline' : '';

            return (
              <div key={a.id} className={`acc-card ${stateClass}`}>
                {/* 左区：头像+平台角标 + 单行昵称/邮箱 + 状态/引擎/代理微标 */}
                <div className="acc-identity">
                  <div className="acc-avatar-wrap" title={`${p?.name || a.platform} · ${a.email}`}>
                    {a.avatar ? (
                      <img src={a.avatar} alt={a.displayName || a.email} className="acc-avatar-img" />
                    ) : (
                      <div className="acc-avatar-fallback" style={{ background: avatarGradient(a.email || a.id) }}>
                        {avatarInitial(a.displayName, a.email)}
                      </div>
                    )}
                    <span className="acc-plat-badge" title={p?.name || a.platform}>
                      <PlatformLogo id={a.platform} size={13} />
                    </span>
                  </div>

                  <div className="acc-meta">
                    <div className="acc-title-row">
                      <span className="acc-name" title={a.displayName ? `${a.displayName} (${a.email})` : a.email}>
                        {a.displayName || a.email}
                      </span>
                      {!a.enabled ? (
                        <span className="tag t-queued" style={{ fontSize: '.68rem', flexShrink: 0 }}>已停用</span>
                      ) : a.busy ? (
                        <span className="tag t-running" style={{ fontSize: '.68rem', flexShrink: 0 }}>⚡ 工作中</span>
                      ) : cool ? (
                        <span className="tag t-failed" style={{ fontSize: '.68rem', flexShrink: 0 }}>⏳ 冷却 {coolMin}m</span>
                      ) : a.loggedIn ? (
                        <span className="tag t-approved" style={{ fontSize: '.68rem', flexShrink: 0 }}>● 在线</span>
                      ) : (
                        <span className="tag t-failed" style={{ fontSize: '.68rem', flexShrink: 0 }}>● 待登录</span>
                      )}
                    </div>

                    <div className="acc-sub-row">
                      {a.displayName && (
                        <span className="acc-email-sub" title={a.email}>{a.email}</span>
                      )}
                      <span className="acc-chip">{p?.name || a.platform}{a.quota?.plan && a.quota.plan !== (p?.name || a.platform) ? ` · ${a.quota.plan}` : ''}</span>
                      {a.loggedIn && (
                        <span
                          className={`acc-chip ${eng === 'chrome' ? 'ok' : ''}`}
                          title={eng === 'chrome' ? '归属正版 Chrome 独立隔离资料夹' : '归属内置浏览器独立分区（免重登）'}
                        >
                          {eng === 'chrome' ? '🌐 Chrome' : '📦 内置'}
                        </span>
                      )}
                      <span
                        className={`acc-chip ${a.proxy ? 'ok' : ''}`}
                        title={a.proxy ? `独立代理：${a.proxy}` : '走系统代理 / VPN（已自动开启 5~12s 同 IP 错峰）'}
                      >
                        {a.proxy ? '🟢 独立代理' : '🟡 错峰'}
                      </span>
                      {a.platform === 'flow' && a.flowModel && (
                        <span className="acc-chip accent" title={`固定视频模型：${a.flowModel}`}>🎛️ {a.flowModel}</span>
                      )}
                      {a.platform === 'flow' && a.flowProject && (
                        <span className="acc-chip accent" title={`团队专属专案：${a.flowProject}`}>
                          📌 {/^https?:\/\//i.test(a.flowProject) ? '专属专案' : a.flowProject}
                        </span>
                      )}
                      {a.platform === 'gemini' && (
                        <span className="acc-chip accent">{a.geminiAllowVideo ? '🎬 Pro 图+片' : '🖼️ 生图专池'}</span>
                      )}
                    </div>
                  </div>
                </div>

                {/* 中区：清晰额度读数 + 4px 进度条 + 报错提示 */}
                <div className="acc-quota">
                  <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline', gap: '.4rem', flexWrap: 'nowrap' }}>
                    <span className="acc-quota-main">{qp.main}</span>
                    {qp.sub && <span className="acc-quota-sub" style={{ textAlign: 'right' }}>{qp.sub}</span>}
                  </div>
                  <div className={`qbar ${qp.pct <= 15 ? 'low' : qp.pct <= 35 ? 'mid' : ''}`} style={{ height: '4px' }}>
                    <i style={{ width: `${qp.pct}%` }} />
                  </div>
                  {p?.adapterReady && a.quota?.error && (
                    <div className="acc-quota-err" title={a.quota.error}>{a.quota.error}</div>
                  )}
                </div>

                {/* 右区：高频主操作 + 整齐轻量次操作 */}
                <div className="acc-actions">
                  <button
                    className={`btn sm ${a.loggedIn ? 'ghost' : ''}`}
                    onClick={() => handleLoginClick(a)}
                  >
                    {a.loggedIn ? '🌐 窗口' : '🔑 登录'}
                  </button>
                  {pendingLoginIds[a.id] && !a.loggedIn && (
                    <button
                      className="btn ok sm"
                      disabled={finishingLoginId === a.id}
                      onClick={() => handleFinishLogin(a)}
                      title="如果你已在正版 Chrome 中登录完成，点此立即收窗并识别上线"
                    >
                      {finishingLoginId === a.id ? '⏳ 识别中…' : '✅ 我已登完'}
                    </button>
                  )}
                  {cool && (
                    <button className="btn ok sm" onClick={async () => { await window.hive.clearCooldown(a.id); flash(`🔓 已解除 ${a.email} 的冷却休眠`); }}>
                      🔓 解封
                    </button>
                  )}
                  {p?.adapterReady && (
                    <button className="btn ghost sm" disabled={checkingId === a.id} onClick={() => checkOne(a)}>
                      {checkingId === a.id ? '读取中…' : '📊 测额度'}
                    </button>
                  )}
                  <span className="acc-act-divider" />
                  {(a.platform === 'vids' || a.platform === 'flow' || a.platform === 'gemini') && (
                    <button
                      className="acc-ico-act"
                      title="一键打通同步到 Google Flow / Vids / Gemini 三个池（1 登 3 通免重登）"
                      onClick={async () => {
                        const r = await window.hive.cloneGoogleAccount(a.id);
                        const createdNames = (r.created || []).map((c) => (c.platform === 'flow' ? 'Google Flow' : c.platform === 'vids' ? 'Google Vids' : 'Gemini')).join('、');
                        flash(r.existed
                          ? `ℹ️ ${a.email} 已在 Flow / Vids / Gemini 三个谷歌池全部打通！`
                          : `✅ 已将 ${a.email} 一键打通同步到【${createdNames}】（1 登 3 通免重复登录，各池额度独立计算）`);
                      }}
                    >
                      🔗 3通
                    </button>
                  )}
                  {a.hasTotp && (
                    <button className="acc-ico-act" title="复制 6 位 2FA 动态码" onClick={() => copyTotp(a)}>🔢 2FA</button>
                  )}
                  <button className="acc-ico-act" title="编辑账号 / 切换引擎 / 清该号缓存" onClick={() => openEdit(a)}>✏️</button>
                  <button
                    className="acc-ico-act"
                    title={a.enabled ? '暂停使用该账号' : '重新启用该账号'}
                    onClick={() => window.hive.updateAccount(a.id, { enabled: !a.enabled })}
                  >
                    {a.enabled ? '停用' : '启用'}
                  </button>
                  <button
                    className="acc-ico-act danger"
                    title="删除该账号并清理其专属缓存"
                    onClick={() => confirm('删除该账号？') && window.hive.removeAccount(a.id)}
                  >
                    🗑️
                  </button>
                </div>
              </div>
            );
          })}
          {visibleAccounts.length === 0 && (
            <div className="muted" style={{ textAlign: 'center', padding: '2rem 1rem', borderRadius: '.8rem', background: 'var(--surface)', border: '1px dashed var(--line)' }}>
              当前平台池还没有账号，点右上角「＋ 批量添加队员」一次粘贴多个邮箱即可开工！
            </div>
          )}
        </div>
      </div>

      {editing && (
        <div className="modal" onClick={() => setEditing(null)}>
          <div className="card" style={{ width: 'min(30rem, 94vw)' }} onClick={(e) => e.stopPropagation()}>
            <h3>编辑队员：{editing.displayName || editing.email}</h3>
            <label>显示昵称 / 备注名（登录后会自动抓取，也可手动修改）</label>
            <input value={ef.displayName} placeholder="例：常記 / 小红主力号" onChange={(e) => setEf({ ...ef, displayName: e.target.value })} />
            <label>邮箱 / 账号</label>
            <input value={ef.email} onChange={(e) => setEf({ ...ef, email: e.target.value })} />
            <label>独立代理（留空则默认走系统代理 / VPN）</label>
            <input value={ef.proxy} placeholder="例：http://127.0.0.1:7891 或 socks5://127.0.0.1:1080" onChange={(e) => setEf({ ...ef, proxy: e.target.value })} />
            <label>浏览器引擎偏好（当前归属：{effectiveEngine(editing) === 'chrome' ? `🌐 正版 ${engInfo?.chromeName || 'Chrome'}` : '📦 内置浏览器引擎'}）</label>
            <select
              value={ef.engineOverride}
              onChange={(e) => setEf({ ...ef, engineOverride: e.target.value as '' | 'chrome' | 'builtin' })}
            >
              <option value="">保持本号已登录引擎（默认：{editing.sessionEngine === 'chrome' ? '🌐 正版 Chrome' : editing.sessionEngine === 'builtin' ? '📦 内置浏览器' : '跟随新号设置'}）</option>
              <option value="chrome">🌐 切换为正版 Chrome 引擎（适合谷歌/高风控号，切换后需在 Chrome 中登录一次）</option>
              <option value="builtin">📦 切换为内置浏览器引擎（保留旧会话 / 纯后台隐身）</option>
            </select>
            {editing.platform === 'flow' && (
              <div style={{ marginTop: '.75rem', padding: '.7rem .8rem', borderRadius: '.65rem', background: 'var(--bg)', border: '1px solid var(--line)' }}>
                <div style={{ fontWeight: 700, fontSize: '.86rem', marginBottom: '.35rem' }}>🎛️ Google Flow 账号专属配置</div>
                <label style={{ marginTop: '.25rem' }}>固定视频生成模型（选上后本号每次生片自动锁定该模型）</label>
                <select
                  value={ef.flowModelPreset}
                  onChange={(e) => setEf({ ...ef, flowModelPreset: e.target.value })}
                >
                  {FLOW_MODEL_PRESETS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                  <option value="__custom__">✏️ 手动输入自定义模型名…</option>
                </select>
                {ef.flowModelPreset === '__custom__' && (
                  <input
                    style={{ marginTop: '.4rem' }}
                    value={ef.flowModelCustom}
                    placeholder="输入 Flow 下拉框中显示的模型全名，例：Veo 3.1 - Lite [Lower Priority]"
                    onChange={(e) => setEf({ ...ef, flowModelCustom: e.target.value })}
                  />
                )}
                <label style={{ marginTop: '.55rem' }}>📌 专属专案名 / 专案链接（团队共用付费号防串画布，留空则自动新建）</label>
                <input
                  value={ef.flowProject}
                  placeholder="填专案名（如：小王-天国系列）或直贴 https://flow.google.com/project/..."
                  onChange={(e) => setEf({ ...ef, flowProject: e.target.value })}
                />
                <div className="muted" style={{ fontSize: '.75rem', marginTop: '.25rem', lineHeight: 1.45 }}>
                  提示：直接粘贴自己专属专案的浏览器链接最稳最快；填专案名称时软件会自动在 Flow 首页按名精准查找进入，找不到绝不乱进同事画布。
                </div>
              </div>
            )}
            {editing.platform === 'gemini' && (
              <div style={{ marginTop: '.75rem', padding: '.7rem .8rem', borderRadius: '.65rem', background: 'var(--bg)', border: '1px solid var(--line)' }}>
                <div style={{ fontWeight: 700, fontSize: '.86rem', marginBottom: '.35rem' }}>✨ Google Gemini 账号配置</div>
                <label style={{ fontWeight: 400, display: 'flex', alignItems: 'center', gap: '.45rem', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    style={{ width: 'auto' }}
                    checked={ef.geminiAllowVideo}
                    onChange={(e) => setEf({ ...ef, geminiAllowVideo: e.target.checked })}
                  />
                  <span>允许本账号接视频任务（仅 Google AI Pro / Ultra 付费号建议开启）</span>
                </label>
                <div className="muted" style={{ fontSize: '.75rem', marginTop: '.3rem', lineHeight: 1.45 }}>
                  提示：普通免费谷歌号默认仅用于高质量生首帧图，自动避免误派视频任务报错；且与同邮箱的 Flow / Vids 共享登录态。
                </div>
              </div>
            )}
            <details style={{ marginTop: '.7rem' }}>
              <summary className="muted" style={{ cursor: 'pointer', fontSize: '.85rem' }}>高级：可选 2FA 动态码密钥（通常不需要填）</summary>
              <label>二步验证密钥 2FA / TOTP（{editing.hasTotp ? '已配置，留空保持不变' : '未配置'}）</label>
              <input value={ef.totp} disabled={ef.clearTotp} placeholder="填入 Base32 2FA 密钥（仅用于本机算码）" onChange={(e) => setEf({ ...ef, totp: e.target.value })} />
              {editing.hasTotp && (
                <label style={{ fontWeight: 400 }}>
                  <input type="checkbox" style={{ width: 'auto' }} checked={ef.clearTotp} onChange={(e) => setEf({ ...ef, clearTotp: e.target.checked })} /> 清除已保存的 2FA 密钥
                </label>
              )}
            </details>
            <div className="row" style={{ marginTop: '1rem', justifyContent: 'space-between', flexWrap: 'wrap', gap: '.5rem' }}>
              <div className="row" style={{ gap: '.5rem' }}>
                <button className="btn" onClick={saveEdit}>保存修改</button>
                <button className="btn ghost" onClick={() => setEditing(null)}>取消</button>
              </div>
              <button
                className="btn ghost sm"
                disabled={clearingCache}
                title="仅清除本账号在 ClipHive 内的独立隔离登录缓存（100% 不影响你的私人 Chrome）"
                onClick={async () => {
                  if (!editing) return;
                  if (!confirm(`确定清空 ${editing.email} 的独立登录缓存并重置登录状态？（仅清此队员隔离目录，绝不影响你的私人浏览器）`)) return;
                  setClearingCache(true);
                  try {
                    await window.hive.clearAccountCache(editing.id);
                    setEditing(null);
                    flash(`🧹 已清空 ${editing.email} 的独立登录缓存，请重新点「🔑 登录」`);
                  } catch (e: any) {
                    flash('❌ 清除缓存失败：' + String(e?.message || e).replace(/^Error invoking remote method '[^']+': Error: /, ''));
                  } finally {
                    setClearingCache(false);
                  }
                }}
              >
                {clearingCache ? '清理中…' : '🧹 清该号登录缓存'}
              </button>
            </div>
          </div>
        </div>
      )}

      {loginPickAcc && (
        <div className="modal" onClick={() => setLoginPickAcc(null)}>
          <div className="card" style={{ width: 'min(32rem, 92vw)', padding: '1.25rem 1.35rem' }} onClick={(e) => e.stopPropagation()}>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: '.35rem' }}>
              <h3 style={{ margin: 0, fontSize: '1.05rem' }}>🔑 选择登录浏览器引擎</h3>
              <span className="tag t-queued" style={{ fontSize: '.74rem' }}>{loginPickAcc.displayName || loginPickAcc.email}</span>
            </div>
            <div className="muted" style={{ fontSize: '.82rem', lineHeight: 1.5, marginBottom: '.95rem' }}>
              登录后本账号将自动记住你选择的引擎，后续干活与测额度自动匹配，与已登录老号互不干扰。
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '.7rem' }}>
              <button
                type="button"
                className={`engine-pick-card${engInfo?.chromeAvailable ? ' recommended' : ''}`}
                disabled={!engInfo?.chromeAvailable}
                onClick={() => launchLoginWithEngine(loginPickAcc, 'chrome')}
              >
                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: '.5rem', marginBottom: '.35rem', flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: '.94rem', color: engInfo?.chromeAvailable ? 'var(--ok)' : 'var(--text)' }}>
                    🌐 正版 {engInfo?.chromeName || 'Google Chrome'} 登录（推荐）
                  </strong>
                  <span className={`tag ${engInfo?.chromeAvailable ? 't-approved' : 't-queued'}`} style={{ fontSize: '.72rem' }}>
                    {engInfo?.chromeAvailable ? '100% 过谷歌安全校验' : '未检测到 Chrome'}
                  </span>
                </div>
                <div className="muted" style={{ fontSize: '.79rem', lineHeight: 1.52, whiteSpace: 'normal' }}>
                  {engInfo?.chromeAvailable
                    ? '使用 ClipHive 专属隔离资料夹启动本机正版 Chrome（100% 不碰你的私人/工作 Chrome）；登录阶段零注入防拦截，登完直接关窗即自动上线。'
                    : '当前电脑尚未安装 Chrome / Edge / Brave，请先安装或选择下方内置浏览器引擎。'}
                </div>
              </button>

              <button
                type="button"
                className="engine-pick-card"
                onClick={() => launchLoginWithEngine(loginPickAcc, 'builtin')}
              >
                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: '.5rem', marginBottom: '.35rem', flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: '.94rem' }}>📦 内置浏览器引擎登录</strong>
                  <span className="tag t-queued" style={{ fontSize: '.72rem' }}>纯后台隐身 · 零依赖</span>
                </div>
                <div className="muted" style={{ fontSize: '.79rem', lineHeight: 1.52, whiteSpace: 'normal' }}>
                  在软件自带的独立分区窗口内登录，干活时完全后台隐藏不占任务栏/Dock 图标（适合 Muse / Dreamina / Vidu / Dola 等平台）。
                </div>
              </button>
            </div>
            <div className="row" style={{ marginTop: '1rem', justifyContent: 'flex-end' }}>
              <button className="btn ghost sm" onClick={() => setLoginPickAcc(null)}>取消</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
