const test = require('node:test');
const assert = require('node:assert');
const sheet = require('../electron/sheetImporter');

test('Google 表格链接转 CSV 导出链接（含 gid）', () => {
  assert.equal(
    sheet.sheetCsvUrl('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjK/edit?gid=98765#gid=98765'),
    'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjK/export?format=csv&gid=98765'
  );
  assert.equal(sheet.sheetCsvUrl('https://example.com'), null);
});

test('CSV 解析支持单元格内换行、双引号与多云盘链接识别', () => {
  const csv = '\ufeff外语文案,中文对照,谷歌云盘图片\n"Line 1\nLine 2","第一句中文！第二句。","https://drive.google.com/file/d/FILE_AAA/view?usp=sharing\nhttps://drive.google.com/drive/folders/FOLDER_BBB"';
  const rows = sheet.parseCsv(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[1][0], 'Line 1\nLine 2');
  const g = sheet.guessColumns(rows[0]);
  assert.deepEqual(g, { foreignCol: 0, cnCol: 1, imageCol: 2 });
  const specs = sheet.extractImageSpecs(rows[1][2]);
  assert.equal(specs.length, 2);
  assert.deepEqual(specs[0], { type: 'drive_file', id: 'FILE_AAA', url: 'https://drive.google.com/file/d/FILE_AAA/view?usp=sharing' });
  assert.deepEqual(specs[1], { type: 'drive_folder', id: 'FOLDER_BBB', url: 'https://drive.google.com/drive/folders/FOLDER_BBB' });
});

test('成片命名规范：ZB-用户名字+中文文案第一句-当天日期-语言代码', () => {
  const d = new Date(2026, 11, 9); // 2026-12-09
  const name = sheet.formatExportName({
    userName: '小明',
    cnText: '你不是那个被遗忘的女孩。上帝记住了你所有的眼泪！',
    langCode: 'pt',
    date: d,
  });
  assert.equal(name, 'ZB-小明你不是那个被遗忘的女孩-20261209-PT');
});
