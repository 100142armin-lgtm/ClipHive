const test = require('node:test');
const assert = require('node:assert');
const { generateTotp } = require('../electron/totp');

test('标准 Base32 密钥生成 6 位 TOTP（兼容空格与 otpauth URL）', () => {
  // RFC 4226/6238 经典测试种子 "12345678901234567890" -> Base32: GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
  const secret = 'GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ';
  // t = 59s -> counter = 1 -> RFC 6238 SHA1 6-digit = 287082
  const r1 = generateTotp(secret, 59 * 1000);
  assert.equal(r1.code, '287082');
  const r2 = generateTotp(`otpauth://totp/Google:test@gmail.com?secret=${secret.replace(/\s/g, '')}&issuer=Google`, 59 * 1000);
  assert.equal(r2.code, '287082');
  assert.equal(generateTotp(''), null);
});
