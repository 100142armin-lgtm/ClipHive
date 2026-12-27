import { useEffect, useMemo, useState } from 'react';
import type { Account, AppState, Platform } from '../types';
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

function formatQuota(a: Account, p?: Platform) {
  const q = a.quota;
  const unit = p?.quotaUnit || '积分';
  if (!p?.adapterReady) return `默认额度 ${a.credits} ${unit}（待联调）`;
  if (a.platform === 'vids' && q && typeof q.remainingSec === 'number') {
    return `还剩 ${q.remainingSec} 秒（约 ${Math.floor(q.remainingSec / 10)} 条 10s 短片）`;
  }
  if (a.platform === 'flow' && q && typeof q.remainingCredits === 'number') {
    return `剩余 ${q.remainingCredits} 点${q.resetsOn ? ` · 重置 ${q.resetsOn}` : ''}`;
  }
  if ((a.platform === 'dreamina' || a.platform === 'vidu') && q && typeof q.remainingCredits === 'number') {
    return `剩余 ${q.remainingCredits} 积分`;
  }
  if ((a.platform === 'gemini' || a.platform === 'chatgpt' || a.platform === 'dola') && q && q.remainingLabel) {
    return q.remainingLabel;
  }
  if (!q || q.usedPercent === undefined || q.usedPercent === null) return `预估剩余 ${a.credits} ${unit}`;
  const parts = [`本周已用 ${q.usedPercent}%`];
  if (q.resetsOn) parts.push(`重置 ${q.resetsOn}`);
  if (q.additional && q.additional.remainingLabel) parts.push(`额外：${q.additional.remainingLabel}`);
  return parts.join(' · ');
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
  const [ef, setEf] = useState({ email: '', displayName: '', proxy: '', totp: '', clearTotp: false, flowModelPreset: '', flowModelCustom: '', flowProject: '', geminiAllowVideo: false });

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
    });
  };

  const saveEdit = async () => {
    if (!editing) return;
    const patch: Partial<Account> & { totp?: string } = {
      email: ef.email.trim(),
      displayName: ef.displayName.trim(),
      proxy: ef.proxy.trim(),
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

      {/* 全 8 平台统一防风控护盾条 */}
      <div
        className="card"
        style={{
          padding: '.6rem .9rem',
          marginBottom: '.85rem',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '.75rem',
          flexWrap: 'wrap',
          borderColor: 'rgba(61, 220, 151, .35)',
        }}
      >
        <div style={{ fontSize: '.82rem', lineHeight: 1.5 }}>
          <strong style={{ color: 'var(--ok)' }}>🛡️ 全 8 平台统一多号防风控已开启：</strong>
          独立会话分区 · 纯净 Chrome UA（去 Electron 痕迹）· WebRTC 防漏真实 IP · 硬件指纹权限隔离 · 拟人点击与分段输入 · 同 IP / 同谷歌号串行错峰（5~12s）· 遇人机验证即刻停手
        </div>
        <label style={{ margin: 0, display: 'inline-flex', alignItems: 'center', gap: '.4rem', fontSize: '.8rem', cursor: 'pointer', whiteSpace: 'nowrap' }}>
          <input
            type="checkbox"
            style={{ width: 'auto' }}
            checked={s.settings.sameIpStagger !== false}
            onChange={(e) => window.hive.setSettings({ sameIpStagger: e.target.checked })}
          />
          <span>同 IP 串行错峰护号</span>
        </label>
      </div>

      {/* 八大平台池实时额度概览卡 */}
      <div className="grid g4" style={{ marginBottom: '1rem' }}>
        {plats.map((p) => {
          const list = s.accounts.filter((a) => a.platform === p.id);
          const ready = list.filter((a) => a.enabled && a.loggedIn && (!a.cooldownUntil || a.cooldownUntil <= Date.now())).length;
          const totalCredits = list.reduce((n, a) => n + (a.enabled ? a.credits : 0), 0);
          const maxCap = Math.max(1, list.length * (p.id === 'muse' ? 100 : p.id === 'vids' ? 500 : p.id === 'flow' ? 1000 : p.id === 'dreamina' ? 500 : p.id === 'gemini' ? 20 : p.id === 'chatgpt' ? 10 : 10));
          const pct = list.length ? Math.min(100, Math.round((totalCredits / maxCap) * 100)) : 0;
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
              className={`card stat ${active ? 'glow' : ''}`}
              style={{ padding: '.8rem .95rem', cursor: 'pointer' }}
              onClick={() => { setPoolTab(active ? 'all' : p.id); setAddPlat(p.id); }}
            >
              <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap', gap: '.3rem' }}>
                <span className="row" style={{ gap: '.4rem', flexWrap: 'nowrap', minWidth: 0 }}>
                  <PlatformLogo id={p.id} size={18} />
                  <strong style={{ fontSize: '.88rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.name}</strong>
                </span>
                <span className={`tag ${ready > 0 ? 't-approved' : 't-queued'}`}>{ready}/{list.length} 可用</span>
              </div>
              <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline', marginTop: '.35rem' }}>
                <div className="big" style={{ fontSize: '1.4rem' }}>
                  {totalCredits}<small> {p.quotaUnit || '积分'}</small>
                </div>
                <span className="muted" style={{ fontSize: '.72rem' }}>
                  {p.supportsVideo === false ? '🖼️ 生图专池' : '🎬 图+视频'}
                </span>
              </div>
              {maxSameIp >= 4 && (
                <div style={{ fontSize: '.72rem', color: 'var(--warn)', marginTop: '.25rem' }} title={`该平台有 ${maxSameIp} 个启用账号共用同一 IP，系统已自动串行错峰；建议超过 3 个号时为多余账号配置独立代理`}>
                  ⚠ {maxSameIp} 号同 IP（已自动错峰 · 建议配独立代理）
                </div>
              )}
              <div className={`qbar ${pct <= 15 ? 'low' : pct <= 35 ? 'mid' : ''}`} style={{ marginTop: '.4rem' }}>
                <i style={{ width: `${pct}%` }} />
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
        <table>
          <thead>
            <tr>
              <th>平台池</th>
              <th>队员账号（头像 / 昵称 / 邮箱）</th>
              <th>状态</th>
              <th>剩余额度</th>
              <th>代理</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {visibleAccounts.map((a) => {
              const p = plats.find((x) => x.id === a.platform);
              const cool = Boolean(a.cooldownUntil && a.cooldownUntil > Date.now());
              const coolMin = cool ? Math.max(1, Math.ceil(((a.cooldownUntil || 0) - Date.now()) / 60000)) : 0;
              return (
                <tr key={a.id}>
                  <td>
                    <div className="row" style={{ gap: '.38rem', flexWrap: 'nowrap' }}>
                      <PlatformLogo id={a.platform} size={16} />
                      <b>{p?.name || a.platform}</b>
                    </div>
                    {a.quota?.plan && <div className="muted" style={{ fontSize: '.78rem' }}>{a.quota.plan}</div>}
                  </td>
                  <td>
                    <div className="row" style={{ gap: '.65rem', flexWrap: 'nowrap', alignItems: 'center' }}>
                      {a.avatar ? (
                        <img
                          src={a.avatar}
                          alt={a.displayName || a.email}
                          style={{ width: '2.35rem', height: '2.35rem', borderRadius: '50%', objectFit: 'cover', flexShrink: 0, border: '1.5px solid var(--line)' }}
                        />
                      ) : (
                        <div
                          style={{
                            width: '2.35rem', height: '2.35rem', borderRadius: '50%', flexShrink: 0,
                            background: avatarGradient(a.email || a.id), color: '#fff',
                            display: 'flex', alignItems: 'center', justifyContent: 'center',
                            fontWeight: 700, fontSize: '.95rem', boxShadow: '0 2px 8px rgba(0,0,0,.14)',
                          }}
                        >
                          {avatarInitial(a.displayName, a.email)}
                        </div>
                      )}
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 700, lineHeight: 1.25, wordBreak: 'break-all' }}>
                          {a.displayName || a.email}
                        </div>
                        {a.displayName && (
                          <div className="muted" style={{ fontSize: '.8rem', wordBreak: 'break-all' }}>{a.email}</div>
                        )}
                        {a.platform === 'flow' && (a.flowModel || a.flowProject) && (
                          <div className="row" style={{ gap: '.3rem', marginTop: '.28rem', flexWrap: 'wrap' }}>
                            {a.flowModel && (
                              <span className="tag t-approved" style={{ fontSize: '.7rem' }} title={`固定视频模型：${a.flowModel}`}>
                                🎛️ {a.flowModel}
                              </span>
                            )}
                            {a.flowProject && (
                              <span className="tag t-running" style={{ fontSize: '.7rem' }} title={`团队专属专案：${a.flowProject}`}>
                                📌 {/^https?:\/\//i.test(a.flowProject) ? '专属专案直链' : a.flowProject}
                              </span>
                            )}
                          </div>
                        )}
                        {a.platform === 'gemini' && (
                          <div className="row" style={{ gap: '.3rem', marginTop: '.28rem', flexWrap: 'wrap' }}>
                            <span className="tag t-approved" style={{ fontSize: '.7rem' }}>
                              {a.geminiAllowVideo ? '🎬 Pro 图+视频' : '🖼️ 生图专池'}
                            </span>
                          </div>
                        )}
                        {a.platform === 'chatgpt' && (
                          <div className="row" style={{ gap: '.3rem', marginTop: '.28rem', flexWrap: 'wrap' }}>
                            <span className="tag t-approved" style={{ fontSize: '.7rem' }}>
                              🖼️ 免费/付费通用生图
                            </span>
                          </div>
                        )}
                      </div>
                    </div>
                  </td>
                  <td>
                    {!a.enabled ? (
                      <span className="muted">已停用</span>
                    ) : cool ? (
                      <span className="bad-t">冷却中({coolMin}m)</span>
                    ) : a.loggedIn ? (
                      <span className="ok-t">● 在线</span>
                    ) : (
                      <span className="bad-t">● 待登录</span>
                    )}
                    {a.busy && <div className="muted" style={{ fontSize: '.78rem' }}>工作中…</div>}
                  </td>
                  <td>
                    <div>{formatQuota(a, p)}</div>
                    {p?.adapterReady && a.quota?.error && <div className="bad-t" style={{ fontSize: '.8rem' }}>{a.quota.error}</div>}
                  </td>
                  <td className="muted" style={{ fontSize: '.8rem' }}>
                    {a.proxy ? (
                      <span style={{ color: 'var(--ok)' }} title={`独立代理：${a.proxy}（与其他代理号互不关联、支持并行）`}>🟢 独立代理</span>
                    ) : (
                      <span title="使用本机系统代理 / VPN；同平台多号共用时已自动开启 5~12s 串行错峰护号">🟡 系统代理·错峰</span>
                    )}
                  </td>
                  <td>
                    <div className="row" style={{ gap: '.35rem', flexWrap: 'wrap' }}>
                      <button
                        className={`btn sm ${a.loggedIn ? 'ghost' : ''}`}
                        onClick={() => window.hive.loginAccount(a.id)}
                      >
                        {a.loggedIn ? '🌐 窗口' : '🔑 登录'}
                      </button>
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
                      {(a.platform === 'vids' || a.platform === 'flow' || a.platform === 'gemini') && (
                        <button
                          className="btn ghost sm"
                          title="同一个 Google 账号共享登录态，一键打通 Flow + Vids + Gemini 三个平台池（登一次 3 边全通，额度各自独立）"
                          onClick={async () => {
                            const r = await window.hive.cloneGoogleAccount(a.id);
                            const createdNames = (r.created || []).map((c) => (c.platform === 'flow' ? 'Google Flow' : c.platform === 'vids' ? 'Google Vids' : 'Gemini')).join('、');
                            flash(r.existed
                              ? `ℹ️ ${a.email} 已在 Flow / Vids / Gemini 三个谷歌池全部打通！`
                              : `✅ 已将 ${a.email} 一键打通同步到【${createdNames}】（1 登 3 通免重复登录，各池额度独立计算）`);
                          }}
                        >
                          🔗 一键3通(谷歌)
                        </button>
                      )}
                      {a.hasTotp && (
                        <button className="btn ghost sm" onClick={() => copyTotp(a)}>🔢 2FA码</button>
                      )}
                      <button className="btn ghost sm" onClick={() => openEdit(a)}>✏️ 编辑</button>
                      <button className="btn ghost sm" onClick={() => window.hive.updateAccount(a.id, { enabled: !a.enabled })}>{a.enabled ? '停用' : '启用'}</button>
                      <button className="btn ghost sm" onClick={() => confirm('删除该账号？') && window.hive.removeAccount(a.id)}>删除</button>
                    </div>
                  </td>
                </tr>
              );
            })}
            {visibleAccounts.length === 0 && (
              <tr>
                <td colSpan={6} className="muted" style={{ textAlign: 'center', padding: '1.5rem' }}>
                  当前平台池还没有账号，点上方「＋ 批量添加队员」一次粘贴多个邮箱即可开工！
                </td>
              </tr>
            )}
          </tbody>
        </table>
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
            <div className="row" style={{ marginTop: '1rem' }}>
              <button className="btn" onClick={saveEdit}>保存修改</button>
              <button className="btn ghost" onClick={() => setEditing(null)}>取消</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
