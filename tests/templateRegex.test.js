const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

/**
 * 扫描所有注入到浏览器页面的 JS 模板字符串（page.eval(`...`) / executeJavaScript(`...`) / addScriptToEvaluateOnNewDocument），
 * 捕捉正则字面量中漏写双反斜杠的常见隐蔽 Bug（例如模板字符串内写 /\b\d+%/ 实际会被 JS 吞掉反斜杠变成 /bd+%/）。
 */
function collectJsFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (['node_modules', 'dist', 'release'].includes(ent.name)) continue;
      collectJsFiles(full, out);
    } else if (ent.isFile() && ent.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

/** 提取源码中传给 page.eval / executeJavaScript / addScriptToEvaluateOnNewDocument 的原始模板字符串内容（保留起始行号） */
function extractInjectedTemplates(source) {
  const results = [];
  const callRe = /(?:page\.eval|executeJavaScript|addScriptToEvaluateOnNewDocument)\s*\(\s*(?:(?:[^`()]*,\s*)?)`/g;
  // 也捕捉独立的浏览器注入脚本函数（如 loginHelper.js / visibilityGuard.js 返回的 `(() => { ... })()`）
  const returnIifeRe = /return\s+`\(\s*\(\s*\)\s*=>/g;

  const starts = [];
  let m;
  while ((m = callRe.exec(source)) !== null) {
    starts.push(m.index + m[0].length - 1); // backtick index
  }
  while ((m = returnIifeRe.exec(source)) !== null) {
    starts.push(source.indexOf('`', m.index));
  }
  const uniqueStarts = Array.from(new Set(starts)).sort((a, b) => a - b);

  for (const startTick of uniqueStarts) {
    // 计算起始行号
    const startLine = source.slice(0, startTick).split('\n').length;
    let i = startTick + 1;
    let body = '';
    let depth = 0;
    while (i < source.length) {
      const ch = source[i];
      if (depth === 0) {
        if (ch === '\\') {
          body += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (ch === '`') break;
        if (ch === '$' && source[i + 1] === '{') {
          depth = 1;
          body += '__EXPR__';
          i += 2;
          continue;
        }
        body += ch;
        i++;
      } else {
        if (ch === '\'' || ch === '"') {
          const q = ch;
          i++;
          while (i < source.length && source[i] !== q) {
            if (source[i] === '\\') i++;
            i++;
          }
          i++;
          continue;
        }
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
        i++;
      }
    }
    results.push({ startLine, raw: body });
  }
  return results;
}

/** 检测原始模板字符串内正则字面量中未被双反斜杠转义的 \s \d \w \b \. \S \D \W */
function findUnescapedRegexInTemplate(raw, startLine) {
  const hits = [];
  const lines = raw.split('\n');
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
    // 剔除行内引号字符串，避免把普通 URL/文本中的斜杠误当成正则
    const stripped = line.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, '""');
    // 匹配像 /.../i 这样的正则字面量（跳过 // 注释）
    const reMatches = stripped.match(/\/(?![/*])(?:\\.|[^/\\])+\/[gimsuy]*/g) || [];
    for (const lit of reMatches) {
      // 检查是否包含单反斜杠 + 常见正则元字符（\s \d \w \b \. \S \D \W）
      const badTokens = [];
      for (let k = 1; k < lit.lastIndexOf('/'); k++) {
        if (lit[k] === '\\') {
          if (lit[k + 1] === '\\') {
            k++; // 已正确双反斜杠转义（如 \\s、\\d、\\.），跳过这一对
            continue;
          }
          const nx = lit[k + 1];
          if (nx && /[sdwbSDWB.]/.test(nx)) {
            badTokens.push('\\' + nx);
          }
          k++;
        }
      }
      if (badTokens.length) {
        hits.push({
          line: startLine + idx,
          tokens: Array.from(new Set(badTokens)),
          snippet: lit.slice(0, 100),
        });
      }
    }
  }
  return hits;
}

test('全部 electron 浏览器注入模板字符串中的正则均正确双反斜杠转义（防止 \\s / \\d / \\b / \\. 被静默吞掉）', () => {
  const electronDir = path.resolve(__dirname, '../electron');
  const files = collectJsFiles(electronDir);
  const violations = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    const tpls = extractInjectedTemplates(src);
    for (const t of tpls) {
      const hits = findUnescapedRegexInTemplate(t.raw, t.startLine);
      for (const h of hits) {
        violations.push(`${path.relative(path.resolve(__dirname, '..'), f)}:${h.line} [${h.tokens.join(',')}] ${h.snippet}`);
      }
    }
  }
  assert.deepEqual(violations, [], `发现未双反斜杠转义的注入正则：\n${violations.join('\n')}`);
});
