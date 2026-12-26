import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import type { AppState } from '../types';

type LocalFile = { path: string; name: string };
type ParsedCmd = { raw: string; summary: string; actions: Record<string, unknown>[] };
type ChatMsg = {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  images?: LocalFile[];
  usedModel?: string;
  parsed?: ParsedCmd | null;
  execResults?: string[] | null;
  execDone?: boolean;
  isError?: boolean;
  retryText?: string;
  retryImages?: LocalFile[];
  at: number;
};

export type NativeCaptainHandle = {
  sendSystemPrompt: (text: string, label?: string) => void;
  attachFiles: (files: LocalFile[]) => void;
};

const fileUrl = (p: string) => 'file:///' + p.replace(/\\/g, '/');

/** 把回复正文与 ```cliphive JSON 代码块分离，让老板只看清爽的大白话导演汇报 */
function splitReplyText(raw: string) {
  const clean = String(raw || '').replace(/```(?:cliphive|json)?[\s\S]*?```/gi, '').trim();
  return clean;
}

/** 轻量安全渲染 **加粗** 文本，避免聊天泡里露出原始星号 */
function renderInlineBold(text: string) {
  const parts = String(text || '').split(/(\*\*[^*\n]+\*\*)/g);
  return parts.map((p, i) =>
    p.startsWith('**') && p.endsWith('**') && p.length > 4
      ? <strong key={i}>{p.slice(2, -2)}</strong>
      : <span key={i}>{p}</span>
  );
}

