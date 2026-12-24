const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ActivityLog, humanizeError } = require('../electron/activityLog');

test('技术报错翻译成大白话', () => {
  assert.match(humanizeError('LOGIN_EXPIRED'), /登录过期/);
  assert.match(humanizeError('Muse 账号本周额度已用尽'), /额度用完/);
  assert.match(humanizeError('Error: net::ERR_CONNECTION_RESET'), /网络连不上/);
  assert.match(humanizeError('LLM HTTP 429 rate limit'), /限流/);
  assert.match(humanizeError('Muse 回复结束但未产出媒体：xxx'), /没有给出视频/);
});

test('日志记录、回调推送与持久化文本文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive_log_'));
  const pushed = [];
  const log = new ActivityLog({ dir, onEntry: (e) => pushed.push(e) });
  log.add('info', 'dispatch', '派单：把镜头1交给员工A');
  log.error('worker', '员工A 做镜头1没成功', 'LOGIN_EXPIRED');
  assert.equal(log.list().length, 2);
  assert.equal(pushed.length, 2);
  assert.equal(pushed[1].level, 'error');
  assert.match(pushed[1].text, /登录过期/);
  assert.equal(pushed[1].detail, 'LOGIN_EXPIRED');
  const files = fs.readdirSync(path.join(dir, 'logs'));
  assert.equal(files.length, 1);
  assert.match(fs.readFileSync(path.join(dir, 'logs', files[0]), 'utf8'), /派单/);
  fs.rmSync(dir, { recursive: true, force: true });
});
