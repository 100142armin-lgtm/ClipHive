import { useEffect, useRef, useState } from 'react';
import type { AppState, Platform, UpdateInfo, UpdateProgress } from './types';
import Review from './pages/Review';
import Accounts from './pages/Accounts';
import Settings from './pages/Settings';
import Commander from './pages/Commander';
import ReversePrompt from './pages/ReversePrompt';
import Delivery from './pages/Delivery';
import Logs from './pages/Logs';
import UpdateModal from './components/UpdateModal';
import { AgreementGate, VpnNotice, AGREEMENT_VERSION } from './components/StartupGate';
import { ClipHiveLogo } from './components/ClipHiveLogo';
import { SunIcon, MoonIcon, FontA, BrainIcon, SparklesIcon, ReviewIcon, UsersIcon, PackageIcon, LogsIcon, GearIcon } from './icons';

type Tab = 'commander' | 'reverse' | 'review' | 'accounts' | 'delivery' | 'logs' | 'settings';

export default function App() {
  const [s, setS] = useState<AppState | null>(null);
  const [plats, setPlats] = useState<Platform[]>([]);
  const [tab, setTab] = useState<Tab>('commander');
  const [queuedPrompt, setQueuedPrompt] = useState<{ id: number; text: string } | null>(null);
  const [appVer, setAppVer] = useState('1.0.0');
  const [rosettaWarn, setRosettaWarn] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [updateProg, setUpdateProg] = useState<UpdateProgress | null>(null);
  const [downloadedFile, setDownloadedFile] = useState('');
  const [showUpdateModal, setShowUpdateModal] = useState(false);
  const [checkingUpd, setCheckingUpd] = useState(false);
  const [updToast, setUpdToast] = useState('');
  const [showVpn, setShowVpn] = useState(true);
  const autoUpdPromptedRef = useRef(false);

  const handleQuickCheckUpdate = async () => {
    if (updateInfo?.hasUpdate) {
      setShowUpdateModal(true);
      return;
    }
    if (checkingUpd) return;
    setCheckingUpd(true);
    setUpdToast('');
    try {
      const res = await window.hive.checkUpdate();
      setUpdateInfo(res);
      if (res.hasUpdate) {
        setShowUpdateModal(true);
      } else {
        setUpdToast(`✅ 已是最新 v${res.currentVersion}`);
        setTimeout(() => setUpdToast(''), 3000);
      }
    } catch {
      setUpdToast('⚠️ 检查更新失败，请检查网络');
      setTimeout(() => setUpdToast(''), 3500);
    } finally {
      setCheckingUpd(false);
    }
  };

  useEffect(() => {
    window.hive.state().then(setS);
    window.hive.platforms().then(setPlats);
    window.hive.appInfo().then((info) => {
      if (info?.version) setAppVer(info.version);
      if (info?.runningUnderRosetta) setRosettaWarn(true);
      if (info?.lastUpdate) setUpdateInfo(info.lastUpdate);
      if (info?.downloadedFile) setDownloadedFile(info.downloadedFile);
    }).catch(() => {});
    const offState = window.hive.onState(setS);
    const offUpd = window.hive.onUpdateStatus((u) => setUpdateInfo(u));
    const offProg = window.hive.onUpdateProgress((p) => {
      setUpdateProg(p);
      if (p.file) setDownloadedFile(p.file);
    });
    return () => { offState(); offUpd(); offProg(); };
  }, []);

  useEffect(() => {
    if (!s || s.settings.agreementVersion !== AGREEMENT_VERSION || showVpn) return;
    if (updateInfo?.hasUpdate && !autoUpdPromptedRef.current) {
      autoUpdPromptedRef.current = true;
      setShowUpdateModal(true);
    }
  }, [s, showVpn, updateInfo]);

  useEffect(() => {
    if (!s) return;
    document.documentElement.dataset.theme = s.settings.theme;
    document.documentElement.dataset.fs = s.settings.fontScale;
  }, [s?.settings.theme, s?.settings.fontScale]);

  if (!s) return <div style={{ padding: 40 }}>加载中…</div>;
  // 未同意最新版《用户使用协议及免责声明》前，绝不渲染软件主界面
  if (s.settings.agreementVersion !== AGREEMENT_VERSION) {
    return <AgreementGate onAccepted={() => window.hive.state().then(setS)} />;
  }
  const pending = s.projects.reduce((n, p) => n + p.shots.filter((x) => x.status === 'review').length, 0);
  const running = s.projects.reduce((n, p) => n + p.shots.filter((x) => x.status === 'running').length, 0);
  const queued = s.projects.reduce((n, p) => n + p.shots.filter((x) => x.status === 'queued').length, 0);
  const failed = s.projects.reduce((n, p) => n + p.shots.filter((x) => x.status === 'failed').length, 0);
  const donePrjs = s.projects.filter((p) => p.finalFile && p.finalFile !== 'composing').length;
  const attention = s.accounts.filter((a) => a.needsAttention || (!a.loggedIn && a.enabled)).length;
  const usableAccs = s.accounts.filter((a) => a.enabled && a.loggedIn && (!a.cooldownUntil || a.cooldownUntil <= Date.now()) && a.credits > 0).length;

  // 顶部全局实时运行态灯带：一眼分辨「已暂停 / 正在全速干活 / 卡住需要你协助 / 待审片 / 待命空闲」
  const liveStatus: { cls: string; text: string; target?: Tab } =
    s.paused
      ? {
          cls: 'st-warn',
          text: s.pausedReason === 'startup' && queued > 0
            ? `启动已暂停 · 发现 ${queued} 条上次遗留任务（点右侧「继续开工」或让队长清理）`
            : `已暂停派单${running ? ` · ${running} 条收尾中` : ''}${queued ? ` · ${queued} 条排队待命` : ''}`,
          target: 'commander',
        }
      : running > 0
        ? { cls: 'st-run', text: `运行中 · ${running} 名队员正在生成${queued ? ` · 排队 ${queued}` : ''}${pending ? ` · 待审 ${pending}` : ''}`, target: 'commander' }
        : queued > 0 && usableAccs === 0
          ? { cls: 'st-help', text: `需要协助 · ${queued} 条排队但无可用健康队员（点此去登录/解封）`, target: 'accounts' }
          : failed > 0
            ? { cls: 'st-help', text: `有 ${failed} 条生成失败待处理（点此去质检台重拍）`, target: 'review' }
            : pending > 0
              ? { cls: 'st-warn', text: `待审片 · ${pending} 个短片等你质检通过`, target: 'review' }
              : queued > 0
                ? { cls: 'st-run', text: `调度中 · ${queued} 个镜头即将派单`, target: 'logs' }
                : { cls: 'st-idle', text: `待命空闲 · 已出成片 ${donePrjs} 条`, target: 'delivery' };

  return (
    <div className="app">
      <header className="top">
        <div className="brand"><ClipHiveLogo size={32} />ClipHive <small>影巢 v{appVer}</small></div>
        <i className="top-divider" />
        {s.settings.mode === 'demo' ? <span className="tag t-review">演示模式</span> : <span className="tag t-approved">真实网页</span>}
        {rosettaWarn && (
          <button
            className="tag t-review"
            style={{ cursor: 'pointer', border: 0 }}
            title="当前在 M 系列芯片 Mac 上运行了 Intel x64 转译版，可能导致网页输入偏卡；点此立即拉取原生 arm64 高速版"
            onClick={handleQuickCheckUpdate}
          >
            ⚠ 当前为 Intel 转译版 · 点此换装 M 芯片原生版
          </button>
        )}
        {s.settings.lockedPlatform && (
          <span className="tag t-running" title="已开启平台硬锁，仅允许该平台池工作">
            🔒 仅限 {plats.find((p) => p.id === s.settings.lockedPlatform)?.name || s.settings.lockedPlatform}
          </span>
        )}
        <button
          className={`status-pill ${liveStatus.cls}`}
          title="点击跳转到对应处理页面"
          onClick={() => liveStatus.target && setTab(liveStatus.target)}
        >
          <i className="pulse-dot" />
          <span>{liveStatus.text}</span>
        </button>
        <button
          className={`btn ${s.paused ? 'ok' : 'ghost'} sm`}
          style={{ whiteSpace: 'nowrap' }}
          title={s.paused ? '恢复向队员池自动派发任务' : '立刻暂停所有新任务派发（不会影响和队长沟通）'}
          onClick={() => window.hive.setPaused(!s.paused)}
        >
          {s.paused ? '▶ 继续开工' : '⏸ 暂停全部'}
        </button>
        <div className="spacer" />
        {updateInfo?.hasUpdate ? (
          <button
            className="btn sm"
            style={{
              whiteSpace: 'nowrap',
              background: 'linear-gradient(135deg, #2563eb, #7c3aed)',
              boxShadow: '0 4px 14px rgba(37,99,235,.32)',
            }}
            title={`发现新版本 v${updateInfo.latestVersion}，点击一键下载并升级`}
            onClick={() => setShowUpdateModal(true)}
          >
            ✨ 发现新版 v{updateInfo.latestVersion} · 一键更新
          </button>
        ) : (
          <button
            className="btn ghost sm"
            style={{ whiteSpace: 'nowrap' }}
            disabled={checkingUpd}
            title="点击立即检查 GitHub 是否有新版本可一键升级"
            onClick={handleQuickCheckUpdate}
          >
            {checkingUpd ? '⏳ 检查中…' : (updToast || '🔄 检查更新')}
          </button>
        )}
        <div className="seg" aria-label="字号">
          {(['normal', 'large', 'xl'] as const).map((f, i) => (
            <button key={f} className={`ico ${s.settings.fontScale === f ? 'on' : ''}`} title={['标准字号', '大号字', '特大号字'][i]} aria-label={['标准字号', '大号字', '特大号字'][i]} onClick={() => window.hive.setSettings({ fontScale: f })}>
              <FontA size={[10, 14, 18][i]} />
            </button>
          ))}
        </div>
        <button className="ico-btn" title={s.settings.theme === 'dark' ? '切换到日间模式' : '切换到夜间模式'} aria-label="切换日夜模式" onClick={() => window.hive.setSettings({ theme: s.settings.theme === 'dark' ? 'light' : 'dark' })}>
          {s.settings.theme === 'dark' ? <SunIcon /> : <MoonIcon />}
        </button>
      </header>
      <main className={`main ${tab === 'commander' ? 'flush' : ''}`}>
        <div style={{ display: tab === 'commander' ? 'contents' : 'none' }}>
          <Commander
            s={s}
            plats={plats}
            goLogs={() => setTab('logs')}
            goSettings={() => setTab('settings')}
            goReverse={() => setTab('reverse')}
            incomingPrompt={queuedPrompt}
            onConsumePrompt={() => setQueuedPrompt(null)}
          />
        </div>
        <div style={{ display: tab === 'reverse' ? 'block' : 'none' }} className="page-shell">
          <ReversePrompt
            s={s}
            goSettings={() => setTab('settings')}
            onSendToCaptain={(text) => {
              setQueuedPrompt({ id: Date.now(), text });
              setTab('commander');
            }}
          />
        </div>
        {tab !== 'commander' && tab !== 'reverse' && (
          <div className="page-shell">
            {tab === 'review' && <Review s={s} goSettings={() => setTab('settings')} />}
            {tab === 'accounts' && <Accounts s={s} plats={plats} />}
            {tab === 'delivery' && <Delivery s={s} goSettings={() => setTab('settings')} />}
            {tab === 'logs' && <Logs />}
            {tab === 'settings' && (
              <Settings
                s={s}
                updateInfo={updateInfo}
                updateProgress={updateProg}
                onOpenUpdateModal={() => setShowUpdateModal(true)}
              />
            )}
          </div>
        )}
      </main>
      {showVpn && <VpnNotice onClose={() => setShowVpn(false)} />}
      {showUpdateModal && updateInfo && (
        <UpdateModal
          info={updateInfo}
          progress={updateProg}
          downloadedFile={downloadedFile}
          onDownloaded={setDownloadedFile}
          onClose={() => setShowUpdateModal(false)}
        />
      )}
      <nav className="dock" aria-label="页面导航">
        {([
          ['commander', '队长指挥台', <BrainIcon key="i" />, 0],
          ['reverse', '爆款提词', <SparklesIcon key="i" />, 0],
          ['review', '质检台', <ReviewIcon key="i" />, pending],
          ['accounts', '账号管理', <UsersIcon key="i" />, attention],
          ['delivery', '交付中心', <PackageIcon key="i" />, 0],
          ['logs', '运行日志', <LogsIcon key="i" />, 0],
          ['settings', '设置', <GearIcon key="i" />, 0],
        ] as [Tab, string, JSX.Element, number][]).map(([id, label, icon, n]) => (
          <button key={id} className={`dock-btn ${tab === id ? 'on' : ''}`} onClick={() => setTab(id)}>
            <span className="dock-ico">{icon}{n > 0 && <span className="badge">{n}</span>}</span>
            <span className="dock-label">{label}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}
