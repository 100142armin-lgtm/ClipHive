/**
 * 抗改版防线 ②：AI 视觉找按钮终极兜底引擎（Gemini Vision UI Grounding）
 * - 平时 99% 走毫秒级规则（0 消耗）；
 * - 只有当官方大改版导致常规选择器彻底失效时，截取当前窗口小图发给已配的免费 Gemini 视觉模型，
 *   返回目标按钮的归一化坐标 [0..1000] 并换算成真实窗口像素坐标 (x, y) 点击。
 */

let runtimeLocatorFn = null;

function setVisionLocatorFn(fn) {
  runtimeLocatorFn = typeof fn === 'function' ? fn : null;
}

/** 把 Gemini 返回的归一化坐标 [0..1000] 换算为当前视口真实像素坐标 */
function mapNormalizedPoint(normX, normY, viewportWidth, viewportHeight) {
  const nx = Number(normX);
  const ny = Number(normY);
  const vw = Number(viewportWidth) || 0;
  const vh = Number(viewportHeight) || 0;
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || vw <= 0 || vh <= 0) return null;
  if (nx < 0 || nx > 1000 || ny < 0 || ny > 1000) return null;
  const x = Math.max(4, Math.min(vw - 4, Math.round((nx / 1000) * vw)));
  const y = Math.max(4, Math.min(vh - 4, Math.round((ny / 1000) * vh)));
  return { x, y };
}

/**
 * 截取当前 BrowserWindow 画面并用 Gemini 视觉定位指定按钮
 * @returns {Promise<{x:number, y:number, reason:string} | null>}
 */
async function locateButtonInWindow(win, targetDescription, { locatorFn = runtimeLocatorFn } = {}) {
  if (!locatorFn || !win || win.isDestroyed()) return null;
  try {
    const vp = await win.webContents.executeJavaScript('({ w: window.innerWidth, h: window.innerHeight })', true).catch(() => null);
    if (!vp || !vp.w || !vp.h) return null;
    const img = await win.webContents.capturePage();
    if (!img || img.isEmpty()) return null;
    const sz = img.getSize();
    const scaled = sz.width > 1024 ? img.resize({ width: 1024, quality: 'good' }) : img;
    const jpgBuf = scaled.toJPEG(78);
    if (!jpgBuf || jpgBuf.length < 500) return null;
    const res = await locatorFn({
      imageBase64: jpgBuf.toString('base64'),
      mimeType: 'image/jpeg',
      targetDescription,
    });
    if (!res || !res.found) return null;
    const pt = mapNormalizedPoint(res.x, res.y, vp.w, vp.h);
    if (!pt) return null;
    return { ...pt, reason: String(res.reason || '').trim() };
  } catch {
    return null;
  }
}

module.exports = {
  setVisionLocatorFn,
  mapNormalizedPoint,
  locateButtonInWindow,
};
