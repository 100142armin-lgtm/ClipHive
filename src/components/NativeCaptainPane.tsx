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
    const [input, setInput] = useState('');
    const [attached, setAttached] = useState<LocalFile[]>([]);
    const [sending, setSending] = useState(false);
    const [err, setErr] = useState('');
    const [composerHeight, setComposerHeight] = useState<number | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);
    const inputRef = useRef<HTMLTextAreaElement | null>(null);
    const msgsRef = useRef<ChatMsg[]>([]);
    const sendingRef = useRef(false);

    useEffect(() => { msgsRef.current = msgs; }, [msgs]);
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

    const hasKey = !!s.settings.llm?.hasKey;

    const sendMessage = async (textOverride?: string, imgsOverride?: LocalFile[], isSystemAlert = false) => {
      const text = (textOverride !== undefined ? textOverride : input).trim();
      const files = imgsOverride !== undefined ? imgsOverride : attached;
      if ((!text && !files.length) || sendingRef.current) return;
      if (!hasKey) {
        setErr('请先到「设置」粘贴免费 Google Gemini API Key，即可解锁 0 拒答内置原生队长！');
        return;
      }

      setErr('');
      sendingRef.current = true;
      setSending(true);
      if (textOverride === undefined) {
        setInput('');
        setAttached([]);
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
        const apiMessages = nextHistory.slice(-16).map((m, idx) => ({
          role: m.role === 'assistant' ? ('assistant' as const) : ('user' as const),
          text: idx === nextHistory.slice(-16).length - 1 ? apiText : m.text + (m.images?.length ? `\n[附带本地图: ${m.images.map((x) => x.path).join(', ')}]` : ''),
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
          <div className="row" style={{ gap: '.45rem' }}>
            <span className="tag t-approved">⚡ 内置原生队长 · 0 拒答</span>
            {hasKey ? (
              <span className="muted" style={{ fontSize: '.78rem' }}>
                模型：{s.settings.llm?.model} · 实时同步全盘兵力 & AI审片评分
              </span>
            ) : (
              <button className="btn sm" onClick={() => goSettings && goSettings()}>⚠ 去设置填免费 Gemini Key →</button>
            )}
          </div>
          <div className="row" style={{ gap: '.35rem' }}>
            {msgs.length > 0 && (
              <button className="btn ghost sm" disabled={sending} onClick={() => { setMsgs([]); setErr(''); }}>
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
                  <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.6, fontSize: '.9rem' }}>{renderInlineBold(prose)}</div>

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
      </div>
    );
  }
);

export default NativeCaptainPane;