const NativeCaptainPane = forwardRef<NativeCaptainHandle, { s: AppState; goSettings?: () => void }>(
  function NativeCaptainPane({ s, goSettings }, ref) {
    const [msgs, setMsgs] = useState<ChatMsg[]>([]);
    const [historyLoaded, setHistoryLoaded] = useState(false);
    const [input, setInput] = useState('');
    const [attached, setAttached] = useState<LocalFile[]>([]);
    const [sending, setSending] = useState(false);
    const [err, setErr] = useState('');
    const [composerHeight, setComposerHeight] = useState<number | null>(null);
    const [showScriptModal, setShowScriptModal] = useState(false);
    const [scriptDraft, setScriptDraft] = useState('');
    const [liveModels, setLiveModels] = useState<string[]>([]);
    const listRef = useRef<HTMLDivElement | null>(null);
    const inputRef = useRef<HTMLTextAreaElement | null>(null);
    const msgsRef = useRef<ChatMsg[]>([]);
    const sendingRef = useRef(false);

    useEffect(() => {
      window.hive.getCaptainHistory().then((saved) => {
        if (Array.isArray(saved) && saved.length) {
          setMsgs(saved as ChatMsg[]);
        }
        setHistoryLoaded(true);
      }).catch(() => setHistoryLoaded(true));
    }, []);
    useEffect(() => {
      msgsRef.current = msgs;
      if (historyLoaded) {
        window.hive.saveCaptainHistory(msgs.slice(-80)).catch(() => {});
      }
    }, [msgs, historyLoaded]);
    useEffect(() => {
      if (s.settings.llm?.hasKey || s.settings.captainLlm?.hasKey) {
        window.hive.listLlmModels({ target: s.settings.captainLlm?.hasKey ? 'captain' : 'main' })
          .then((list) => { if (Array.isArray(list) && list.length) setLiveModels(list); })
          .catch(() => {});
      }
    }, [s.settings.llm?.hasKey, s.settings.captainLlm?.hasKey]);
    useEffect(() => { inputRef.current?.focus(); }, []);
    useEffect(() => {
      if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
    }, [msgs.length, sending]);
    useEffect(() => {
      const el = inputRef.current;
      if (!el || composerHeight !== null) return;
      el.style.height = 'auto';
      const next = Math.max(46, Math.min(240, el.scrollHeight));
      el.style.height = `${next}px`;
    }, [input, composerHeight]);

    const startComposerResize = (e: ReactMouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startY = e.clientY;
      const startH = inputRef.current ? inputRef.current.getBoundingClientRect().height : (composerHeight || 56);
      const onMove = (ev: MouseEvent) => {
        const next = Math.max(46, Math.min(420, Math.round(startH + (startY - ev.clientY))));
        setComposerHeight(next);
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      };
      document.body.style.cursor = 'ns-resize';
      document.body.style.userSelect = 'none';
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    };

    const hasKey = !!(s.settings.llm?.hasKey || s.settings.captainLlm?.hasKey);
    const pinnedScriptLen = (s.settings.scriptBible || '').trim().length;

    const isLikelyFullScript = (t: string) =>
      t.length >= 400 && /镜头|分镜|旁白|剧本|screenplay|storyboard|master director|shot\s*0?1|scene\s*0?1|##\s*0?1/i.test(t);

    const sendMessage = async (textOverride?: string, imgsOverride?: LocalFile[], isSystemAlert = false) => {
      const text = (textOverride !== undefined ? textOverride : input).trim();
      const files = imgsOverride !== undefined ? imgsOverride : attached;
      if (!text && !files.length) return;

      // 严禁系统自动告警抢答老板未得到回复的新剧本，也不清空老板的报错提示！
      if (isSystemAlert) {
        const lastNonSys = [...msgsRef.current].reverse().find((m) => m.role !== 'system');
        const bossWaitingOrErrored = sendingRef.current || (lastNonSys && (lastNonSys.role === 'user' || lastNonSys.isError));
        if (bossWaitingOrErrored) {
          setMsgs((prev) => [...prev, {
            id: `sys_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            role: 'system',
            text: `${text}\n（当前正在处理或等待老板上一条指令，本条监控仅作留痕展示，未打断队长对话）`,
            at: Date.now(),
          }]);
          return;
        }
      }
      if (sendingRef.current) return;
      if (!hasKey) {
        setErr('请先到「设置」粘贴免费 Google Gemini API Key，即可解锁 0 拒答内置原生队长！');
        return;
      }

      if (!isSystemAlert) setErr('');
      sendingRef.current = true;
      setSending(true);
      if (textOverride === undefined) {
        setInput('');
        setAttached([]);
      }

      // 老板直接发来完整长剧本时，立刻自动把老板一字不差的完整原稿（非 200 字简短摘要！）锁进「📌 已锁剧本」，直接替换上一部旧剧本，彻底杜绝串台！
      if (!isSystemAlert && isLikelyFullScript(text)) {
        try { await window.hive.setSettings({ scriptBible: text.slice(0, 40000) }); } catch { /* ignore */ }
      }

      // 若用户附带了本地图片，把完整路径明确附进消息文本，方便队长写进 imageUrl / anchorImageUrl 直接派给队员！
      const pathHint = files.length
        ? `\n\n[已附带 ${files.length} 张本地参考图，派单时请直接把下方本地路径填进 imageUrl 或 anchorImageUrl]\n${files.map((f, i) => `- 图${i + 1} (${f.name}): ${f.path}`).join('\n')}`
        : '';
      const displayText = text || `（发送了 ${files.length} 张参考图）`;
      const apiText = `${text || '请先看我发来的参考图，按团队规范规划分镜并等我确认或派单。'}${pathHint}`;

      const userMsg: ChatMsg = {
        id: `u_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        role: isSystemAlert ? 'system' : 'user',
        text: displayText,
        images: files.length ? files : undefined,
        at: Date.now(),
      };
      const nextHistory = [...msgsRef.current, userMsg];
      setMsgs(nextHistory);

      try {
        // 告警与老板对话隔离：保留最近 28 条老板亲口指令与队长回复，系统突发告警最多仅留最新 2 条，绝不让告警刷屏冲掉老板剧本！
        const systemIds = new Set(nextHistory.filter((m) => m.role === 'system').slice(-2).map((m) => m.id));
        const filtered = nextHistory.filter((m) => !m.isError && (m.role !== 'system' || systemIds.has(m.id))).slice(-30);
        const apiMessages = filtered.map((m, idx) => ({
          role: m.role === 'assistant' ? ('assistant' as const) : ('user' as const),
          text: idx === filtered.length - 1 ? apiText : m.text + (m.images?.length ? `\n[附带本地图: ${m.images.map((x) => x.path).join(', ')}]` : ''),
          images: m.images?.map((x) => x.path),
        }));
        const res = await window.hive.commanderNativeChat({ messages: apiMessages });
        const replyMsg: ChatMsg = {
          id: `a_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          role: 'assistant',
          text: res.followUpText ? `${splitReplyText(res.text)}\n\n${splitReplyText(res.followUpText)}`.trim() : res.text,
          usedModel: res.usedModel,
          parsed: res.parsed,
          execResults: res.execResult ? res.execResult.results : null,
          execDone: Boolean(res.execResult),
          at: Date.now(),
        };
        setMsgs((prev) => [...prev, replyMsg]);
      } catch (e: unknown) {
        const m = String((e as { message?: string })?.message || e || '请求失败').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
        setErr(`❌ 内置队长暂未响应：${m}`);
        if (!isSystemAlert) {
          // 老板消息失败时直接留痕红框气泡 + 一键重发按钮，绝不被后续系统告警静默吞掉！
          setMsgs((prev) => [...prev, {
            id: `err_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            role: 'assistant',
            text: `❌ 内置队长本轮未响应：${m}`,
            isError: true,
            retryText: text,
            retryImages: files.length ? files : undefined,
            at: Date.now(),
          }]);
        }
      } finally {
        sendingRef.current = false;
        setSending(false);
        requestAnimationFrame(() => inputRef.current?.focus());
      }
    };

    useImperativeHandle(ref, () => ({
      sendSystemPrompt: (text: string) => { sendMessage(text, [], true).catch(() => {}); },
      attachFiles: (files: LocalFile[]) => {
        if (!files.length) return;
        setAttached((prev) => [...prev, ...files.filter((f) => !prev.some((p) => p.path === f.path))]);
        requestAnimationFrame(() => inputRef.current?.focus());
      },
    }));

    const pickImages = async () => {
      const picked = await window.hive.commanderPickLocalMedia();
      if (picked && picked.length) {
        setAttached((prev) => [...prev, ...picked.filter((f) => !prev.some((p) => p.path === f.path))]);
      }
      requestAnimationFrame(() => inputRef.current?.focus());
    };

    const runManualExec = async (msgId: string, parsed: ParsedCmd) => {
      if (sendingRef.current) return;
      sendingRef.current = true;
      setSending(true);
      try {
        const r = await window.hive.commanderExecute(parsed.actions);
        setMsgs((prev) => prev.map((m) => (m.id === msgId ? { ...m, execResults: r.results, execDone: true } : m)));
      } catch (e: unknown) {
        setErr('❌ 执行指令失败：' + (e instanceof Error ? e.message : String(e)));
      } finally {
        sendingRef.current = false;
        setSending(false);
      }
    };

    return (
      <div className="native-chat-wrap">
        <div className="native-chat-head">
          <div className="row" style={{ gap: '.45rem', flexWrap: 'wrap' }}>
            <span className="tag t-approved">⚡ 内置原生队长 · 0 拒答</span>
            {hasKey ? (
              <select
                aria-label="队长大脑模型"
                title="切换内置总导演使用的大脑模型（默认自动优先你 Key 下最强的 Pro 旗舰 → 标准 Flash）"
                value={s.settings.captainLlm?.hasKey ? (s.settings.captainLlm.model || '') : (s.settings.captainModel || '')}
                style={{ width: 'auto', padding: '.16rem .45rem', fontSize: '.76rem', borderRadius: '.45rem' }}
                disabled={!!s.settings.captainLlm?.hasKey}
                onChange={(e) => window.hive.setSettings({ captainModel: e.target.value })}
              >
                {s.settings.captainLlm?.hasKey ? (
                  <option value={s.settings.captainLlm.model || ''}>🧠 独立大脑：{s.settings.captainLlm.provider} · {s.settings.captainLlm.model}</option>
                ) : (
                  <>
                    <option value="">🧠 自动最强旗舰（Pro → Flash）</option>
                    {liveModels.slice(0, 20).map((m) => <option key={m} value={m}>🧠 {m}</option>)}
                  </>
                )}
              </select>
            ) : (
              <button className="btn sm" onClick={() => goSettings && goSettings()}>⚠ 去设置填免费 Gemini Key →</button>
            )}
          </div>
          <div className="row" style={{ gap: '.35rem' }}>
            <button
              className={`btn ${pinnedScriptLen > 0 ? 'ok' : 'ghost'} sm`}
              title="查看或锁定当前定稿剧本（永久钉在队长大脑最前面，不管聊多少轮、重启软件都绝不漏镜、不改旁白）"
              onClick={() => { setScriptDraft(s.settings.scriptBible || ''); setShowScriptModal(true); }}
            >
              {pinnedScriptLen > 0 ? `📌 已锁剧本 (${pinnedScriptLen}字)` : '📌 锁定剧本'}
            </button>
            {(msgs.length > 0 || pinnedScriptLen > 0) && (
              <button
                className="btn ghost sm"
                disabled={sending}
                title="清空当前对话并自动解除上一部片子的「已锁剧本」，干净开启新片"
                onClick={() => {
                  setMsgs([]);
                  setErr('');
                  window.hive.clearCaptainHistory().catch(() => {});
                  if (pinnedScriptLen > 0) {
                    window.hive.setSettings({ scriptBible: '' }).catch(() => {});
                  }
                }}
              >
                🗑️ 新对话
              </button>
            )}
          </div>
        </div>

        <div className="native-chat-list" ref={listRef}>
          {msgs.length === 0 ? (
            <div className="native-chat-empty">
              <div style={{ fontSize: '2rem', marginBottom: '.35rem' }}>🎬</div>
              <h3 style={{ margin: '0 0 .35rem' }}>内置原生总导演已就位</h3>
              <p className="muted" style={{ maxWidth: '34rem', margin: '0 auto 1rem', lineHeight: 1.55 }}>
                直接像聊天一样把你的<b>创意文案、本地参考图或任务表</b>发给我即可。我实时掌握所有队员的额度、在岗状态与 AI 审片打分，会先和你对齐分镜再精准派单，全程不拒答、不丢指令。
              </p>
              <div className="chips" style={{ justifyContent: 'center', maxWidth: '38rem' }}>
                {[
                  '汇报一下现在全盘兵力、各平台额度和在跑项目进度',
                  '帮我查岗所有队员窗口，看看大家都在干啥',
                  '读取默认任务表，列出待做的任务给我确认',
                  '我想拍一条 3 镜头 9:16 创意祝福短片，先和我聊聊分镜方案',
                ].map((q) => (
                  <button key={q} className="chip" disabled={sending || !hasKey} onClick={() => sendMessage(q, [])}>
                    ✨ {q}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            msgs.map((m) => {
              const prose = m.role === 'assistant' ? (splitReplyText(m.text) || (m.parsed?.summary ? `已生成执行方案：${m.parsed.summary}` : m.text)) : m.text;
              return (
                <div key={m.id} className={`native-msg role-${m.role}`}>
                  <div className="native-msg-meta">
                    <span>{m.role === 'assistant' ? `🧠 内置队长${m.usedModel ? ` · ${m.usedModel}` : ''}` : m.role === 'system' ? '📡 系统实时上报' : '👤 老板'}</span>
                    <span>{new Date(m.at).toLocaleTimeString('zh-CN', { hour12: false })}</span>
                  </div>
                  {m.images && m.images.length > 0 && (
                    <div className="row" style={{ gap: '.45rem', marginBottom: '.45rem', flexWrap: 'wrap' }}>
                      {m.images.map((im) => (
                        <div key={im.path} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '.15rem' }}>
                          <img src={fileUrl(im.path)} alt={im.name} style={{ width: '4.5rem', height: '4.5rem', objectFit: 'cover', borderRadius: '.45rem', border: '1px solid var(--line)' }} />
                          <span className="muted" style={{ fontSize: '.68rem', maxWidth: '4.8rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{im.name}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.6, fontSize: '.9rem', color: m.isError ? 'var(--bad)' : undefined }}>{renderInlineBold(prose)}</div>
                  {m.isError && m.retryText && (
                    <div className="row" style={{ marginTop: '.45rem' }}>
                      <button
                        className="btn sm"
                        disabled={sending}
                        onClick={() => {
                          setMsgs((prev) => prev.filter((x) => x.id !== m.id));
                          sendMessage(m.retryText, m.retryImages || []);
                        }}
                      >
                        🔁 一键重发这条剧本给队长
                      </button>
                    </div>
                  )}
                  {m.role === 'user' && m.text.length >= 300 && /镜头|分镜|旁白|剧本|shot\s*0?1/i.test(m.text) && (
                    <div className="row" style={{ marginTop: '.35rem', justifyContent: 'flex-end' }}>
                      <button
                        className="btn ghost sm"
                        style={{ fontSize: '.74rem', padding: '.16rem .5rem' }}
                        onClick={() => window.hive.setSettings({ scriptBible: m.text })}
                      >
                        📌 钉为当前定稿剧本（防遗忘）
                      </button>
                    </div>
                  )}

                  {m.execResults && m.execResults.length > 0 && (
                    <div className="native-exec-box">
                      <div style={{ fontWeight: 700, fontSize: '.8rem', color: 'var(--ok)', marginBottom: '.25rem' }}>✅ ClipHive 助手已执行</div>
                      {m.execResults.map((line, i) => (
                        <div key={i} style={{ whiteSpace: 'pre-wrap', fontSize: '.8rem', lineHeight: 1.5 }}>{line}</div>
                      ))}
                    </div>
                  )}

                  {m.parsed && !m.execDone && (
                    <div className="native-exec-box pending">
                      <div className="row" style={{ justifyContent: 'space-between', marginBottom: '.35rem' }}>
                        <strong style={{ fontSize: '.82rem', color: 'var(--accent)' }}>⚡ 队长拟定指令（{m.parsed.actions.length} 条）</strong>
                        <button className="btn ok sm" disabled={sending} onClick={() => runManualExec(m.id, m.parsed!)}>
                          ▶ 批准并立即执行
                        </button>
                      </div>
                      {m.parsed.summary && <div className="muted" style={{ fontSize: '.8rem' }}>{m.parsed.summary}</div>}
                    </div>
                  )}

                  {m.parsed && (
                    <details style={{ marginTop: '.35rem' }}>
                      <summary className="muted" style={{ cursor: 'pointer', fontSize: '.74rem' }}>查看队长 JSON 指令原文</summary>
                      <pre style={{ margin: '.3rem 0 0', padding: '.5rem', borderRadius: '.45rem', background: 'var(--bg)', fontSize: '.74rem', overflow: 'auto', maxHeight: '10rem' }}>{m.parsed.raw}</pre>
                    </details>
                  )}
                </div>
              );
            })
          )}
          {sending && (
            <div className="native-msg role-assistant">
              <div className="muted" style={{ fontSize: '.86rem' }}>🧠 队长正在思考分镜与调度方案…</div>
            </div>
          )}
        </div>

        {err && <div className="bad-t" style={{ padding: '.4rem .9rem', fontSize: '.82rem' }}>{err}</div>}

        <div className="native-chat-composer">
          <div
            className="composer-drag-handle"
            title="上下拖动自由调整打字框高度（双击恢复自动高度）"
            onMouseDown={startComposerResize}
            onDoubleClick={() => setComposerHeight(null)}
          >
            <span />
          </div>
          {attached.length > 0 && (
            <div className="row" style={{ gap: '.4rem', marginBottom: '.45rem', flexWrap: 'wrap' }}>
              {attached.map((f) => (
                <div key={f.path} className="row" style={{ gap: '.3rem', padding: '.2rem .45rem', borderRadius: '.5rem', background: 'var(--bg)', border: '1px solid var(--line)', fontSize: '.78rem' }}>
                  <img src={fileUrl(f.path)} alt={f.name} style={{ width: '1.5rem', height: '1.5rem', objectFit: 'cover', borderRadius: '.25rem' }} />
                  <span style={{ maxWidth: '10rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
                  <button className="btn ghost sm" style={{ padding: '0 .3rem', fontSize: '.72rem' }} onClick={() => setAttached((p) => p.filter((x) => x.path !== f.path))}>✕</button>
                </div>
              ))}
            </div>
          )}
          <div className="row" style={{ gap: '.5rem', alignItems: 'flex-end', flexWrap: 'nowrap' }}>
            <button className="btn ghost sm" style={{ whiteSpace: 'nowrap', height: '2.5rem' }} disabled={sending} title="选择本地参考图直接发给队长看图派单" onClick={pickImages}>
              📎 发本地图
            </button>
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  if (!sending) sendMessage();
                }
              }}
              placeholder={sending ? '队长正在回复中，你可以直接接着打下一句…' : '直接告诉队长你的视频需求、贴任务表链接，或点左侧「📎 发本地图」看图派单…（Enter 发送，Shift+Enter 换行）'}
              style={{
                minHeight: '2.85rem',
                maxHeight: '28rem',
                height: composerHeight !== null ? `${composerHeight}px` : undefined,
                flex: 1,
                padding: '.55rem .8rem',
                fontSize: '.92rem',
                lineHeight: 1.55,
                resize: 'vertical',
              }}
            />
            <button className="btn" style={{ height: '2.5rem', whiteSpace: 'nowrap' }} disabled={sending || (!input.trim() && !attached.length)} onClick={() => sendMessage()}>
              {sending ? '⏳' : '发送 ↑'}
            </button>
          </div>
        </div>

        {showScriptModal && (
          <div className="modal" onClick={() => setShowScriptModal(false)}>
            <div className="card" style={{ width: 'min(56rem, 94vw)', maxHeight: '88vh', display: 'flex', flexDirection: 'column', gap: '.65rem' }} onClick={(e) => e.stopPropagation()}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <h3 style={{ margin: 0 }}>📌 当前定稿剧本（剧本圣经 · 永久常驻队长视野）</h3>
                <button className="btn ghost sm" onClick={() => setShowScriptModal(false)}>✕ 关闭</button>
              </div>
              <p className="muted" style={{ margin: 0, fontSize: '.84rem', lineHeight: 1.55 }}>
                把你的完整分镜剧本、固定人物与道具资产表、原语种旁白粘贴在这里锁定。<b>无论后续返工多少轮、刷了多少条系统上报、甚至重启软件，队长每一轮都能完整看到这份定稿剧本，绝不漏镜、绝不篡改原语种台词！</b>
              </p>
              <textarea
                value={scriptDraft}
                onChange={(e) => setScriptDraft(e.target.value)}
                placeholder="直接粘贴完整剧本（支持中英双语分镜、固定人物资产、非洲葡语/菲律宾语/中文旁白…）；留空保存则解除锁定"
                style={{ flex: 1, minHeight: '22rem', maxHeight: '56vh', fontSize: '.88rem', lineHeight: 1.6 }}
              />
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <button
                  className="btn ghost sm"
                  disabled={!scriptDraft.trim()}
                  onClick={async () => {
                    setScriptDraft('');
                    await window.hive.setSettings({ scriptBible: '' });
                    setShowScriptModal(false);
                  }}
                >
                  🗑️ 清空并解除锁定
                </button>
                <div className="row" style={{ gap: '.45rem' }}>
                  <span className="muted" style={{ fontSize: '.8rem' }}>当前 {scriptDraft.trim().length} 字</span>
                  <button
                    className="btn ok"
                    onClick={async () => {
                      await window.hive.setSettings({ scriptBible: scriptDraft.trim() });
                      setShowScriptModal(false);
                    }}
                  >
                    💾 锁定为当前定稿剧本
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }
);

export default NativeCaptainPane;
