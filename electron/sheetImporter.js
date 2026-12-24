const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/** 零依赖解压 .xlsx（标准 ZIP）中的 sharedStrings 与 sheet XML */
function unzipEntries(buf) {
  const out = {};
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 .xlsx（Excel）文件');
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOff = buf.readUInt32LE(eocd + 16);
  let p = cdOff;
  while (p < cdOff + cdSize && p + 46 <= buf.length) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (!/^xl\/(sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/i.test(name)) continue;
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.slice(dataStart, dataStart + compSize);
    out[name] = (method === 0 ? raw : zlib.inflateRawSync(raw)).toString('utf8');
  }
  return out;
}

function unescapeXml(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)));
}

function colRefToIndex(ref) {
  const letters = String(ref || '').replace(/[^A-Z]/gi, '').toUpperCase();
  let n = 0;
  for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
  return Math.max(0, n - 1);
}

/** 零依赖解析本地 .xlsx Excel 表格（读取第 1 个工作表） */
function parseXlsxBuffer(buf) {
  const entries = unzipEntries(buf);
  const shared = [];
  if (entries['xl/sharedStrings.xml']) {
    for (const m of entries['xl/sharedStrings.xml'].matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      const texts = [...m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((x) => unescapeXml(x[1]));
      shared.push(texts.join(''));
    }
  }
  const sheetKey = Object.keys(entries).filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k)).sort()[0];
  if (!sheetKey) throw new Error('Excel 文件中未找到工作表');
  const xml = entries[sheetKey];
  const rows = [];
  for (const rm of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const cm of rm[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cm[1];
      const inner = cm[2];
      const rM = attrs.match(/\br="([A-Z]+\d+)"/i);
      const tM = attrs.match(/\bt="([^"]+)"/i);
      const col = rM ? colRefToIndex(rM[1]) : row.length;
      const type = tM ? tM[1] : '';
      let val = '';
      if (type === 'inlineStr') {
        val = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((x) => unescapeXml(x[1])).join('');
      } else {
        const vM = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        const raw = vM ? unescapeXml(vM[1]) : '';
        val = type === 's' ? (shared[Number(raw)] ?? '') : raw;
      }
      while (row.length < col) row.push('');
      row[col] = val;
    }
    if (row.some((x) => String(x || '').trim() !== '')) rows.push(row);
  }
  return rows;
}

/** 读取本地 .xlsx 或 .csv 表格文件 */
function readLocalSpreadsheet(filePath) {
  if (!filePath || !fs.existsSync(filePath)) throw new Error('本地表格文件不存在：' + filePath);
  const lower = filePath.toLowerCase();
  const rows = lower.endsWith('.xlsx')
    ? parseXlsxBuffer(fs.readFileSync(filePath))
    : parseCsv(fs.readFileSync(filePath, 'utf8'));
  if (rows.length < 2) throw new Error('表格为空或只有表头行');
  const headers = rows[0].map((h, i) => String(h || '').trim() || `列${i + 1}`);
  return { headers, rows: rows.slice(1), guessed: guessColumns(headers) };
}

/** RFC 4180 CSV 解析器：正确处理单元格内换行、双引号转义与 UTF-8 BOM */
function parseCsv(text) {
  const s = String(text || '').replace(/^\ufeff/, '');
  const rows = [];
  let row = [], cell = '', inQ = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQ) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') inQ = false;
      else cell += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\r' && s[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i++; }
    else if (c === '\n' || c === '\r') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => String(x || '').trim() !== ''));
}

