import React, { useEffect, useRef, useState } from 'react';
import type { AppState, LogEntry, MotionPreset, Platform } from '../types';
import { computePlatformSpeeds, formatDuration } from '../utils/time';
import NativeCaptainPane, { type NativeCaptainHandle } from '../components/NativeCaptainPane';
import PlatformLogo from '../components/PlatformLogo';

type BossPreset = { id: string; name: string; url: string; badge: string };
const BOSS_PRESETS: BossPreset[] = [
  { id: 'native', name: '⚡ 内置队长', url: '', badge: '原生直连' },
  { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/', badge: 'GPT' },
  { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com/', badge: 'Gemini' },
  { id: 'muse', name: 'Muse 队长', url: 'https://muse.ai/', badge: 'Muse' },
  { id: 'claude', name: 'Claude', url: 'https://claude.ai/', badge: 'Claude' },
];

type WebviewEl = HTMLElement & {
  executeJavaScript: (code: string, userGesture?: boolean) => Promise<unknown>;
  insertText: (text: string) => Promise<void>;
  focus: () => void;
  reload: () => void;
  reloadIgnoringCache?: () => void;
  goBack?: () => void;
  goForward?: () => void;
  canGoBack?: () => boolean;
  canGoForward?: () => boolean;
  loadURL: (url: string) => void;
  getURL: () => string;
};

type ParsedCmd = { raw: string; summary: string; actions: Record<string, unknown>[] };

const FIND_INPUT_JS = `(() => {
  const sels = [
    '#prompt-textarea',
    'rich-textarea .ql-editor',
    'rich-textarea [contenteditable="true"]',
    'div[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"]',
    'textarea[placeholder]',
    'textarea'
  ];
  for (const s of sels) {
    const cand = Array.from(document.querySelectorAll(s)).find((n) => {
      const r = n.getBoundingClientRect();
      return r.width > 80 && r.height > 18;
    });
    if (cand) return cand;
  }
  return null;
})()`;

const FOCUS_INPUT_SCRIPT = `(() => {
  const el = ${FIND_INPUT_JS};
  if (!el) return { ok: false };
  el.focus();
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    el.select();
  } else {
    try { document.execCommand('selectAll', false); } catch {}
  }
  return { ok: true, tag: el.tagName };
})()`;

const VERIFY_INPUT_SCRIPT = `(() => {
  const el = ${FIND_INPUT_JS};
  if (!el) return 0;
  const v = el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? (el.value || '') : (el.innerText || el.textContent || '');
  return v.trim().length;
})()`;

const CLICK_SEND_SCRIPT = `(() => {
  const sels = [
    'button.send-button',
    'button[data-testid="send-button"]',
    'button.submit',
    'button[aria-label*="提交" i]',
    'button[aria-label*="发送" i]',
    'button[aria-label*="傳送" i]',
    'button[aria-label*="Send" i]',
    'button[aria-label*="Submit" i]',
    'button[type="submit"]'
  ];
  for (const s of sels) {
    const btns = Array.from(document.querySelectorAll(s));
    const btn = btns.find((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 16 && r.height > 16 && !b.disabled && b.getAttribute('aria-disabled') !== 'true';
    });
    if (btn) { btn.click(); return true; }
  }
  // 兜底：在输入框所在表单/容器内找最右下角可用发送按钮（精准命中 Gemini 底部蓝色向上箭头 ↑，避开右上角 ⤢ 展开和语音图标）
  const inp = ${FIND_INPUT_JS};
  if (inp) {
    let box = inp.parentElement;
    for (let i = 0; i < 6 && box; i++, box = box.parentElement) {
      const btns = Array.from(box.querySelectorAll('button')).filter((b) => {
        const r = b.getBoundingClientRect();
        const label = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('mattooltip') || '') + ' ' + (b.innerText || '')).trim();
        if (/展开|展開|收起|expand|collapse|麦克风|麥克風|语音|語音|mic|voice|上传|上傳|upload|添加|新增|add|plus|模型|model|自动|自動|auto|fast|pro/i.test(label)) return false;
        return r.width >= 24 && r.height >= 24 && !b.disabled && b.getAttribute('aria-disabled') !== 'true';
      });
      if (btns.length) {
        btns.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return (rb.bottom * 2 + rb.right) - (ra.bottom * 2 + ra.right);
        });
        btns[0].click();
        return true;
      }
    }
  }
  return false;
})()`;

const PRESS_ENTER_SCRIPT = `(() => {
  const el = ${FIND_INPUT_JS};
  if (!el) return false;
  el.focus();
  el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
  el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
  return true;
})()`;

/** 从网页版 AI 回复区提取代码块（兼容 Gemini「代码段」/ ChatGPT / Claude / Muse，自动剥离语言头与战报示例） */
const EXTRACT_TEXT_SCRIPT = `(() => {
  const parts = [];
  const seen = new Set();
  for (const el of document.querySelectorAll('pre, code, code-block')) {
    const t = (el.innerText || el.textContent || '').trim();
    if (!t || t.includes('把第1、2条派给Muse池')) continue;
    if (!t.includes('"action"') && !t.includes('"actions"')) continue;
    const s = t.indexOf('{');
    const e = t.lastIndexOf('}');
    if (s >= 0 && e > s) {
      const json = t.slice(s, e + 1);
      if (!seen.has(json)) {
        seen.add(json);
        parts.push('\\n\`\`\`cliphive\\n' + json + '\\n\`\`\`\\n');
      }
    }
  }
  const body = (document.body ? document.body.innerText : '').slice(-16000);
  return body + '\\n' + parts.join('\\n');
})()`;

function describeAction(a: Record<string, unknown>): string {
  const act = String(a.action || '');
  if (act === 'check_workers') return `🔍 查岗队员实时浏览器窗口（平台：${String(a.platform || '全部')}）`;
  if (act === 'reassign_pool') return `🔀 跨池急救转单：${String(a.fromPlatform || '受阻池')} → [${String(a.toPlatform || '')}] 池`;
  if (act === 'toggle_account') return `👤 ${a.enabled ? '启用' : '雪藏'}队员：${String(a.email || a.id || '')}`;
  if (act === 'retry_failed') return `🔁 重试失败镜头（平台：${String(a.platform || '全部')}）`;
  if (act === 'read_sheet') return `📖 帮队长读取 Google 表格内容：${String(a.url || '默认任务表').slice(0, 48)}`;
  if (act === 'update_sheet') return `✍️ 回写 Google 表格（第 ${Number(a.rowIndex ?? 0) + 1} 行「${String(a.column || '状态')}」→ ${String(a.value || '')}）`;
  if (act === 'create_jobs') {
    const n = Array.isArray(a.jobs) ? a.jobs.length : 0;
    return `🎬 自由派单 → [${String(a.platform || 'muse')}] 池（共 ${n} 条任务，自动下载云盘原图）`;
  }
  if (act === 'create_story') {
    const n = Array.isArray(a.shots) ? a.shots.length : 0;
    return `🎞️ 多镜头串联成片「${String(a.title || '多镜头故事')}」→ [${String(a.platform || 'muse')}] 池（${n} 段尾帧接力锁脸，同片锁池）`;
  }
  if (act === 'dispatch_sheet') {
    const rows = Array.isArray(a.rowIndices) ? a.rowIndices.join(', ') : '0';
    return `📋 从表格派单 → [${String(a.platform || 'muse')}] 池（行号：${rows}）`;
  }
  if (act === 'approve_shot') return `✅ 质检通过镜头：${String(a.shotId || '')}`;
  if (act === 'reject_shot') return `↩️ 退回返工镜头：${String(a.shotId || '')}（意见：${String(a.comment || '')}）`;
  if (act === 'check_quotas') return `🔍 检测额度（平台：${String(a.platform || '全部')}）`;
  if (act === 'set_auto_qc') return `🤖 ${a.enabled ? '开启' : '关闭'}自动质检放行`;
  if (act === 'sync_cloud') return `☁️ 同步已出成片到云端目录`;
  if (act === 'clear_projects') return `🗑️ 清理旧任务（${a.all ? '全部' : `匹配「${String(a.titleContains || '')}」`}）`;
  if (act === 'pause_queue') return a.paused !== false ? `⏸ 暂停全部新任务派单` : `▶ 恢复全自动派单开工`;
  if (act === 'merge_videos') return `🎞️ 合并多段成片为「${String(a.title || '完整成片')}」${a.titleContains ? `（匹配：${String(a.titleContains)}）` : ''}`;
  return `⚡ ${act}`;
}

export default function Commander({
  s,
  plats,
  goLogs,
  goSettings,
  goReverse,
  incomingPrompt,
  onConsumePrompt,
}: {
  s: AppState;
  plats: Platform[];
  goLogs?: () => void;
  goSettings?: () => void;
  goReverse?: () => void;
  incomingPrompt?: { id: number; text: string } | null;
  onConsumePrompt?: () => void;
}) {
  const [bossId, setBossId] = useState<string>(s.settings.bossId || (s.settings.llm?.hasKey ? 'native' : 'gemini'));
  const [customUrl, setCustomUrl] = useState<string>('');
  const [now, setNow] = useState<number>(() => Date.now());
  const [msg, setMsg] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);
  const [detected, setDetected] = useState<ParsedCmd | null>(null);
  const [lastExecRaw, setLastExecRaw] = useState<string>('');
  const [lastReport, setLastReport] = useState<string>('');
  const [autoWatch, setAutoWatch] = useState<boolean>(true);
  const [commLogs, setCommLogs] = useState<LogEntry[]>([]);
  const [sideTab, setSideTab] = useState<'radar' | 'comm'>('radar');
  const [unreadComm, setUnreadComm] = useState<number>(0);
  const [showAuto, setShowAuto] = useState<boolean>(false);
  const [motionList, setMotionList] = useState<MotionPreset[]>([]);
  const [collapsed, setCollapsed] = useState<boolean>(false);
  const [peek, setPeek] = useState<{ accountId: string; email: string; platName: string; dataUrl?: string; url?: string; reason?: string; loading?: boolean; capturedAt?: number } | null>(null);
  const webviewRef = useRef<WebviewEl | null>(null);
  const nativeRef = useRef<NativeCaptainHandle | null>(null);
  const busyRef = useRef<boolean>(false);
  const lastExecRawRef = useRef<string>('');
  const sideTabRef = useRef<'radar' | 'comm'>('radar');
  const autoEscalateRef = useRef<boolean>(s.settings.autoEscalateAlerts !== false);

  const activeBoss = BOSS_PRESETS.find((b) => b.id === bossId) || BOSS_PRESETS[0];
  const isNative = activeBoss.id === 'native';
  const lastWebBossRef = useRef<BossPreset>(BOSS_PRESETS.find((b) => b.id === bossId && b.url) || BOSS_PRESETS[2]);
  if (activeBoss.url) lastWebBossRef.current = activeBoss;

  useEffect(() => { sideTabRef.current = sideTab; if (sideTab === 'comm') setUnreadComm(0); }, [sideTab]);
  useEffect(() => {
    window.hive.motionPresets().then(setMotionList).catch(() => {});
  }, [s.settings.customMotionPresets]);
  useEffect(() => {
    autoEscalateRef.current = s.settings.autoEscalateAlerts !== false;
  }, [s.settings.autoEscalateAlerts]);

  // 订阅指挥与员工实时通讯流（指挥指令 / 派单 / 员工交活与报错 / 质检）
  useEffect(() => {
    const keep = (e: LogEntry) => ['commander', 'dispatch', 'worker', 'qc'].includes(e.cat);
    window.hive.logsList(80).then((list) => setCommLogs(list.filter(keep).slice(-30))).catch(() => {});
    return window.hive.onLogEntry((e) => {
      if (keep(e)) {
        setCommLogs((prev) => [...prev.slice(-29), e]);
        if (sideTabRef.current !== 'comm') setUnreadComm((n) => Math.min(99, n + 1));
      }
    });
  }, []);

  // 接收来自「✨ 爆款提词」独立页面发送过来的定稿提示词并直发队长
  useEffect(() => {
    if (!incomingPrompt?.text) return;
    sendTextToBoss(incomingPrompt.text, '爆款反推提词', isNative).catch(() => {});
    onConsumePrompt && onConsumePrompt();
  }, [incomingPrompt?.id]);

  // 主动突发告警上报：队员额度耗尽/掉线/熔断/全池卡死/成片完成时，自动汇报给队长应变
  useEffect(() => {
    return window.hive.onIncident((inc) => {
      if (!autoEscalateRef.current) return;
      if (busyRef.current) return;
      sendTextToBoss(inc.text, '主动突发上报', true).catch(() => {});
    });
  }, [bossId]);

  const openPeek = async (accountId: string, email: string, platName: string, openIfClosed = false) => {
    setPeek({ accountId, email, platName, loading: true });
    try {
      const r = await window.hive.workerScreenshot(accountId, openIfClosed);
      setPeek({ accountId, email, platName, loading: false, dataUrl: r.dataUrl, url: r.url, reason: r.ok ? '' : (r.reason || '无法截屏'), capturedAt: r.capturedAt });
    } catch (e: unknown) {
      setPeek({ accountId, email, platName, loading: false, reason: e instanceof Error ? e.message : String(e) });
    }
  };

  // 每 5 秒刷新实时工况计时器
  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(iv);
  }, []);

  // 自动监听老板网页回复中的 ```cliphive 指令块（仅网页队长模式需要）
  useEffect(() => {
    if (!autoWatch || isNative) return;
    const iv = setInterval(() => {
      scanBossReply(true).catch(() => {});
    }, 6000);
    return () => clearInterval(iv);
  }, [autoWatch, bossId, isNative, lastExecRaw, s.settings.autoExecCommander]);

  const sendTextToBoss = async (text: string, label: string, autoSend = true) => {
    if (isNative && nativeRef.current) {
      nativeRef.current.sendSystemPrompt(text, label);
      setMsg(`✅ 已将「${label}」推送给内置原生队长！`);
      window.hive.logsAdd('info', 'commander', `向内置原生队长发送了「${label}」`).catch(() => {});
      return true;
    }
    await window.hive.copy(text);
    const wv = webviewRef.current;
    if (wv && typeof wv.executeJavaScript === 'function') {
      try {
        wv.focus();
        const focused = (await wv.executeJavaScript(FOCUS_INPUT_SCRIPT, true)) as { ok?: boolean };
        if (focused && focused.ok) {
          if (typeof wv.insertText === 'function') {
            await wv.insertText(text);
          }
          await new Promise((r) => setTimeout(r, 150));
          const len = Number((await wv.executeJavaScript(VERIFY_INPUT_SCRIPT, true)) || 0);
          if (len > 10) {
            if (autoSend) {
              await new Promise((r) => setTimeout(r, 250));
              await wv.executeJavaScript(CLICK_SEND_SCRIPT, true).catch(() => false);
              await new Promise((r) => setTimeout(r, 350));
              let remain = Number((await wv.executeJavaScript(VERIFY_INPUT_SCRIPT, true)) || 0);
              if (remain > 10) {
                await wv.executeJavaScript(PRESS_ENTER_SCRIPT, true).catch(() => false);
                await new Promise((r) => setTimeout(r, 350));
                remain = Number((await wv.executeJavaScript(VERIFY_INPUT_SCRIPT, true)) || 0);
              }
              if (remain <= 10) {
                setMsg(`✅ 已将「${label}」直接发送给右侧 ${activeBoss.name}！`);
                window.hive.logsAdd('info', 'commander', `向队长（${activeBoss.name}）发送了「${label}」`).catch(() => {});
                return;
              }
            }
            setMsg(`✅ 已将「${label}」填入右侧 ${activeBoss.name} 输入框（按回车发送，同时也已复制到剪贴板）`);
            window.hive.logsAdd('info', 'commander', `已把「${label}」填入队长（${activeBoss.name}）输入框，等待你按回车发送`).catch(() => {});
            return;
          }
        }
      } catch { /* fallback to clipboard */ }
    }
    setMsg(`📋 已将「${label}」复制到剪贴板！请点右侧 ${activeBoss.name} 输入框按 Ctrl+V 粘贴后发送`);
  };

  const syncBriefing = async () => {
    setBusy(true);
    setMsg('正在汇总四大平台池、队员工况与表格任务…');
    try {
      const brief = await window.hive.commanderBriefing();
      await sendTextToBoss(brief, '全盘实时战报');
    } catch (e: unknown) {
      setMsg('❌ 生成战报失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const scanBossReply = async (silent = false) => {
    if (busyRef.current) return;
    const wv = webviewRef.current;
    if (!wv || typeof wv.executeJavaScript !== 'function') return;
    try {
      const pageText = String((await wv.executeJavaScript(EXTRACT_TEXT_SCRIPT, true)) || '');
      const parsed = await window.hive.commanderParse(pageText);
      if (parsed && parsed.raw !== lastExecRawRef.current && parsed.raw !== lastExecRaw) {
        setDetected(parsed);
        window.hive.logsAdd('info', 'commander', `收到队长（${activeBoss.name}）下达的新指令（${parsed.actions.length} 条）：${parsed.summary || '待执行'}`).catch(() => {});
        if (!silent) setMsg(`🎯 捕获到队长新指令（共 ${parsed.actions.length} 条）`);
        if (s.settings.autoExecCommander) {
          await executeDetected(parsed);
        }
      } else if (!silent) {
        setMsg(parsed ? '✅ 队长指令已执行过，暂无新指令' : '未在当前页面检测到 ```cliphive 指令块（请先发战报给队长）');
      }
    } catch (e: unknown) {
      if (!silent) setMsg('⚠️ 读取网页内容失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const executeDetected = async (target?: ParsedCmd | null) => {
    const cmd = target || detected;
    if (!cmd || !cmd.actions.length || busyRef.current) return;
    busyRef.current = true;
    lastExecRawRef.current = cmd.raw;
    setBusy(true);
    setLastExecRaw(cmd.raw);
    try {
      const res = await window.hive.commanderExecute(cmd.actions);
      setLastReport(res.reportText);
      setDetected(null);
      if (s.settings.autoReportCommander !== false) {
        setMsg(`✅ 已执行 ${cmd.actions.length} 条指令，正在自动回传结果给 ${activeBoss.name}…`);
        await new Promise((r) => setTimeout(r, 400));
        await sendTextToBoss(res.reportText, '执行回执', true);
      } else {
        setMsg(`✅ 已执行 ${cmd.actions.length} 条队长指令！可点「回传执行结果」汇报进度`);
      }
    } catch (e: unknown) {
      setMsg('❌ 执行指令失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  // 统计全局态势与异常巡检
  const queuedCount = s.projects.reduce((n, p) => n + p.shots.filter((x) => x.status === 'queued').length, 0);
  const runningCount = s.projects.reduce((n, p) => n + p.shots.filter((x) => x.status === 'running').length, 0);
  const reviewCount = s.projects.reduce((n, p) => n + p.shots.filter((x) => x.status === 'review').length, 0);
  const finishedCount = s.projects.filter((p) => p.finalFile && p.finalFile !== 'composing').length;
  const stuckAccounts = s.accounts.filter((a) => a.busy && a.busySince && now - a.busySince > 5 * 60 * 1000);
  const onlineAccounts = s.accounts.filter((a) => a.enabled && a.loggedIn);
  const idleWithQueue = queuedCount > 0 && runningCount === 0 && onlineAccounts.length === 0;
  const autoOnCount = [autoWatch, !!s.settings.autoExecCommander, s.settings.autoReportCommander !== false, s.settings.autoEscalateAlerts !== false].filter(Boolean).length;
  const lockedPlatName = s.settings.lockedPlatform ? (plats.find((p) => p.id === s.settings.lockedPlatform)?.name || s.settings.lockedPlatform) : '';

  const quotaPct = (a: AppState['accounts'][number]) => {
    if (a.platform === 'muse') return Math.max(0, Math.min(100, a.credits));
    if (a.platform === 'vids') return Math.max(0, Math.min(100, Math.round((a.credits / 500) * 100)));
    if (a.platform === 'flow') return Math.max(0, Math.min(100, Math.round((a.credits / 1000) * 100)));
    if (a.platform === 'dreamina') return Math.max(0, Math.min(100, Math.round((a.credits / 500) * 100)));
    if (a.platform === 'gemini') return Math.max(0, Math.min(100, Math.round((a.credits / 20) * 100)));
    if (a.platform === 'chatgpt') return Math.max(0, Math.min(100, Math.round((a.credits / 10) * 100)));
    return Math.max(0, Math.min(100, a.credits * 10));
  };

  return (
    <div className={`commander-wrap ${collapsed ? 'collapsed' : ''}`}>
      {/* 左侧：极简科技驾驶舱（支持一键折叠成细轨，让右侧 AI 沉浸对话） */}
      <aside className="commander-left">
        {collapsed ? (
          <>
            <button className="ico-btn sm" title="展开左侧驾驶舱" onClick={() => setCollapsed(false)}>▶</button>
            <button className="ico-btn sm" title="同步全盘战况给队长" disabled={busy} onClick={syncBriefing}>📡</button>
            <button className="ico-btn sm" title="捕获队长指令" disabled={busy} onClick={() => scanBossReply(false)}>🔄</button>
            <div className="spacer" />
            <span className="muted" style={{ fontSize: '.7rem', writingMode: 'vertical-rl', letterSpacing: 2 }}>
              跑{runningCount}·排{queuedCount}·成{finishedCount}
            </span>
          </>
        ) : (
          <>
            {/* 顶部精简指令台 */}
            <div className="cmd-panel glow-top">
              <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap' }}>
                <div className="row" style={{ gap: '.4rem', minWidth: 0 }}>
                  <strong style={{ fontSize: '.94rem', whiteSpace: 'nowrap' }}>🧠 队长驾驶舱</strong>
                  <span className="tag t-approved">{activeBoss.badge}</span>
                </div>
                <button className="ico-btn sm" title="收起左侧栏，全屏专注跟队长沟通" onClick={() => setCollapsed(true)}>◀</button>
              </div>

              <button className="btn" style={{ width: '100%', padding: '.5rem .8rem', fontSize: '.88rem' }} disabled={busy} onClick={syncBriefing}>
                📡 同步全盘战况给队长
              </button>

              <div className="row" style={{ gap: '.38rem', flexWrap: 'nowrap' }}>
                {isNative ? (
                  <>
                    <button
                      className="btn ghost sm"
                      style={{ flex: 1, fontSize: '.78rem' }}
                      disabled={busy}
                      onClick={async () => {
                        const picked = await window.hive.commanderPickLocalMedia();
                        if (picked && picked.length && nativeRef.current) {
                          nativeRef.current.attachFiles(picked);
                          setMsg(`📎 已把 ${picked.length} 张本地图装入右侧队长输入框`);
                        }
                      }}
                    >
                      📎 发本地图
                    </button>
                    <button
                      className="btn ghost sm"
                      style={{ flex: 1, fontSize: '.78rem' }}
                      disabled={busy}
                      title="打开独立爆款提词工作室页面"
                      onClick={() => goReverse && goReverse()}
                    >
                      ✨ 爆款提词
                    </button>
                  </>
                ) : (
                  <>
                    <button className="btn ghost sm" style={{ flex: 1, fontSize: '.78rem' }} disabled={busy} onClick={() => scanBossReply(false)}>
                      🔄 捕获指令
                    </button>
                    <button
                      className="btn ghost sm"
                      style={{ fontSize: '.78rem' }}
                      disabled={busy}
                      title="打开独立爆款提词工作室页面"
                      onClick={() => goReverse && goReverse()}
                    >
                      ✨ 提词
                    </button>
                    <button
                      className="btn ghost sm"
                      style={{ fontSize: '.78rem' }}
                      disabled={busy}
                      title="选本地图片直接把路径发给网页队长派单（免传云盘）"
                      onClick={async () => {
                        const picked = await window.hive.commanderPickLocalMedia();
                        if (!picked || !picked.length) return;
                        const txt = `我选了 ${picked.length} 张本地参考图，派单时请直接把下方路径填进 imageUrl / anchorImageUrl：\n${picked.map((f, i) => `- 图${i + 1} (${f.name}): ${f.path}`).join('\n')}`;
                        await sendTextToBoss(txt, '本地参考图路径', false);
                      }}
                    >
                      📎 图
                    </button>
                    <button className="btn ghost sm" style={{ fontSize: '.78rem' }} disabled={!lastReport || busy} title="回传最新执行回执给队长" onClick={() => sendTextToBoss(lastReport, '执行回执')}>
                      📩
                    </button>
                  </>
                )}
              </div>

              {/* 单行平台硬锁 Logo 条（悬浮即显示平台名字，绝不溢出） */}
              <div className={`cmd-lock-bar ${s.settings.lockedPlatform ? 'locked' : ''}`} title={lockedPlatName ? `已锁死单一平台：仅限 ${lockedPlatName}，其他平台绝不插手` : '点击平台 Logo 锁死单平台，或点击首位图标保持自由调度'}>
                {[
                  { id: '', label: '自由调度' },
                  { id: 'muse', label: 'Muse AI' },
                  { id: 'vids', label: 'Google Vids' },
                  { id: 'flow', label: 'Google Flow' },
                  { id: 'gemini', label: 'Gemini' },
                  { id: 'chatgpt', label: 'ChatGPT' },
                  { id: 'dreamina', label: 'Dreamina' },
                  { id: 'dola', label: 'Dola' },
                  { id: 'vidu', label: 'Vidu' },
                ].map((opt) => {
                  const on = (s.settings.lockedPlatform || '') === opt.id;
                  const tip = opt.id && on ? `🔒 已锁定：${opt.label}` : opt.label;
                  return (
                    <button
                      key={opt.id || 'free'}
                      className={`cmd-lock-btn ${on ? 'on' : ''}`}
                      data-tip={tip}
                      title={tip}
                      aria-label={tip}
                      onClick={async () => {
                        await window.hive.setSettings({ lockedPlatform: opt.id });
                        const txt = opt.id
                          ? `🔒 平台已硬锁：仅限 [${opt.label}] 池干活，其他平台绝不插手`
                          : '🔓 已解除平台硬锁，恢复自由调度';
                        setMsg(txt);
                        window.hive.logsAdd('info', 'system', txt).catch(() => {});
                      }}
                    >
                      <PlatformLogo id={opt.id || 'free'} size={17} active={on} />
                    </button>
                  );
                })}
              </div>

              {/* 极简 3 档生成模式（自动 / ✍️ 文生视频 / 🖼️ 图生视频）：代码级强约束，防队长误判 */}
              <div
                className="seg"
                style={{ width: '100%', display: 'grid', gridTemplateColumns: '1fr 1.15fr 1.15fr', padding: '.14rem' }}
                title="控制视频生产方式：自动（听剧本/队长）｜文生视频（跳过生图直拍+尾帧接力）｜图生视频（强制先出首帧图定妆再转视频）"
              >
                {([
                  { id: 'auto', label: '🤖 自动', tip: '自动按剧本与对话决定（锁 Google Vids 无图时自动直拍文生视频）' },
                  { id: 't2v', label: '✍️ 文生视频', tip: '代码级强制跳过生首帧图，直接用视频词让 Vids / Flow / Muse 拍视频（多镜自动尾帧接力）' },
                  { id: 'i2v', label: '🖼️ 图生视频', tip: '代码级强制走图生视频（传了本地图直接图生；无图则先出首帧图查脸定妆再转视频）' },
                ] as const).map((m) => {
                  const active = (s.settings.genMode || 'auto') === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      className={active ? 'on' : ''}
                      style={{ fontSize: '.74rem', padding: '.26rem .2rem', textAlign: 'center' }}
                      title={m.tip}
                      onClick={async () => {
                        await window.hive.setSettings({ genMode: m.id });
                        setMsg(`🎬 已切换生成模式：${m.label}（${m.tip}）`);
                        window.hive.logsAdd('info', 'system', `已切换视频生成模式为：${m.label}`).catch(() => {});
                      }}
                    >
                      {m.label}
                    </button>
                  );
                })}
              </div>
              {s.settings.lockedPlatform === 'vids' && s.settings.genMode === 'i2v' && (
                <div style={{ fontSize: '.72rem', color: 'var(--warn)', lineHeight: 1.4, padding: '.28rem .45rem', borderRadius: '.45rem', background: 'rgba(255,194,71,.1)' }}>
                  ⚠️ Google Vids 不支持单独生首帧图：请传本地图、点上方「自由」先用 Flow 生图，或改选「✍️ 文生视频」。
                </div>
              )}

              {/* 运镜预设胶囊（选定后自动同步给队长、补进视频英文提示词并写入 AI 审片验收标准） */}
              {(() => {
                const curMotion = motionList.find((m) => m.id === (s.settings.motionPreset || ''));
                const groups = Array.from(new Set(motionList.map((m) => m.group)));
                return (
                  <div className="row" style={{ gap: '.35rem', flexWrap: 'nowrap' }}>
                    <select
                      aria-label="运镜预设"
                      value={s.settings.motionPreset || ''}
                      title={curMotion ? `${curMotion.name}：${curMotion.cn || curMotion.qc}\n英文词：${curMotion.en}` : '选定实战运镜预设，自动同步给队长与 AI 审片官（可在设置中自定义）'}
                      style={{
                        flex: 1,
                        padding: '.3rem .48rem',
                        fontSize: '.76rem',
                        borderRadius: '.52rem',
                        borderColor: curMotion ? 'var(--accent)' : undefined,
                        background: curMotion ? 'color-mix(in srgb, var(--accent) 10%, var(--surface))' : undefined,
                        fontWeight: curMotion ? 700 : 500,
                      }}
                      onChange={async (e) => {
                        const val = e.target.value;
                        await window.hive.setSettings({ motionPreset: val });
                        const picked = motionList.find((m) => m.id === val);
                        const txt = picked
                          ? `🎥 已启用运镜预设「${picked.name}」（自动同步队长 + 写入视频提示词与 AI 审片标准）`
                          : '🎥 已切回「自由运镜」（由队长根据剧情自行发挥）';
                        setMsg(txt);
                        window.hive.logsAdd('info', 'system', txt).catch(() => {});
                      }}
                    >
                      <option value="">🎥 运镜预设：自由发挥（默认）</option>
                      {groups.map((g) => (
                        <optgroup key={g} label={`── ${g} ──`}>
                          {motionList.filter((m) => m.group === g).map((m) => (
                            <option key={m.id} value={m.id}>{m.name}</option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                  </div>
                );
              })()}

              {/* 折叠式自动化托管策略 + 表格快捷入口 */}
              <div className="row" style={{ gap: '.35rem', flexWrap: 'nowrap' }}>
                <button className="cmd-auto-trigger" style={{ flex: 1 }} onClick={() => setShowAuto(!showAuto)}>
                  <span>⚡ 托管策略 · {autoOnCount}/4</span>
                  <span className="muted" style={{ fontSize: '.72rem' }}>{showAuto ? '▲' : '▾'}</span>
                </button>
                {goSettings && (
                  <button className="btn ghost sm" style={{ padding: '.32rem .5rem', fontSize: '.74rem', whiteSpace: 'nowrap' }} title="切换任务表与视频画幅" onClick={goSettings}>
                    {s.settings.aspectRatio || '9:16'} ⚙
                  </button>
                )}
              </div>

              {showAuto && (
                <div className="cmd-auto-drawer">
                  <label><input type="checkbox" checked={autoWatch} onChange={(e) => setAutoWatch(e.target.checked)} /> 自动监听回复</label>
                  <label><input type="checkbox" checked={!!s.settings.autoExecCommander} onChange={(e) => window.hive.setSettings({ autoExecCommander: e.target.checked })} /> 指令自动执行</label>
                  <label title="成片合成后自动向队长汇报进度（并非上传谷歌云盘；是否自动上云请在「质检台」或「交付中心」设置）"><input type="checkbox" checked={s.settings.autoReportCommander !== false} onChange={(e) => window.hive.setSettings({ autoReportCommander: e.target.checked })} /> 自动向队长汇报</label>
                  <label><input type="checkbox" checked={s.settings.autoEscalateAlerts !== false} onChange={(e) => window.hive.setSettings({ autoEscalateAlerts: e.target.checked })} /> 异常自动上报</label>
                </div>
              )}

              {msg && (
                <div style={{ padding: '.36rem .52rem', borderRadius: '.48rem', background: 'var(--bg)', border: '1px solid var(--line)', fontSize: '.75rem', lineHeight: 1.4 }}>
                  {msg}
                </div>
              )}
            </div>

            {/* 捕获到的队长待执行指令（仅在关闭自动执行且捕获到指令时浮现） */}
            {detected && (
              <div className="cmd-panel glow-top" style={{ borderColor: 'var(--accent)' }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <strong style={{ color: 'var(--accent)', fontSize: '.84rem' }}>⚡ 待执行指令</strong>
                  <span className="tag t-running">{detected.actions.length} 条</span>
                </div>
                {detected.summary && <div style={{ fontSize: '.78rem' }}>{detected.summary}</div>}
                <ul style={{ margin: 0, paddingLeft: '1rem', fontSize: '.75rem', lineHeight: 1.45, maxHeight: '6rem', overflow: 'auto' }}>
                  {detected.actions.map((a, i) => <li key={i}>{describeAction(a)}</li>)}
                </ul>
                <div className="row" style={{ gap: '.35rem' }}>
                  <button className="btn ok sm" style={{ flex: 1, fontSize: '.78rem' }} disabled={busy} onClick={() => executeDetected(detected)}>✅ 执行</button>
                  <button className="btn ghost sm" style={{ fontSize: '.78rem' }} onClick={() => { setLastExecRaw(detected.raw); setDetected(null); }}>忽略</button>
                </div>
              </div>
            )}

            {/* 活跃项目实时进度管家（让老板与队长一眼看到每个项目的分镜推进 & AI 审片均分） */}
            {s.projects.filter((p) => !p.finalFile || p.finalFile === 'composing').length > 0 && (
              <div className="cmd-panel" style={{ padding: '.52rem .68rem', gap: '.38rem' }}>
                <div className="row" style={{ justifyContent: 'space-between', fontSize: '.75rem' }}>
                  <strong>🎞️ 推进中的项目</strong>
                  <span className="muted">{s.projects.filter((p) => !p.finalFile || p.finalFile === 'composing').length} 个</span>
                </div>
                {s.projects.filter((p) => !p.finalFile || p.finalFile === 'composing').slice(0, 3).map((p) => {
                  const done = p.shots.filter((sh) => sh.status === 'approved').length;
                  const pct = p.shots.length ? Math.round((done / p.shots.length) * 100) : 0;
                  const scores = p.shots.map((sh) => sh.aiQc?.score).filter((x): x is number => typeof x === 'number' && x > 0);
                  const avg = scores.length ? (scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1) : '';
                  return (
                    <div key={p.id} className="prj-mini-bar">
                      <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap', gap: '.3rem', fontSize: '.74rem' }}>
                        <span style={{ fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={p.title}>{p.title}</span>
                        <span className="muted" style={{ whiteSpace: 'nowrap', fontSize: '.7rem' }}>
                          {done}/{p.shots.length}{avg ? ` · AI ${avg}分` : ''}
                        </span>
                      </div>
                      <div className="qbar" style={{ marginTop: '.2rem' }}><i style={{ width: `${Math.max(pct, 6)}%` }} /></div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* 全局异常警示（紧凑一行，不占多余空间） */}
            {(stuckAccounts.length > 0 || idleWithQueue) && (
              <div className="cmd-panel" style={{ padding: '.48rem .65rem', borderColor: 'var(--warn)', background: 'color-mix(in srgb, var(--warn) 10%, var(--card))', fontSize: '.76rem' }}>
                <strong style={{ color: 'var(--warn)' }}>⚠️ 巡检提醒</strong>
                {stuckAccounts.map((a) => (
                  <div key={a.id}>队员 {a.email} 已跑 {Math.round((now - (a.busySince || now)) / 60000)} 分钟，建议看画面确认。</div>
                ))}
                {idleWithQueue && <div>{queuedCount} 个镜头排队中，但暂无已登录可用队员。</div>}
              </div>
            )}

            {/* 下半区独占：队员雷达 / 实时通讯 双标签页 */}
            <div className="cmd-feed">
              <div className="cmd-tabs">
                <button className={`cmd-tab ${sideTab === 'radar' ? 'on' : ''}`} onClick={() => setSideTab('radar')}>
                  📡 队员雷达 <span className="muted" style={{ fontSize: '.72rem' }}>({s.accounts.length})</span>
                </button>
                <button className={`cmd-tab ${sideTab === 'comm' ? 'on' : ''}`} onClick={() => setSideTab('comm')}>
                  💬 实时通讯 {unreadComm > 0 && <span className="badge">{unreadComm}</span>}
                </button>
              </div>

              {sideTab === 'radar' ? (
                <div className="cmd-tab-body">
                  <div className="row" style={{ justifyContent: 'space-between', fontSize: '.72rem', padding: '0 .15rem' }}>
                    <span className="muted">跑 <b style={{ color: 'var(--ok)' }}>{runningCount}</b> · 排 <b>{queuedCount}</b> · 检 <b style={{ color: 'var(--warn)' }}>{reviewCount}</b> · 成 <b style={{ color: 'var(--accent)' }}>{finishedCount}</b></span>
                    {lockedPlatName && <span style={{ color: 'var(--accent)', fontWeight: 700 }}>🔒 {lockedPlatName}</span>}
                  </div>
                  {(() => {
                    const spd = computePlatformSpeeds(s);
                    if (!spd.platforms.length && !spd.qcCount) return null;
                    const shortName = (id: string) => id === 'flow' ? 'Flow' : id === 'vids' ? 'Vids' : id === 'muse' ? 'Muse' : id === 'gemini' ? 'Gemini' : id === 'chatgpt' ? 'ChatGPT' : id === 'dreamina' ? 'Dreamina' : id === 'dola' ? 'Dola' : id === 'vidu' ? 'Vidu' : id;
                    return (
                      <div
                        style={{
                          padding: '.34rem .5rem',
                          borderRadius: '.48rem',
                          background: 'var(--bg)',
                          border: '1px solid var(--line)',
                          fontSize: '.71rem',
                          lineHeight: 1.5,
                          fontVariantNumeric: 'tabular-nums',
                        }}
                        title="基于本机实测的各平台平均单镜出片耗时与 AI 审片均速（跨会话持续累计）"
                      >
                        <div style={{ fontWeight: 700, color: 'var(--accent)', marginBottom: '.12rem' }}>⚡ 各平台实测均速</div>
                        <div className="row" style={{ gap: '.3rem', flexWrap: 'wrap' }}>
                          {spd.platforms.map((it) => (
                            <span key={it.platform} className="tag t-queued" style={{ fontSize: '.68rem', padding: '.05rem .38rem' }}>
                              {shortName(it.platform)}
                              {it.videoCount > 0 ? ` 片 ${formatDuration(it.videoAvgMs)}(${it.videoCount})` : ''}
                              {it.imageCount > 0 ? ` 图 ${formatDuration(it.imageAvgMs)}(${it.imageCount})` : ''}
                            </span>
                          ))}
                          {spd.qcCount > 0 && (
                            <span className="tag t-approved" style={{ fontSize: '.68rem', padding: '.05rem .38rem' }}>
                              🧠 审片 {formatDuration(spd.qcAvgMs)}({spd.qcCount})
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })()}
                  {s.accounts.length === 0 ? (
                    <div className="muted" style={{ padding: '1.5rem .5rem', textAlign: 'center', fontSize: '.8rem' }}>暂无队员账号，请到下方「账号管理」添加。</div>
                  ) : (
                    [...s.accounts]
                      .sort((a, b) => {
                        const locked = s.settings.lockedPlatform || '';
                        const rank = (x: AppState['accounts'][number]) => {
                          const qLock = !!(x.quotaExhaustedUntil && x.quotaExhaustedUntil > now);
                          const cooling = !!(x.cooldownUntil && x.cooldownUntil > now);
                          if (x.busy) return 0;                                   // 1. 正在干活：永远浮在最顶
                          if (x.enabled && x.loggedIn && !cooling && !qLock && x.credits > 0) {
                            return locked && x.platform === locked ? 1 : 2;       // 2. 健康待命（锁定平台优先）
                          }
                          if (x.enabled && x.loggedIn && x.needsAttention) return 3; // 3. 待人工验证
                          if (x.enabled && x.loggedIn && !cooling && !qLock) return 4; // 4. 在线但暂余 0 额
                          if (x.enabled && cooling && !qLock) return 5;           // 5. 临时冷却
                          if (x.enabled && qLock) return 6;                       // 6. 额度已满休眠
                          if (x.enabled && !x.loggedIn) return 7;                 // 7. 未登录
                          return 8;                                               // 8. 已停用沉底
                        };
                        const ra = rank(a);
                        const rb = rank(b);
                        if (ra !== rb) return ra - rb;
                        if (a.busy && b.busy) return (b.busySince || 0) - (a.busySince || 0);
                        return (b.lastActiveAt || 0) - (a.lastActiveAt || 0) || (b.credits || 0) - (a.credits || 0);
                      })
                      .map((a) => {
                      const platName = plats.find((p) => p.id === a.platform)?.name || a.platform;
                      const runSec = a.busy && a.busySince ? Math.max(1, Math.round((now - a.busySince) / 1000)) : 0;
                      const idleMin = !a.busy && a.lastActiveAt ? Math.max(0, Math.round((now - a.lastActiveAt) / 60000)) : 0;
                      const coolMin = a.cooldownUntil && a.cooldownUntil > now ? Math.max(1, Math.ceil((a.cooldownUntil - now) / 60000)) : 0;
                      const quotaLocked = !!(a.quotaExhaustedUntil && a.quotaExhaustedUntil > now);
                      const pct = quotaPct(a);
                      const stCls = quotaLocked || !a.loggedIn ? 'st-bad' : coolMin > 0 ? 'st-warn' : a.busy ? 'st-busy' : '';
                      return (
                        <div key={a.id} className={`worker-card ${stCls}`}>
                          <div className="row" style={{ justifyContent: 'space-between', gap: '.25rem', flexWrap: 'nowrap' }}>
                            <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={a.email}>
                              {a.email}
                            </strong>
                            <span className="tag t-queued" style={{ fontSize: '.68rem', padding: '.06rem .42rem' }}>{platName}</span>
                          </div>
                          <div className="row" style={{ justifyContent: 'space-between', marginTop: '.24rem', fontSize: '.74rem' }}>
                            {!a.enabled ? (
                              <span className="muted">⏸ 已停用</span>
                            ) : !a.loggedIn ? (
                              <span className="bad-t">⚠ 未登录</span>
                            ) : quotaLocked ? (
                              <span className="bad-t">🔴 额度满 · {coolMin}m</span>
                            ) : coolMin > 0 ? (
                              <span style={{ color: 'var(--warn)', fontWeight: 700 }}>🟠 冷却 · {coolMin}m</span>
                            ) : a.busy ? (
                              <span className="ok-t">🟢 干活中 · {runSec}s</span>
                            ) : (
                              <span className="muted">⚪ 空闲 · {idleMin}m</span>
                            )}
                            <span className="muted">额 {a.credits} · 完 {a.completedCount || 0}</span>
                          </div>
                          <div className={`qbar ${pct <= 15 ? 'low' : pct <= 35 ? 'mid' : ''}`}><i style={{ width: `${pct}%` }} /></div>
                          {a.busy && a.currentTaskTitle && (
                            <div className="muted" style={{ fontSize: '.72rem', marginTop: '.24rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              🎬 {a.currentTaskTitle}
                            </div>
                          )}
                          {a.lastError && !a.busy && (
                            <div className="bad-t" style={{ fontSize: '.7rem', marginTop: '.22rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={a.lastError}>
                              ⚠️ {a.lastError}
                            </div>
                          )}
                          <div className="row" style={{ gap: '.28rem', marginTop: '.38rem', flexWrap: 'nowrap' }}>
                            <button className="btn ghost sm" style={{ flex: 1, padding: '.16rem .3rem', fontSize: '.72rem' }} onClick={() => openPeek(a.id, a.email, platName, false)}>
                              👁️ 看画面
                            </button>
                            <button className="btn ghost sm" style={{ flex: 1, padding: '.16rem .3rem', fontSize: '.72rem' }} onClick={() => window.hive.loginAccount(a.id)}>
                              🌐 开窗口
                            </button>
                            {coolMin > 0 && (
                              <button className="btn ghost sm" style={{ padding: '.16rem .35rem', fontSize: '.72rem', color: 'var(--ok)' }} title="解除冷却休眠" onClick={() => window.hive.clearCooldown(a.id)}>
                                🔓
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              ) : (
                <div className="cmd-tab-body">
                  <div className="row" style={{ justifyContent: 'space-between', fontSize: '.74rem', padding: '0 .15rem' }}>
                    <span className="muted">队长↔队员最新动态</span>
                    {goLogs && <button className="btn ghost sm" style={{ padding: '.1rem .45rem', fontSize: '.72rem' }} onClick={goLogs}>完整日志 →</button>}
                  </div>
                  {commLogs.length === 0 ? (
                    <div className="muted" style={{ padding: '1.5rem .5rem', textAlign: 'center', fontSize: '.8rem' }}>暂无通讯记录，派单或队员交活时会实时直播。</div>
                  ) : (
                    commLogs.slice().reverse().map((e) => (
                      <div key={e.id} className={`comm-item lv-${e.level}`}>
                        <span className="muted" style={{ fontSize: '.68rem', marginRight: '.32rem', fontFamily: 'Consolas, monospace' }}>
                          {new Date(e.at).toLocaleTimeString('zh-CN', { hour12: false })}
                        </span>
                        <span>{e.text}</span>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </aside>

      {/* 右侧：内置网页版 AI 总指挥窗口（自由切换 ChatGPT / Gemini / Muse / Claude） */}
      <section className="commander-right">
        <div className="commander-bar">
          <div className="chips" style={{ gap: '.35rem' }}>
            {BOSS_PRESETS.map((b) => (
              <button
                key={b.id}
                className={`chip ${bossId === b.id ? 'on' : ''}`}
                style={{ padding: '.25rem .7rem', fontSize: '.85rem' }}
                onClick={() => { setBossId(b.id); setCustomUrl(''); window.hive.setSettings({ bossId: b.id }); }}
              >
                {b.name}
              </button>
            ))}
          </div>
          <div className="spacer" />
          {!isNative && (
            <div className="row" style={{ gap: '.3rem', flexWrap: 'nowrap', flex: '0 1 auto', minWidth: 0 }}>
              <button
                className="btn ghost sm"
                style={{ padding: '.26rem .46rem', flexShrink: 0 }}
                title="后退"
                onClick={() => { if (webviewRef.current?.canGoBack?.()) webviewRef.current.goBack?.(); }}
              >←</button>
              <button
                className="btn ghost sm"
                style={{ padding: '.26rem .46rem', flexShrink: 0 }}
                title="前进"
                onClick={() => { if (webviewRef.current?.canGoForward?.()) webviewRef.current.goForward?.(); }}
              >→</button>
              <input
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && /^https?:\/\//i.test(customUrl.trim())) {
                    webviewRef.current?.loadURL(customUrl.trim());
                  }
                }}
                placeholder="输入自定义 AI 网址按回车…"
                style={{ flex: '0 1 12.5rem', minWidth: '6.5rem', width: '11rem', padding: '.28rem .55rem', fontSize: '.8rem' }}
              />
              <button
                className="btn ghost sm"
                style={{ padding: '.26rem .55rem', whiteSpace: 'nowrap', flexShrink: 0 }}
                title="刷新当前网页（也可右键菜单刷新或按 F5）"
                onClick={() => webviewRef.current?.reload()}
              >↻ 刷新</button>
              <button
                className="btn ghost sm"
                style={{ padding: '.26rem .5rem', whiteSpace: 'nowrap', flexShrink: 0 }}
                title="强制清缓存刷新（网页白屏或卡死时急救）"
                onClick={() => {
                  const wv = webviewRef.current;
                  if (!wv) return;
                  if (typeof wv.reloadIgnoringCache === 'function') wv.reloadIgnoringCache();
                  else wv.reload();
                }}
              >⚡ 强刷</button>
            </div>
          )}
        </div>

        <div className="commander-web">
          {isNative && <NativeCaptainPane ref={nativeRef} s={s} goSettings={goSettings} />}
          <div style={{ display: isNative ? 'none' : 'block', width: '100%', height: '100%' }}>
            {React.createElement('webview', {
              key: lastWebBossRef.current.id,
              ref: (el: unknown) => { webviewRef.current = el as WebviewEl | null; },
              src: lastWebBossRef.current.url,
              partition: `persist:boss_${lastWebBossRef.current.id}`,
              allowpopups: 'true',
              style: { width: '100%', height: '100%', border: 0 },
            })}
          </div>
        </div>
      </section>

      {/* 队员后台画面实时监控弹窗（不抢焦点、不打断生成） */}
      {peek && (
        <div className="modal" onClick={() => setPeek(null)}>
          <div className="card" style={{ width: 'min(58rem, 94vw)' }} onClick={(e) => e.stopPropagation()}>
            <div className="row" style={{ marginBottom: '.6rem', justifyContent: 'space-between' }}>
              <div>
                <h3 style={{ margin: 0 }}>👁️ 队员实时画面：[{peek.platName}] {peek.email}</h3>
                {peek.url && <div className="muted" style={{ fontSize: '.78rem' }}>{peek.url}</div>}
              </div>
              <div className="row" style={{ gap: '.4rem' }}>
                <button className="btn ghost sm" disabled={peek.loading} onClick={() => openPeek(peek.accountId, peek.email, peek.platName, true)}>
                  🔄 刷新截图
                </button>
                <button className="btn sm" onClick={() => { window.hive.loginAccount(peek.accountId); setPeek(null); }}>
                  🌐 打开真窗口操作
                </button>
                <button className="btn ghost sm" onClick={() => setPeek(null)}>✕ 关闭</button>
              </div>
            </div>
            {peek.loading ? (
              <div className="muted" style={{ padding: '3rem 0', textAlign: 'center' }}>正在静默抓取队员窗口画面…</div>
            ) : peek.dataUrl ? (
              <img src={peek.dataUrl} alt="队员实时截图" style={{ width: '100%', maxHeight: '72vh', objectFit: 'contain', borderRadius: '.65rem', border: '1px solid var(--line)', background: '#000' }} />
            ) : (
              <div style={{ padding: '2.5rem 1rem', textAlign: 'center' }}>
                <div className="muted" style={{ marginBottom: '.8rem' }}>{peek.reason || '当前窗口尚未启动'}</div>
                <button className="btn sm" onClick={() => openPeek(peek.accountId, peek.email, peek.platName, true)}>
                  🚀 后台拉起该队员并截屏
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
