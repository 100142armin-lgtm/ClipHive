const crypto = require('crypto');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** 解析 Base32 密钥（兼容空格、横杠、小写，以及 otpauth://...?secret=XXX 链接） */
function decodeBase32(input) {
  let s = String(input || '').trim();
  if (/^otpauth:\/\//i.test(s)) {
    try { s = new URL(s).searchParams.get('secret') || ''; } catch { s = ''; }
  }
  s = s.toUpperCase().replace(/[\s\-=]/g, '');
  if (!s) return null;
  let bits = 0, val = 0;
  const out = [];
  for (const ch of s) {
    const idx = ALPHABET.indexOf(ch);
    if (idx === -1) return null;
    val = (val << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((val >>> bits) & 0xff);
    }
  }
  return Buffer.from(out);
}

/** 生成标准 6 位 RFC 6238 动态二步验证码（30 秒周期） */
function generateTotp(secret, nowMs = Date.now()) {
  const key = decodeBase32(secret);
  if (!key || !key.length) return null;
  const counter = Math.floor(nowMs / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin = ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  const code = String(bin % 1000000).padStart(6, '0');
  const remainSec = 30 - (Math.floor(nowMs / 1000) % 30);
  return { code, remainSec };
}

module.exports = { decodeBase32, generateTotp };
