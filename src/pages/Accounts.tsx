import { useEffect, useState } from 'react';
import type { Account, AppState, Platform } from '../types';
import { EyeIcon, EyeOffIcon } from '../icons';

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
  if (!q || q.usedPercent === undefined || q.usedPercent === null) return `预估剩余 ${a.credits} ${unit}`;
  const parts = [`本周已用 ${q.usedPercent}%`];
  if (q.resetsOn) parts.push(`重置 ${q.resetsOn}`);
  if (q.additional && q.additional.remainingLabel) parts.push(`额外：${q.additional.remainingLabel}`);
  return parts.join(' · ');
}

export default function Accounts({ s, plats }: { s: AppState; plats: Platform[] }) {
  const [poolTab, setPoolTab] = useState<string>('all');
  const [f, setF] = useState({ platform: plats[0]?.id || 'muse', email: '', password: '', totp: '', proxy: '' });
  const [showPwd, setShowPwd] = useState(false);
  const [showTotp, setShowTotp] = useState(false);
  const [tip, setTip] = useState('');
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [checkingAll, setCheckingAll] = useState(false);
  const [editing, setEditing] = useState<Account | null>(null);
  const [ef, setEf] = useState({ email: '', password: '', totp: '', clearTotp: false, proxy: '' });

  // 一键多开无痕注册器状态（默认折叠，让上方平台池额度与队员列表一屏直达）
  const [showLauncher, setShowLauncher] = useState(false);
  const [showAddForm, setShowAddForm] = useState(false);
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

  const curPlat = plats.find((x) => x.id === f.platform);
  const visibleAccounts = poolTab === 'all' ? s.accounts : s.accounts.filter((a) => a.platform === poolTab);
  const flash = (m: string) => { setTip(m); setTimeout(() => setTip(''), 5000); };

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
          : `本周已用 ${r.quota?.usedPercent ?? 0}%`;
      flash(r.ok ? `✅ ${a.email} 额度已更新（${detail}）` : `⚠ ${a.email}：${r.error}`);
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
    setEf({ email: a.email, password: '', totp: '', clearTotp: false, proxy: a.proxy || '' });
  };

  const saveEdit = async () => {
    if (!editing) return;
    const patch: Partial<Account> & { password?: string; totp?: string } = { email: ef.email.trim(), proxy: ef.proxy.trim() };
    if (ef.password) patch.password = ef.password;
    if (ef.clearTotp) patch.totp = '';
    else if (ef.totp.trim()) patch.totp = ef.totp.trim();
    await window.hive.updateAccount(editing.id, patch);
    setEditing(null);
    flash('✅ 账号信息已更新');
  };

  return (
    <>
      <div className="page-head">
        <h2>多平台独立账号池管理 <span className="muted">（每号独立隔离分区 · 互不串池）</span></h2>
        <div className="row">
          <button className="btn sm" onClick={() => setShowAddForm(!showAddForm)}>{showAddForm ? '收起添加表单' : '＋ 添加新队员'}</button>
          <button className="btn ghost sm" onClick={() => setShowLauncher(!showLauncher)}>{showLauncher ? '收起多开器' : '🚀 多开无痕注册器'}</button>
        </div>
      </div>

      {/* 五大平台池实时额度概览卡 */}
      <div className="grid g5" style={{ marginBottom: '1rem' }}>
        {plats.map((p) => {
          const list = s.accounts.filter((a) => a.platform === p.id);
          const ready = list.filter((a) => a.enabled && a.loggedIn && (!a.cooldownUntil || a.cooldownUntil <= Date.now())).length;
          const totalCredits = list.reduce((n, a) => n + (a.enabled ? a.credits : 0), 0);
          const maxCap = Math.max(1, list.length * (p.id === 'muse' ? 100 : p.id === 'vids' ? 500 : p.id === 'flow' ? 1000 : 10));
          const pct = list.length ? Math.min(100, Math.round((totalCredits / maxCap) * 100)) : 0;
          const active = poolTab === p.id;
          return (
            <div
              key={p.id}
              className={`card stat ${active ? 'glow' : ''}`}
              style={{ padding: '.8rem .95rem', cursor: 'pointer' }}
              onClick={() => { setPoolTab(active ? 'all' : p.id); setF((x) => ({ ...x, platform: p.id })); }}
            >
              <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap' }}>
                <strong style={{ fontSize: '.9rem' }}>{p.name}</strong>
                <span className={`tag ${ready > 0 ? 't-approved' : 't-queued'}`}>{ready}/{list.length} 可用</span>
              </div>
              <div className="big" style={{ fontSize: '1.45rem', marginTop: '.35rem' }}>
                {totalCredits}<small> {p.quotaUnit || '积分'}</small>
              </div>
              <div className={`qbar ${pct <= 15 ? 'low' : pct <= 35 ? 'mid' : ''}`} style={{ marginTop: '.45rem' }}>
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
            <div className="muted">注册新号专用：独立临时目录 + 无痕模式 + 自动九宫格排布，注册完把账号填到下方列表长期托管</div>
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
      <div className="card" style={{ marginBottom: '1rem' }}>
        <div className="row" style={{ justifyContent: 'space-between', marginBottom: '.4rem' }}>
          <h3 style={{ margin: 0 }}>＋ 添加新队员（独立浏览器隔离分区，各平台额度互不混用）</h3>
          <button className="btn ghost sm" onClick={() => setShowAddForm(false)}>收起</button>
        </div>
        <div className="grid g2">
          <div>
            <label>归属平台池</label>
            <select value={f.platform} onChange={(e) => setF({ ...f, platform: e.target.value })}>
              {plats.map((x) => <option key={x.id} value={x.id}>{x.name}{x.adapterReady ? '（已就绪）' : '（待联调）'}</option>)}
            </select>
          </div>
          <div>
            <label>邮箱 / 账号</label>
            <input value={f.email} placeholder="例：account1@gmail.com" onChange={(e) => setF({ ...f, email: e.target.value })} />
          </div>
          <div>
            <label>登录密码（本地系统级加密保存）</label>
            <div className="keybox">
              <input type={showPwd ? 'text' : 'password'} value={f.password} placeholder="输入密码" onChange={(e) => setF({ ...f, password: e.target.value })} />
              <button className="ico-btn" type="button" title={showPwd ? '隐藏密码' : '显示密码'} onClick={() => setShowPwd(!showPwd)}>{showPwd ? <EyeOffIcon /> : <EyeIcon />}</button>
            </div>
          </div>
          <div>
            <label>二步验证密钥 2FA / TOTP（可选）</label>
            <div className="keybox">
              <input type={showTotp ? 'text' : 'password'} value={f.totp} placeholder="例：JBSWY3DPEHPK3PXP（填后自动算 6 位动态码）" onChange={(e) => setF({ ...f, totp: e.target.value })} />
              <button className="ico-btn" type="button" title={showTotp ? '隐藏密钥' : '显示密钥'} onClick={() => setShowTotp(!showTotp)}>{showTotp ? <EyeOffIcon /> : <EyeIcon />}</button>
            </div>
          </div>
          <div style={{ gridColumn: '1 / -1' }}>
            <label>独立代理（留空则自动走系统代理 / VPN；同平台挂 4 个号以上建议各自绑独立端口）</label>
            <input value={f.proxy} placeholder="例：http://127.0.0.1:7891 或 socks5://127.0.0.1:1080" onChange={(e) => setF({ ...f, proxy: e.target.value })} />
          </div>
        </div>
        {curPlat?.oauthOnly && <p className="muted">💡 提示：{curPlat.name} 使用 Google 账号登录，首次点「🔑 登录」时弹窗会自动填账密与 2FA 码，完成后点右下角绿色按钮保存会话即可永久免登。</p>}
        <button className="btn" style={{ marginTop: '.8rem' }} disabled={!f.email.trim()} onClick={async () => {
          await window.hive.addAccount({ platform: f.platform, email: f.email.trim(), password: f.password, totp: f.totp.trim(), proxy: f.proxy.trim() });
          setF({ ...f, email: '', password: '', totp: '', proxy: '' });
          flash(`✅ 已添加到【${curPlat?.name || f.platform}】账号池，点下方「🔑 登录」完成首次授权即可`);
        }}>＋ 添加到该平台池</button>
      </div>
      )}

      <div className="card">
        <div className="row" style={{ marginBottom: '.8rem' }}>
          <div className="seg">
            <button className={poolTab === 'all' ? 'on' : ''} onClick={() => setPoolTab('all')}>全部 ({s.accounts.length})</button>
            {plats.map((p) => (
              <button key={p.id} className={poolTab === p.id ? 'on' : ''} onClick={() => { setPoolTab(p.id); setF((x) => ({ ...x, platform: p.id })); }}>
                {p.name} ({s.accounts.filter((a) => a.platform === p.id).length})
              </button>
            ))}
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
        {tip && <p className="ok-t" style={{ marginTop: 0 }}>{tip}</p>}
        <table>
          <thead><tr><th>平台池</th><th>账号</th><th>状态</th><th>剩余额度</th><th>2FA</th><th>代理</th><th>操作</th></tr></thead>
          <tbody>
            {visibleAccounts.map((a) => {
              const p = plats.find((x) => x.id === a.platform);
              const cool = Boolean(a.cooldownUntil && a.cooldownUntil > Date.now());
              const coolMin = cool ? Math.max(1, Math.ceil(((a.cooldownUntil || 0) - Date.now()) / 60000)) : 0;
              return (
                <tr key={a.id}>
                  <td><b>{p?.name || a.platform}</b></td>
                  <td><b>{a.email}</b>{a.quota?.plan && <div className="muted">{a.quota.plan}</div>}</td>
                  <td>{!a.enabled ? '已停用' : cool ? <span className="bad-t">冷却中({coolMin}m)</span> : a.loggedIn ? <span className="ok-t">● 在线</span> : <span className="bad-t">● 未登录</span>}{a.busy && ' · 工作中'}</td>
                  <td>
                    <div>{formatQuota(a, p)}</div>
                    {p?.adapterReady && a.quota?.error && <div className="bad-t" style={{ fontSize: '.8rem' }}>{a.quota.error}</div>}
                  </td>
                  <td>{a.hasTotp ? <button className="btn ghost sm" onClick={() => copyTotp(a)}>🔢 复制码</button> : <span className="muted">无</span>}</td>
                  <td className="muted">{a.proxy || '系统代理'}</td>
                  <td className="row">
                    <button className="btn sm" onClick={() => window.hive.loginAccount(a.id)}>{a.loggedIn ? '🌐 窗口' : '🔑 登录'}</button>
                    {cool && (
                      <button className="btn ok sm" onClick={async () => { await window.hive.clearCooldown(a.id); flash(`🔓 已解除 ${a.email} 的冷却休眠`); }}>
                        🔓 解除冷却
                      </button>
                    )}
                    {p?.adapterReady && <button className="btn ghost sm" disabled={checkingId === a.id} onClick={() => checkOne(a)}>{checkingId === a.id ? '读取中…' : '📊 测额度'}</button>}
                    {(a.platform === 'vids' || a.platform === 'flow') && (
                      <button
                        className="btn ghost sm"
                        title="同一个 Google 账号共享登录态，一键同步到另一个平台池（额度各自独立）"
                        onClick={async () => {
                          const r = await window.hive.cloneGoogleAccount(a.id);
                          const targetName = r.targetPlat === 'flow' ? 'Google Flow' : 'Google Vids';
                          flash(r.existed ? `ℹ️ ${a.email} 已存在于 ${targetName} 池中` : `✅ 已将 ${a.email} 共享同步到 ${targetName} 池（免重复登录，额度独立计算）`);
                        }}
                      >
                        🔗 同步到{a.platform === 'vids' ? 'Flow' : 'Vids'}
                      </button>
                    )}
                    <button className="btn ghost sm" onClick={() => openEdit(a)}>✏️ 编辑</button>
                    <button className="btn ghost sm" onClick={() => window.hive.updateAccount(a.id, { enabled: !a.enabled })}>{a.enabled ? '停用' : '启用'}</button>
                    <button className="btn ghost sm" onClick={() => confirm('删除该账号？') && window.hive.removeAccount(a.id)}>删除</button>
                  </td>
                </tr>
              );
            })}
            {visibleAccounts.length === 0 && (
              <tr><td colSpan={7} className="muted" style={{ textAlign: 'center', padding: '1.2rem' }}>当前平台池还没有账号，请在上方添加。</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {editing && (
        <div className="modal" onClick={() => setEditing(null)}>
          <div className="card" onClick={(e) => e.stopPropagation()}>
            <h3>编辑账号：{editing.email}</h3>
            <label>邮箱 / 账号</label>
            <input value={ef.email} onChange={(e) => setEf({ ...ef, email: e.target.value })} />
            <label>修改密码（留空则保持原密码不变）</label>
            <input type="password" value={ef.password} placeholder="不修改请留空" onChange={(e) => setEf({ ...ef, password: e.target.value })} />
            <label>二步验证密钥 2FA / TOTP（{editing.hasTotp ? '已配置，留空保持不变' : '未配置'}）</label>
            <input value={ef.totp} disabled={ef.clearTotp} placeholder="填入新的 Base32 2FA 密钥" onChange={(e) => setEf({ ...ef, totp: e.target.value })} />
            {editing.hasTotp && (
              <label style={{ fontWeight: 400 }}><input type="checkbox" style={{ width: 'auto' }} checked={ef.clearTotp} onChange={(e) => setEf({ ...ef, clearTotp: e.target.checked })} /> 清除已保存的 2FA 密钥</label>
            )}
            <label>独立代理（留空则默认走系统代理 / VPN）</label>
            <input value={ef.proxy} placeholder="例：http://127.0.0.1:7891" onChange={(e) => setEf({ ...ef, proxy: e.target.value })} />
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