/** 从 Google 表格链接提取 CSV 导出地址 */
function sheetCsvUrl(url) {
  const u = String(url || '').trim();
  const m = u.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
  if (!m) return null;
  const id = m[1];
  const gid = (u.match(/[?&#]gid=(\d+)/) || [])[1];
  return `https://docs.google.com/spreadsheets/d/${id}/export?format=csv${gid ? `&gid=${gid}` : ''}`;
}

/** 根据表头自动猜测「外语文案列 / 中文对照列 / 图片链接列」 */
function guessColumns(headers) {
  const idx = (re, exclude = []) => headers.findIndex((h, i) => !exclude.includes(i) && re.test(String(h || '')));
  let cnCol = idx(/中文|译文|翻译|chinese|\bcn\b|\bzh\b/i);
  let imageCol = idx(/图|云盘|drive|image|img|photo|pic|素材|链接|url|link/i, [cnCol]);
  let foreignCol = idx(/外文|原文|文案|台词|script|copy|text|source|pt|en|es|fr|de/i, [cnCol, imageCol]);
  if (foreignCol === -1) foreignCol = headers.findIndex((_, i) => i !== cnCol && i !== imageCol);
  if (cnCol === -1) cnCol = headers.findIndex((_, i) => i !== foreignCol && i !== imageCol);
  if (imageCol === -1) imageCol = headers.findIndex((_, i) => i !== foreignCol && i !== cnCol);
  return { foreignCol, cnCol, imageCol };
}

/** 提取单元格里所有链接（兼容换行、空格、中英文逗号、分号，并识别云盘文件/文件夹 ID） */
function extractImageSpecs(cellText) {
  const raw = String(cellText || '').trim();
  if (!raw) return [];
  const urls = raw.match(/https?:\/\/[^\s,，;；"'<>]+/g) || [];
  const seen = new Set();
  const out = [];
  for (const url of urls) {
    const clean = url.replace(/[)\]）。，,;；]+$/, '');
    if (seen.has(clean)) continue;
    seen.add(clean);
    const folder = clean.match(/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/([a-zA-Z0-9_-]+)/);
    if (folder) { out.push({ type: 'drive_folder', id: folder[1], url: clean }); continue; }
    const file =
      clean.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/) ||
      clean.match(/drive\.google\.com\/(?:open|uc)\?[^#]*\bid=([a-zA-Z0-9_-]+)/) ||
      clean.match(/lh3\.googleusercontent\.com\/d\/([a-zA-Z0-9_-]+)/);
    if (file) { out.push({ type: 'drive_file', id: file[1], url: clean }); continue; }
    out.push({ type: 'url', url: clean });
  }
  return out;
}

/** 提取中文文案的第一句（自动清理非法文件名字符） */
function firstChineseSentence(cnText, maxLen = 24) {
  const s = String(cnText || '').trim().replace(/^[\s「」『』“”"'【】\[\]0-9.、]+/, '');
  if (!s) return '未命名';
  const part = s.split(/[。！？!?\r\n；;]/)[0].trim() || s;
  const clean = part.replace(/[\\/:*?"<>|\s]/g, '').replace(/[，,、]+$/, '');
  return (clean || '未命名').slice(0, maxLen);
}

/** 成片命名规范：ZB-用户名字+中文文案的第一句-当天日期-语言代码 */
function formatExportName({ userName = '', cnText = '', langCode = '', date = new Date() }) {
  const u = String(userName || '').trim().replace(/[\\/:*?"<>|\s]/g, '');
  const first = firstChineseSentence(cnText);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const lang = String(langCode || '').trim().toUpperCase().replace(/[\\/:*?"<>|\s]/g, '') || 'LANG';
  return `ZB-${u}${first}-${y}${m}${d}-${lang}`;
}

/** 读取 Google 表格（公开只读链接）或本地 .xlsx / .csv 表格内容 */
async function fetchSheet(urlOrLocal, fetchFn = fetch) {
  const raw = String(urlOrLocal || '').trim();
  if (raw && !/^https?:\/\//i.test(raw) && fs.existsSync(raw)) {
    return readLocalSpreadsheet(raw);
  }
  const csvUrl = sheetCsvUrl(raw);
  if (!csvUrl) throw new Error('无法识别表格地址，请粘贴完整的 Google 表格链接或导入本地 Excel (.xlsx) / CSV 文件');
  const r = await fetchFn(csvUrl, { redirect: 'follow' });
  if (!r.ok) throw new Error(`读取 Google 表格失败（HTTP ${r.status}），请确认表格已设为「知道链接的任何人可查看」`);
  const text = await r.text();
  if (/<!doctype html/i.test(text.slice(0, 200)) && /accounts\.google\.com|ServiceLogin/i.test(text)) {
    throw new Error('该 Google 表格未开放读取权限，请在 Google 表格右上角点击「共享」设为「知道链接的任何人 → 查看者」');
  }
  const rows = parseCsv(text);
  if (rows.length < 2) throw new Error('表格为空或只有表头行');
  const headers = rows[0].map((h, i) => String(h || '').trim() || `列${i + 1}`);
  return { headers, rows: rows.slice(1), guessed: guessColumns(headers) };
}

/** 展开 Google 云盘公开文件夹内的所有文件 ID */
async function expandDriveFolder(folderId, fetchFn = fetch) {
  const r = await fetchFn(`https://drive.google.com/embeddedfolderview?id=${folderId}#list`, { redirect: 'follow' });
  if (!r.ok) return [];
  const html = await r.text();
  const ids = new Set();
  for (const m of html.matchAll(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]{10,})/g)) ids.add(m[1]);
  return [...ids];
}

function guessExt(buf, ct = '') {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.length >= 12 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return '.webp';
  if (/png/i.test(ct)) return '.png';
  if (/webp/i.test(ct)) return '.webp';
  return '.jpg';
}

function looksLikeImage(buf, ct = '') {
  if (!buf || buf.length < 16) return false;
  if (/text\/html/i.test(ct)) return false;
  const head = buf.slice(0, 32).toString('utf8');
  if (/^\s*<(?:!doctype|html)/i.test(head)) return false;
  return (buf[0] === 0xff && buf[1] === 0xd8) || (buf[0] === 0x89 && buf[1] === 0x50) || (buf.slice(0, 4).toString() === 'RIFF') || /^image\//i.test(ct);
}

async function downloadOneImage(spec, destDir, idx, fetchFn = fetch) {
  const candidates =
    spec.type === 'drive_file'
      ? [
          `https://lh3.googleusercontent.com/d/${spec.id}=s2048`,
          `https://drive.usercontent.google.com/download?id=${spec.id}&export=download&confirm=t`,
          `https://drive.google.com/thumbnail?id=${spec.id}&sz=w2048`,
          `https://drive.google.com/uc?export=download&id=${spec.id}`,
        ]
      : [spec.url];
  for (const u of candidates) {
    try {
      const r = await fetchFn(u, { redirect: 'follow' });
      if (!r.ok) continue;
      const ct = r.headers.get('content-type') || '';
      const buf = Buffer.from(await r.arrayBuffer());
      if (!looksLikeImage(buf, ct)) continue;
      fs.mkdirSync(destDir, { recursive: true });
      const file = path.join(destDir, `img_${idx}${guessExt(buf, ct)}`);
      fs.writeFileSync(file, buf);
      return file;
    } catch { /* try next candidate */ }
  }
  return null;
}

/** 批量下载一个单元格里的全部云盘图片（支持单图、多图、云盘文件夹） */
async function downloadCellImages(cellText, destDir, fetchFn = fetch) {
  const specs = extractImageSpecs(cellText);
  const expanded = [];
  for (const sp of specs) {
    if (sp.type === 'drive_folder') {
      const ids = await expandDriveFolder(sp.id, fetchFn).catch(() => []);
      for (const id of ids) expanded.push({ type: 'drive_file', id });
    } else expanded.push(sp);
  }
  const files = [];
  const failed = [];
  for (let i = 0; i < expanded.length; i++) {
    const f = await downloadOneImage(expanded[i], destDir, i + 1, fetchFn);
    if (f) files.push(f);
    else failed.push(expanded[i].url || expanded[i].id);
  }
  return { files, failed, totalFound: expanded.length };
}

module.exports = {
  parseCsv,
  parseXlsxBuffer,
  readLocalSpreadsheet,
  sheetCsvUrl,
  guessColumns,
  extractImageSpecs,
  firstChineseSentence,
  formatExportName,
  fetchSheet,
  expandDriveFolder,
  downloadCellImages,
};
