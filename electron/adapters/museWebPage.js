// 基于 Electron webContents.debugger (CDP) 的页面控制器
// 即使在后台隐藏窗口中，也能可靠地上传文件、真实点击按钮和输入文本
const { installVisibilityGuard } = require('../visibilityGuard');

class MuseWebPage {
  constructor(wc) {
    this.wc = wc;
    this.attached = false;
  }

  async cdp(method, params = {}) {
    if (this.wc.isDestroyed()) throw new Error('窗口已关闭');
    if (!this.attached) {
      try { this.wc.debugger.attach('1.3'); } catch { /* already attached */ }
      this.attached = true;
      await this.wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
      await this.wc.debugger.sendCommand('Page.enable').catch(() => {});
      await this.wc.debugger.sendCommand('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
      // 全局静默拦截系统原生文件选择弹窗，防止后台自动化点上传按钮时在桌面弹出 Windows「打开」窗口
      await this.wc.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {});
      // 隐藏窗口防冻结守卫：伪装页面前台可见 + rAF 45ms 兜底驱动（绝不篡改 Object.prototype）
      await installVisibilityGuard((m, p) => this.wc.debugger.sendCommand(m, p)).catch(() => {});
    }
    return this.wc.debugger.sendCommand(method, params);
  }

  url() {
    return this.wc.isDestroyed() ? '' : this.wc.getURL();
  }

  async load(url, timeoutMs = 45000) {
    let t;
    try {
      await Promise.race([
        this.wc.loadURL(url),
        new Promise((_, rej) => { t = setTimeout(() => rej(new Error('页面加载超时')), timeoutMs); }),
      ]);
    } finally {
      if (t) clearTimeout(t);
    }
    await this.cdp('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
  }

  eval(code, timeoutMs = 20000) {
    if (this.wc.isDestroyed()) return Promise.reject(new Error('窗口已关闭'));
    let t;
    return Promise.race([
      this.wc.executeJavaScript(code, true),
      new Promise((_, rej) => { t = setTimeout(() => rej(new Error('页面脚本执行超时')), timeoutMs); }),
    ]).finally(() => { if (t) clearTimeout(t); });
  }

  async clickAt(x, y) {
    await this.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await this.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  async click(selector) {
    const rect = await this.eval(`(() => {
      const e = document.querySelector(${JSON.stringify(selector)});
      if (!e) return null;
      e.scrollIntoView({ block: 'center' });
      const r = e.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    if (!rect) return false;
    try {
      await this.clickAt(rect.x, rect.y);
      return true;
    } catch {
      return this.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return false; e.click(); return true; })()`);
    }
  }

  async setFiles(selector, files) {
    const res = await this.cdp('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(selector)})` });
    const objectId = res && res.result && res.result.objectId;
    if (!objectId || res.result.subtype === 'null') return false;
    await this.cdp('DOM.setFileInputFiles', { files, objectId });
    return true;
  }

  /** 静默拦截文件选择框并直接注入本地文件（Playwright 同款 CDP 机制：绝不弹出 Windows 文件窗口，即使 input 未挂到 body 也能上传） */
  async uploadViaFileChooser(triggerClickFn, files, timeoutMs = 8000) {
    await this.cdp('DOM.enable').catch(() => {});
    await this.cdp('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {});
    return new Promise(async (resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { this.wc.debugger.removeListener('message', onMsg); } catch { /* ignore */ }
        resolve(ok);
      };
      const onMsg = async (_ev, method, params) => {
        if (method !== 'Page.fileChooserOpened') return;
        try {
          if (params && params.backendNodeId) {
            await this.cdp('DOM.setFileInputFiles', { files, backendNodeId: params.backendNodeId });
            return finish(true);
          }
        } catch { /* fallback below */ }
        finish(false);
      };
      this.wc.debugger.on('message', onMsg);
      const timer = setTimeout(() => finish(false), timeoutMs);
      try {
        await triggerClickFn();
      } catch {
        finish(false);
      }
    });
  }

  async insertText(text) {
    await this.cdp('Input.insertText', { text });
  }

  async pressEscape() {
    await this.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await this.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  }
}

module.exports = { MuseWebPage };
