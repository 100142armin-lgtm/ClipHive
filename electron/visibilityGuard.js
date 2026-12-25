/**
 * 隐藏窗口防冻结守卫（借鉴 FlowCue 的可见性伪装思路，但只做「可见性 + rAF 兜底」，
 * 绝不篡改 Object.prototype，避免触发 Google Vids 等站点的原型密封检测）。
 *
 * 作用：队员窗口在后台隐藏/被遮挡时，Chromium 会把 document 判为 hidden 并停掉 requestAnimationFrame，
 * 导致 React/Angular 单页（如 Google Flow）停止渲染，表现为「明明在干活却一直超时」。
 * 这里让页面始终认为自己「可见且有焦点」，并用 45ms 定时器兜底驱动 rAF。
 */
const VISIBILITY_GUARD_SOURCE = `(() => {
  try {
    if (window.__cliphiveVisGuard) return;
    try { Object.defineProperty(window, '__cliphiveVisGuard', { value: true, configurable: true }); } catch (_) { window.__cliphiveVisGuard = true; }

    const defineGetter = (target, prop, getter) => {
      try { Object.defineProperty(target, prop, { configurable: true, enumerable: true, get: getter }); } catch (_) {}
    };
    const protoDoc = (typeof Document !== 'undefined' && Document.prototype) ? Document.prototype : null;
    if (protoDoc) {
      defineGetter(protoDoc, 'hidden', () => false);
      defineGetter(protoDoc, 'webkitHidden', () => false);
      defineGetter(protoDoc, 'visibilityState', () => 'visible');
      defineGetter(protoDoc, 'webkitVisibilityState', () => 'visible');
      try { protoDoc.hasFocus = function () { return true; }; } catch (_) {}
    }
    if (typeof document !== 'undefined' && document) {
      defineGetter(document, 'hidden', () => false);
      defineGetter(document, 'webkitHidden', () => false);
      defineGetter(document, 'visibilityState', () => 'visible');
      try { document.hasFocus = () => true; } catch (_) {}
    }

    // 屏蔽「切后台 / 冻结」类事件监听，页面永远收不到失焦通知
    const BLOCKED = new Set(['visibilitychange', 'webkitvisibilitychange', 'freeze', 'pagehide']);
    const wrapAdd = (proto) => {
      if (!proto || typeof proto.addEventListener !== 'function') return;
      const orig = proto.addEventListener;
      proto.addEventListener = function (type, listener, options) {
        if (typeof type === 'string' && BLOCKED.has(type.toLowerCase())) return;
        return orig.call(this, type, listener, options);
      };
    };
    wrapAdd(protoDoc);
    wrapAdd((typeof Window !== 'undefined' && Window.prototype) ? Window.prototype : null);

    // rAF 兜底：原生 rAF 被节流时，45ms 后用定时器强行执行回调
    if (typeof window.requestAnimationFrame === 'function') {
      const origRAF = window.requestAnimationFrame.bind(window);
      const origCAF = typeof window.cancelAnimationFrame === 'function' ? window.cancelAnimationFrame.bind(window) : null;
      let seq = 1000000;
      const pending = new Map();
      window.requestAnimationFrame = function (callback) {
        if (typeof callback !== 'function') return origRAF(callback);
        const id = ++seq;
        const entry = { nativeId: null, timerId: null };
        pending.set(id, entry);
        let done = false;
        const run = (ts) => {
          if (done || !pending.has(id)) return;
          done = true;
          pending.delete(id);
          if (entry.timerId !== null) clearTimeout(entry.timerId);
          if (entry.nativeId !== null && origCAF) { try { origCAF(entry.nativeId); } catch (_) {} }
          try {
            callback(typeof ts === 'number' ? ts : ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()));
          } catch (err) {
            setTimeout(() => { throw err; }, 0);
          }
        };
        try { entry.nativeId = origRAF((ts) => run(ts)); } catch (_) {}
        entry.timerId = setTimeout(() => run(), 45);
        return id;
      };
      window.cancelAnimationFrame = function (id) {
        const entry = pending.get(id);
        if (entry) {
          pending.delete(id);
          if (entry.timerId !== null) clearTimeout(entry.timerId);
          if (entry.nativeId !== null && origCAF) { try { origCAF(entry.nativeId); } catch (_) {} }
          return;
        }
        if (origCAF) return origCAF(id);
      };
    }
  } catch (_) { /* 守卫自身出错绝不影响页面 */ }
})();`;

/** 给 webContents 安装守卫：新文档最早期注入 + 当前页面立即补注入（依赖已 attach 的 CDP debugger） */
async function installVisibilityGuard(sendCommand) {
  if (typeof sendCommand !== 'function') return false;
  let ok = false;
  try {
    await sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: VISIBILITY_GUARD_SOURCE });
    ok = true;
  } catch { /* ignore */ }
  try {
    await sendCommand('Runtime.evaluate', { expression: VISIBILITY_GUARD_SOURCE, silent: true });
    ok = true;
  } catch { /* ignore */ }
  return ok;
}

module.exports = { VISIBILITY_GUARD_SOURCE, installVisibilityGuard };
